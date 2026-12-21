/* Host test for the SK6812 colours, brightness cap and frame bits in src/leds.c. No RMT, no board. */
#include "yy_leds.h"

#include <stdio.h>
#include <string.h>

static int g_checks;
static int g_failed;

#define CHECK(cond) \
  do { \
    g_checks++; \
    if (!(cond)) { \
      g_failed++; \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond); \
    } \
  } while (0)

/* Reads a frame back the way an LED would: 24 bits a pixel, a bit is 1 if its high time is the longer one. */
static bool decode(const uint32_t *words, const yy_led_timing *t, uint8_t bytes[9]) {
  unsigned i;
  memset(bytes, 0, 9);
  for (i = 0u; i < YY_LED_FRAME_BITS; i++) {
    uint32_t w = words[i];
    uint32_t d0 = w & 0x7fffu;
    uint32_t d1 = (w >> 16) & 0x7fffu;
    bool one;
    /* High first, then low. */
    if ((w & 0x8000u) == 0u || (w & 0x80000000u) != 0u) return false;
    if (d0 == t->t1h && d1 == t->t1l) one = true;
    else if (d0 == t->t0h && d1 == t->t0l) one = false;
    else return false;
    if (one) bytes[i / 8u] = (uint8_t)(bytes[i / 8u] | (0x80u >> (i % 8u)));
  }
  return true;
}

static void test_frame_bits(void) {
  yy_led_timing t;
  uint32_t words[YY_LED_FRAME_WORDS];
  uint8_t bytes[9];
  yy_rgb px[YY_LED_COUNT] = {{1u, 2u, 3u}, {0x2au, 0x15u, 0x30u}, {0u, 48u, 0u}};
  uint32_t last;
  yy_leds_default_timing(&t);
  /* 40 MHz ticks: 0.30/0.95 us for a 0, 0.80/0.45 us for a 1, 1.25 us a bit (800 kHz), 300 us latch. */
  CHECK(t.t0h == 12u && t.t0l == 38u && t.t1h == 32u && t.t1l == 18u && t.reset == 12000u);
  CHECK(t.t0h + t.t0l == 50u && t.t1h + t.t1l == 50u);
  /* Inside the data sheet's windows, in 25 ns ticks: 0 high 0.20-0.40 us, 1 high 0.65-1.00 us with room on both
     sides, lows at least 0.80 and 0.20 us, latch over 200 us. */
  CHECK(t.t0h >= 8u && t.t0h <= 16u && t.t0l >= 32u);
  CHECK(t.t1h >= 26u + 4u && t.t1h + 4u <= 40u && t.t1l >= 8u);
  CHECK(t.reset > 8000u);
  CHECK(YY_LED_COUNT == 3u && YY_LED_FRAME_BITS == 72u && YY_LED_FRAME_WORDS == 73u);
  memset(words, 0xff, sizeof words);
  CHECK(yy_leds_encode(px, YY_LED_ORDER_GRB, &t, words) == 73u);
  CHECK(decode(words, &t, bytes));
  /* Pixel 0 first, green then red then blue, most significant bit first. */
  CHECK(bytes[0] == 2u && bytes[1] == 1u && bytes[2] == 3u);
  CHECK(bytes[3] == 0x15u && bytes[4] == 0x2au && bytes[5] == 0x30u);
  CHECK(bytes[6] == 48u && bytes[7] == 0u && bytes[8] == 0u);
  /* The first bit on the wire is the top bit of pixel 0's first byte: 0 here, and 1 when that byte is 0x80. */
  CHECK((words[0] & 0x7fffu) == t.t0h);
  /* The latch: low for the whole symbol, 300 us in all, neither half zero (a zero duration ends an RMT frame). */
  last = words[72];
  CHECK((last & 0x8000u) == 0u && (last & 0x80000000u) == 0u);
  CHECK((last & 0x7fffu) != 0u && ((last >> 16) & 0x7fffu) != 0u);
  CHECK((last & 0x7fffu) + ((last >> 16) & 0x7fffu) == 12000u);
  /* The other order, for a board whose LEDs turn out to want it. */
  CHECK(yy_leds_encode(px, YY_LED_ORDER_RGB, &t, words) == 73u);
  CHECK(decode(words, &t, bytes));
  CHECK(bytes[0] == 1u && bytes[1] == 2u && bytes[2] == 3u);
  CHECK(bytes[3] == 0x2au && bytes[4] == 0x15u && bytes[5] == 0x30u);
  /* No data symbol has a zero duration either. */
  {
    unsigned i;
    for (i = 0u; i < 72u; i++) CHECK((words[i] & 0x7fffu) != 0u && ((words[i] >> 16) & 0x7fffu) != 0u);
  }
  CHECK(yy_leds_encode(NULL, YY_LED_ORDER_GRB, &t, words) == 0u);
  CHECK(yy_leds_encode(px, YY_LED_ORDER_GRB, NULL, words) == 0u);
  CHECK(yy_leds_encode(px, YY_LED_ORDER_GRB, &t, NULL) == 0u);
}

