#include "board.h"

#include <stdatomic.h>

#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_rom_sys.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "hal/gpio_ll.h"
#include "sdkconfig.h"
#include "yy_pins.h"

#define GUARD_PERIOD_US 20000
#define GUARD_STALE_MS 150u
#define STOP_HOLD_US 12000u

#define STAGE_LINE 0u     /* the line task drives the pins */
#define STAGE_FORWARD 1u  /* the guard has forced F/R forward and will finish the stop itself */
#define STAGE_HELD 2u     /* the guard has finished; the pins wait for the line task to take them back */
#define STAGE_SHUTDOWN 3u /* a restart is under way; nothing but the safe stop writes the pins, and this never clears */

/*
 * One lock covers "who owns the pins" and every write made on that ownership, so a writer that has checked the
 * stage cannot be overtaken between the check and the write. The line task, the guard and the restart handler all
 * take it. The panic handler does not: the other core is stalled by then and it writes the registers directly.
 */
static portMUX_TYPE g_pin_lock = portMUX_INITIALIZER_UNLOCKED;
static unsigned g_stage = STAGE_LINE;
/*
 * The levels on the three pins and when they last changed. Every change the line task or the guard makes goes
 * through src/pins.c, which times the stop hold and the wake time on the clock at the moment of the write.
 */
static yy_pins g_pins;

/*
 * Call with the lock held. The three writes are not simultaneous, so their order is chosen (src/pins.c) to keep
 * the rules true between one write and the next: RM rises before F/R reverses, F/R is forward before RM falls.
 */
static void write_pins(void) {
  yy_pin_write order[3];
  unsigned i;
  yy_pins_order(&g_pins, order);
  for (i = 0u; i < 3u; i++) {
    if (order[i].pin == YY_PIN_PD_ON) gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_PD, order[i].level ? 0 : 1);
    else if (order[i].pin == YY_PIN_RM) gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_RM, order[i].level ? 1 : 0);
    else gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_FR, order[i].level ? 1 : 0);
  }
}
static atomic_uint g_kick_ms;
static atomic_uint g_guard_trips;

static void output(gpio_num_t pin, int level) {
  /* Level before direction, so the pin never drives the wrong way for an instant. No pulls on outputs. */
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

/*
 * Leaves ring mode and powers the SLIC down, in the order the pin map requires. Register writes and a busy wait
 * only, so it is usable from the panic handler and the shutdown handler. Harmless when the line is already at rest.
 */
static void IRAM_ATTR safe_stop(void) {
  gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_FR, 1);
  esp_rom_delay_us(STOP_HOLD_US);
  gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_RM, 0);
  gpio_ll_set_level(&GPIO, CONFIG_YY_PIN_PD, 1);
}

/*
 * A commanded restart. The line task is still running, on either core. Taking the lock waits out any write it
 * had started, and the stage then refuses every later one, for good. Only then does the stop begin.
 */
static void on_shutdown(void) {
  portENTER_CRITICAL(&g_pin_lock);
  g_stage = STAGE_SHUTDOWN;
  portEXIT_CRITICAL(&g_pin_lock);
  safe_stop();
}

/*
 * esp_panic_handler is wrapped at link time (see CMakeLists.txt). A crash reboots with a software reset, which
 * leaves GPIO as it was, so ring mode is ended here before anything is printed.
 */
void __real_esp_panic_handler(void *info);
void IRAM_ATTR __wrap_esp_panic_handler(void *info) {
  safe_stop();
  __real_esp_panic_handler(info);
}

void board_init(void) {
  gpio_config_t shk = {
      .pin_bit_mask = 1ULL << CONFIG_YY_PIN_SHK,
      .mode = GPIO_MODE_INPUT,
      .pull_up_en = GPIO_PULLUP_DISABLE,
      /* The board's own 1 M pulldown holds this on-hook. The pin map says not to load SHK, so no internal pull. */
      .pull_down_en = GPIO_PULLDOWN_DISABLE,
      .intr_type = GPIO_INTR_DISABLE,
  };
  /*
   * A software reset or a crash reboot does not reset GPIO, so ring mode may still be on from before. F/R goes
   * forward first, RM low more than 10 ms later, and then the SLIC is held in power-down. On a cold boot this is
   * simply "F/R high, RM low, SLIC off".
   *
   * GPIO21 drives Q1, inverted: low = SLIC runs, high or floating = SLIC off. Never give it an internal pulldown:
   * that would power the SLIC with no firmware in control.
   */
  /*
   * GPIO39 first of all: on rc22d it is the SPI NAND's SCLK, with a 4.7k pull-down on the board that the chip's
   * reset-default internal pull-up fights. Only that pull-up is switched off: GPIO39 stays an input and nothing
   * drives it. Harmless on rc15 (the unused SD slot's CLK). This firmware's code never configures, reads or drives
   * another NAND pin (38, 40, 41, 42, 47); HOLD# (GPIO38) is never driven low. The pin guard (pinguard.c) stops the
   * chip if any code does, IDF's included, and test/nand_pins_test.c checks the sources. IDF's light-sleep GPIO
   * workaround, which would write every pad's sleep-state settings at start-up, cannot be built in (pinguard.c).
   */
  gpio_pullup_dis(GPIO_NUM_39);
  output(CONFIG_YY_PIN_FR, 1);
  esp_rom_delay_us(STOP_HOLD_US);
  output(CONFIG_YY_PIN_RM, 0);
  output(CONFIG_YY_PIN_PD, 1);
  gpio_config(&shk);
  /*
   * GPIO4 is a plain LED on rc15 and the data line of the three SK6812 LEDs on rc18 and later. Low is safe on both
   * (LED off; no frame), so it is held low from here until the board variant is known (led_io.c), and for good if
   * it never is. GPIO5 and GPIO12 are left as they come out of reset: they are LEDs on rc15 only, and led_io.c
   * configures them only on a board taken for an rc15.
   */
  output(CONFIG_YY_PIN_LED_WIFI, 0);
  yy_pins_init(&g_pins, esp_timer_get_time());
  esp_register_shutdown_handler(on_shutdown);
}

static uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

/*
 * Runs in the esp_timer task, above every task in this firmware, so it does not depend on the line task. Once it
 * has raised F/R it finishes the stop itself, even if the line task comes back meanwhile, and the wait before RM
 * drops is measured on the clock: overdue timer callbacks run back to back, so a callback count is not a time.
 */
static void guard_tick(void *arg) {
  uint32_t kick;
  int64_t now;
  (void)arg;
  portENTER_CRITICAL(&g_pin_lock);
  /* The kick is read first, so one that lands between the two reads cannot make the difference negative. */
  kick = atomic_load(&g_kick_ms);
  now = esp_timer_get_time();
  if (g_stage == STAGE_LINE && (int32_t)((uint32_t)(now / 1000) - kick) > (int32_t)GUARD_STALE_MS) {
    g_stage = STAGE_FORWARD;
    atomic_fetch_add(&g_guard_trips, 1u);
  }
  if (g_stage == STAGE_FORWARD) {
    /*
     * F/R forward at once. If a ring was in progress, RM drops and the SLIC is powered down once F/R has been
     * high for the hold; with no ring in progress nothing else changes, so a stall in mid-call does not cut the
     * call's audio.
     */
    if (yy_pins_stop(&g_pins, now)) g_stage = STAGE_HELD;
    write_pins();
  }
  portEXIT_CRITICAL(&g_pin_lock);
}

void board_guard_start(void) {
  static esp_timer_handle_t timer;
  const esp_timer_create_args_t args = {
      .callback = guard_tick, .name = "yy_ring_guard", .skip_unhandled_events = true};
  atomic_store(&g_kick_ms, now_ms());
  ESP_ERROR_CHECK(esp_timer_create(&args, &timer));
  ESP_ERROR_CHECK(esp_timer_start_periodic(timer, GUARD_PERIOD_US));
}

void board_guard_kick(void) { atomic_store(&g_kick_ms, now_ms()); }
uint32_t board_guard_trips(void) { return atomic_load(&g_guard_trips); }

board_line_claim board_line_claim_pins(void) {
  board_line_claim claim = BOARD_LINE_NOT_OURS;
  portENTER_CRITICAL(&g_pin_lock);
  if (g_stage == STAGE_LINE) {
    claim = BOARD_LINE_OURS;
  } else if (g_stage == STAGE_HELD) {
    g_stage = STAGE_LINE;
    claim = BOARD_LINE_REGAINED;
  }
  portEXIT_CRITICAL(&g_pin_lock);
  return claim;
}

/*
 * The line task's three outputs, applied together under the lock. While the guard or a restart holds the pins
 * they are all ignored. src/pins.c has the last word: RM does not fall until F/R has been high for the hold as
 * the pins saw it, however the line task's own timing went.
 */
void board_apply_line(bool slic_on, bool rm, bool fr) {
  portENTER_CRITICAL(&g_pin_lock);
  if (g_stage == STAGE_LINE) {
    yy_pins_request(&g_pins, esp_timer_get_time(), slic_on, rm, fr);
    write_pins();
  }
  portEXIT_CRITICAL(&g_pin_lock);
}

void board_ring_pin(bool *rm_now, int64_t *rm_high_us) {
  portENTER_CRITICAL(&g_pin_lock);
  *rm_now = g_pins.rm;
  *rm_high_us = yy_pins_rm_high_us(&g_pins, esp_timer_get_time());
  portEXIT_CRITICAL(&g_pin_lock);
}

/* Low unless the SLIC is powered and has been for 100 ms, counted from when the power pin really changed. */
bool board_shk_high(bool *valid) {
  bool ok;
  portENTER_CRITICAL(&g_pin_lock);
  ok = yy_pins_shk_valid(&g_pins, esp_timer_get_time(), YY_PINS_WAKE_US);
  portEXIT_CRITICAL(&g_pin_lock);
  if (valid != NULL) *valid = ok;
  return ok && gpio_get_level(CONFIG_YY_PIN_SHK) != 0;
}

/*
 * The brownout handler resets the chip through this ROM call without running the panic or shutdown handlers. A
 * software reset leaves GPIO as it was, and a ring on a weak supply is the likeliest cause of a brownout, so ring
 * mode is ended here too. A commanded restart and a crash do not come this way on this chip; they have their own
 * stops above. Two rarely taken IDF error paths (memory protection, NVS key setup) also reset through this call
 * and get the same stop. Harmless when the stop has already been done.
 */
void __real_esp_rom_software_reset_system(void);
void IRAM_ATTR __wrap_esp_rom_software_reset_system(void) {
  safe_stop();
  __real_esp_rom_software_reset_system();
}
