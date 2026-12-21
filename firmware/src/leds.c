#include "yy_leds.h"

static const yy_rgb k_off = {0u, 0u, 0u};

static uint8_t cap(uint8_t level) { return level > YY_LED_MAX_LEVEL ? (uint8_t)YY_LED_MAX_LEVEL : level; }

void yy_leds_render(const yy_led_state *state, uint32_t now_ms, yy_rgb out[YY_LED_COUNT]) {
  const yy_rgb green = {0u, (uint8_t)YY_LED_IDLE_LEVEL, 0u};
  const yy_rgb amber = {(uint8_t)YY_LED_MAX_LEVEL, (uint8_t)(YY_LED_MAX_LEVEL / 2u), 0u};
  const yy_rgb red = {(uint8_t)YY_LED_MAX_LEVEL, 0u, 0u};
  if (out == NULL) return;
  out[0] = k_off;
  out[1] = k_off;
  out[2] = k_off;
  if (state == NULL) return;
  if (state->wifi_up) out[0] = green;
  if (state->ring_burst) {
    out[1] = amber;
  } else if (state->offhook) {
    out[1] = green;
  } else if (state->thermal_fault) {
    if ((now_ms / 500u) % 2u == 0u) out[1] = red;
  } else if (state->sensor_fault) {
    if (now_ms % YY_LED_FAULT_PERIOD_MS < YY_LED_FAULT_ON_MS) out[1] = amber;
  }
  if (state->link_ready) out[2] = green;
}

void yy_leds_sender_init(yy_led_sender *s) {
  if (s == NULL) return;
  s->sent_once = false;
  s->skipping = false;
  s->resend = false;
  s->blind = false;
  s->below = 0u;
  s->since_ms = 0u;
  s->skipped = 0u;
}

bool yy_leds_should_send(yy_led_sender *s, bool changed, uint32_t elapsed_ms, bool rail_known, uint32_t rail_mv) {
  if (s == NULL) return false;
  s->since_ms = s->since_ms > UINT32_MAX - elapsed_ms ? UINT32_MAX : s->since_ms + elapsed_ms;
  if (!rail_known) {
    /* No fresh reading: the rail cannot be shown to be under the limit, so nothing is sent. */
    s->blind = true;
    /* A skip ends only on fresh readings in a row: a pass without one starts the count again. */
    s->below = 0u;
    s->skipped++;
    return false;
  }
  if (s->blind) {
    s->blind = false;
    s->resend = true;
  }
  if (rail_mv >= YY_LED_RAIL_SKIP_MV) {
    s->skipping = true;
    s->below = 0u;
  } else if (s->skipping) {
    /* Back under the limit for YY_LED_RAIL_RESUME_COUNT passes in a row: the LEDs lost their latch if it was cut. */
    if (s->below < YY_LED_RAIL_RESUME_COUNT) s->below++;
    if (s->below >= YY_LED_RAIL_RESUME_COUNT) {
      s->skipping = false;
      s->below = 0u;
      s->resend = true;
    }
  }
  if (s->skipping) {
    s->skipped++;
    return false;
  }
  return !s->sent_once || changed || s->resend || s->since_ms >= YY_LED_REFRESH_MS;
}

void yy_leds_sent(yy_led_sender *s) {
  if (s == NULL) return;
  s->sent_once = true;
  s->resend = false;
  s->since_ms = 0u;
}

void yy_leds_test_colour(char which, yy_rgb out[YY_LED_COUNT]) {
  yy_rgb c = k_off;
  unsigned i;
  if (out == NULL) return;
  if (which == 'r' || which == 'w') c.r = (uint8_t)YY_LED_MAX_LEVEL;
  if (which == 'g' || which == 'w') c.g = (uint8_t)YY_LED_MAX_LEVEL;
  if (which == 'b' || which == 'w') c.b = (uint8_t)YY_LED_MAX_LEVEL;
  for (i = 0u; i < YY_LED_COUNT; i++) out[i] = c;
}