static void test_the_cap_is_on_the_wire(void) {
  yy_led_timing t;
  uint32_t words[YY_LED_FRAME_WORDS];
  uint8_t bytes[9];
  unsigned level;
  unsigned order;
  unsigned i;
  yy_leds_default_timing(&t);
  CHECK(YY_LED_MAX_LEVEL == 48u && YY_LED_IDLE_LEVEL == 6u);
  /* Whatever is asked for, on any channel of any pixel, in either order: never more than 48 of 255 goes out. */
  for (order = 0u; order < 2u; order++) {
    for (level = 0u; level < 256u; level++) {
      yy_rgb px[YY_LED_COUNT];
      for (i = 0u; i < YY_LED_COUNT; i++) {
        px[i].r = (uint8_t)level;
        px[i].g = (uint8_t)(255u - level);
        px[i].b = (uint8_t)((level * 7u) & 0xffu);
      }
      CHECK(yy_leds_encode(px, (yy_led_order)order, &t, words) == YY_LED_FRAME_WORDS);
      CHECK(decode(words, &t, bytes));
      for (i = 0u; i < 9u; i++) CHECK(bytes[i] <= 48u);
      /* And a level under the cap goes out as it is. */
      if (level <= 48u) CHECK(bytes[order == 0u ? 1 : 0] == level);
      else CHECK(bytes[order == 0u ? 1 : 0] == 48u);
    }
  }
}

