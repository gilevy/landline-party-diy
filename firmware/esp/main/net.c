#include "net.h"
#include "store.h"

#include <stdatomic.h>
#include <string.h>

#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "link_task.h"
#include "portal.h"
#include "sdkconfig.h"
#include "yy_portal.h"
#include "yy_wifi.h"

/* How often the station's decisions are made (src/wifi.c, host-tested). */
#define NET_STEP_MS 250

static const char *TAG = "yy_net";
static atomic_bool g_up;
static atomic_uint g_drops;
static atomic_bool g_sta_started;
/* How the latest attempt ended, since the task last looked (yy_wifi_fail); a counting one is never overwritten. */
static atomic_int g_ended;
static atomic_uint g_failing_ms;
static yy_wififb g_fb;

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
  (void)arg;
  if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
    /* The first attempt is the task's to make, like every other. */
    atomic_store(&g_sta_started, true);
  } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
    const wifi_event_sta_disconnected_t *ev = (const wifi_event_sta_disconnected_t *)data;
    yy_wifi_fail cls = ev != NULL ? yy_wifi_fail_class(ev->reason) : YY_WIFI_FAIL_OTHER;
    int none = YY_WIFI_FAIL_NONE;
    if (atomic_exchange(&g_up, false)) {
      atomic_fetch_add(&g_drops, 1u);
      ESP_LOGW(TAG, "Wi-Fi lost");
    }
    /* A reason code only: never the network's name. */
    if (cls == YY_WIFI_FAIL_COUNTS) {
      atomic_store(&g_ended, YY_WIFI_FAIL_COUNTS);
    } else {
      (void)atomic_compare_exchange_strong(&g_ended, &none, YY_WIFI_FAIL_OTHER);
    }
  } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
    atomic_store(&g_up, true);
    ESP_LOGI(TAG, "Wi-Fi up");
  }
}

/*
 * F-8b. Station attempts, and the setup hotspot when the stored network keeps refusing the kit, as src/wifi.c
 * decides: only "not found" and "authentication failed" count, for CONFIG_YY_AUTO_PORTAL_S from the attempt that
 * first got one; never while the line is in use; never after the hotspot has shut for good in this power-up; the
 * station keeps trying in the background (every 15 s) but not while a page request is being served or a joined
 * phone has used the page in the last 2 minutes; and the network coming back closes the hotspot. Attempts without the hotspot are 5 s
 * apart, as the old retry timer had them, so a wrong password does not spin the radio.
 *
 * Channel: the station and the hotspot share one radio and so one channel. While the station is not joined the
 * hotspot stays on channel 1; each station attempt scans every channel, taking the radio off channel 1 for a moment,
 * which is why attempts pause while a phone is joined or a page is in flight. If the stored network is found on
 * another channel the station joins it there, the hotspot would have to follow, and this task closes the hotspot at
 * that moment (nobody can be joined to it then, since attempts were paused while anyone was).
 */
static void net_task(void *arg) {
  (void)arg;
  for (;;) {
    yy_wififb_input in;
    yy_wififb_out out;
    portal_status ps;
    vTaskDelay(pdMS_TO_TICKS(NET_STEP_MS));
    portal_get_status(&ps);
    memset(&in, 0, sizeof in);
    in.now_ms = (uint32_t)(esp_timer_get_time() / 1000);
    in.sta_up = atomic_load(&g_up);
    in.ended = (yy_wifi_fail)atomic_exchange(&g_ended, YY_WIFI_FAIL_NONE);
    in.line_busy = link_line_busy();
    in.hotspot_open = ps.open && ps.fallback;
    in.hotspot_spent = ps.spent;
    in.ap_busy = ps.ap_busy;
    in.ap_quiet_ms = ps.ap_quiet_ms;
    out = yy_wififb_step(&g_fb, &in);
    atomic_store(&g_failing_ms, yy_wififb_failing_ms(&g_fb, in.now_ms));
    if (out.open_hotspot) {
      ESP_LOGW(TAG, "the stored Wi-Fi has refused this kit for %d s: opening the setup hotspot (Wi-Fi only; the Worker "
                    "link is kept)", CONFIG_YY_AUTO_PORTAL_S);
      /* Any attempt in progress would take the radio off the hotspot's channel. */
      (void)esp_wifi_disconnect();
      if (!portal_open_fallback()) {
        /* Tried again in YY_WIFI_OPEN_RETRY_MS if the stored Wi-Fi is still refusing the kit then (src/wifi.c). */
        ESP_LOGE(TAG, "the setup hotspot did not open: trying again in %u s", (unsigned)(YY_WIFI_OPEN_RETRY_MS / 1000u));
        yy_wififb_open_failed(&g_fb, in.now_ms);
      }
    }
    if (out.refill_allowance && portal_refill()) {
      ESP_LOGI(TAG, "the stored Wi-Fi has been up for a day: the setup hotspot's allowance is fresh again");
    }
    if (out.close_hotspot) {
      ESP_LOGW(TAG, "the stored Wi-Fi is back: closing the setup hotspot");
      portal_close_fallback();
    }
    if (out.sta_try) {
      if (!atomic_load(&g_sta_started) || esp_wifi_connect() != ESP_OK) yy_wififb_attempt_refused(&g_fb);
    }
  }
}

void net_start(const char *ssid, const char *pass) {
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
  wifi_config_t cfg;
  yy_wififb_config fb;
  yy_portal_wipe(&cfg, sizeof cfg);
  /* These fields are fixed-size and need no terminator when full: a 32-byte name or a 64-character key fits exactly. */
  memcpy(cfg.sta.ssid, ssid, strnlen(ssid, sizeof cfg.sta.ssid));
  memcpy(cfg.sta.password, pass, strnlen(pass, sizeof cfg.sta.password));
  /* With a password set, never join an open or WEP network that happens to share the name. */
  if (pass[0] != '\0') cfg.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
  /* The driver's own connect line names the network. This file reports the link coming up and going down. */
  esp_log_level_set("wifi", ESP_LOG_WARN);
  yy_wififb_default_config(&fb);
  fb.fallback_ms = (uint32_t)CONFIG_YY_AUTO_PORTAL_S * 1000u;
  yy_wififb_init(&g_fb, &fb, true);
  /* With the settings partition unreadable, Wi-Fi must not try to use it, or it would not start at all. */
  if (store_unreadable()) init.nvs_enable = 0;
  esp_netif_create_default_wifi_sta();
  ESP_ERROR_CHECK(esp_wifi_init(&init));
  ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
  ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));
  ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
  ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
  ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &cfg));
  yy_portal_wipe(&cfg, sizeof cfg);
  /* Modem sleep adds tens of milliseconds to incoming audio. The kit is on USB power. */
  ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
  ESP_ERROR_CHECK(esp_wifi_start());
  /* Scans and the hotspot's start run on this task, never on the timer task or the event loop. */
  if (xTaskCreate(net_task, "yy_net", 6144, NULL, 4, NULL) != pdPASS) {
    ESP_LOGE(TAG, "net task did not start");
  }
}

bool net_up(void) { return atomic_load(&g_up); }

bool net_rssi(int *dbm) {
  wifi_ap_record_t ap;
  if (!atomic_load(&g_up) || esp_wifi_sta_get_ap_info(&ap) != ESP_OK) return false;
  *dbm = ap.rssi;
  return true;
}

unsigned net_drops(void) { return atomic_load(&g_drops); }

uint32_t net_failing_ms(void) { return atomic_load(&g_failing_ms); }
