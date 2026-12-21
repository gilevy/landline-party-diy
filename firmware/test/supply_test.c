/* Host test for the ring supply decision in src/supply.c. No ADC, no board. */
#include "yy_supply.h"

#include <stdio.h>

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

#define STEP 5u

/* A sample taken in this step. */
static yy_supply_reading reading(bool strong, uint32_t raw, uint32_t avg) {
  yy_supply_reading r = {true, strong, raw, avg, true};
  return r;
}

/* The same sample carried over into a later step. */
static yy_supply_reading stale(yy_supply_reading r) {
  r.loaded = false;
  return r;
}

/* Runs `ms` with a fixed reading, sampled afresh every 20 ms as the device does. Returns the last answer. */
static bool run(yy_supply *s, uint32_t ms, bool want, bool rm, yy_supply_reading r) {
  bool ok = false;
  uint32_t at;
  for (at = 0u; at < ms; at += STEP) {
    yy_supply_reading now = at % 20u == 0u ? r : stale(r);
    ok = yy_supply_step(s, want, rm, &now);
  }
  return ok;
}

static void test_start_rules(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  /* No request: nothing is allowed and nothing is counted. */
  CHECK(!run(&s, 100u, false, false, reading(true, 5000u, 5000u)));
  CHECK(s.blocks == 0u);
  /* A 1.5 A or 3.0 A source may start a ring whatever the idle rail reads. */
  CHECK(run(&s, 100u, true, false, reading(true, 4300u, 4300u)));
  (void)run(&s, 10u, false, false, reading(true, 5000u, 5000u));
  /* A default-current source may start only at the hold level, by the averaged reading. */
  CHECK(run(&s, 100u, true, false, reading(false, 4390u, 4400u)));
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(!run(&s, 100u, true, false, reading(false, 5000u, 4399u)));
  CHECK(s.blocks == 1u && s.fault && !s.latched);
  /* Refused before any load: the request is over, even if the rail then recovers, but nothing is remembered. */
  CHECK(!run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(s.blocks == 1u);
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
}

static void test_two_low_samples_under_load_end_the_ring(void) {
  yy_supply s;
  yy_supply_reading weak = reading(false, 4000u, 4950u);
  uint32_t at_ms;
  /* Anywhere in a burst, first or later: two samples in a row below the hold level, the average still fine. */
  for (at_ms = 20u; at_ms <= 1900u; at_ms += 470u) {
    yy_supply_init(&s, 4400u);
    CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
    CHECK(run(&s, 2000u, true, true, reading(false, 4900u, 4900u)));
    CHECK(run(&s, 4000u, true, false, reading(false, 5000u, 5000u)));
    CHECK(run(&s, at_ms, true, true, reading(false, 4900u, 5000u)));
    /* The first is let go as possible noise, and shows in the lowest reading. The second ends the ring. */
    CHECK(yy_supply_step(&s, true, true, &weak));
    CHECK(!s.fault && !s.latched && s.ring_min_mv == 4000u);
    CHECK(!yy_supply_step(&s, true, true, &weak));
    CHECK(s.fault && s.latched && s.blocks == 1u);
    CHECK(s.ring_min_mv == 4000u);
    /* The request stays ended, and so does the next one. */
    CHECK(!run(&s, 1000u, true, false, reading(false, 5000u, 5000u)));
    (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
    CHECK(!run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  }
  /* The device's own filter: 5000 mV falling to 4000 for two samples averages 4562. It is still a sag. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 1000u, true, true, reading(false, 5000u, 5000u)));
  weak = reading(false, 4000u, (5000u * 3u + 4000u) / 4u);
  CHECK(yy_supply_step(&s, true, true, &weak));
  weak = reading(false, 4000u, (4750u * 3u + 4000u) / 4u);
  CHECK(!yy_supply_step(&s, true, true, &weak));
  CHECK(s.latched);
  /* A level exactly at the hold level is not one. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 2000u, true, true, reading(false, 4400u, 4400u)));
  CHECK(!s.latched && !s.fault);
}

static void test_one_low_sample_is_let_go(void) {
  yy_supply s;
  yy_supply_reading low = reading(false, 4000u, 4750u);
  yy_supply_reading good = reading(false, 4900u, 4800u);
  unsigned i;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  /* Low samples that never come two in a row: the ring goes on, and nothing is remembered. */
  for (i = 0u; i < 20u; i++) {
    CHECK(yy_supply_step(&s, true, true, &low));
    CHECK(yy_supply_step(&s, true, true, &good));
  }
  CHECK(!s.latched && !s.fault && s.low_run == 0u && s.ring_min_mv == 4000u);
  /* A gap between bursts does not break a run: low on the last sample of one burst and the first of the next. */
  CHECK(yy_supply_step(&s, true, true, &low));
  CHECK(run(&s, 4000u, true, false, reading(false, 5000u, 5000u)));
  CHECK(!s.latched && s.low_run == 1u);
  CHECK(!yy_supply_step(&s, true, true, &low));
  CHECK(s.latched);
  /* Nor does a withdrawal: the next request's first loaded sample completes it. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(yy_supply_step(&s, true, true, &low));
  (void)run(&s, 5000u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(!yy_supply_step(&s, true, true, &low));
  CHECK(s.latched);
}

static void test_a_dip_without_ring_load_is_not_held_against_the_supply(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(run(&s, 2000u, true, true, reading(false, 4900u, 4900u)));
  /* In the gap RM is low. A low sample whose average still holds changes nothing. */
  CHECK(run(&s, 1000u, true, false, reading(false, 4000u, 4500u)));
  CHECK(!s.latched && !s.fault);
  /* A low average ends this request, as it would have refused to start it. Nothing is remembered. */
  CHECK(!run(&s, 20u, true, false, reading(false, 4000u, 4300u)));
  CHECK(s.fault && !s.latched && s.blocks == 1u);
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  /* A strong source is not judged without load at all. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 2000u, true, true, reading(true, 4900u, 4900u)));
  CHECK(run(&s, 1000u, true, false, reading(true, 4000u, 4300u)));
  CHECK(!s.latched && !s.fault);
}

static void test_a_sample_from_before_the_burst_is_not_judged_under_load(void) {
  yy_supply s;
  yy_supply_reading low = reading(false, 4000u, 4600u);
  yy_supply_reading carried;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  /* A low sample is taken with RM low. RM rises before the next sample; the old one is reused meanwhile. */
  CHECK(yy_supply_step(&s, true, false, &low));
  carried = stale(low);
  CHECK(yy_supply_step(&s, true, true, &carried));
  CHECK(yy_supply_step(&s, true, true, &carried));
  CHECK(!s.latched && s.ring_min_mv == 0u);
  /* The next samples are taken under load and are judged. Reusing one does not count it twice. */
  CHECK(yy_supply_step(&s, true, true, &low));
  CHECK(yy_supply_step(&s, true, true, &carried));
  CHECK(yy_supply_step(&s, true, true, &carried));
  CHECK(!s.latched && s.low_run == 1u && s.ring_min_mv == 4000u);
  CHECK(!yy_supply_step(&s, true, true, &low));
  CHECK(s.latched);
}

static void test_a_sample_during_which_rm_fell_is_left_out(void) {
  yy_supply s;
  yy_supply_reading low = reading(false, 4000u, 4700u);
  yy_supply_reading good = reading(false, 5000u, 4800u);
  yy_supply_reading unsure;
  /*
   * The ninth review's case. The pass read RM high, then stalled before taking its sample; the guard dropped RM
   * meanwhile. The caller marks such a sample as not loaded. A good one must not end a run of low samples...
   */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(yy_supply_step(&s, true, true, &low));
  unsure = stale(good);
  CHECK(yy_supply_step(&s, true, true, &unsure));
  CHECK(s.low_run == 1u && !s.latched);
  CHECK(!yy_supply_step(&s, true, true, &low));
  CHECK(s.latched);
  /* ...and a low one must not complete it, nor show as the lowest reading under load. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  low.raw_mv = 4100u;
  CHECK(yy_supply_step(&s, true, true, &low));
  unsure = stale(reading(false, 3900u, 4700u));
  CHECK(yy_supply_step(&s, true, true, &unsure));
  CHECK(yy_supply_step(&s, true, true, &unsure));
  CHECK(s.low_run == 1u && !s.latched && s.ring_min_mv == 4100u);
  CHECK(yy_supply_step(&s, true, true, &good));
  CHECK(s.low_run == 0u);
}

static void test_strong_source_still_ends_on_sag(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(true, 5000u, 5000u)));
  CHECK(run(&s, 1000u, true, true, reading(true, 4700u, 4700u)));
  CHECK(!run(&s, 40u, true, true, reading(true, 4200u, 4200u)));
  CHECK(s.latched);
}

static void test_a_sag_is_remembered_until_restart(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(!run(&s, 50u, true, true, reading(false, 4100u, 4800u)));
  CHECK(s.blocks == 1u);
  /* New requests on the same supply are refused before they load it, each counted once. */
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(!run(&s, 500u, true, false, reading(false, 5000u, 5000u)));
  CHECK(s.blocks == 2u);
  (void)run(&s, 10u, false, false, reading(true, 5200u, 5200u));
  CHECK(!run(&s, 500u, true, false, reading(true, 5200u, 5200u)));
  CHECK(s.blocks == 3u && s.latched);
  /* Only a restart clears it. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
}

static void test_failed_reading(void) {
  yy_supply s;
  yy_supply_reading none = {false, true, 5000u, 5000u, true};
  yy_supply_init(&s, 4400u);
  /* No reading: no ring starts, and a ring in progress ends. A failed read is not held against the supply. */
  CHECK(!yy_supply_step(&s, true, false, &none));
  CHECK(s.blocks == 1u && !s.latched);
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 500u, true, true, reading(false, 4800u, 4800u)));
  CHECK(!yy_supply_step(&s, true, true, &none));
  CHECK(!s.latched);
  /* Its numbers are not looked at, even under load. */
  none.raw_mv = 0u;
  (void)run(&s, 10u, false, true, none);
  CHECK(!s.latched);
  (void)run(&s, 10u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
}

static void test_lowest_reading_and_limits(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  CHECK(s.ring_min_mv == 0u);
  CHECK(run(&s, 100u, true, false, reading(false, 5050u, 5050u)));
  /* Only samples taken in ring mode count, and the gap between bursts does not reset it. */
  CHECK(s.ring_min_mv == 0u);
  (void)run(&s, 500u, true, true, reading(false, 4750u, 4800u));
  (void)run(&s, 500u, true, true, reading(false, 4620u, 4700u));
  (void)run(&s, 4000u, true, false, reading(false, 5040u, 5040u));
  (void)run(&s, 500u, true, true, reading(false, 4680u, 4700u));
  CHECK(s.ring_min_mv == 4620u);
  /* It is kept after the ring ends, and replaced when the next ring starts. */
  (void)run(&s, 10u, false, false, reading(false, 5050u, 5050u));
  CHECK(s.ring_min_mv == 4620u);
  (void)run(&s, 100u, true, false, reading(false, 5050u, 5050u));
  (void)run(&s, 100u, true, true, reading(false, 4900u, 4900u));
  CHECK(s.ring_min_mv == 4900u);
  /* The hold level stays inside the pin map's range whatever is configured. */
  yy_supply_init(&s, 1000u);
  CHECK(s.hold_mv == 4000u);
  yy_supply_init(&s, 9000u);
  CHECK(s.hold_mv == 5200u);
  CHECK(!yy_supply_step(NULL, true, false, NULL));
}

static void test_a_sag_during_the_stop_hold_is_remembered(void) {
  yy_supply s;
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(run(&s, 1000u, true, true, reading(false, 4900u, 4900u)));
  /* The rail sags, and the request is withdrawn in mid-burst before the next sample. RM stays high through the
     stop hold, and the second low sample is taken then. */
  CHECK(run(&s, 5u, true, true, reading(false, 4000u, 4800u)));
  CHECK(!s.latched);
  CHECK(!run(&s, 15u, false, true, reading(false, 4000u, 4700u)));
  CHECK(s.latched);
  CHECK(s.ring_min_mv == 4000u);
  /* RM is low now and the rail has recovered. The next request is still refused. */
  (void)run(&s, 5000u, false, false, reading(false, 5000u, 5000u));
  CHECK(!run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
  CHECK(s.latched && s.blocks == 1u);
  /* A withdrawal with a healthy rail latches nothing, and a failed read during the hold latches nothing. */
  yy_supply_init(&s, 4400u);
  CHECK(run(&s, 1000u, true, true, reading(false, 4900u, 4900u)));
  {
    yy_supply_reading bad = {false, false, 0u, 0u, true};
    CHECK(!run(&s, 15u, false, true, bad));
  }
  CHECK(!run(&s, 15u, false, true, reading(false, 4900u, 4900u)));
  CHECK(!s.latched);
  (void)run(&s, 100u, false, false, reading(false, 5000u, 5000u));
  CHECK(run(&s, 100u, true, false, reading(false, 5000u, 5000u)));
}

int main(void) {
  test_start_rules();
  test_two_low_samples_under_load_end_the_ring();
  test_one_low_sample_is_let_go();
  test_a_dip_without_ring_load_is_not_held_against_the_supply();
  test_a_sample_from_before_the_burst_is_not_judged_under_load();
  test_a_sample_during_which_rm_fell_is_left_out();
  test_strong_source_still_ends_on_sag();
  test_a_sag_is_remembered_until_restart();
  test_failed_reading();
  test_a_sag_during_the_stop_hold_is_remembered();
  test_lowest_reading_and_limits();
  printf("supply_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