static void test_colours(void) {
  yy_led_state s;
  yy_rgb px[YY_LED_COUNT];
  yy_rgb other[YY_LED_COUNT];
  uint32_t t;
  unsigned bits;
  memset(&s, 0, sizeof s);
  /* Nothing up: all dark. */
  yy_leds_render(&s, 0u, px);
  CHECK(px[0].r == 0u && px[0].g == 0u && px[0].b == 0u);
  CHECK(px[1].r == 0u && px[1].g == 0u && px[1].b == 0u);
  CHECK(px[2].r == 0u && px[2].g == 0u && px[2].b == 0u);
  /* Each of the three meanings lights its own pixel, dim green, and no other. */
  s.wifi_up = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[0].g == 6u && px[0].r == 0u && px[0].b == 0u && px[1].g == 0u && px[2].g == 0u);
  s.wifi_up = false;
  s.offhook = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].g == 6u && px[1].r == 0u && px[0].g == 0u && px[2].g == 0u);
  s.offhook = false;
  s.link_ready = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[2].g == 6u && px[2].r == 0u && px[0].g == 0u && px[1].g == 0u);
  /* A ring burst is amber on the line pixel, handset up or not. */
  s.link_ready = false;
  s.ring_burst = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].r == 48u && px[1].g == 24u && px[1].b == 0u);
  s.offhook = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].r == 48u && px[1].g == 24u);
  /* Too warm to ring: the line pixel blinks red, half a second on and half off, while the line is idle. */
  memset(&s, 0, sizeof s);
  s.thermal_fault = true;
  for (t = 0u; t < 4000u; t += 50u) {
    yy_leds_render(&s, t, px);
    if ((t / 500u) % 2u == 0u) CHECK(px[1].r == 48u && px[1].g == 0u && px[1].b == 0u);
    else CHECK(px[1].r == 0u && px[1].g == 0u && px[1].b == 0u);
    CHECK(px[0].r == 0u && px[2].r == 0u);
  }
  /* The handset or a ring burst shows through it. */
  s.offhook = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].g == 6u && px[1].r == 0u);
  /* No temperature reading: the line pixel blinks amber, slowly (1 s on, 1 s off), distinct from the red blink. */
  memset(&s, 0, sizeof s);
  s.sensor_fault = true;
  for (t = 0u; t < 6000u; t += 50u) {
    yy_leds_render(&s, t, px);
    if (t % 2000u < 1000u) CHECK(px[1].r == 48u && px[1].g == 24u && px[1].b == 0u);
    else CHECK(px[1].r == 0u && px[1].g == 0u && px[1].b == 0u);
    CHECK(px[0].r == 0u && px[2].r == 0u);
  }
  /* The handset shows through it, and too warm wins over it. */
  s.offhook = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].g == 6u && px[1].r == 0u);
  s.offhook = false;
  s.thermal_fault = true;
  yy_leds_render(&s, 0u, px);
  CHECK(px[1].r == 48u && px[1].g == 0u);
  /* Every state there is: nothing over the cap, and blue is never used. */
  for (bits = 0u; bits < 64u; bits++) {
    unsigned i;
    s.wifi_up = (bits & 1u) != 0u;
    s.offhook = (bits & 2u) != 0u;
    s.ring_burst = (bits & 4u) != 0u;
    s.link_ready = (bits & 8u) != 0u;
    s.thermal_fault = (bits & 16u) != 0u;
    s.sensor_fault = (bits & 32u) != 0u;
    for (t = 0u; t < 1000u; t += 250u) {
      yy_leds_render(&s, t, px);
      for (i = 0u; i < YY_LED_COUNT; i++) CHECK(px[i].r <= 48u && px[i].g <= 48u && px[i].b == 0u);
    }
  }
  /* Update on change only: the platform compares the frame it wants with the one it last sent. */
  memset(&s, 0, sizeof s);
  s.wifi_up = true;
  yy_leds_render(&s, 0u, px);
  yy_leds_render(&s, 123456u, other);
  CHECK(yy_leds_same(px, other));
  s.link_ready = true;
  yy_leds_render(&s, 0u, other);
  CHECK(!yy_leds_same(px, other));
  other[2] = px[2];
  CHECK(yy_leds_same(px, other));
  other[1].b = 1u;
  CHECK(!yy_leds_same(px, other));
  CHECK(!yy_leds_same(NULL, other) && !yy_leds_same(px, NULL));
  /* The colour-order check for the bench: one pure colour on all three, at the cap. */
  yy_leds_test_colour('r', px);
  CHECK(px[0].r == 48u && px[0].g == 0u && px[0].b == 0u && px[2].r == 48u);
  yy_leds_test_colour('g', px);
  CHECK(px[1].r == 0u && px[1].g == 48u && px[1].b == 0u);
  yy_leds_test_colour('b', px);
  CHECK(px[2].r == 0u && px[2].g == 0u && px[2].b == 48u);
  yy_leds_test_colour('w', px);
  CHECK(px[0].r == 48u && px[0].g == 48u && px[0].b == 48u);
  yy_leds_test_colour('x', px);
  CHECK(px[0].r == 0u && px[0].g == 0u && px[0].b == 0u);
  yy_leds_render(NULL, 0u, px);
  CHECK(px[0].g == 0u);
  yy_leds_render(&s, 0u, NULL);
  yy_leds_test_colour('r', NULL);
}

