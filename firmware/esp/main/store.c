#include "store.h"

#include <string.h>

#include "nvs.h"
#include "nvs_flash.h"
#include "boardvar.h"
#include "esp_log.h"
#include "yy_portal.h"
#include "yy_wifi.h"

#define NS "yy"

/*
 * The settings partition would not open and was left as it is. Only a person erases it: `forget` on the console,
 * or saving the setup hotspot's form, which replaces every setting anyway.
 */
static bool g_unreadable;
/*
 * The setup hotspot's password, the one on the kit's label, lives in a partition of its own (partitions.csv,
 * "yy_keep") that holds nothing else, so no recovery of the settings partition ever touches it. A kit from before
 * 0.2.0 has it in the settings partition: it is copied across at the first boot that can read it.
 */
#define KEEP_PART "yy_keep"
static bool g_keep_open;

static void open_keep(void) {
  esp_err_t err;
  if (g_keep_open) return;
  /* Never erased either: if it will not open, the password is looked for in the settings partition as before. */
  err = nvs_flash_init_partition(KEEP_PART);
  g_keep_open = err == ESP_OK;
  if (!g_keep_open) ESP_LOGE("yy_store", "the hotspot password partition will not open (0x%x)", (unsigned)err);
}

static bool get_ap_pass_from(const char *part, char *out, size_t cap);
static bool put_keep(const char *pass);

/*
 * At every start that can read the settings: if the label password is still only in the settings partition (a kit
 * set up before 0.2.0, just moved over USB), copy it to yy_keep and read it back. It counts as moved only when the
 * copy reads back the same; until then the settings partition keeps it too, and the next start tries again.
 */
static void move_ap_pass(void) {
  char old[64];
  char moved[64];
  if (!g_keep_open || get_ap_pass_from(KEEP_PART, moved, sizeof moved)) {
    memset(moved, 0, sizeof moved);
    return;
  }
  if (get_ap_pass_from(NVS_DEFAULT_PART_NAME, old, sizeof old)) {
    if (put_keep(old) && get_ap_pass_from(KEEP_PART, moved, sizeof moved) && strcmp(old, moved) == 0) {
      ESP_LOGI("yy_store", "hotspot password moved to its own partition");
    } else {
      ESP_LOGE("yy_store", "hotspot password could not be moved: will try again at the next start");
    }
  }
  memset(old, 0, sizeof old);
  memset(moved, 0, sizeof moved);
}

bool store_init(bool on_trial, bool after_rollback) {
  esp_err_t err;
  yy_ota_nvs_action action;
  open_keep();
  err = nvs_flash_init();
  if (err != ESP_ERR_NVS_NO_FREE_PAGES && err != ESP_ERR_NVS_NEW_VERSION_FOUND) {
    if (err == ESP_OK) move_ap_pass();
    return true;
  }
  /* src/ota.c decides: settings an update could explain are never erased. */
  action = yy_ota_nvs_decision(err == ESP_ERR_NVS_NEW_VERSION_FOUND ? YY_NVS_NEWER_FORMAT : YY_NVS_NO_FREE_PAGES, on_trial,
                               after_rollback);
  if (action == YY_NVS_ROLL_BACK) return false;
  /* Never erased automatically: a build that can read them gets them back. */
  g_unreadable = true;
  ESP_LOGE("yy_store", "settings cannot be read by this build and are left as they are (0x%x). Type forget to erase them",
           (unsigned)err);
  return true;
}

bool store_unreadable(void) { return g_unreadable; }

/* One setting. A key that was never stored is empty and not a failure; any other error is (src/wifi.c). */
static yy_setting_read get(nvs_handle_t h, const char *key, char *out, size_t cap) {
  size_t len = cap;
  esp_err_t err = nvs_get_str(h, key, out, &len);
  if (err == ESP_OK) return YY_SETTING_PRESENT;
  out[0] = '\0';
  return err == ESP_ERR_NVS_NOT_FOUND ? YY_SETTING_MISSING : YY_SETTING_ERROR;
}

bool store_load_checked(store_settings *out) {
  nvs_handle_t h;
  esp_err_t err;
  yy_setting_read keys[6];
  uint8_t rec[YY_WIFI_RECORD_MAX];
  size_t rec_len = sizeof rec;
  memset(out, 0, sizeof *out);
  err = nvs_open(NS, NVS_READONLY, &h);
  /* A kit that has never stored anything has no namespace yet: that is an empty store, not a failed read. */
  if (err == ESP_ERR_NVS_NOT_FOUND) return true;
  if (err != ESP_OK) return false;
  /*
   * The Wi-Fi record (one write per save, yy_wifi_pack) wins. Kits stored before it existed, and the console's
   * keys from older images, have the two separate keys, read only when there is no record.
   */
  err = nvs_get_blob(h, YY_KEY_WIFI, rec, &rec_len);
  if (err == ESP_OK) {
    keys[5] = yy_wifi_unpack(rec, rec_len, out->ssid, sizeof out->ssid, out->pass, sizeof out->pass) ? YY_SETTING_PRESENT
                                                                                                    : YY_SETTING_ERROR;
    keys[0] = keys[1] = YY_SETTING_PRESENT;
  } else {
    keys[5] = err == ESP_ERR_NVS_NOT_FOUND ? YY_SETTING_MISSING : YY_SETTING_ERROR;
    keys[0] = get(h, "ssid", out->ssid, sizeof out->ssid);
    keys[1] = get(h, "pass", out->pass, sizeof out->pass);
  }
  yy_portal_wipe(rec, sizeof rec);
  keys[2] = get(h, "host", out->host, sizeof out->host);
  keys[3] = get(h, "token", out->token, sizeof out->token);
  err = nvs_get_u32(h, "gen", &out->generation);
  if (err != ESP_OK) out->generation = 0u;
  keys[4] = err == ESP_OK ? YY_SETTING_PRESENT : err == ESP_ERR_NVS_NOT_FOUND ? YY_SETTING_MISSING : YY_SETTING_ERROR;
  nvs_close(h);
  return yy_settings_read_ok(keys, sizeof keys / sizeof keys[0]);
}

