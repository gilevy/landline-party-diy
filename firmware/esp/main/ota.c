#include "ota.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

#include "esp_app_desc.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_app_format.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_secure_boot.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "store.h"

/*
 * A build whose sdkconfig lost these (an old generated sdkconfig overrides sdkconfig.defaults) must not ship: it
 * would install unsigned updates, or never roll back.
 */
#if !CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE
#error "updates need CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE: delete firmware/esp/sdkconfig and build again"
#endif
#if !CONFIG_SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT || !CONFIG_SECURE_SIGNED_APPS_RSA_SCHEME
#error "updates need signed-app checking (RSA): delete firmware/esp/sdkconfig and build again"
#endif
#if CONFIG_SECURE_BOOT || CONFIG_SECURE_FLASH_ENC_ENABLED || CONFIG_BOOTLOADER_APP_ANTI_ROLLBACK || CONFIG_NVS_ENCRYPTION
#error "this firmware never enables secure boot, flash encryption, anti-rollback or NVS encryption (all can write eFuses): USB flashing must stay open"
#endif
#if !CONFIG_PARTITION_TABLE_CUSTOM
#error "updates need the two-slot table in partitions.csv: delete firmware/esp/sdkconfig and build again"
#endif

/* project(...) in firmware/esp/CMakeLists.txt. An image built from anything else is refused before it is written. */
#define KIT_PROJECT "yada_yada_kit"

static const char *TAG = "yy_ota";

static uint32_t g_capacity;
static bool g_trial;
static char g_rolled_back[YY_FIRMWARE_VERSION_MAX + 1u];
static bool g_after_rollback;

static atomic_bool g_running;
static atomic_bool g_abort;
static atomic_bool g_done;
static atomic_int g_outcome;
/* Owned by the download task while g_running. */
static char g_url[STORE_HOST_MAX + 64];
static char g_auth[STORE_TOKEN_MAX + 8];
static char g_version[YY_FIRMWARE_VERSION_MAX + 1u];
static uint32_t g_size;

static bool running_image_signed(void) {
#if CONFIG_SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT
  /* The keys of the signature blocks on the running image are the only keys an update is checked against. */
  esp_image_sig_public_key_digests_t keys;
  memset(&keys, 0, sizeof keys);
  return esp_secure_boot_get_signature_blocks_for_running_app(false, &keys) == ESP_OK && keys.num_digests > 0u;
#else
  return false;
#endif
}

void ota_boot(void) {
  const esp_partition_t *running = esp_ota_get_running_partition();
  const esp_partition_t *next = esp_ota_get_next_update_partition(NULL);
  const esp_partition_t *invalid = esp_ota_get_last_invalid_partition();
  esp_ota_img_states_t state;
  /*
   * The image marked aborted or invalid can be this one: when no other slot held an image the bootloader could
   * start, it started this one again after ota_give_up. That is no rollback, and there is no other version to name.
   */
  if (invalid != NULL && running != NULL && invalid->address == running->address) {
    ESP_LOGW(TAG, "this image was given up on, and nothing else could start: running it again");
    invalid = NULL;
  }
  g_after_rollback = invalid != NULL;
  bool is_signed = running_image_signed();
  if (running != NULL && esp_ota_get_state_partition(running, &state) == ESP_OK && state == ESP_OTA_IMG_PENDING_VERIFY) {
    g_trial = true;
  }
  if (invalid != NULL) {
    esp_app_desc_t desc;
    if (esp_ota_get_partition_description(invalid, &desc) == ESP_OK && yy_ota_version_valid(desc.version)) {
      snprintf(g_rolled_back, sizeof g_rolled_back, "%s", desc.version);
    }
  }
  g_capacity = (next != NULL && next != running && is_signed) ? (uint32_t)next->size : 0u;
  ESP_LOGI(TAG, "running %s from 0x%lx%s; updates %s", esp_app_get_description()->version,
           running != NULL ? (unsigned long)running->address : 0ul, g_trial ? " (on trial)" : "",
           g_capacity > 0u ? "on" : (is_signed ? "off: no second app slot" : "off: this image is not signed"));
}

uint32_t ota_capacity(void) { return g_capacity; }

bool ota_rolled_back(char *version, size_t cap) {
  if (g_rolled_back[0] == '\0' || cap == 0u) return false;
  snprintf(version, cap, "%s", g_rolled_back);
  return true;
}

bool ota_on_trial(void) { return g_trial; }

bool ota_after_rollback(void) { return g_after_rollback; }

