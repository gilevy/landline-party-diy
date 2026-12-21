/*
 * Link-time guard on the pins the pin map keeps off limits (include/yy_pinguard.h): every call, from this firmware
 * or from IDF's own components, to the GPIO driver's pad functions, the RTC IO driver and the ROM's pad and matrix
 * functions comes here first (-Wl,--wrap, list in CMakeLists.txt). A call that would touch GPIO35-38, 40-42 or
 * 45-48, or anything but the pull-up switch-off on GPIO39, stops the chip (the panic handler ends ring mode first,
 * board.c) instead of reaching the pad. The text scan in test/nand_pins_test.c is the second check.
 *
 * The pads' sleep-state settings (gpio_sleep_*) are held to the same rule. IDF's light-sleep GPIO workaround
 * (CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND) would write them for every pad at start-up, the NAND pins included, so an
 * image cannot be built with it on (below): this firmware never light-sleeps.
 *
 * Not covered: direct register writes and the HAL's inline gpio_ll_/gpio_hal_ functions (board.c uses gpio_ll_ for
 * the SLIC pins only). The text scan looks for those.
 *
 * In IRAM: some of these are called from IRAM code (gpio_set_level may be). The checks are always inlined.
 */
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>

#include "driver/gpio.h"
#include "driver/rtc_io.h"
#include "esp_attr.h"
#include "esp_private/gpio.h"
#include "esp_rom_gpio.h"
#include "esp_rom_sys.h"
#include "sdkconfig.h"
#include "yy_pinguard.h"

#if CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND
#error "CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND writes every pad's sleep settings, the NAND pins included. In firmware/esp/sdkconfig replace the line CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND=y with: # CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND is not set"
#endif

/* `gpio` ALL_PADS: a call that acts on every pad at once. */
#define ALL_PADS 0xffffffffu

static void IRAM_ATTR trip(const char *what, uint32_t gpio) {
  if (gpio == ALL_PADS) {
    esp_rom_printf("\n******** PIN GUARD: %s acts on every pad, the NAND pins included: not allowed (pin map). Stopping.\n",
                   what);
  } else {
    esp_rom_printf("\n******** PIN GUARD: %s on GPIO%u is not allowed on this board (pin map). Stopping.\n", what,
                   (unsigned)gpio);
  }
  abort();
}

#define CHECK_PIN(name, gpio, op)                                                 \
  do {                                                                            \
    if (!yy_pin_allowed((uint32_t)(gpio), (op))) trip((name), (uint32_t)(gpio)); \
  } while (0)

/* A wrapper for `ret name(gpio_num_t gpio, ...)`: the pin is the first argument. */
#define WRAP1(ret, name, op, params, args, first)  \
  ret __real_##name params;                        \
  ret IRAM_ATTR __wrap_##name params {             \
    CHECK_PIN(#name, first, op);                   \
    return __real_##name args;                     \
  }
#define WRAPV(name, params, args, first)       \
  void __real_##name params;                   \
  void IRAM_ATTR __wrap_##name params {        \
    CHECK_PIN(#name, first, YY_PIN_OP_OTHER);  \
    __real_##name args;                        \
  }
#define O YY_PIN_OP_OTHER

esp_err_t __real_gpio_config(const gpio_config_t *cfg);
esp_err_t IRAM_ATTR __wrap_gpio_config(const gpio_config_t *cfg) {
  if (cfg != NULL && !yy_pin_mask_allowed(cfg->pin_bit_mask)) {
    uint32_t gpio;
    for (gpio = 0u; gpio < 64u; gpio++) {
      if ((cfg->pin_bit_mask >> gpio & 1u) != 0u && !yy_pin_allowed(gpio, YY_PIN_OP_OTHER)) trip("gpio_config", gpio);
    }
  }
  return __real_gpio_config(cfg);
}

/* The GPIO driver. */
WRAP1(esp_err_t, gpio_set_level, O, (gpio_num_t g, uint32_t l), (g, l), g)
WRAP1(int, gpio_get_level, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_set_direction, O, (gpio_num_t g, gpio_mode_t m), (g, m), g)
WRAP1(esp_err_t, gpio_reset_pin, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_pullup_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_pullup_dis, YY_PIN_OP_PULLUP_DIS, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_pulldown_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_pulldown_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_set_pull_mode, O, (gpio_num_t g, gpio_pull_mode_t p), (g, p), g)
WRAP1(esp_err_t, gpio_set_intr_type, O, (gpio_num_t g, gpio_int_type_t t), (g, t), g)
WRAP1(esp_err_t, gpio_func_sel, O, (gpio_num_t g, uint32_t f), (g, f), g)
WRAP1(esp_err_t, gpio_od_enable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_od_disable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_input_enable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_output_enable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_output_disable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_hold_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_hold_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_set_drive_capability, O, (gpio_num_t g, gpio_drive_cap_t s), (g, s), g)
WRAP1(esp_err_t, gpio_get_drive_capability, O, (gpio_num_t g, gpio_drive_cap_t *s), (g, s), g)
WRAPV(gpio_iomux_in, (uint32_t g, uint32_t sig), (g, sig), g)
WRAPV(gpio_iomux_out, (uint8_t g, int f, bool inv), (g, f, inv), g)
WRAP1(esp_err_t, gpio_sleep_sel_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_sleep_sel_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_sleep_set_direction, O, (gpio_num_t g, gpio_mode_t m), (g, m), g)
WRAP1(esp_err_t, gpio_sleep_set_pull_mode, O, (gpio_num_t g, gpio_pull_mode_t p), (g, p), g)
WRAP1(esp_err_t, gpio_sleep_pupd_config_apply, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_sleep_pupd_config_unapply, O, (gpio_num_t g), (g), g)

