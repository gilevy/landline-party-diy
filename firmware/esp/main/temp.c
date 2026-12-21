#include "temp.h"

#include <stdatomic.h>
#include <string.h>

#include "board.h"
#include "boardvar.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "yy_thermal.h"

static const char *TAG = "yy_temp";
/* The latch write (NVS, boardvar.c) runs on this task's stack; its first real use logs the room left. */
#define TEMP_STACK 4096

static i2c_master_dev_handle_t g_dev;
/* Which kind of board, for the heat policy (src/thermal.c): no sensor until temp_start or temp_start_unknown. */
static atomic_int g_board = YY_HEAT_NO_SENSOR;
static atomic_bool g_polling;
/* The temperature register's 16 bits as last read well, for the log and `status` beside the converted value. */
static atomic_uint g_last_raw;
/* The poll task's own state, copied out under the lock for `status`. */
static portMUX_TYPE g_lock = portMUX_INITIALIZER_UNLOCKED;
static yy_thermal g_thermal;

/* src/thermal.c decides, from the kind of board, whether the poll runs, and the latest readings. */
void temp_policy(yy_heat_policy *out) {
  yy_thermal th;
  portENTER_CRITICAL(&g_lock);
  th = g_thermal;
  portEXIT_CRITICAL(&g_lock);
  yy_heat_policy_get((yy_heat_board)atomic_load(&g_board), atomic_load(&g_polling), &th, out);
}

static yy_heat_policy policy_now(void) {
  yy_heat_policy p;
  temp_policy(&p);
  return p;
}

bool temp_sensor_fault(void) { return policy_now().fault; }
bool temp_too_warm(void) { return policy_now().too_warm; }
bool temp_fallback(void) { return policy_now().keep_idle_off; }
bool temp_no_ring(void) { return policy_now().refuse_rings; }

void temp_get(temp_status *out) {
  yy_thermal th;
  memset(out, 0, sizeof *out);
  out->polling = atomic_load(&g_polling);
  portENTER_CRITICAL(&g_lock);
  th = g_thermal;
  portEXIT_CRITICAL(&g_lock);
  out->have = th.have;
  out->ever = th.ever;
  out->last_mc = th.last_mc;
  out->min_mc = th.min_mc;
  out->max_mc = th.max_mc;
  out->fallback = th.fallback;
  out->no_ring = th.no_ring;
  out->hot = th.hot;
  out->reads_ok = th.reads_ok;
  out->reads_failed = th.reads_failed;
  out->fallback_entries = th.fallback_entries;
  out->fallback_mc = th.cfg.fallback_mc;
  out->no_ring_mc = th.cfg.no_ring_mc;
  out->hot_mc = th.cfg.hot_mc;
  out->hysteresis_mc = th.cfg.hysteresis_mc;
  out->last_raw = (uint16_t)atomic_load(&g_last_raw);
}

/* Tenths of a degree for the log, sign handled apart so that -0.5 does not print as 0.5. */
#define TENTHS_FMT "%s%d.%d"
#define TENTHS_ARGS(mc) ((mc) < 0 ? "-" : ""), (int)(((mc) < 0 ? -(mc) : (mc)) / 1000), (int)(((mc) < 0 ? -(mc) : (mc)) % 1000 / 100)

