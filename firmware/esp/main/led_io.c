#include "led_io.h"

#include <stdatomic.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/rmt_tx.h"
#include "esp_attr.h"
#include "esp_system.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "power.h"
#include "sdkconfig.h"
#include "yy_leds.h"
#include "yy_variant.h"

/* 80 MHz / 2: 25 ns ticks, the clock the bit times in include/yy_leds.h are written for. */
#define RMT_HZ 40000000u
#define RMT_TICK_NS 25u
/* Latch time after each frame. The data sheet asks for more than 200 us of low; 300 us leaves room. */
#define LATCH_US 300u
/* How often the task looks for a change. A frame takes about 0.4 ms to send. */
#define LED_PERIOD_MS 50
/* Two RMT memory blocks: a whole frame (73 symbols and the end marker) is loaded before it starts, so its timing
   does not depend on an interrupt arriving in mid-frame. */
#define RMT_SYMBOLS 96u
/* A +5V reading older than this is not used to let a frame out. */
#define RAIL_FRESH_US 250000

_Static_assert(sizeof(rmt_symbol_word_t) == sizeof(uint32_t), "an RMT symbol is one 32-bit word");
_Static_assert(YY_LED_FRAME_WORDS + 1u <= RMT_SYMBOLS, "a frame fits the RMT memory in one piece");

#define BIT_WIFI 0x01u
#define BIT_OFFHOOK 0x02u
#define BIT_BURST 0x04u
#define BIT_LINK 0x08u
#define BIT_FAULT 0x10u
#define BIT_SENSOR 0x20u

#if CONFIG_YY_LED_ORDER_RGB
#define LED_ORDER YY_LED_ORDER_RGB
#define LED_ORDER_NAME "RGB"
#else
#define LED_ORDER YY_LED_ORDER_GRB
#define LED_ORDER_NAME "GRB"
#endif

static const char *TAG = "yy_led";

/* YY_LEDS_DARK until leds_start: nothing but GPIO4 low, which board_init has already done. */
static atomic_int g_mode = YY_LEDS_DARK;
static atomic_uint g_bits;
static atomic_int g_test;
static atomic_uint g_frames;
static atomic_uint g_errors;
static atomic_uint g_skipped;
static bool g_rmt_ok;
static bool g_timing_ok;
static yy_led_timing g_timing;
static rmt_channel_handle_t g_chan;
static rmt_encoder_handle_t g_copy;
/* The frame being sent. The RMT driver reads it until the send is done, so it is not on a stack. */
static uint32_t g_words[YY_LED_FRAME_WORDS];
/*
 * Kept through a software reset (RTC memory, not cleared at boot): set while this run has GPIO5 and GPIO12 as plain
 * LED outputs, which only an rc15 does. A software reset leaves GPIO as it was, so after one the next run can put
 * them low at once instead of leaving LED2 lit until the board is known, or for good on a board it cannot decide.
 */
#define PLAIN_MARK 0x50494e35u
static RTC_NOINIT_ATTR uint32_t s_plain_mark;

