#ifndef YY_VARIANT_H
#define YY_VARIANT_H

/*
 * Which board this is: v1.9-rc15, or v1.9-rc18 and later (the Dec 3 event kits are rc22d). One image runs on both.
 * No revision has an ID strap, resistor or eFuse. The one difference firmware can see is the TMP102 temperature
 * sensor at I2C address 0x48 on the codec bus, fitted from rc18 on and absent on rc15. rc18 to rc22d are the same
 * to this firmware, so "RC18PLUS" covers them all. See docs/BOARD-RC22D.md.
 *
 * Host-testable C. The platform supplies the stored override, whether the I2C bus came up, and two address-only
 * probes (the sensor at 0x48, the codec at 0x10); this decides the variant and, from it, what the kit may do with
 * the LED pins and whether it polls the sensor. Nothing here writes a data byte to either device.
 *
 * Order: the stored override first (NVS namespace "yy_board", key "variant": 1 = rc15, 2 = rc18 or later, 0 or
 * missing = decide by probing), then up to three address-only probes of 0x48, 10 ms apart, any one answer
 * counting. An answer makes this start run as RC18PLUS. On a board with no override it also asks for the board to
 * store 2 for itself (`latch`), as if `board rc18` had been typed, but only once the sensor has given one plausible
 * temperature reading (yy_variant_latch_now; "After a reading"), so a stray acknowledgement on
 * an rc15 latches nothing. From then on it is RC18PLUS whatever the probe says, so a sensor that later goes quiet is
 * a fault on an rc22d, not an rc15. `board rc15` and `board auto` replace or clear it, and an NVS erase marks the
 * type as lost (YY_VARIANT_OVERRIDE_ACK_ONLY): the board then latches again after its next reading. When 0x48 is silent and nothing is stored, up to three probes of the codec at 0x10 say whether the bus
 * itself works: a working bus with no sensor on it is an rc15.
 *
 *   override  bus   0x48      0x10      variant    source              LEDs                         poll  warning
 *   rc15      any   any       -         RC15       nvs                 three plain LEDs (4, 5, 12)  no    if 0x48 answered
 *   rc18      up    any       -         RC18PLUS   nvs                 SK6812 on 4; 5, 12 untouched yes   if 0x48 silent
 *   rc18      down  -         -         RC18PLUS   nvs                 SK6812 on 4; 5, 12 untouched no    yes
 *   none      up    answered  -         RC18PLUS   tmp102 ack          SK6812 on 4; 5, 12 untouched yes   no (stores rc18)
 *   none      up    silent    answered  RC15       no sensor, codec    three plain LEDs (4, 5, 12)  no    no
 *   none      up    silent    silent    UNKNOWN    nothing answered    4 held low; 5, 12 untouched  no    yes
 *   none      down  -         -         UNKNOWN    no i2c bus          4 held low; 5, 12 untouched  no    yes
 *
 * Why an rc15 needs no console step. An rc15 has no sensor, so it never answers at 0x48; if its codec answers, the
 * bus is good and the silence means "no sensor fitted", which is what an rc15 is. The only other board that gives
 * those answers is an rc18-or-later whose TMP102 is dead or unsoldered. Taken for an rc15, that board loses
 * nothing it would otherwise have had (with a dead sensor there is no temperature to act on either way), its
 * GPIO5 and GPIO12 are unconnected, and GPIO4 sees slow plain levels into R121's 10k: not an SK6812 frame (a
 * frame is 24 sub-microsecond pulses per pixel), so the LEDs are expected to stay dark (not checked on a board).
 * `board rc18` then puts it right. A bus where nothing answers at all is not trusted: the LEDs stay dark and the console says so.
 */

#include <stdbool.h>
#include <stdint.h>

typedef enum yy_variant { YY_VARIANT_UNKNOWN = 0, YY_VARIANT_RC15 = 1, YY_VARIANT_RC18PLUS = 2 } yy_variant;

typedef enum yy_variant_source {
  YY_VARIANT_BY_NOTHING = 0, /* the I2C bus did not come up and nothing is stored */
  YY_VARIANT_BY_NVS,
  YY_VARIANT_BY_ACK,
  YY_VARIANT_BY_CODEC,  /* 0x48 silent, the codec answered: a working bus with no sensor */
  YY_VARIANT_BY_SILENCE, /* the bus came up, but nothing answered at 0x48 or 0x10 */
  YY_VARIANT_BY_LOST     /* YY_VARIANT_OVERRIDE_ACK_ONLY (or an invalid stored value) and 0x48 silent */
} yy_variant_source;

