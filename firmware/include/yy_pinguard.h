#ifndef YY_PINGUARD_H
#define YY_PINGUARD_H

/*
 * Which GPIOs the device build may touch at all, checked on every call to the GPIO driver and the ROM's pad and
 * matrix functions (esp/main/pinguard.c wraps them at link time, so IDF's own components are covered too). The
 * pin map's off-limits pins: GPIO35-37 (octal PSRAM), GPIO38 and GPIO40-42 (SPI NAND on rc22d, SD on rc15),
 * GPIO45-46 (straps) and GPIO47-48 (NAND CS#, SD CD). GPIO39 (NAND SCLK) may only have its internal pull-up
 * switched off. test/nand_pins_test.c checks this table. Header-only and always inlined, so the IRAM wrappers
 * never call into flash.
 */

#include <stdbool.h>
#include <stdint.h>

typedef enum yy_pin_op {
  YY_PIN_OP_PULLUP_DIS = 0, /* gpio_pullup_dis: the one thing allowed on GPIO39 */
  YY_PIN_OP_OTHER
} yy_pin_op;

/* GPIO35-38, 40-42, 45-48: never. Matrix constants (56 and up) and "no pin" (-1 as unsigned) are not pads. */
#if defined(__GNUC__)
#define YY_PIN_INLINE static inline __attribute__((always_inline))
#else
#define YY_PIN_INLINE static inline
#endif

YY_PIN_INLINE bool yy_pin_forbidden(uint32_t gpio) {
  return (gpio >= 35u && gpio <= 38u) || (gpio >= 40u && gpio <= 42u) || (gpio >= 45u && gpio <= 48u);
}

YY_PIN_INLINE bool yy_pin_allowed(uint32_t gpio, yy_pin_op op) {
  if (yy_pin_forbidden(gpio)) return false;
  if (gpio == 39u) return op == YY_PIN_OP_PULLUP_DIS;
  return true;
}

/* A gpio_config mask: every pin in it must be allowed for a general configuration (so GPIO39 never is). */
YY_PIN_INLINE bool yy_pin_mask_allowed(uint64_t mask) {
  uint32_t gpio;
  for (gpio = 0u; gpio < 64u; gpio++) {
    if ((mask >> gpio & 1u) != 0u && !yy_pin_allowed(gpio, YY_PIN_OP_OTHER)) return false;
  }
  return true;
}

#endif