static void plain_output(gpio_num_t pin, int level) {
  gpio_config_t cfg = {
      .pin_bit_mask = 1ULL << pin,
      .mode = GPIO_MODE_OUTPUT,
      .pull_up_en = GPIO_PULLUP_DISABLE,
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  gpio_set_level(pin, level);
  gpio_config(&cfg);
  gpio_set_level(pin, level);
}

static void set_bit(unsigned bit, bool on) {
  if (on) atomic_fetch_or(&g_bits, bit);
  else atomic_fetch_and(&g_bits, ~bit);
}

static bool rc15(void) { return atomic_load(&g_mode) == YY_LEDS_RC15; }

/* The plain LED pins are written only on an rc15. */
void leds_wifi(bool up) {
  set_bit(BIT_WIFI, up);
  if (rc15()) gpio_set_level(CONFIG_YY_PIN_LED_WIFI, up ? 1 : 0);
}

void leds_line(bool offhook, bool ring_burst) {
  set_bit(BIT_OFFHOOK, offhook);
  set_bit(BIT_BURST, ring_burst);
  if (rc15()) gpio_set_level(CONFIG_YY_PIN_LED_LINE, offhook || ring_burst ? 1 : 0);
}

void leds_link(bool ready) {
  set_bit(BIT_LINK, ready);
  if (rc15()) gpio_set_level(CONFIG_YY_PIN_LED_LINK, ready ? 1 : 0);
}

void leds_thermal_fault(bool on) { set_bit(BIT_FAULT, on); }
void leds_sensor_fault(bool on) { set_bit(BIT_SENSOR, on); }

bool leds_test(char which) {
  if (atomic_load(&g_mode) != YY_LEDS_SK6812 || !g_rmt_ok) return false;
  atomic_store(&g_test, (int)which);
  return true;
}

/*
 * One frame, start to finish. Returns false if it did not go out. Runs in the LED task only. It waits for the
 * frame (and its latch time) to be over before returning, so two frames are never closer than the latch.
 */
static bool send(const yy_rgb pixels[YY_LED_COUNT]) {
  const rmt_transmit_config_t tx = {.loop_count = 0, .flags = {.eot_level = 0}};
  if (yy_leds_encode(pixels, LED_ORDER, &g_timing, g_words) != YY_LED_FRAME_WORDS) return false;
  if (rmt_transmit(g_chan, g_copy, g_words, sizeof g_words, &tx) != ESP_OK) return false;
  return rmt_tx_wait_all_done(g_chan, 100) == ESP_OK;
}

static yy_led_state state_now(void) {
  unsigned bits = atomic_load(&g_bits);
  yy_led_state state = {
      .wifi_up = (bits & BIT_WIFI) != 0u,
      .offhook = (bits & BIT_OFFHOOK) != 0u,
      .ring_burst = (bits & BIT_BURST) != 0u,
      .link_ready = (bits & BIT_LINK) != 0u,
      .thermal_fault = (bits & BIT_FAULT) != 0u,
      .sensor_fault = (bits & BIT_SENSOR) != 0u,
  };
  return state;
}

static void led_task(void *arg) {
  yy_rgb shown[YY_LED_COUNT] = {{0u, 0u, 0u}, {0u, 0u, 0u}, {0u, 0u, 0u}};
  yy_led_sender sender;
  (void)arg;
  yy_leds_sender_init(&sender);
  for (;;) {
    yy_rgb want[YY_LED_COUNT];
    yy_led_state state = state_now();
    uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000);
    int test = atomic_load(&g_test);
    power_status pw;
    if (test != 0) {
      yy_leds_test_colour((char)test, want);
    } else {
      yy_leds_render(&state, now_ms, want);
    }
    /*
     * On a change, and once a second regardless; only on a fresh, successful single +5V reading under 5.25 V
     * (src/leds.c). The line task takes one every 20 to 35 ms; one older than RAIL_FRESH_US is not fresh.
     */
    power_get(&pw);
    if (yy_leds_should_send(&sender, !yy_leds_same(want, shown), LED_PERIOD_MS,
                            pw.raw_ok && pw.raw_mv > 0 && pw.raw_age_us >= 0 && pw.raw_age_us < RAIL_FRESH_US,
                            pw.raw_mv > 0 ? (uint32_t)pw.raw_mv : 0u)) {
      if (send(want)) {
        memcpy(shown, want, sizeof shown);
        yy_leds_sent(&sender);
        atomic_fetch_add(&g_frames, 1u);
      } else {
        /* Not marked sent: tried again on the next pass. */
        atomic_fetch_add(&g_errors, 1u);
      }
    }
    atomic_store(&g_skipped, sender.skipped);
    vTaskDelay(pdMS_TO_TICKS(LED_PERIOD_MS));
  }
}

/* GPIO4 becomes the RMT channel's output. It idles low, as the pin already is, and the board's 10k holds it too. */
static bool sk6812_start(void) {
  const rmt_tx_channel_config_t chan = {
      .gpio_num = CONFIG_YY_PIN_LED_WIFI,
      .clk_src = RMT_CLK_SRC_DEFAULT,
      .resolution_hz = RMT_HZ,
      .mem_block_symbols = RMT_SYMBOLS,
      .trans_queue_depth = 1,
  };
  const rmt_copy_encoder_config_t copy = {};
  g_timing_ok = yy_leds_timing_from_ns(&g_timing, RMT_TICK_NS, CONFIG_YY_LED_T0H_NS, CONFIG_YY_LED_T0L_NS,
                                       CONFIG_YY_LED_T1H_NS, CONFIG_YY_LED_T1L_NS, LATCH_US);
  if (!g_timing_ok) ESP_LOGW(TAG, "the build's SK6812 bit times were refused: using 300/950/800/450 ns");
  if (rmt_new_tx_channel(&chan, &g_chan) != ESP_OK || rmt_new_copy_encoder(&copy, &g_copy) != ESP_OK ||
      rmt_enable(g_chan) != ESP_OK) {
    return false;
  }
  return xTaskCreate(led_task, "yy_led", 3072, NULL, 2, NULL) == pdPASS;
}