static void test_timing(void) {
  yy_led_timing t;
  /* The build's default values, in nanoseconds, on the 25 ns clock the device uses: the same as the defaults. */
  CHECK(yy_leds_timing_from_ns(&t, 25u, 300u, 950u, 800u, 450u, 300u));
  CHECK(t.t0h == 12u && t.t0l == 38u && t.t1h == 32u && t.t1l == 18u && t.reset == 12000u);
  /* The earlier starting values still convert. */
  CHECK(yy_leds_timing_from_ns(&t, 25u, 300u, 900u, 650u, 600u, 300u));
  CHECK(t.t0h == 12u && t.t0l == 36u && t.t1h == 26u && t.t1l == 24u && t.reset == 12000u);
  /* Other values a data sheet might ask for. */
  CHECK(yy_leds_timing_from_ns(&t, 25u, 350u, 800u, 700u, 600u, 280u));
  CHECK(t.t0h == 14u && t.t0l == 32u && t.t1h == 28u && t.t1l == 24u && t.reset == 11200u);
  CHECK(yy_leds_timing_from_ns(&t, 100u, 300u, 900u, 600u, 600u, 200u));
  CHECK(t.t0h == 3u && t.t0l == 9u && t.t1h == 6u && t.t1l == 6u && t.reset == 2000u);
  /* Refused, and the defaults given back: a time of no ticks, a 1 no longer than a 0, a latch too short or long. */
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 10u, 900u, 650u, 600u, 300u));
  CHECK(t.t0h == 12u && t.t0l == 38u && t.t1h == 32u && t.t1l == 18u && t.reset == 12000u);
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 300u, 0u, 650u, 600u, 300u));
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 650u, 900u, 650u, 600u, 300u));
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 300u, 900u, 650u, 600u, 199u));
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 300u, 900u, 650u, 600u, 1001u));
  CHECK(!yy_leds_timing_from_ns(&t, 0u, 300u, 900u, 650u, 600u, 300u));
  CHECK(!yy_leds_timing_from_ns(&t, 1u, 300u, 900u, 650u, 600u, 300u));
  CHECK(!yy_leds_timing_from_ns(&t, 25u, 300u, 900u, 4000000000u, 600u, 300u));
  CHECK(t.t1h == 32u);
  CHECK(!yy_leds_timing_from_ns(NULL, 25u, 300u, 900u, 650u, 600u, 300u));
  yy_leds_default_timing(NULL);
}

/* H-1 timing exactly: 0.30/0.95 us, 0.80/0.45 us, latch 300 us, in 25 ns ticks; GRB, MSB first. */
static void test_hardware_numbers(void) {
  yy_led_timing t;
  yy_rgb px[YY_LED_COUNT] = {{0u, 0x80u, 0u}, {0u, 0u, 0u}, {0u, 0u, 0u}};
  uint32_t w[YY_LED_FRAME_WORDS];
  yy_leds_default_timing(&t);
  CHECK(t.t0h * 25u == 300u && t.t0l * 25u == 950u && t.t1h * 25u == 800u && t.t1l * 25u == 450u);
  CHECK((uint32_t)t.reset * 25u == 300000u);
  CHECK(yy_leds_timing_from_ns(&t, 25u, 300u, 950u, 800u, 450u, 300u));
  CHECK(t.t0h == 12u && t.t0l == 38u && t.t1h == 32u && t.t1l == 18u && t.reset == 12000u);
  /* Green 0x08 is under the cap: in GRB the very first bit on the wire is green's MSB... capped to 48 = 0x30. */
  CHECK(yy_leds_encode(px, YY_LED_ORDER_GRB, &t, w) == YY_LED_FRAME_WORDS);
  /* 0x80 capped to 0x30: bits 0,0,1,1,0,0,0,0 for green, then red 0, blue 0. */
  CHECK((w[0] & 0x7fffu) == 12u && (w[1] & 0x7fffu) == 12u && (w[2] & 0x7fffu) == 32u && (w[3] & 0x7fffu) == 32u);
  CHECK((w[4] & 0x7fffu) == 12u && (w[8] & 0x7fffu) == 12u);
  /* The latch: low throughout (both level bits 0), 300 us in all. */
  CHECK((w[YY_LED_FRAME_WORDS - 1u] & 0x80008000u) == 0u);
  CHECK((w[YY_LED_FRAME_WORDS - 1u] & 0x7fffu) + ((w[YY_LED_FRAME_WORDS - 1u] >> 16) & 0x7fffu) == 12000u);
}

