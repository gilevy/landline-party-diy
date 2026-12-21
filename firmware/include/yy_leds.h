#ifndef YY_LEDS_H
#define YY_LEDS_H

/*
 * The three SK6812 LEDs that v1.9-rc18 and later boards chain on GPIO4 (through a level shifter): which colour
 * each one shows, the brightness cap, and the bits of one frame. Host-testable C. The platform sends the frame
 * this builds with the RMT peripheral, on every change and at least once a second (yy_leds_should_send).
 *
 * Pixel 0 is LED1 (Wi-Fi), pixel 1 is LED2 (the line), pixel 2 is LED3 (the Worker link): the same three meanings
 * the rc15 board's plain LEDs have.
 *
 * The colour order and the bit timing are settings, not facts: the order is a table here chosen at build time, the
 * timing is passed in. The build's defaults (GRB, 300/950/800/450 ns) were checked with `ledtest` on the first rc22d
 * (Nov 20, 2026).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define YY_LED_COUNT 3u
/* No channel of any pixel is ever sent brighter than this, whatever asked for it. Full scale is 255. */
#define YY_LED_MAX_LEVEL 48u
/* A steady "on". */
#define YY_LED_IDLE_LEVEL 6u
/* 24 bits a pixel, each one RMT symbol, then one symbol of low for the latch. */
#define YY_LED_FRAME_BITS (YY_LED_COUNT * 24u)
#define YY_LED_FRAME_WORDS (YY_LED_FRAME_BITS + 1u)

typedef struct yy_rgb {
  uint8_t r;
  uint8_t g;
  uint8_t b;
} yy_rgb;

/* The order the three colour bytes go down the wire. */
typedef enum yy_led_order { YY_LED_ORDER_GRB = 0, YY_LED_ORDER_RGB } yy_led_order;

typedef struct yy_led_state {
  bool wifi_up;
  bool offhook;
  /* RM is high: a ring burst is on the line. */
  bool ring_burst;
  bool link_ready;
  /* The board reads too warm to start a ring (yy_thermal no_ring). */
  bool thermal_fault;
  /* A board with the sensor has no reading (yy_thermal_sensor_fault): kept cool until it answers. */
  bool sensor_fault;
} yy_led_state;

/*
 * Colours, a proposal until the owner decides. The meanings are the rc15 LEDs': LED1 dim green while Wi-Fi is up,
 * LED2 dim green while the handset is up and amber during a ring burst, LED3 dim green while the Worker link is
 * ready. Two additions, on LED2 while the line is otherwise idle: it blinks red (half a second on, half off) while
 * the board is too warm to start a ring, and blinks amber slowly (one second on, one off) while there is no
 * temperature reading (a sensor fault). Too warm wins over the fault; neither can be on with a reading in hand.
 */
#define YY_LED_FAULT_PERIOD_MS 2000u
#define YY_LED_FAULT_ON_MS 1000u
void yy_leds_render(const yy_led_state *state, uint32_t now_ms, yy_rgb out[YY_LED_COUNT]);

/*
 * When to send a frame (Hardware, H-5): on every change and at least every YY_LED_REFRESH_MS, because the +5V_LED
 * rail can be cut by its over-voltage switch and the LEDs come back dark, with their latch lost, when it returns.
 * A frame goes out only on a fresh, successful single reading under YY_LED_RAIL_SKIP_MV (`rail_known`, decided by
 * the platform: the reading succeeded and is recent, and `rail_mv` is that raw reading, not an average). A reading
 * at or over it starts a skip (the LED rail may be cut, at about 5.27 V), which ends after
 * YY_LED_RAIL_RESUME_COUNT passes in a row with fresh readings under it (a pass with no fresh reading starts that
 * count again), with a frame at once. Without a fresh
 * reading nothing is sent, and the first pass that has one again sends a frame at once.
 *
 * 5.25 V, not Hardware's 5.2 V: the first rc22d read 5224 mV on an ordinary 1.5 A USB supply (Nov 20, 2026), and
 * at 5.2 V its LEDs never lit. USB allows up to 5.25 V; the LED rail's switch cuts at about 5.27 V. The skip ends
 * on a count, not on a lower level: with a lower resume level, one noisy sample on a supply that sits between the
 * two (that board's did) would leave the LEDs dark for good.
 */
#define YY_LED_REFRESH_MS 1000u
#define YY_LED_RAIL_SKIP_MV 5250u
#define YY_LED_RAIL_RESUME_COUNT 3u

typedef struct yy_led_sender {
  bool sent_once;
  bool skipping;
  bool resend;
  /* The last pass had no fresh reading. */
  bool blind;
  /* Passes in a row under the limit since a skip began. */
  uint8_t below;
  uint32_t since_ms;
  uint32_t skipped;
} yy_led_sender;

void yy_leds_sender_init(yy_led_sender *s);
/* One pass, `elapsed_ms` after the previous. `changed`: the wanted frame differs from the one last sent. */
bool yy_leds_should_send(yy_led_sender *s, bool changed, uint32_t elapsed_ms, bool rail_known, uint32_t rail_mv);
/* The frame went out. */
void yy_leds_sent(yy_led_sender *s);

/* The same colour on all three pixels, for checking the colour order on a board: 'r', 'g', 'b', 'w', else off. */
void yy_leds_test_colour(char which, yy_rgb out[YY_LED_COUNT]);

bool yy_leds_same(const yy_rgb a[YY_LED_COUNT], const yy_rgb b[YY_LED_COUNT]);

/* Bit timing in ticks of the platform's RMT clock. */
typedef struct yy_led_timing {
  uint16_t t0h;
  uint16_t t0l;
  uint16_t t1h;
  uint16_t t1l;
  /* Low time after the last bit, for the LEDs to latch. Sent as one symbol, so it is 65534 at most. */
  uint16_t reset;
} yy_led_timing;

/*
 * For a 40 MHz clock (25 ns ticks): 0 = 0.30 us high, 0.95 us low; 1 = 0.80 us high, 0.45 us low; 1.25 us a bit
 * (800 kHz); 300 us latch. From the data sheet as Hardware read it (0 high 0.20-0.40 us, 1 high 0.65-1.00 us, low
 * at least 0.80 / 0.20 us, latch over 200 us). Checked on the first rc22d.
 */
void yy_leds_default_timing(yy_led_timing *timing);
/*
 * From nanoseconds, for a clock of `tick_ns` per tick. Returns false, and gives the defaults for 25 ns ticks, if
 * any time is zero ticks or over 32767, a 1 is not longer high than a 0, or the latch is under 200 us.
 */
bool yy_leds_timing_from_ns(yy_led_timing *timing, uint32_t tick_ns, uint32_t t0h_ns, uint32_t t0l_ns, uint32_t t1h_ns,
                            uint32_t t1l_ns, uint32_t reset_us);

/*
 * One frame as RMT symbol words: bits 0-14 the first duration, bit 15 its level, bits 16-30 the second duration,
 * bit 31 its level. Pixel 0 first, most significant bit first, each channel capped at YY_LED_MAX_LEVEL. Returns
 * the number of words written, YY_LED_FRAME_WORDS, or 0 if an argument is missing.
 */
size_t yy_leds_encode(const yy_rgb pixels[YY_LED_COUNT], yy_led_order order, const yy_led_timing *timing,
                      uint32_t words[YY_LED_FRAME_WORDS]);

#endif