/* The last run drove GPIO5 and GPIO12 as plain LEDs and this start is a reset, so they may still be lit. */
static bool g_was_plain;

void leds_boot(void) {
  esp_reset_reason_t why = esp_reset_reason();
  /* After power-up the pads are reset and RTC memory holds nothing meaningful; only a reset can leave them lit. */
  g_was_plain = why != ESP_RST_POWERON && why != ESP_RST_UNKNOWN && s_plain_mark == PLAIN_MARK;
  s_plain_mark = 0u;
}

void leds_start(yy_led_mode mode) {
  yy_variant_result gate;
  memset(&gate, 0, sizeof gate);
  gate.leds = mode;
  if (yy_variant_uses_sk6812(&gate)) {
    g_rmt_ok = sk6812_start();
    if (!g_rmt_ok) {
      /* Whatever state the channel was left in, the pin goes back to a plain output held low. */
      ESP_LOGE(TAG, "the SK6812 driver did not start: GPIO4 held low, LEDs dark");
      plain_output(CONFIG_YY_PIN_LED_WIFI, 0);
      mode = YY_LEDS_DARK;
    }
  } else {
    /* Plain outputs only where src/variant.c says so: all three on an rc15, none on any other board. */
    const uint64_t plain =
        yy_variant_plain_led_mask(mode, CONFIG_YY_PIN_LED_WIFI, CONFIG_YY_PIN_LED_LINE, CONFIG_YY_PIN_LED_LINK);
    unsigned bits = atomic_load(&g_bits);
    if ((plain >> CONFIG_YY_PIN_LED_WIFI & 1u) != 0u) plain_output(CONFIG_YY_PIN_LED_WIFI, (bits & BIT_WIFI) != 0u);
    if ((plain >> CONFIG_YY_PIN_LED_LINE & 1u) != 0u) {
      plain_output(CONFIG_YY_PIN_LED_LINE, (bits & (BIT_OFFHOOK | BIT_BURST)) != 0u);
    }
    if ((plain >> CONFIG_YY_PIN_LED_LINK & 1u) != 0u) plain_output(CONFIG_YY_PIN_LED_LINK, (bits & BIT_LINK) != 0u);
    if (plain != 0u) s_plain_mark = PLAIN_MARK;
  }
  /*
   * GPIO5 and GPIO12 left lit by a reset: on an rc15 they were just configured above. On a board that is unknown now
   * they are put low. On a board taken for rc18 or later (they are not connected there) they are not touched.
   */
  if (g_was_plain && mode == YY_LEDS_DARK) {
    plain_output(CONFIG_YY_PIN_LED_LINE, 0);
    plain_output(CONFIG_YY_PIN_LED_LINK, 0);
  }
  g_was_plain = false;
  atomic_store(&g_mode, mode);
  ESP_LOGI(TAG, "LEDs: %s", yy_led_mode_name(mode));
}

void leds_get_status(leds_status *out) {
  memset(out, 0, sizeof *out);
  out->mode = (yy_led_mode)atomic_load(&g_mode);
  out->rmt_ok = g_rmt_ok;
  out->frames = atomic_load(&g_frames);
  out->errors = atomic_load(&g_errors);
  out->skipped = atomic_load(&g_skipped);
  out->order = LED_ORDER_NAME;
  out->t0h_ns = (uint32_t)g_timing.t0h * RMT_TICK_NS;
  out->t0l_ns = (uint32_t)g_timing.t0l * RMT_TICK_NS;
  out->t1h_ns = (uint32_t)g_timing.t1h * RMT_TICK_NS;
  out->t1l_ns = (uint32_t)g_timing.t1l * RMT_TICK_NS;
  out->timing_ok = g_timing_ok;
  out->test = (char)atomic_load(&g_test);
}