void ota_keep(void) {
  if (!g_trial) return;
  if (esp_ota_mark_app_valid_cancel_rollback() == ESP_OK) {
    g_trial = false;
    ESP_LOGI(TAG, "this image reached the Worker: kept");
  }
}

void ota_give_up(void) {
  if (!g_trial) return;
  ESP_LOGW(TAG, "this image did not prove itself: going back to the previous one");
  if (esp_ota_check_rollback_is_possible()) {
    /* Write otadata to say so and restart into it; a write can fail once. */
    for (int attempt = 0; attempt < 3; attempt++) {
      esp_err_t err = esp_ota_mark_app_invalid_rollback_and_reboot();
      ESP_LOGE(TAG, "going back failed (%s), trying again", esp_err_to_name(err));
      vTaskDelay(pdMS_TO_TICKS(200));
    }
  } else {
    ESP_LOGE(TAG, "cannot tell whether the previous image can start: leaving it to the bootloader");
  }
  /*
   * This image stays unconfirmed (pending verify), and the bootloader never starts an unconfirmed image twice: at
   * this restart it marks it aborted and starts the previous one, after checking it. If no other slot holds an image
   * that checks out, the bootloader tries every app slot whatever otadata says, and so starts this one again, now
   * aborted rather than on trial (ota_boot does not count that as a rollback). Nothing here confirms an image that
   * did not prove itself. If that does not mend it, the way back is a USB flash (firmware/docs/OTA.md).
   */
  esp_restart();
}

/* Where the app description sits in an image: after the image header and the first segment's header. */
#define DESC_AT (sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t))
#define DESC_END (DESC_AT + sizeof(esp_app_desc_t))
#define CHUNK 4096u
/*
 * What stops a download when the line is needed, in order of what matters:
 * - Flash: the line task itself raises the abort flag the moment it sees the handset lifted or the bell ringing
 *   (ota_line_busy), whatever the link task is doing, and no flash write or erase starts once it is up.
 * - The network: each esp_http_client_read asks for at most READ_STEP bytes and waits at most READ_TIMEOUT_MS for
 *   more, so it returns within READ_TIMEOUT_MS of the last byte. A TLS record carries far more than READ_STEP, so
 *   that is one socket read in practice. A peer that dribbled single bytes, each just inside READ_TIMEOUT_MS, could
 *   hold one call for up to READ_STEP x READ_TIMEOUT_MS (about 100 s), past the limits below. Even then it only
 *   reads, writes nothing, and runs below the line task; it delays the report that the download was dropped, not the
 *   line. The abort flag and the limits are looked at between reads.
 * With no bytes for STALL_LIMIT_US the download fails; the whole of it may take at most DOWNLOAD_LIMIT_US.
 */
#define READ_TIMEOUT_MS 200
/* The TLS handshake is the one wait that cannot be cut short; it writes nothing and runs below the line task. */
#define CONNECT_TIMEOUT_MS 10000
#define READ_STEP 512
#define STALL_LIMIT_US (20LL * 1000 * 1000)
#define DOWNLOAD_LIMIT_US (10LL * 60 * 1000 * 1000)
#define READ_ABORTED (-2)

static uint8_t g_chunk[CHUNK];
static int64_t g_deadline_us;
/* The last download answered 404: the Worker may not have written this kit's grant yet. */
static bool g_not_yet;

/*
 * Reads until `want` bytes are in g_chunk or the body ends. Bytes read; -1 on an error, a stalled read or the
 * download running past its limit; READ_ABORTED when the line was needed. Each read returns within READ_TIMEOUT_MS,
 * so a lift or ring is noticed within that long even on a slow network.
 */
static int read_chunk(esp_http_client_handle_t client, size_t want) {
  size_t have = 0u;
  int64_t last_bytes = esp_timer_get_time();
  while (have < want) {
    int n;
    size_t step = want - have < READ_STEP ? want - have : READ_STEP;
    int64_t now = esp_timer_get_time();
    if (atomic_load(&g_abort)) return READ_ABORTED;
    if (now > g_deadline_us || now - last_bytes > STALL_LIMIT_US) return -1;
    n = esp_http_client_read(client, (char *)g_chunk + have, (int)step);
    /* Nothing arrived within READ_TIMEOUT_MS: look at the abort flag and the limits, then wait again. */
    if (n == -ESP_ERR_HTTP_EAGAIN) continue;
    if (n < 0) return -1;
    if (n == 0) break;
    have += (size_t)n;
    last_bytes = esp_timer_get_time();
  }
  return (int)have;
}

