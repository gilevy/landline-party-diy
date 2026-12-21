#pragma once
/*
 * The three status LEDs. What they are depends on the board (src/variant.c decides, see include/yy_variant.h):
 *   - rc15: three plain LEDs on GPIO4, GPIO5 and GPIO12, driven as before;
 *   - rc18 or later (rc22d): three SK6812 chained on GPIO4, sent as one frame by the RMT peripheral on every change
 *     and at least once a second (a cut LED rail comes back dark), only on a fresh +5V reading under 5.25 V, from this
 *     module's own low-priority task. GPIO5 and GPIO12 are never configured;
 *   - unknown board: GPIO4 held low, GPIO5 and GPIO12 never configured.
 * Until leds_start, GPIO4 is held low (board_init) and nothing else is touched.
 *
 * The callers below only store what they want shown, except on an rc15 where they also write the plain LED pins
 * directly as they always did. None of them takes the SLIC pin lock, and the SK6812 task never does either, so an
 * LED update cannot delay the line task or the ring guard.
 *
 * The SK6812 colour order (GRB) and bit timing are build settings, both checked with `ledtest` on the first rc22d
 * (Nov 20, 2026). The colours themselves are a proposal.
 */
#include <stdbool.h>
#include <stdint.h>

#include "yy_variant.h"

/*
 * Right after board_init. Notes whether this start is a reset after a run that drove GPIO5 and GPIO12 as plain LEDs
 * (an rc15). Touches no pin: leds_start puts them low if the board then turns out unknown, and never on a board
 * taken for rc18 or later. Until leds_start (well under a second) LED2 may stay as the reset left it.
 */
void leds_boot(void);
/* Applies the mode. Call once, once the board variant is known. */
void leds_start(yy_led_mode mode);

void leds_wifi(bool up);
/* `ring_burst`: RM is high. On rc15 the line LED is on for either, as before. */
void leds_line(bool offhook, bool ring_burst);
void leds_link(bool ready);
/* The board reads too warm to start a ring. Shown on SK6812 boards only. */
void leds_thermal_fault(bool on);
/* No temperature reading on a board with the sensor. Shown on SK6812 boards only (LED2, slow amber blink). */
void leds_sensor_fault(bool on);

/*
 * For checking the colour order on the first board: every pixel one pure colour ('r', 'g', 'b', 'w'), 'o' for all
 * off, or 0 to go back to showing the kit's state. SK6812 boards only; false on any other.
 */
bool leds_test(char which);

typedef struct leds_status {
  yy_led_mode mode;
  /* SK6812 only: the RMT channel came up, frames sent, sends that failed, and the build's colour order. */
  bool rmt_ok;
  uint32_t frames;
  uint32_t errors;
  /* Frames not sent because +5V read 5.25 V or more (the LED rail may be cut), or had no fresh reading. */
  uint32_t skipped;
  const char *order;
  /* The bit timing in use, in nanoseconds, and whether the build's values were accepted (else the defaults). */
  uint32_t t0h_ns;
  uint32_t t0l_ns;
  uint32_t t1h_ns;
  uint32_t t1l_ns;
  bool timing_ok;
  char test;
} leds_status;
void leds_get_status(leds_status *out);
