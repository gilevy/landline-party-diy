/*
 * Yada Yada DIY kit firmware. One image for the v1.9-rc15 board and for v1.9-rc18 and later (the rc22d event
 * kits); which one it is running on is decided at boot (boardvar.c, src/variant.c).
 *
 * What it does: reads the hook switch, rings the phone when the owner's Worker offers a ring, and carries the contract v0.2 revision 7 control messages over one TLS WebSocket.
 * The SLIC stays powered while the line is idle unless the build says otherwise or, on a board with the TMP102,
 * the board reads too warm. During a bound call it sends the handset's audio up and plays the Worker's audio down. The codec runs at 8 kHz;
 * the contract's 16 kHz uplink and 24 kHz downlink are converted on the way.
 * What it does not do: store or log any audio, run flows, or speak typed text by itself. It is not a provider
 * client, holds no API key, and has no emergency-calling path.
 */
#include "audio.h"
#include "board.h"
#include "boardvar.h"
#include "console.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "led_io.h"
#include "link_task.h"
#include "net.h"
#include "ota.h"
#include "portal.h"
#include "power.h"
#include "store.h"
#include "temp.h"
#include "yy_wifi.h"

static const char *TAG = "yy_kit";

void app_main(void) {
  static store_settings settings;
  const yy_variant_result *variant;
  i2c_master_bus_handle_t bus;
  /* First of all: GPIO39's pull-up off, the SLIC pins to rest, GPIO4 held low. */
  board_init();
  leds_boot();
  power_init();
  /* The board-type lock, before store_init (which may write the type) and before any task. */
  boardvar_early_init();
  /* Which slot is running and whether it is on trial, before anything reads the settings. */
  ota_boot();
  if (!store_init(ota_on_trial(), ota_after_rollback())) {
    /* Restarts while on trial. Off trial it returns: then run without the settings, as any other kit would. */
    ota_give_up();
    (void)store_init(false, ota_after_rollback());
  }
  ESP_ERROR_CHECK(esp_netif_init());
  ESP_ERROR_CHECK(esp_event_loop_create_default());
  store_load(&settings);
  /* A new image on trial whose line or link task cannot start would never prove itself: go back at once. */
  if (!line_task_start() && ota_on_trial()) ota_give_up();
  /* The I2C bus the codec, the board probe and the temperature poll share. */
  bus = boardvar_bus_start();
  /* If the codec or PSRAM is missing the kit still runs, without sound. */
  (void)audio_init(bus);
  /*
   * Which board. After audio_init, so the codec has its clocks when it is probed. The line task does not wait for
   * it: the SLIC pins are the same on every board. GPIO4 stays low until the LEDs are started from the answer.
   */
  boardvar_detect();
  variant = boardvar_get();
  leds_start(variant->leds);
  /*
   * On rc18 and later, even without a bus: then no reading is a fault and the line is kept cool. On an unknown
   * board (it may be an rc22d whose bus is dead) there is no reading either: the idle line is powered down between
   * looks, but rings are allowed. Only a board taken for an rc15 runs without either.
   */
  if (variant->variant == YY_VARIANT_RC18PLUS) temp_start(variant->thermal_poll ? bus : NULL);
  else if (variant->variant == YY_VARIANT_UNKNOWN) temp_start_unknown();
  /* A real power-up clears the hotspot's "closed for good" mark; a restart or a crash does not. */
  portal_boot();
  switch (yy_wifi_boot_choice(store_has_wifi(&settings), portal_spent())) {
    case YY_BOOT_JOIN:
      /* The stored network. If it keeps refusing the kit, F-8b opens the hotspot beside it (net.c). */
      net_start(settings.ssid, settings.pass);
      break;
    case YY_BOOT_HOTSPOT:
      /* A hotspot of the kit's own, for a few minutes, with one page to type the settings on. See portal.h. */
      ESP_LOGW(TAG, "no Wi-Fi set: use the setup hotspot, or the console (wifi, worker, credential, restart)");
      portal_start();
      break;
    case YY_BOOT_HOTSPOT_SPENT:
    default:
      ESP_LOGW(TAG, "no Wi-Fi set, and the setup hotspot shut earlier in this power-up: take the power away and put it "
                    "back, or use the console (wifi, then restart)");
      break;
  }
  if (!link_task_start(&settings) && ota_on_trial()) ota_give_up();
  console_start();
}