typedef enum yy_led_mode {
  /* GPIO4 held low. GPIO5 and GPIO12 not configured. */
  YY_LEDS_DARK = 0,
  /* rc15 as it always was: GPIO4, GPIO5 and GPIO12 are plain LEDs. */
  YY_LEDS_RC15,
  /* GPIO4 carries SK6812 frames. GPIO5 and GPIO12 not configured. */
  YY_LEDS_SK6812
} yy_led_mode;

/* Stored override values. Anything else stored is read as "auto" and reported. */
#define YY_VARIANT_OVERRIDE_AUTO 0u
#define YY_VARIANT_OVERRIDE_RC15 1u
#define YY_VARIANT_OVERRIDE_RC18PLUS 2u
/*
 * The board's identity was lost: its settings could not be read (any NVS error but "not found"), the stored value
 * is not one of the above, or store.c had to erase NVS. An answer at 0x48 still makes it rc18 or later (and it
 * latches after a plausible reading); silence makes it UNKNOWN, with the LEDs dark, never rc15: the codec rule is only for a board known never to
 * have answered. An rc15 in this state needs `board rc15` once.
 */
#define YY_VARIANT_OVERRIDE_ACK_ONLY 3u

#define YY_VARIANT_PROBE_TRIES 3u
#define YY_VARIANT_PROBE_GAP_MS 10u

typedef struct yy_variant_io {
  void *ctx;
  /* One address-only transaction to 0x48. True if it was acknowledged. Must write no data to the device. */
  bool (*probe_sensor)(void *ctx);
  /* The same to the codec at 0x10. May be NULL: the bus then counts as silent apart from the sensor. */
  bool (*probe_codec)(void *ctx);
  void (*wait_ms)(void *ctx, uint32_t ms);
} yy_variant_io;

typedef struct yy_variant_result {
  yy_variant variant;
  yy_variant_source source;
  yy_led_mode leds;
  /* The sensor is expected on this board and the bus is there to read it. */
  bool thermal_poll;
  /* Something is not as it should be: say so loudly at boot and on `status`. See yy_variant_warning. */
  bool warn;
  /* The stored override and what the probe found disagree. The override is obeyed. */
  bool override_disagrees;
  /* The stored value was not 0, 1, 2 or 3 and was taken as YY_VARIANT_OVERRIDE_ACK_ONLY. */
  bool override_invalid;
  /*
   * No usable override was stored and 0x48 answered: the platform stores YY_VARIANT_OVERRIDE_RC18PLUS, but only once
   * yy_variant_latch_now says a reading allows it. An answer alone stores nothing.
   */
  bool latch;
  bool bus_ok;
  bool probed;
  bool ack;
  /* Whether the codec was probed (only when the sensor was silent and nothing is stored), and its answer. */
  bool codec_probed;
  bool codec_ack;
  uint8_t tries;
  uint8_t codec_tries;
} yy_variant_result;

/*
 * `io` may be NULL, or have no sensor probe, only when `bus_ok` is false. The codec rule (0x48 silent, 0x10
 * answering = rc15) applies only to a board with nothing stored, which is a board that has never latched.
 */
void yy_variant_detect(uint8_t stored_override, bool bus_ok, const yy_variant_io *io, yy_variant_result *out);

/*
 * Whether a latch asked for at boot (`latch` above) may be stored now: only on a temperature read that succeeded
 * and is plausible for a TMP102 (yy_tmp102_plausible). A failed or implausible read stores nothing, and the
 * no-reading fail-safe applies as usual.
 */
bool yy_variant_latch_now(bool latch_wanted, bool read_ok, uint8_t msb, uint8_t lsb);

/* "RC15", "RC18PLUS", "UNKNOWN". */
const char *yy_variant_name(yy_variant variant);
/* "nvs", "tmp102 ack", "no sensor, codec answered", "nothing answered", "no i2c bus". */
const char *yy_variant_source_name(yy_variant_source source);
const char *yy_led_mode_name(yy_led_mode mode);
/* One line for the boot log and `status` when `warn` is set; "" otherwise. */
const char *yy_variant_warning(const yy_variant_result *result);
/* The console's words: "rc15", "rc18" (or "rc22d", the same), "auto". False for anything else. */
bool yy_variant_parse_override(const char *word, uint8_t *out);
/* The glue starts the SK6812 driver only when this is true. */
bool yy_variant_uses_sk6812(const yy_variant_result *result);

/*
 * The GPIOs the LED glue may configure as plain outputs in `mode`, as a bit mask over GPIO numbers 0..63, from the
 * three LED pins the build names. GPIO4 is always held low from boot; this says which pins become LED outputs:
 * all three on an rc15, none otherwise (the SK6812 driver takes GPIO4 itself, and GPIO5 and GPIO12 are never
 * configured on rc18 and later). A pin number over 63 is left out.
 */
uint64_t yy_variant_plain_led_mask(yy_led_mode mode, unsigned led1, unsigned led2, unsigned led3);

#endif