bool yy_leds_same(const yy_rgb a[YY_LED_COUNT], const yy_rgb b[YY_LED_COUNT]) {
  unsigned i;
  if (a == NULL || b == NULL) return false;
  for (i = 0u; i < YY_LED_COUNT; i++) {
    if (a[i].r != b[i].r || a[i].g != b[i].g || a[i].b != b[i].b) return false;
  }
  return true;
}

void yy_leds_default_timing(yy_led_timing *timing) {
  if (timing == NULL) return;
  /* Hardware's numbers from the SK6812SIDE-A data sheet: a 1 of 0.65 us high would sit on that sheet's minimum. */
  timing->t0h = 12u;
  timing->t0l = 38u;
  timing->t1h = 32u;
  timing->t1l = 18u;
  timing->reset = 12000u;
}

bool yy_leds_timing_from_ns(yy_led_timing *timing, uint32_t tick_ns, uint32_t t0h_ns, uint32_t t0l_ns, uint32_t t1h_ns,
                            uint32_t t1l_ns, uint32_t reset_us) {
  uint32_t t0h;
  uint32_t t0l;
  uint32_t t1h;
  uint32_t t1l;
  uint32_t reset;
  if (timing == NULL) return false;
  yy_leds_default_timing(timing);
  if (tick_ns == 0u || tick_ns > 1000u || reset_us < 200u || reset_us > 1000u) return false;
  if (t0h_ns > 100000u || t0l_ns > 100000u || t1h_ns > 100000u || t1l_ns > 100000u) return false;
  t0h = t0h_ns / tick_ns;
  t0l = t0l_ns / tick_ns;
  t1h = t1h_ns / tick_ns;
  t1l = t1l_ns / tick_ns;
  reset = reset_us * 1000u / tick_ns;
  if (t0h == 0u || t0l == 0u || t1h == 0u || t1l == 0u || t1h <= t0h) return false;
  if (t0h > 32767u || t0l > 32767u || t1h > 32767u || t1l > 32767u || reset < 2u || reset > 65534u) return false;
  timing->t0h = (uint16_t)t0h;
  timing->t0l = (uint16_t)t0l;
  timing->t1h = (uint16_t)t1h;
  timing->t1l = (uint16_t)t1l;
  timing->reset = (uint16_t)reset;
  return true;
}

/* High for `high` ticks, then low for `low`. */
static uint32_t symbol(uint32_t high, uint32_t low) { return (high & 0x7fffu) | 0x8000u | ((low & 0x7fffu) << 16); }

size_t yy_leds_encode(const yy_rgb pixels[YY_LED_COUNT], yy_led_order order, const yy_led_timing *timing,
                      uint32_t words[YY_LED_FRAME_WORDS]) {
  size_t n = 0u;
  unsigned led;
  uint32_t first;
  uint32_t second;
  if (pixels == NULL || timing == NULL || words == NULL) return 0u;
  for (led = 0u; led < YY_LED_COUNT; led++) {
    /* The cap is applied here, at the last step before the wire, so nothing upstream can exceed it. */
    uint32_t r = cap(pixels[led].r);
    uint32_t g = cap(pixels[led].g);
    uint32_t b = cap(pixels[led].b);
    uint32_t wire = order == YY_LED_ORDER_RGB ? (r << 16) | (g << 8) | b : (g << 16) | (r << 8) | b;
    int bit;
    for (bit = 23; bit >= 0; bit--) {
      words[n++] = ((wire >> bit) & 1u) != 0u ? symbol(timing->t1h, timing->t1l) : symbol(timing->t0h, timing->t0l);
    }
  }
  /* The latch: low for the whole symbol, split over its two halves. Neither half may be zero (that ends a frame). */
  first = (uint32_t)timing->reset / 2u;
  second = (uint32_t)timing->reset - first;
  if (first == 0u) first = 1u;
  if (second == 0u) second = 1u;
  if (first > 0x7fffu) first = 0x7fffu;
  if (second > 0x7fffu) second = 0x7fffu;
  words[n++] = first | (second << 16);
  return n;
}