static void temp_task(void *arg) {
  yy_thermal th;
  yy_thermal_config cfg;
  TickType_t wake = xTaskGetTickCount();
  (void)arg;
  yy_thermal_default_config(&cfg);
  cfg.fallback_mc = CONFIG_YY_THERMAL_FALLBACK_C * 1000;
  cfg.hysteresis_mc = CONFIG_YY_THERMAL_HYST_C * 1000;
  cfg.no_ring_mc = CONFIG_YY_THERMAL_NORING_C * 1000;
  cfg.hot_mc = CONFIG_YY_THERMAL_HOT_C * 1000;
  yy_thermal_init(&th, &cfg);
  if (th.cfg.fallback_mc != cfg.fallback_mc || th.cfg.no_ring_mc != cfg.no_ring_mc || th.cfg.hot_mc != cfg.hot_mc ||
      th.cfg.hysteresis_mc != cfg.hysteresis_mc) {
    ESP_LOGW(TAG, "the build's thermal levels are out of order: using 55 / 60 / 70 C with 5 C hysteresis");
  }
  portENTER_CRITICAL(&g_lock);
  g_thermal = th;
  portEXIT_CRITICAL(&g_lock);
  for (;;) {
    /* Sets the register pointer to the temperature register and reads its two bytes. Nothing is changed in the
       sensor: its configuration is never written. */
    const uint8_t reg = YY_TMP102_REG_TEMP;
    uint8_t raw[2] = {0u, 0u};
    bool ok;
    unsigned ev;
    ok = i2c_master_transmit_receive(g_dev, &reg, 1, raw, sizeof raw, 50) == ESP_OK;
    /* The board stores that it is rc18 or later only after a plausible reading (yy_variant.h). */
    if (boardvar_latch_on_reading(ok, raw[0], raw[1])) {
      /* Once, for the first flash: how close the NVS write came to the end of this task's stack (bytes left). */
      ESP_LOGI(TAG, "stack left after the latch write: %u of %u bytes", (unsigned)uxTaskGetStackHighWaterMark(NULL),
               (unsigned)TEMP_STACK);
    }
    ev = yy_thermal_sample(&th, ok, raw[0], raw[1]);
    if (ok) atomic_store(&g_last_raw, ((unsigned)raw[0] << 8) | raw[1]);
    portENTER_CRITICAL(&g_lock);
    g_thermal = th;
    portEXIT_CRITICAL(&g_lock);

    if ((ev & YY_THERMAL_EV_READING) != 0u && !th.have) {
      ESP_LOGE(TAG, "******** TMP102 at 0x48: NO READING after %u failed reads. SENSOR FAULT: no new rings, and the "
                    "idle line is powered down between looks, until it answers",
               (unsigned)YY_THERMAL_FAIL_LIMIT);
    } else if ((ev & YY_THERMAL_EV_READING) != 0u) {
      ESP_LOGI(TAG, "TMP102 at 0x48: reading " TENTHS_FMT " C (raw 0x%04x)", TENTHS_ARGS(th.last_mc),
               (unsigned)atomic_load(&g_last_raw));
    }
    if ((ev & YY_THERMAL_EV_FALLBACK) != 0u) {
      ESP_LOGW(TAG, "board " TENTHS_FMT " C: idle fall-back %s (the SLIC is %s while the line is idle)",
               TENTHS_ARGS(th.last_mc), th.fallback ? "ON" : "off",
               th.fallback ? "powered down between looks at the hook switch" : "back to the build's idle setting");
    }
    if ((ev & YY_THERMAL_EV_NO_RING) != 0u) {
      ESP_LOGW(TAG, "board " TENTHS_FMT " C: new rings are %s", TENTHS_ARGS(th.last_mc),
               th.no_ring ? "REFUSED until it cools (calls go on)" : "allowed again");
    }
    if ((ev & YY_THERMAL_EV_HOT) != 0u) {
      if (th.hot) {
        ESP_LOGE(TAG, "******** BOARD HOT: " TENTHS_FMT " C at the TMP102. Calls are not cut off. Unplug the kit and let it cool",
                 TENTHS_ARGS(th.last_mc));
      } else {
        ESP_LOGW(TAG, "board " TENTHS_FMT " C: no longer above the hot level", TENTHS_ARGS(th.last_mc));
      }
    }
    if ((ev & YY_THERMAL_EV_LOG) != 0u) {
      /* Once a minute, for the soak: the reading and the range since start. Not a calibrated air temperature. */
      ESP_LOGI(TAG, "board " TENTHS_FMT " C, raw 0x%04x (since start " TENTHS_FMT " to " TENTHS_FMT " C)%s%s%s",
               TENTHS_ARGS(th.last_mc), (unsigned)atomic_load(&g_last_raw), TENTHS_ARGS(th.min_mc), TENTHS_ARGS(th.max_mc),
               th.fallback ? ", idle fall-back on" : "", th.no_ring ? ", no new rings" : "", th.hot ? ", HOT" : "");
    }
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(YY_THERMAL_POLL_MS));
  }
}

void temp_start_unknown(void) {
  /* No sensor to poll: no reading, so the idle line is powered down between looks; rings are allowed. */
  atomic_store(&g_board, YY_HEAT_UNKNOWN);
  ESP_LOGW(TAG, "board unknown: no temperature reading, so the idle line is powered down between calls");
}

void temp_start(i2c_master_bus_handle_t bus) {
  const i2c_device_config_t dev_cfg = {
      .dev_addr_length = I2C_ADDR_BIT_LEN_7,
      .device_address = YY_TMP102_ADDR,
      .scl_speed_hz = 100000,
  };
  /* From here on, no reading is a fault: the line is kept cool until the sensor answers. */
  atomic_store(&g_board, YY_HEAT_SENSOR);
  if (bus == NULL || i2c_master_bus_add_device(bus, &dev_cfg, &g_dev) != ESP_OK ||
      xTaskCreate(temp_task, "yy_temp", TEMP_STACK, NULL, 3, NULL) != pdPASS) {
    ESP_LOGE(TAG, "******** the temperature poll did not start: SENSOR FAULT. No new rings, and the idle line is "
                  "powered down between looks");
    return;
  }
  atomic_store(&g_polling, true);
}
