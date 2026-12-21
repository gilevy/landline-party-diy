/* Host test for the echo delay probe in src/probe.c. */
#include "yy_probe.h"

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

static uint32_t g_seed = 99u;
static int noise(int amplitude) {
  g_seed = g_seed * 1103515245u + 12345u;
  return (int)((g_seed >> 16) % (uint32_t)(2 * amplitude + 1)) - amplitude;
}

/* A recording in which the burst comes back `delay` samples late at `percent` of its level, over `hiss` of noise. */
static void record(int16_t *cap, uint32_t delay, int percent, int hiss) {
  uint32_t i;
  for (i = 0u; i < YY_PROBE_CAPTURE; i++) {
    int v = hiss > 0 ? noise(hiss) : 0;
    if (i >= delay) v += (int)yy_probe_sample(i - delay) * percent / 100;
    cap[i] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
  }
}

static void test_the_burst(void) {
  uint32_t i;
  int64_t sum = 0;
  int most = 0;
  for (i = 0u; i < YY_PROBE_PLAY; i++) {
    int s = yy_probe_sample(i);
    sum += s;
    if (s > most) most = s;
    if (-s > most) most = -s;
    CHECK(s >= -YY_PROBE_AMPLITUDE && s <= YY_PROBE_AMPLITUDE);
  }
  /* Loud enough to measure, centred on zero, the same every time, and silent outside its length. */
  CHECK(most > YY_PROBE_AMPLITUDE * 9 / 10);
  CHECK(sum > -200000 && sum < 200000);
  CHECK(yy_probe_sample(7u) == yy_probe_sample(7u));
  CHECK(yy_probe_sample(YY_PROBE_PLAY) == 0 && yy_probe_sample(0xffffffffu) == 0);
}

static void test_finds_the_delay(void) {
  static int16_t cap[YY_PROBE_CAPTURE];
  yy_probe_result r;
  static const uint32_t delays[] = {0u, 1u, 37u, 160u, 400u, 999u, 1000u, 1001u, 1600u, 2400u, 3200u};
  unsigned k;
  for (k = 0u; k < sizeof delays / sizeof delays[0]; k++) {
    /* A clean echo at 4 % of the burst, which is what this line returns, with a little hiss. */
    record(cap, delays[k], 4, 20);
    yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
    CHECK(r.found);
    CHECK(r.delay_samples == delays[k]);
    CHECK(r.delay_ms == delays[k] / 8u);
    CHECK(r.match_pct >= 80u);
    CHECK(r.level_permille >= 30u && r.level_permille <= 50u);
    /* Held back by whole frames, leaving the echo a little way inside the canceller's reach. */
    CHECK(r.suggested_delay_frames == (delays[k] > 40u ? (delays[k] - 40u) / 160u : 0u));
    CHECK(r.suggested_delay_frames * 160u <= delays[k]);
  }
  /* 125 ms, the figure the hosted firmware uses: six frames back leaves the echo 40 samples in. */
  record(cap, 1000u, 4, 20);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(r.delay_ms == 125u && r.suggested_delay_frames == 6u);
  /* An inverted echo (the line may flip the sign) is found just the same. */
  record(cap, 700u, -6, 20);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(r.found && r.delay_samples == 700u);
  /* Hiss as loud as the echo itself: still found, with a lower match. */
  record(cap, 820u, 4, 320);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(r.found && r.delay_samples == 820u && r.match_pct < 95u);
}

static void test_refuses_what_it_cannot_trust(void) {
  static int16_t cap[YY_PROBE_CAPTURE];
  yy_probe_result r;
  uint32_t i;
  /* Silence: nothing came back. */
  memset(cap, 0, sizeof cap);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(!r.found && r.match_pct == 0u);
  /* Noise with no copy of the burst in it. */
  for (i = 0u; i < YY_PROBE_CAPTURE; i++) cap[i] = (int16_t)noise(3000);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(!r.found && r.match_pct < 30u);
  /* A loud click with no echo does not pass for one. */
  memset(cap, 0, sizeof cap);
  cap[900] = 30000;
  cap[901] = -30000;
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(!r.found);
  /* Too short a recording, or nothing to write to. */
  yy_probe_analyse(cap, YY_PROBE_PLAY - 1u, 160u, &r);
  CHECK(!r.found && r.delay_samples == 0u);
  yy_probe_analyse(NULL, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(!r.found);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 0u, &r);
  CHECK(!r.found);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, NULL);
  /* Full-scale input does not overflow the sums. */
  for (i = 0u; i < YY_PROBE_CAPTURE; i++) cap[i] = (int16_t)((i & 1u) ? 32767 : -32768);
  yy_probe_analyse(cap, YY_PROBE_CAPTURE, 160u, &r);
  CHECK(r.match_pct <= 100u);
}

int main(void) {
  test_the_burst();
  test_finds_the_delay();
  test_refuses_what_it_cannot_trust();
  printf("probe_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
