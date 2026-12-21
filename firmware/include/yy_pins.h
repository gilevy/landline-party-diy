#ifndef YY_PINS_H
#define YY_PINS_H

/*
 * The last word on the three SLIC control pins. Whatever asks for a pin change (the line task, the ring guard),
 * the levels pass through here on the way to the hardware, timed on the clock at the moment of the write. The
 * line logic in line.c orders the pins correctly by its own step times, but a step time is when a pass began, not
 * when its outputs reached the pins; this is where the pin map's rules are made true of the pins themselves.
 *
 * Host-testable C. The platform holds one yy_pins under its pin lock, calls one of the functions below with the
 * current time, and then writes `on`, `fr` and `rm` to the hardware before releasing the lock.
 *
 * Guarantees, for any sequence of calls with a clock that does not run backwards:
 *   - RM goes low only when F/R has been high for at least YY_PINS_HOLD_US without a break. A request to drop RM
 *     earlier raises F/R, keeps RM high and the SLIC powered, and is carried out by a later call.
 *   - RM goes high only with the SLIC powered, and powered for at least YY_PINS_WAKE_US.
 *   - RM goes high only when it has been low for at least YY_PINS_MIN_REST_US (4.1 s, Hardware's limit), counted
 *     on this clock from its last fall, or from yy_pins_init: a restart cannot shorten the rest.
 *   - With RM low, F/R is high, between one write and the next as well (see yy_pins_order).
 *   - The SLIC is never powered down with RM high.
 */

#include <stdbool.h>
#include <stdint.h>

#define YY_PINS_HOLD_US 12000
#define YY_PINS_WAKE_US 100000
#define YY_PINS_MIN_REST_US 4100000

typedef struct yy_pins {
  /* Levels to write. `on` true releases power-down. */
  bool on;
  bool rm;
  bool fr;
  /* When F/R last went from low to high, and when the SLIC was last powered up. */
  int64_t fr_high_us;
  int64_t on_us;
  /* When RM last went high, and the total time it had been high before that. */
  int64_t rm_rise_us;
  int64_t rm_high_total_us;
  /* When RM last went low (yy_pins_init counts as one). */
  int64_t rm_fall_us;
} yy_pins;

/* At rest: SLIC powered down, RM low, F/R high, as the platform has just put the pins. */
void yy_pins_init(yy_pins *pins, int64_t now_us);

/* The line logic's outputs. Applied as far as the rules above allow. */
void yy_pins_request(yy_pins *pins, int64_t now_us, bool slic_on, bool rm, bool fr);

/*
 * Leave ring mode: F/R high now, RM low once the hold has passed, then the SLIC powered down. With RM already low
 * nothing changes. Returns true once RM is low; call again until it does.
 */
bool yy_pins_stop(yy_pins *pins, int64_t now_us);

/* Total time RM has been high since yy_pins_init, up to `now_us`. */
int64_t yy_pins_rm_high_us(const yy_pins *pins, int64_t now_us);

/*
 * The order in which to write the levels to the hardware, so that the rules hold between one write and the next
 * as well: power on first, RM before F/R when in ring mode, F/R before RM otherwise, power off last.
 */
typedef enum yy_pin { YY_PIN_PD_ON = 0, YY_PIN_RM, YY_PIN_FR } yy_pin;
typedef struct yy_pin_write {
  yy_pin pin;
  bool level;
} yy_pin_write;
void yy_pins_order(const yy_pins *pins, yy_pin_write out[3]);

/* SHK means something only while the SLIC is powered and has been for `ignore_us`. */
bool yy_pins_shk_valid(const yy_pins *pins, int64_t now_us, int64_t ignore_us);

#endif