static void test_refresh_and_rail(void) {
  yy_led_sender s;
  uint32_t t;
  unsigned sent = 0u;
  yy_leds_sender_init(&s);
  /* The first pass sends; then nothing changes and a frame still goes out every second, no more often. */
  CHECK(yy_leds_should_send(&s, false, 50u, true, 5000u));
  yy_leds_sent(&s);
  for (t = 50u; t <= 10000u; t += 50u) {
    if (yy_leds_should_send(&s, false, 50u, true, 5000u)) {
      sent++;
      CHECK(s.since_ms == YY_LED_REFRESH_MS);
      yy_leds_sent(&s);
    }
  }
  CHECK(sent == 10u);
  /* A change goes out on the very pass it is seen. */
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5000u));
  yy_leds_sent(&s);
  /* A frame that did not go out is tried again on the next pass (no yy_leds_sent). */
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5000u));
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5000u));
  yy_leds_sent(&s);
  CHECK(YY_LED_RAIL_SKIP_MV == 5250u && YY_LED_RAIL_RESUME_COUNT == 3u);
  /* The first rc22d's supply, 5224 mV: frames go out. */
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5224u));
  yy_leds_sent(&s);
  /* +5V at 5.25 V or more: nothing is sent, change or not, for as long as it lasts. */
  for (t = 0u; t < 5000u; t += 50u) CHECK(!yy_leds_should_send(&s, (t / 50u) % 2u == 0u, 50u, true, 5250u));
  CHECK(s.skipped == 100u);
  /* Back at 5224 mV (between the old two levels): two passes are not enough, the third ends the skip. */
  CHECK(!yy_leds_should_send(&s, true, 50u, true, 5224u));
  CHECK(!yy_leds_should_send(&s, true, 50u, true, 5224u));
  CHECK(yy_leds_should_send(&s, false, 50u, true, 5224u));
  yy_leds_sent(&s);
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5224u));
  /* One noisy sample on that supply: a short skip, never a permanent one. */
  CHECK(!yy_leds_should_send(&s, true, 50u, true, 5251u));
  CHECK(!yy_leds_should_send(&s, true, 50u, true, 5230u));
  CHECK(!yy_leds_should_send(&s, true, 50u, true, 5230u));
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5230u));
  yy_leds_sent(&s);
  /* A high reading in the middle of the count starts it again. */
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5260u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5300u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(yy_leds_should_send(&s, false, 50u, true, 5100u));
  yy_leds_sent(&s);
  /* A pass with no fresh reading in the middle of the count starts it again. */
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5300u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, false, 0u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5100u));
  CHECK(yy_leds_should_send(&s, false, 50u, true, 5100u));
  yy_leds_sent(&s);
  /* No fresh reading: nothing is sent, change or not. */
  CHECK(!yy_leds_should_send(&s, true, 50u, false, 0u));
  CHECK(!yy_leds_should_send(&s, true, 50u, false, 5000u));
  /* A fresh reading under the limit again: a frame at once, even with nothing changed. */
  CHECK(yy_leds_should_send(&s, false, 50u, true, 5000u));
  yy_leds_sent(&s);
  CHECK(!yy_leds_should_send(&s, false, 50u, true, 5000u));
  /* A first frame never goes out blind. */
  yy_leds_sender_init(&s);
  CHECK(!yy_leds_should_send(&s, true, 50u, false, 0u));
  CHECK(yy_leds_should_send(&s, true, 50u, true, 5100u));
  CHECK(!yy_leds_should_send(NULL, true, 50u, true, 5000u));
  yy_leds_sender_init(NULL);
  yy_leds_sent(NULL);
}

int main(void) {
  test_hardware_numbers();
  test_refresh_and_rail();
  test_frame_bits();
  test_the_cap_is_on_the_wire();
  test_colours();
  test_timing();
  printf("leds_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