void store_load(store_settings *out) { (void)store_load_checked(out); }

static bool put2(const char *k1, const char *v1, const char *k2, const char *v2, const uint32_t *gen) {
  nvs_handle_t h;
  bool ok;
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return false;
  ok = nvs_set_str(h, k1, v1) == ESP_OK;
  if (ok && k2 != NULL) ok = nvs_set_str(h, k2, v2) == ESP_OK;
  if (ok && gen != NULL) ok = nvs_set_u32(h, "gen", *gen) == ESP_OK;
  if (ok) ok = nvs_commit(h) == ESP_OK;
  nvs_close(h);
  return ok;
}

/*
 * The Wi-Fi name and password as one record in one write, then the old separate keys dropped. A power cut can only
 * leave the old Wi-Fi or the new one, never the old name with the new password.
 */
static bool put_wifi(nvs_handle_t h, const char *ssid, const char *pass) {
  uint8_t rec[YY_WIFI_RECORD_MAX];
  size_t len = 0u;
  bool ok = yy_wifi_pack(ssid, pass, rec, sizeof rec, &len) && nvs_set_blob(h, YY_KEY_WIFI, rec, len) == ESP_OK;
  yy_portal_wipe(rec, sizeof rec);
  if (ok) {
    esp_err_t e1 = nvs_erase_key(h, "ssid");
    esp_err_t e2 = nvs_erase_key(h, "pass");
    ok = (e1 == ESP_OK || e1 == ESP_ERR_NVS_NOT_FOUND) && (e2 == ESP_OK || e2 == ESP_ERR_NVS_NOT_FOUND);
  }
  return ok;
}

bool store_set_wifi(const char *ssid, const char *pass) {
  nvs_handle_t h;
  bool ok;
  if (strlen(ssid) == 0 || strlen(ssid) > STORE_SSID_MAX || strlen(pass) > STORE_PASS_MAX) return false;
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return false;
  ok = put_wifi(h, ssid, pass) && nvs_commit(h) == ESP_OK;
  nvs_close(h);
  return ok;
}

bool store_set_host(const char *host) {
  size_t n = strlen(host);
  if (n == 0 || n > STORE_HOST_MAX) return false;
  /* A bare host name only. The kit always connects with TLS on port 443 to /v0/device/socket. */
  for (size_t i = 0; i < n; i++) {
    char c = host[i];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-';
    if (!ok) return false;
  }
  return put2("host", host, NULL, NULL, NULL);
}

bool store_set_credential(const char *token, uint32_t generation) {
  size_t n = strlen(token);
  if (n < 16 || n > STORE_TOKEN_MAX || generation == 0u) return false;
  /* The token goes into an HTTP header: printable, no spaces. */
  for (size_t i = 0; i < n; i++) {
    if (token[i] <= ' ' || token[i] > '~') return false;
  }
  return put2("token", token, NULL, NULL, &generation);
}

static void erase_keys(const char *const *keys, size_t count) {
  nvs_handle_t h;
  size_t i;
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return;
  for (i = 0; i < count; i++) nvs_erase_key(h, keys[i]);
  nvs_commit(h);
  nvs_close(h);
}

/*
 * Puts every setting back as `before` read it: a key that was there is written again, one that was missing is
 * erased. The Wi-Fi name last, as on every save: it is what marks the kit as set up.
 */
static void restore(const store_settings *before, bool with_link) {
  nvs_handle_t h;
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return;
  /* The link keys only if this save wrote them: a Wi-Fi-only save never touches the link (yy_setup_restore_link). */
  if (yy_setup_restore_link(with_link)) {
    if (before->host[0] != '\0') (void)nvs_set_str(h, "host", before->host);
    else (void)nvs_erase_key(h, "host");
    if (before->token[0] != '\0') (void)nvs_set_str(h, "token", before->token);
    else (void)nvs_erase_key(h, "token");
    if (before->generation != 0u) (void)nvs_set_u32(h, "gen", before->generation);
    else (void)nvs_erase_key(h, "gen");
  }
  if (before->ssid[0] != '\0') {
    (void)put_wifi(h, before->ssid, before->pass);
  } else {
    (void)nvs_erase_key(h, YY_KEY_WIFI);
    (void)nvs_erase_key(h, "ssid");
    (void)nvs_erase_key(h, "pass");
  }
  (void)nvs_commit(h);
  nvs_close(h);
}