/*
 * One GET per attempt, to the same host (a 404 is tried again up to three times, each a new attempt). No attempt
 * makes a second request: esp_http_client_open and fetch_headers do not follow redirects (only perform() does, and
 * esp_https_ota_begin does it by hand, with every header, the credential included). Any answer but 200 ends the
 * download here, so a redirect's target is never contacted. The image goes to the other slot with esp_ota_write;
 * esp_ota_end checks the whole of it, its signature included, before it can be made the one to boot.
 */
static yy_ota_outcome download(void) {
  esp_http_client_config_t http;
  esp_http_client_handle_t client;
  const esp_partition_t *slot = esp_ota_get_next_update_partition(NULL);
  esp_ota_handle_t ota = 0;
  bool begun = false;
  yy_ota_outcome outcome = YY_OTA_FAILED_DOWNLOAD;
  uint32_t written = 0u;
  uint32_t in_chunk;
  int first;
  int64_t length;
  int status;
  if (slot == NULL || g_size < DESC_END || g_size > slot->size) return YY_OTA_FAILED_DOWNLOAD;
  memset(&http, 0, sizeof http);
  http.url = g_url;
  http.crt_bundle_attach = esp_crt_bundle_attach;
  http.timeout_ms = CONNECT_TIMEOUT_MS;
  http.buffer_size = READ_STEP;
  g_not_yet = false;
  g_deadline_us = esp_timer_get_time() + DOWNLOAD_LIMIT_US;
  http.disable_auto_redirect = true;
  /* The credential header is up to 263 bytes. */
  http.buffer_size_tx = 1024;
  client = esp_http_client_init(&http);
  if (client == NULL) return YY_OTA_FAILED_DOWNLOAD;
  if (esp_http_client_set_header(client, "Authorization", g_auth) != ESP_OK || esp_http_client_open(client, 0) != ESP_OK) goto done;
  (void)esp_http_client_set_timeout_ms(client, READ_TIMEOUT_MS);
  {
    /* Header reads too give up after READ_TIMEOUT_MS of silence, and the abort flag is looked at between them. */
    int64_t asked = esp_timer_get_time();
    for (;;) {
      length = esp_http_client_fetch_headers(client);
      if (length != -ESP_ERR_HTTP_EAGAIN) break;
      if (atomic_load(&g_abort)) {
        outcome = YY_OTA_ABANDONED;
        goto done;
      }
      if (esp_timer_get_time() - asked > STALL_LIMIT_US) goto done;
    }
  }
  status = esp_http_client_get_status_code(client);
  if (status != 200) {
    ESP_LOGW(TAG, "download answered %d: not followed", status);
    g_not_yet = status == 404;
    goto done;
  }
  if (length != (int64_t)g_size) goto done;
  /* The image's own description, before a byte of it is written to flash. */
  first = read_chunk(client, CHUNK < g_size ? CHUNK : g_size);
  if (first == READ_ABORTED) {
    outcome = YY_OTA_ABANDONED;
    goto done;
  }
  if (first < (int)DESC_END) goto done;
  {
    esp_app_desc_t desc;
    memcpy(&desc, g_chunk + DESC_AT, sizeof desc);
    if (desc.magic_word != ESP_APP_DESC_MAGIC_WORD || strncmp(desc.project_name, KIT_PROJECT, sizeof desc.project_name) != 0) {
      outcome = YY_OTA_FAILED_IMAGE;
      goto done;
    }
    if (strncmp(desc.version, g_version, sizeof desc.version) != 0) {
      outcome = YY_OTA_FAILED_VERSION;
      goto done;
    }
  }
  /*
   * Sector by sector as the image is written, not the whole slot up front: erasing 1.3 MB in one go would hold the
   * flash for seconds, with the abort flag unread, while the handset is lifted or a ring comes in.
   */
  if (esp_ota_begin(slot, OTA_WITH_SEQUENTIAL_WRITES, &ota) != ESP_OK) goto done;
  begun = true;
  in_chunk = (uint32_t)first;
  for (;;) {
    uint32_t left;
    int n;
    /* Before every write too: a write erases a sector first, and holds the flash while it does. */
    if (atomic_load(&g_abort)) {
      outcome = YY_OTA_ABANDONED;
      goto done;
    }
    if (esp_ota_write(ota, g_chunk, in_chunk) != ESP_OK) goto done;
    written += in_chunk;
    left = g_size - written;
    if (left == 0u) break;
    n = read_chunk(client, left < CHUNK ? left : CHUNK);
    if (n == READ_ABORTED) {
      outcome = YY_OTA_ABANDONED;
      goto done;
    }
    if (n <= 0) goto done;
    in_chunk = (uint32_t)n;
  }
  if (atomic_load(&g_abort)) {
    outcome = YY_OTA_ABANDONED;
    goto done;
  }
  begun = false;
  {
    esp_err_t err = esp_ota_end(ota);
    if (err != ESP_OK) {
      outcome = err == ESP_ERR_OTA_VALIDATE_FAILED ? YY_OTA_FAILED_IMAGE : YY_OTA_FAILED_DOWNLOAD;
      goto done;
    }
  }
  /*
   * The image is whole and checked. Choosing it only reads flash (it checks it once more) and then writes otadata;
   * it restarts nothing. If the line is needed meanwhile the result is the same: the restart into it waits for an
   * idle line (src/ota.c), so a cancel here is not acted on. Only a cancel before this point stops the install.
   */
  if (atomic_load(&g_abort)) {
    outcome = YY_OTA_ABANDONED;
    goto done;
  }
  outcome = esp_ota_set_boot_partition(slot) == ESP_OK ? YY_OTA_INSTALLED : YY_OTA_FAILED_IMAGE;
done:
  if (begun) (void)esp_ota_abort(ota);
  esp_http_client_cleanup(client);
  return outcome;
}

