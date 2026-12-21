#include "power.h"

#include <stdatomic.h>

#include "esp_timer.h"

#include "driver/gpio.h"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_log.h"
#include "sdkconfig.h"

/* ADC1 channels on the ESP32-S3: GPIO1 = channel 0, GPIO2 = channel 1, GPIO3 = channel 2. */
#define CH_CC1 ADC_CHANNEL_0
#define CH_CC2 ADC_CHANNEL_1
#define CH_RAIL ADC_CHANNEL_2

/* USB Type-C source advertisement at the CC pin (vRd), in millivolts. */
#define CC_DEFAULT_MIN_MV 200
#define CC_1A5_MIN_MV 660
#define CC_3A_MIN_MV 1230
/* +5V = pin voltage / 0.4048 (100k over 68k). */
#define RAIL_FROM_PIN(mv) ((mv) * 10000 / 4048)

static const char *TAG = "yy_power";
static adc_oneshot_unit_handle_t g_adc;
static adc_cali_handle_t g_cali;
static bool g_ok;
static atomic_int g_cc_mv;
static atomic_int g_rail_mv;
static atomic_int g_source;
static int g_rail_avg;
static int g_rail_raw;
static bool g_read_ok;
/* The latest single +5V reading, for the LEDs: its value, whether it succeeded, and when (esp_timer us). */
static atomic_int g_raw_mv;
static atomic_bool g_raw_ok;
static _Atomic int64_t g_raw_us;

void power_init(void) {
  adc_oneshot_unit_init_cfg_t unit = {.unit_id = ADC_UNIT_1};
  adc_oneshot_chan_cfg_t chan = {.atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT};
  adc_cali_curve_fitting_config_t cali = {
      .unit_id = ADC_UNIT_1, .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_DEFAULT};
  /* The pin map requires the pulls on these three pins to be switched off explicitly, not left to reset defaults. */
  gpio_set_pull_mode(GPIO_NUM_1, GPIO_FLOATING);
  gpio_set_pull_mode(GPIO_NUM_2, GPIO_FLOATING);
  gpio_set_pull_mode(GPIO_NUM_3, GPIO_FLOATING);
  g_ok = adc_oneshot_new_unit(&unit, &g_adc) == ESP_OK && adc_oneshot_config_channel(g_adc, CH_CC1, &chan) == ESP_OK &&
         adc_oneshot_config_channel(g_adc, CH_CC2, &chan) == ESP_OK &&
         adc_oneshot_config_channel(g_adc, CH_RAIL, &chan) == ESP_OK &&
         adc_cali_create_scheme_curve_fitting(&cali, &g_cali) == ESP_OK;
  /* Without a reading the supply cannot be vouched for, so ringing stays off. */
  if (!g_ok) ESP_LOGE(TAG, "supply sensing did not start: ringing is disabled");
}

void power_sample(void) {
  int cc1 = 0;
  int cc2 = 0;
  int pin = 0;
  int cc;
  int rail;
  power_source source;
  if (!g_ok) return;
  if (adc_oneshot_get_calibrated_result(g_adc, g_cali, CH_CC1, &cc1) != ESP_OK ||
      adc_oneshot_get_calibrated_result(g_adc, g_cali, CH_CC2, &cc2) != ESP_OK ||
      adc_oneshot_get_calibrated_result(g_adc, g_cali, CH_RAIL, &pin) != ESP_OK) {
    /* A failed read cannot vouch for the rail: no ring starts and a ring in progress ends. */
    g_read_ok = false;
    atomic_store(&g_raw_ok, false);
    return;
  }
  /* Only one CC pin is connected through the cable; the other reads near zero. */
  cc = cc1 > cc2 ? cc1 : cc2;
  rail = RAIL_FROM_PIN(pin);
  g_read_ok = true;
  g_rail_raw = rail;
  atomic_store(&g_raw_mv, rail);
  atomic_store(&g_raw_us, esp_timer_get_time());
  atomic_store(&g_raw_ok, true);
  /* Average of about four samples. */
  g_rail_avg = g_rail_avg == 0 ? rail : (g_rail_avg * 3 + rail) / 4;
  source = cc >= CC_3A_MIN_MV    ? POWER_SOURCE_3A
           : cc >= CC_1A5_MIN_MV ? POWER_SOURCE_1A5
           : cc >= CC_DEFAULT_MIN_MV ? POWER_SOURCE_DEFAULT
                                     : POWER_SOURCE_UNKNOWN;
  atomic_store(&g_cc_mv, cc);
  atomic_store(&g_rail_mv, g_rail_avg);
  atomic_store(&g_source, (int)source);
}

void power_reading(yy_supply_reading *out) {
  out->ok = g_ok && g_read_ok;
  out->strong_source = atomic_load(&g_source) >= (int)POWER_SOURCE_1A5;
  out->raw_mv = g_rail_raw > 0 ? (uint32_t)g_rail_raw : 0u;
  out->avg_mv = g_rail_avg > 0 ? (uint32_t)g_rail_avg : 0u;
  /* The caller knows whether it sampled in this pass, and what the RM pin was doing around the sample. */
  out->loaded = false;
}

void power_get(power_status *out) {
  out->adc_ok = g_ok;
  out->source = (power_source)atomic_load(&g_source);
  out->cc_mv = atomic_load(&g_cc_mv);
  out->rail_mv = atomic_load(&g_rail_mv);
  out->raw_ok = g_ok && atomic_load(&g_raw_ok);
  out->raw_mv = atomic_load(&g_raw_mv);
  out->raw_age_us = esp_timer_get_time() - atomic_load(&g_raw_us);
}