bool store_set_setup(const char *ssid, const char *pass, const char *host, const char *token, uint32_t generation) {
  static const char *const all_keys[] = {YY_KEY_WIFI, "ssid", "pass", "host", "token", "gen"};
  /* What was stored before this save, so a save that fails part-way never leaves the kit with less than it had. */
  static store_settings before;
  size_t n = strlen(ssid);
  bool read_ok;
  bool ok;
  if (n == 0 || n > STORE_SSID_MAX || strlen(pass) > STORE_PASS_MAX) return false;
  if (g_unreadable) {
    /*
     * The person typed every setting into the hotspot page, the Worker link included (the page insists on it here):
     * the old, unreadable ones are replaced as a whole. The hotspot password is in its own partition and stays.
     */
    if (host == NULL) return false;
    store_erase();
    if (g_unreadable) return false;
  }
  read_ok = store_load_checked(&before);
  if (host == NULL) {
    /* Wi-Fi only (a linked kit's page, or a first setup without a link): one record, one write. */
    ok = store_set_wifi(ssid, pass);
  } else {
    /* The link first, through the same checks as the console's commands. Then the Wi-Fi record, last. */
    ok = store_set_host(host) && store_set_credential(token, generation);
    if (ok) ok = store_set_wifi(ssid, pass);
  }
  if (!ok) {
    /* src/wifi.c, host-tested: with a good read, put it all back; without one, never keep half a new link. */
    switch (yy_setup_undo_choice(host != NULL, read_ok)) {
      case YY_UNDO_RESTORE:
        restore(&before, host != NULL);
        break;
      case YY_UNDO_ERASE:
        erase_keys(all_keys, sizeof all_keys / sizeof all_keys[0]);
        break;
      case YY_UNDO_LEAVE:
      default:
        break;
    }
  }
  memset(&before, 0, sizeof before);
  return ok;
}

/* Key by key from the host-tested list (src/wifi.c), so the setup hotspot's password ("ap_pass") always stays. */
static bool forget(yy_forget_scope scope) {
  const char *const *keys = NULL;
  size_t n = yy_forget_keys(scope, &keys);
  nvs_handle_t h;
  size_t i;
  bool ok = true;
  if (g_unreadable) {
    /* Key by key is impossible. Only `forget` (everything) erases the whole partition; `wifi forget` is refused. */
    if (scope != YY_FORGET_ALL) return false;
    if (nvs_flash_erase() == ESP_OK && nvs_flash_init() == ESP_OK) {
      g_unreadable = false;
      /* The board's own type (yy_board) went with it: so silence at 0x48 cannot make an rc22d an rc15. */
      boardvar_identity_lost();
      return true;
    }
    return false;
  }
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return false;
  for (i = 0; i < n; i++) {
    esp_err_t err = nvs_erase_key(h, keys[i]);
    if (err != ESP_OK && err != ESP_ERR_NVS_NOT_FOUND) ok = false;
  }
  if (nvs_commit(h) != ESP_OK) ok = false;
  nvs_close(h);
  return ok;
}

void store_erase(void) { (void)forget(YY_FORGET_ALL); }

bool store_erase_wifi(void) { return forget(YY_FORGET_WIFI); }

static bool get_ap_pass_from(const char *part, char *out, size_t cap) {
  nvs_handle_t h;
  size_t len = cap;
  bool ok;
  out[0] = '\0';
  if (nvs_open_from_partition(part, NS, NVS_READONLY, &h) != ESP_OK) return false;
  ok = nvs_get_str(h, "ap_pass", out, &len) == ESP_OK;
  nvs_close(h);
  if (!ok) out[0] = '\0';
  return ok;
}

static bool put_keep(const char *pass) {
  nvs_handle_t h;
  bool ok;
  if (!g_keep_open || nvs_open_from_partition(KEEP_PART, NS, NVS_READWRITE, &h) != ESP_OK) return false;
  ok = nvs_set_str(h, "ap_pass", pass) == ESP_OK && nvs_commit(h) == ESP_OK;
  nvs_close(h);
  return ok;
}

bool store_get_ap_pass(char *out, size_t cap) {
  if (cap == 0u) return false;
  if (g_keep_open && get_ap_pass_from(KEEP_PART, out, cap)) return true;
  /* Not moved yet (move_ap_pass could not write yy_keep): the settings partition still has it. */
  return !g_unreadable && get_ap_pass_from(NVS_DEFAULT_PART_NAME, out, cap);
}

bool store_set_ap_pass(const char *pass) {
  size_t n = strlen(pass);
  /* WPA2 takes 8 to 63 characters. */
  if (n < 8u || n > 63u) return false;
  if (put_keep(pass)) return true;
  /* Its own partition will not open: the settings partition, as before 0.2.0. */
  return !g_unreadable && put2("ap_pass", pass, NULL, NULL, NULL);
}
