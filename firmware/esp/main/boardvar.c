#include "boardvar.h"

#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "sdkconfig.h"
#include "yy_thermal.h"

/* Its own namespace, apart from the settings in store.c ("yy"), so `forget` and the setup page cannot touch it. */
#define NS "yy_board"
#define KEY "variant"
#define CODEC_ADDR 0x10u
/* One address-only transaction is 90 us at 100 kHz. */
#define PROBE_TIMEOUT_MS 10

static const char *TAG = "yy_board";
static i2c_master_bus_handle_t g_bus;
/* An unknown board until decided: GPIO4 low, nothing polled. */
static yy_variant_result g_result = {.variant = YY_VARIANT_UNKNOWN, .leds = YY_LEDS_DARK, .warn = true};

/*
 * A latch asked for at boot and not stored yet: boardvar_latch_on_reading (the temperature task) stores it on a
 * plausible reading, and tries again on the next one if the write fails. The flag and every
 * write of the board's type are under one lock, so a `board ...` typed on the console while a retry is due always
 * wins: it clears the flag and writes under the lock, and a retry that comes after finds nothing pending.
 */
static bool g_latch_pending;
static SemaphoreHandle_t g_nvs_lock;
static StaticSemaphore_t g_nvs_lock_mem;

void boardvar_early_init(void) {
  if (g_nvs_lock == NULL) g_nvs_lock = xSemaphoreCreateMutexStatic(&g_nvs_lock_mem);
}

/* Made by boardvar_early_init, from app_main, before any task that uses it is started. */
static void nvs_lock(void) { (void)xSemaphoreTake(g_nvs_lock, portMAX_DELAY); }

static void nvs_unlock(void) { (void)xSemaphoreGive(g_nvs_lock); }

uint8_t boardvar_stored_override(void) {
  nvs_handle_t h;
  uint8_t value = YY_VARIANT_OVERRIDE_AUTO;
  esp_err_t err = nvs_open(NS, NVS_READONLY, &h);
  /* Only "not found" means nothing was ever stored. Any other failure: the board's identity is not known. */
  if (err == ESP_ERR_NVS_NOT_FOUND) return YY_VARIANT_OVERRIDE_AUTO;
  if (err != ESP_OK) return YY_VARIANT_OVERRIDE_ACK_ONLY;
  err = nvs_get_u8(h, KEY, &value);
  nvs_close(h);
  if (err == ESP_ERR_NVS_NOT_FOUND) return YY_VARIANT_OVERRIDE_AUTO;
  if (err != ESP_OK) return YY_VARIANT_OVERRIDE_ACK_ONLY;
  return value;
}

static bool write_value(uint8_t value) {
  nvs_handle_t h;
  esp_err_t err;
  if (nvs_open(NS, NVS_READWRITE, &h) != ESP_OK) return false;
  err = nvs_set_u8(h, KEY, value);
  if (err == ESP_OK) err = nvs_commit(h);
  nvs_close(h);
  return err == ESP_OK;
}

void boardvar_identity_lost(void) {
  bool ok;
  /* After store.c erased NVS: whatever this board had stored is gone, so it must not be taken for an rc15 by silence. */
  nvs_lock();
  ok = write_value(YY_VARIANT_OVERRIDE_ACK_ONLY);
  nvs_unlock();
  if (!ok) ESP_LOGE(TAG, "could not mark this board's type as lost after the NVS erase");
}

bool boardvar_latch_on_reading(bool read_ok, uint8_t msb, uint8_t lsb) {
  bool done = false;
  nvs_lock();
  if (yy_variant_latch_now(g_latch_pending, read_ok, msb, lsb) && write_value(YY_VARIANT_OVERRIDE_RC18PLUS)) {
    g_latch_pending = false;
    done = true;
  }
  nvs_unlock();
  if (done) ESP_LOGI(TAG, "first reading: stored that this board is rc18 or later (board auto or board rc15 to undo)");
  return done;
}

bool boardvar_store_override(uint8_t value) {
  nvs_handle_t h;
  esp_err_t err;
  if (value != YY_VARIANT_OVERRIDE_AUTO && value != YY_VARIANT_OVERRIDE_RC15 && value != YY_VARIANT_OVERRIDE_RC18PLUS) {
    return false;
  }
  /* The console's word replaces anything pending, under the lock, so no retry can write after it. */
  nvs_lock();
  g_latch_pending = false;
  err = nvs_open(NS, NVS_READWRITE, &h);
  if (err == ESP_OK) {
    if (value == YY_VARIANT_OVERRIDE_AUTO) {
      err = nvs_erase_key(h, KEY);
      if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    } else {
      err = nvs_set_u8(h, KEY, value);
    }
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
  }
  nvs_unlock();
  return err == ESP_OK;
}

/* Address and a stop, no data byte: the driver's probe writes nothing to the device. */
static bool probe_sensor(void *ctx) {
  (void)ctx;
  return i2c_master_probe(g_bus, YY_TMP102_ADDR, PROBE_TIMEOUT_MS) == ESP_OK;
}

static bool probe_codec(void *ctx) {
  (void)ctx;
  return i2c_master_probe(g_bus, CODEC_ADDR, PROBE_TIMEOUT_MS) == ESP_OK;
}

static void wait_ms(void *ctx, uint32_t ms) {
  (void)ctx;
  vTaskDelay(pdMS_TO_TICKS(ms));
}

i2c_master_bus_handle_t boardvar_bus_start(void) {
  const i2c_master_bus_config_t bus_cfg = {
      .i2c_port = I2C_NUM_0,
      .sda_io_num = CONFIG_YY_PIN_I2C_SDA,
      .scl_io_num = CONFIG_YY_PIN_I2C_SCL,
      .clk_source = I2C_CLK_SRC_DEFAULT,
      .glitch_ignore_cnt = 7,
      /* The board has its own pull-ups on the bus. */
      .flags.enable_internal_pullup = false,
  };
  if (g_bus != NULL) return g_bus;
  if (i2c_new_master_bus(&bus_cfg, &g_bus) != ESP_OK) {
    g_bus = NULL;
    ESP_LOGE(TAG, "the I2C bus did not start");
  }
  return g_bus;
}

void boardvar_detect(void) {
  const yy_variant_io io = {NULL, probe_sensor, probe_codec, wait_ms};
  uint8_t stored = boardvar_stored_override();
  yy_variant_detect(stored, g_bus != NULL, &io, &g_result);
  /* The variant and how it was arrived at, and nothing that identifies this particular board. */
  ESP_LOGI(TAG, "board variant: %s (%s)", yy_variant_name(g_result.variant), yy_variant_source_name(g_result.source));
  if (g_result.latch) {
    /*
     * The first answer. It is stored, so that from then on this board is rc18 or later whatever the probe says, only
     * after the sensor's first plausible reading (temp.c, yy_variant_latch_now): an answer alone stores nothing.
     */
    nvs_lock();
    g_latch_pending = true;
    nvs_unlock();
  }
  if (g_result.warn) {
    /* Loud, and three times, so it is not lost among the start-up lines. */
    const char *why = yy_variant_warning(&g_result);
    ESP_LOGE(TAG, "******** %s", why);
    ESP_LOGE(TAG, "******** %s", why);
    ESP_LOGE(TAG, "******** %s", why);
  }
}

const yy_variant_result *boardvar_get(void) { return &g_result; }
i2c_master_bus_handle_t boardvar_bus(void) { return g_bus; }