WRAP1(esp_err_t, gpio_intr_enable, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, gpio_isr_handler_add, O, (gpio_num_t g, gpio_isr_t fn, void *arg), (g, fn, arg), g)
WRAP1(esp_err_t, gpio_wakeup_enable, O, (gpio_num_t g, gpio_int_type_t t), (g, t), g)

esp_err_t __real_gpio_dump_io_configuration(FILE *out, uint64_t mask);
esp_err_t __wrap_gpio_dump_io_configuration(FILE *out, uint64_t mask) {
  /* It reads every pad in the mask. */
  if (!yy_pin_mask_allowed(mask)) {
    uint32_t gpio;
    for (gpio = 0u; gpio < 64u; gpio++) {
      if ((mask >> gpio & 1u) != 0u && !yy_pin_allowed(gpio, YY_PIN_OP_OTHER)) trip("gpio_dump_io_configuration", gpio);
    }
  }
  return __real_gpio_dump_io_configuration(out, mask);
}

/* Holds or releases every pad at once, the NAND pins included: never allowed. */
#define WRAP_ALL(ret, name)               \
  ret __real_##name(void);                \
  ret IRAM_ATTR __wrap_##name(void) {     \
    trip(#name, ALL_PADS);       \
    return __real_##name();               \
  }
#define WRAP_ALL_VOID(name)               \
  void __real_##name(void);               \
  void IRAM_ATTR __wrap_##name(void) {    \
    trip(#name, ALL_PADS);       \
    __real_##name();                      \
  }
WRAP_ALL(esp_err_t, gpio_force_hold_all)
WRAP_ALL(esp_err_t, gpio_force_unhold_all)
WRAP_ALL_VOID(gpio_deep_sleep_hold_en)
WRAP_ALL_VOID(gpio_deep_sleep_hold_dis)
WRAP_ALL(esp_err_t, rtc_gpio_force_hold_en_all)
WRAP_ALL(esp_err_t, rtc_gpio_force_hold_dis_all)

/* The RTC IO driver (GPIO0-21 on this chip; it refuses the others, but is held to the rule all the same). */
WRAP1(esp_err_t, rtc_gpio_init, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_deinit, O, (gpio_num_t g), (g), g)
WRAP1(uint32_t, rtc_gpio_get_level, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_set_level, O, (gpio_num_t g, uint32_t l), (g, l), g)
WRAP1(esp_err_t, rtc_gpio_set_direction, O, (gpio_num_t g, rtc_gpio_mode_t m), (g, m), g)
WRAP1(esp_err_t, rtc_gpio_set_direction_in_sleep, O, (gpio_num_t g, rtc_gpio_mode_t m), (g, m), g)
WRAP1(esp_err_t, rtc_gpio_pullup_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_pullup_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_pulldown_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_pulldown_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_hold_en, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_hold_dis, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_isolate, O, (gpio_num_t g), (g), g)
WRAP1(esp_err_t, rtc_gpio_iomux_func_sel, O, (gpio_num_t g, int f), (g, f), g)
WRAP1(esp_err_t, rtc_gpio_set_drive_capability, O, (gpio_num_t g, gpio_drive_cap_t s), (g, s), g)

/* The ROM's pad and matrix functions. */
WRAPV(esp_rom_gpio_pad_select_gpio, (uint32_t g), (g), g)
WRAPV(esp_rom_gpio_pad_pullup_only, (uint32_t g), (g), g)
WRAPV(esp_rom_gpio_pad_unhold, (uint32_t g), (g), g)
WRAPV(esp_rom_gpio_pad_set_drv, (uint32_t g, uint32_t d), (g, d), g)
WRAPV(esp_rom_gpio_connect_in_signal, (uint32_t g, uint32_t sig, bool inv), (g, sig, inv), g)
WRAPV(esp_rom_gpio_connect_out_signal, (uint32_t g, uint32_t sig, bool oinv, bool einv), (g, sig, oinv, einv), g)