static void download_task(void *arg) {
  yy_ota_outcome outcome;
  (void)arg;
  outcome = download();
  /*
   * The Worker writes the download grant just after it sends the offer, so a kit quick off the mark can be told 404
   * once. Ask again a few times, a little later, unless the line is needed meanwhile.
   */
  for (int retry = 0; retry < 3 && outcome == YY_OTA_FAILED_DOWNLOAD && g_not_yet; retry++) {
    /* The line needed meanwhile: not a failure. It is tried again once the line is idle. */
    if (atomic_load(&g_abort)) {
      outcome = YY_OTA_ABANDONED;
      break;
    }
    vTaskDelay(pdMS_TO_TICKS(3000));
    if (atomic_load(&g_abort)) {
      outcome = YY_OTA_ABANDONED;
      break;
    }
    outcome = download();
  }
  ESP_LOGI(TAG, "download of %s ended (%d)", g_version, (int)outcome);
  memset(g_auth, 0, sizeof g_auth);
  atomic_store(&g_outcome, (int)outcome);
  /*
   * Not running before done: the link task must never see a finished download as still running, or a new start it
   * makes on reading the outcome would be refused. Nothing starts another download until done has been read.
   */
  atomic_store(&g_running, false);
  atomic_store(&g_done, true);
  vTaskDelete(NULL);
}

bool ota_start(const char *host, const char *token, const char *version, uint32_t size_bytes) {
  bool expected = false;
  int n;
  if (g_capacity == 0u || host == NULL || token == NULL || version == NULL) return false;
  if (!atomic_compare_exchange_strong(&g_running, &expected, true)) return false;
  n = snprintf(g_url, sizeof g_url, "https://%s/v0/device/firmware/%s", host, version);
  if (n < 0 || (size_t)n >= sizeof g_url ||
      snprintf(g_auth, sizeof g_auth, "Bearer %s", token) >= (int)sizeof g_auth) {
    atomic_store(&g_running, false);
    return false;
  }
  snprintf(g_version, sizeof g_version, "%s", version);
  g_size = size_bytes;
  atomic_store(&g_abort, false);
  atomic_store(&g_done, false);
  /* Below the link task (5) and far below the line task (12): the download only ever gets their spare time. */
  if (xTaskCreate(download_task, "yy_ota", 10240, NULL, 3, NULL) != pdPASS) {
    memset(g_auth, 0, sizeof g_auth);
    atomic_store(&g_running, false);
    return false;
  }
  ESP_LOGI(TAG, "downloading %s", version);
  return true;
}

void ota_abort(void) { atomic_store(&g_abort, true); }

void ota_line_busy(void) {
  if (atomic_load(&g_running)) atomic_store(&g_abort, true);
}

bool ota_finished(yy_ota_outcome *outcome) {
  bool expected = true;
  if (!atomic_compare_exchange_strong(&g_done, &expected, false)) return false;
  *outcome = (yy_ota_outcome)atomic_load(&g_outcome);
  return true;
}
