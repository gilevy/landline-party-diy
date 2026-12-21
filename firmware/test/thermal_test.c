/* Host test for the TMP102 conversion and the thermal decisions in src/thermal.c. No I2C, no board. */
#include "yy_line.h"
#include "yy_thermal.h"

/* The ring request generation the tests use unless a test changes it. */
#define GEN 0u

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

/*
 * Most tests start from a line whose RM has long been at rest. yy_line_init starts one that has only just booted, so
 * it owes the 4.1 s rest first (as src/pins.c does); this clears that, as if boot was more than 4.1 s ago.
 */
static void line_init_rested(yy_line *line, const yy_line_config *cfg) {
  yy_line_init(line, cfg);
  if (line != NULL) line->cooldown_ms = 0u;
}

/* The two register bytes for a temperature given in sixteenths of a degree (the sensor's own count). */
static uint8_t msb_of(int counts) { return (uint8_t)(((unsigned)counts & 0xfffu) >> 4); }
static uint8_t lsb_of(int counts) { return (uint8_t)(((unsigned)counts & 0xfu) << 4); }

/* One good reading of `counts` sixteenths of a degree. */
static unsigned feed(yy_thermal *th, int counts) { return yy_thermal_sample(th, true, msb_of(counts), lsb_of(counts)); }
static unsigned fail(yy_thermal *th) { return yy_thermal_sample(th, false, 0u, 0u); }

#define C(deg) ((deg) * 16)

static void test_conversion(void) {
  int counts;
  /* The table in the TMP102 data sheet (12-bit format). */
  CHECK(yy_tmp102_to_mc(0x7f, 0xf0) == 127937);
  CHECK(yy_tmp102_to_mc(0x64, 0x00) == 100000);
  CHECK(yy_tmp102_to_mc(0x50, 0x00) == 80000);
  CHECK(yy_tmp102_to_mc(0x4b, 0x00) == 75000);
  CHECK(yy_tmp102_to_mc(0x32, 0x00) == 50000);
  CHECK(yy_tmp102_to_mc(0x19, 0x00) == 25000);
  CHECK(yy_tmp102_to_mc(0x00, 0x40) == 250);
  CHECK(yy_tmp102_to_mc(0x00, 0x00) == 0);
  /* Negative temperatures are two's complement in the twelve bits. */
  CHECK(yy_tmp102_to_mc(0xff, 0xc0) == -250);
  CHECK(yy_tmp102_to_mc(0xe7, 0x00) == -25000);
  CHECK(yy_tmp102_to_mc(0xc9, 0x00) == -55000);
  CHECK(yy_tmp102_to_mc(0x80, 0x00) == -128000);
  /* One count is 0.0625 C: 62.5 thousandths, rounded toward zero on both sides of it. */
  CHECK(yy_tmp102_to_mc(0x00, 0x10) == 62);
  CHECK(yy_tmp102_to_mc(0xff, 0xf0) == -62);
  CHECK(yy_tmp102_to_mc(0x00, 0x20) == 125);
  CHECK(yy_tmp102_to_mc(0xff, 0xe0) == -125);
  /* The levels this firmware acts on, exactly. */
  CHECK(yy_tmp102_to_mc(0x37, 0x00) == 55000);
  CHECK(yy_tmp102_to_mc(0x3c, 0x00) == 60000);
  CHECK(yy_tmp102_to_mc(0x46, 0x00) == 70000);
  /* The four low bits are not part of a 12-bit reading and do not change it. */
  CHECK(yy_tmp102_to_mc(0x19, 0x0f) == 25000);
  /* Every count there is: exact in sixteenths, and in step with the count. */
  for (counts = -2048; counts <= 2047; counts++) {
    int32_t mc = yy_tmp102_to_mc(msb_of(counts), lsb_of(counts));
    /* Within one thousandth of counts / 16 degrees, never past it. */
    CHECK(mc * 16 <= counts * 1000 + (counts < 0 ? 16 : 0) && mc * 16 >= counts * 1000 - (counts > 0 ? 16 : 0));
    if (counts > -2048) CHECK(mc > yy_tmp102_to_mc(msb_of(counts - 1), lsb_of(counts - 1)));
  }
  /* What can be believed: the low four bits zero, and inside the part's -40 to +125 C. */
  CHECK(yy_tmp102_plausible(0x19, 0x00));
  CHECK(yy_tmp102_plausible(msb_of(C(-40)), lsb_of(C(-40))));
  CHECK(yy_tmp102_plausible(msb_of(C(125)), lsb_of(C(125))));
  CHECK(!yy_tmp102_plausible(msb_of(C(-40) - 1), lsb_of(C(-40) - 1)));
  CHECK(!yy_tmp102_plausible(msb_of(C(125) + 1), lsb_of(C(125) + 1)));
  /* A bus that reads back all ones, and anything with the low bits set (the 13-bit format, or noise). */
  CHECK(!yy_tmp102_plausible(0xff, 0xff));
  CHECK(!yy_tmp102_plausible(0x19, 0x01));
  CHECK(!yy_tmp102_plausible(0x19, 0x08));
  CHECK(!yy_tmp102_plausible(0x7f, 0xf0));
  CHECK(!yy_tmp102_plausible(0x80, 0x00));
  /* 0x0000: the power-up value, or a bus with SDA held low. Not a reading; 0x0010 (0.0625 C) is. */
  CHECK(!yy_tmp102_plausible(0x00, 0x00));
  CHECK(yy_tmp102_plausible(0x00, 0x10));
  CHECK(yy_tmp102_plausible(0xff, 0xf0));
  CHECK(YY_TMP102_ADDR == 0x48u && YY_TMP102_REG_TEMP == 0x00u && YY_THERMAL_POLL_MS == 5000u);
}

static void test_fallback_enters_at_55_and_clears_at_50(void) {
  yy_thermal th;
  int counts;
  yy_thermal_init(&th, NULL);
  CHECK(th.cfg.fallback_mc == 55000 && th.cfg.hysteresis_mc == 5000);
  CHECK(!th.have && !th.ever && !th.fallback && !th.no_ring && !th.hot);
  /* Warming a sixteenth of a degree at a time from room temperature. Nothing below 55.0 C. */
  for (counts = C(22); counts < C(55); counts++) {
    (void)feed(&th, counts);
    CHECK(!th.fallback);
  }
  CHECK(th.last_mc == 54937 && th.have && th.ever);
  /* 55.0 C exactly: on, once. */
  CHECK((feed(&th, C(55)) & YY_THERMAL_EV_FALLBACK) != 0u);
  CHECK(th.fallback && th.fallback_entries == 1u && !th.no_ring && !th.hot);
  CHECK((feed(&th, C(55)) & YY_THERMAL_EV_FALLBACK) == 0u);
  /* Cooling: it stays on all the way down to just above 50.0 C. */
  for (counts = C(55); counts > C(50); counts--) {
    CHECK((feed(&th, counts) & YY_THERMAL_EV_FALLBACK) == 0u);
    CHECK(th.fallback);
  }
  CHECK(th.last_mc == 50062);
  /* 50.0 C exactly: off. */
  CHECK((feed(&th, C(50)) & YY_THERMAL_EV_FALLBACK) != 0u);
  CHECK(!th.fallback);
  /* Warming again: off all the way up to just under 55.0 C, whatever it was before. */
  for (counts = C(50); counts < C(55); counts++) {
    (void)feed(&th, counts);
    CHECK(!th.fallback);
  }
  (void)feed(&th, C(55));
  CHECK(th.fallback && th.fallback_entries == 2u);
  /* A jump straight past both levels each way. */
  (void)feed(&th, C(20));
  CHECK(!th.fallback);
  (void)feed(&th, C(90));
  CHECK(th.fallback && th.no_ring && th.hot && th.fallback_entries == 3u);
  (void)feed(&th, C(-10));
  /* "No new ring" needs a second reading to clear. */
  CHECK(!th.fallback && th.no_ring && !th.hot);
  (void)feed(&th, C(-10));
  CHECK(!th.fallback && !th.no_ring && !th.hot);
  CHECK(th.min_mc == -10000 && th.max_mc == 90000);
}

static void test_no_ring_and_hot_levels(void) {
  yy_thermal th;
  int counts;
  yy_thermal_init(&th, NULL);
  CHECK(th.cfg.no_ring_mc == 60000 && th.cfg.hot_mc == 70000);
  for (counts = C(54); counts < C(60); counts++) {
    (void)feed(&th, counts);
    CHECK(!th.no_ring && !th.hot);
  }
  CHECK((feed(&th, C(60)) & YY_THERMAL_EV_NO_RING) != 0u);
  CHECK(th.no_ring && th.fallback && !th.hot);
  for (counts = C(60); counts < C(70); counts++) {
    (void)feed(&th, counts);
    CHECK(th.no_ring && !th.hot);
  }
  CHECK((feed(&th, C(70)) & YY_THERMAL_EV_HOT) != 0u);
  CHECK(th.hot && th.no_ring && th.fallback);
  /* Cooling: hot clears at 65.0, no-ring at 55.0, the fall-back at 50.0. Each at its own level and not before. */
  for (counts = C(70); counts > C(65); counts--) {
    (void)feed(&th, counts);
    CHECK(th.hot);
  }
  CHECK((feed(&th, C(65)) & YY_THERMAL_EV_HOT) != 0u);
  CHECK(!th.hot && th.no_ring);
  for (counts = C(65); counts > C(55); counts--) {
    (void)feed(&th, counts);
    CHECK(th.no_ring && th.fallback);
  }
  /* One reading at 55 C is not enough to clear it; the second is. */
  CHECK((feed(&th, C(55)) & YY_THERMAL_EV_NO_RING) == 0u);
  CHECK(th.no_ring);
  CHECK((feed(&th, C(55)) & YY_THERMAL_EV_NO_RING) != 0u);
  CHECK(!th.no_ring && th.fallback);
  for (counts = C(55); counts > C(50); counts--) {
    (void)feed(&th, counts);
    CHECK(th.fallback && !th.no_ring);
  }
  (void)feed(&th, C(50));
  CHECK(!th.fallback);
}

static void test_three_failures_are_no_reading(void) {
  yy_thermal th;
  int i;
  yy_thermal_init(&th, NULL);
  CHECK(YY_THERMAL_FAIL_LIMIT == 3u);
  CHECK((feed(&th, C(30)) & YY_THERMAL_EV_READING) != 0u);
  CHECK(th.have && th.reads_ok == 1u);
  /* One failed read, then two: the last reading still stands. */
  CHECK(fail(&th) == 0u);
  CHECK(th.have && th.fails == 1u);
  CHECK(fail(&th) == 0u);
  CHECK(th.have && th.fails == 2u);
  /* The third in a row: no reading. Reported once, however long it goes on. */
  CHECK(fail(&th) == YY_THERMAL_EV_READING);
  CHECK(!th.have && th.fails == 3u && th.ever);
  for (i = 0; i < 100; i++) CHECK(fail(&th) == 0u);
  CHECK(!th.have && th.fails == 3u && th.reads_failed == 103u);
  /* The level flags do not change for it (the fault is yy_thermal_sensor_fault, tested below). */
  CHECK(!th.fallback && !th.no_ring && !th.hot);
  /* One good reading and it is back, and the count of failures starts again from nothing. */
  CHECK((feed(&th, C(31)) & YY_THERMAL_EV_READING) != 0u);
  CHECK(th.have && th.fails == 0u && th.last_mc == 31000);
  (void)fail(&th);
  (void)fail(&th);
  CHECK(th.have);
  (void)feed(&th, C(31));
  (void)fail(&th);
  (void)fail(&th);
  CHECK(th.have && th.fails == 2u);
  (void)fail(&th);
  CHECK(!th.have);
  /* Bytes that cannot be a reading count as a failed read, not as a temperature. */
  yy_thermal_init(&th, NULL);
  (void)feed(&th, C(30));
  CHECK(yy_thermal_sample(&th, true, 0xff, 0xff) == 0u);
  CHECK(yy_thermal_sample(&th, true, 0x7f, 0xf0) == 0u);
  CHECK(th.have && th.fails == 2u && th.last_mc == 30000 && !th.fallback);
  CHECK(yy_thermal_sample(&th, true, 0x46, 0x01) == YY_THERMAL_EV_READING);
  CHECK(!th.have && !th.fallback && !th.hot && th.max_mc == 30000);
  /* A sensor that never answers at all: no reading, said once, nothing on. */
  yy_thermal_init(&th, NULL);
  CHECK(fail(&th) == 0u && fail(&th) == 0u);
  CHECK(fail(&th) == YY_THERMAL_EV_READING);
  CHECK(fail(&th) == 0u);
  CHECK(!th.have && !th.ever && !th.fallback && !th.no_ring && !th.hot);
}

static void test_without_a_reading_the_fallback_cannot_act(void) {
  yy_thermal th;
  int i;
  /* Off when the reading is lost: it stays off, however long, and whatever the dead bus returns. */
  yy_thermal_init(&th, NULL);
  (void)feed(&th, C(54));
  for (i = 0; i < 50; i++) (void)fail(&th);
  CHECK(!th.have && !th.fallback && !th.no_ring);
  for (i = 0; i < 50; i++) (void)yy_thermal_sample(&th, false, 0x50, 0x00);
  CHECK(!th.fallback && !th.no_ring && !th.hot && th.last_mc == 54000);
  /* On when the reading is lost: it stays on. The last thing known is that the board was that warm. */
  yy_thermal_init(&th, NULL);
  (void)feed(&th, C(62));
  CHECK(th.fallback && th.no_ring);
  for (i = 0; i < 50; i++) CHECK((fail(&th) & (YY_THERMAL_EV_FALLBACK | YY_THERMAL_EV_NO_RING)) == 0u);
  CHECK(!th.have && th.fallback && th.no_ring && !th.hot);
  /* It clears only on a good reading at or below the clear level. */
  (void)feed(&th, C(56));
  CHECK(th.have && th.fallback && th.no_ring);
  (void)feed(&th, C(52));
  CHECK(th.fallback && th.no_ring);
  (void)feed(&th, C(49));
  CHECK(!th.fallback && !th.no_ring);
}

/* One glitched low reading does not clear "no new ring"; a reading back above its clear level starts the count again. */
static void test_no_ring_needs_two_readings(void) {
  yy_thermal th;
  yy_thermal_init(&th, NULL);
  (void)feed(&th, C(62));
  CHECK(th.no_ring);
  (void)feed(&th, C(30));
  CHECK(th.no_ring && yy_thermal_refuse_rings(&th));
  (void)feed(&th, C(61));
  CHECK(th.no_ring);
  (void)feed(&th, C(54));
  CHECK(th.no_ring);
  (void)feed(&th, C(57));
  CHECK(th.no_ring);
  (void)feed(&th, C(54));
  (void)feed(&th, C(54));
  CHECK(!th.no_ring && !yy_thermal_refuse_rings(&th));
  /* A failed read between two low readings does not break the pair. */
  (void)feed(&th, C(62));
  (void)feed(&th, C(50));
  (void)fail(&th);
  (void)feed(&th, C(50));
  CHECK(!th.no_ring);
}

static void test_config_and_log(void) {
  yy_thermal th;
  yy_thermal_config cfg;
  unsigned logs = 0u;
  int i;
  /* Another fall-back level and hysteresis, as the build may set them. */
  yy_thermal_default_config(&cfg);
  cfg.fallback_mc = 45000;
  cfg.hysteresis_mc = 3000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.fallback_mc == 45000 && th.cfg.hysteresis_mc == 3000 && th.cfg.no_ring_mc == 60000);
  (void)feed(&th, C(45) - 1);
  CHECK(!th.fallback);
  (void)feed(&th, C(45));
  CHECK(th.fallback);
  (void)feed(&th, C(42) + 1);
  CHECK(th.fallback);
  (void)feed(&th, C(42));
  CHECK(!th.fallback);
  /* Out of range or out of order: the defaults, whole. */
  yy_thermal_default_config(&cfg);
  cfg.fallback_mc = 61000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.fallback_mc == 55000);
  yy_thermal_default_config(&cfg);
  cfg.fallback_mc = 29000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.fallback_mc == 55000);
  yy_thermal_default_config(&cfg);
  cfg.fallback_mc = 34000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.fallback_mc == 55000);
  yy_thermal_default_config(&cfg);
  cfg.no_ring_mc = 54000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.no_ring_mc == 60000 && th.cfg.fallback_mc == 55000);
  yy_thermal_default_config(&cfg);
  cfg.hot_mc = 59000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.hot_mc == 70000);
  yy_thermal_default_config(&cfg);
  cfg.hot_mc = 126000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.hot_mc == 70000);
  yy_thermal_default_config(&cfg);
  cfg.hysteresis_mc = 0;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.hysteresis_mc == 5000);
  yy_thermal_default_config(&cfg);
  cfg.hysteresis_mc = 21000;
  yy_thermal_init(&th, &cfg);
  CHECK(th.cfg.hysteresis_mc == 5000);
  /* The first good reading is logged, then one in every twelve: once a minute at a reading every five seconds. */
  yy_thermal_init(&th, NULL);
  CHECK((fail(&th) & YY_THERMAL_EV_LOG) == 0u);
  CHECK((feed(&th, C(25)) & YY_THERMAL_EV_LOG) != 0u);
  for (i = 0; i < 120; i++) {
    unsigned ev = feed(&th, C(25));
    if ((ev & YY_THERMAL_EV_LOG) != 0u) {
      logs++;
      CHECK(i % 12 == 11);
    }
  }
  CHECK(logs == 10u);
  yy_thermal_default_config(&cfg);
  cfg.log_every = 0u;
  yy_thermal_init(&th, &cfg);
  CHECK((feed(&th, C(25)) & YY_THERMAL_EV_LOG) != 0u);
  for (i = 0; i < 100; i++) CHECK((feed(&th, C(25)) & YY_THERMAL_EV_LOG) == 0u);
  yy_thermal_init(NULL, NULL);
  yy_thermal_default_config(NULL);
  CHECK(yy_thermal_sample(NULL, true, 0u, 0u) == 0u);
}

static void test_random_walk(void) {
  yy_thermal th;
  uint32_t seed = 4242u;
  int counts = C(40);
  bool fallback = false;
  bool no_ring = false;
  unsigned cool = 0u;
  bool hot = false;
  bool have = false;
  unsigned fails = 0u;
  unsigned i;
  yy_thermal_init(&th, NULL);
  for (i = 0u; i < 200000u; i++) {
    unsigned roll;
    seed = seed * 1103515245u + 12345u;
    roll = (seed >> 16) % 100u;
    if (roll < 12u) {
      (void)fail(&th);
      fails++;
      if (fails >= 3u) have = false;
    } else {
      int step = (int)((seed >> 8) % 65u) - 32;
      counts += step;
      if (counts < C(-40)) counts = C(-40);
      if (counts > C(125)) counts = C(125);
      if (counts == 0) {
        /* Raw 0x0000 counts as a failed read (yy_tmp102_plausible). */
        (void)feed(&th, counts);
        fails++;
        if (fails >= 3u) have = false;
        CHECK(th.have == have);
        continue;
      }
      (void)feed(&th, counts);
      fails = 0u;
      have = true;
      if (counts >= C(55)) fallback = true;
      if (counts <= C(50)) fallback = false;
      if (counts >= C(60)) {
        no_ring = true;
        cool = 0u;
      } else if (no_ring && counts <= C(55)) {
        if (++cool >= 2u) {
          no_ring = false;
          cool = 0u;
        }
      } else {
        cool = 0u;
      }
      if (counts >= C(70)) hot = true;
      if (counts <= C(65)) hot = false;
    }
    CHECK(th.fallback == fallback && th.no_ring == no_ring && th.hot == hot && th.have == have);
    /* Nothing is "hot" without "no new ring". */
    if (th.hot) CHECK(th.no_ring);
  }
}

static void test_ring_gate(void) {
  yy_ring_gate g;
  int i;
  yy_ring_gate_init(&g);
  /* No request: nothing passes, nothing is counted. */
  CHECK(!yy_ring_gate_step(&g, false, GEN, false, false) && !yy_ring_gate_step(&g, false, GEN, true, false));
  CHECK(g.refused == 0u);
  /* Cool: a request passes. Once the line is ringing it goes on passing if the board warms up in mid-ring. */
  CHECK(yy_ring_gate_step(&g, true, GEN, false, false));
  for (i = 0; i < 1000; i++) CHECK(yy_ring_gate_step(&g, true, GEN, true, true));
  CHECK(g.refused == 0u);
  /* Too warm and the line not ringing: held back, counted once however long it lasts. */
  for (i = 0; i < 1000; i++) CHECK(!yy_ring_gate_step(&g, true, GEN, true, false));
  CHECK(g.refused == 1u);
  /* It cools while the request still stands: it rings. */
  CHECK(yy_ring_gate_step(&g, true, GEN, false, false));
  /* Back-to-back offers with no gap in `want`: the line stopped ringing between them, so the second is held. */
  CHECK(yy_ring_gate_step(&g, true, GEN, true, true));
  CHECK(!yy_ring_gate_step(&g, true, GEN, true, false) && g.refused == 2u);
  (void)yy_ring_gate_step(&g, false, GEN, true, false);
  CHECK(!yy_ring_gate_step(&g, true, GEN, true, false) && g.refused == 3u);
  yy_ring_gate_init(NULL);
  CHECK(!yy_ring_gate_step(NULL, true, GEN, false, false));
}


/* Runs an on-hook idle line for `ms` in 5 ms steps; returns how many of those steps had the SLIC powered down. */
static unsigned idle_off_steps(yy_line *line, unsigned ms) {
  unsigned off = 0u;
  unsigned t;
  for (t = 0u; t < ms; t += 5u) {
    (void)yy_line_step(line, 5u, false, false);
    if (!line->slic_on) off++;
  }
  return off;
}

/* Two degrees as the TMP102 sends them: counts of 0.0625 C, left-justified. */
static void temp_bytes(int32_t mc, uint8_t *msb, uint8_t *lsb) {
  int32_t counts = mc * 2 / 125;
  uint32_t raw = (uint32_t)(counts & 0xfff) << 4;
  *msb = (uint8_t)(raw >> 8);
  *lsb = (uint8_t)(raw & 0xf0u);
}

/*
 * The whole fall-back as the line task wires it: a reading at 55 C or more powers an idle SLIC down between looks
 * even though the build keeps it powered (idle_off_ms 0); at 50 C or less it stays powered again. A call is never
 * powered down by it.
 */
static void test_line_fallback(void) {
  yy_line_config cfg;
  yy_line line;
  yy_thermal th;
  uint8_t msb;
  uint8_t lsb;
  unsigned i;
  yy_line_default_config(&cfg);
  cfg.idle_off_ms = 0u;
  line_init_rested(&line, &cfg);
  yy_thermal_init(&th, NULL);
  CHECK(yy_line_idle_off(&line) == 0u);
  /* Cool: the build's always-on line. After the first wake the SLIC is never powered down. */
  (void)idle_off_steps(&line, 500u);
  CHECK(idle_off_steps(&line, 5000u) == 0u);
  /* 55 C: the fall-back comes on, and the idle line spends most of its time powered down. */
  temp_bytes(55000, &msb, &lsb);
  (void)yy_thermal_sample(&th, true, msb, lsb);
  CHECK(th.fallback && !th.no_ring);
  yy_line_set_idle_fallback(&line, th.fallback ? 500u : 0u);
  CHECK(yy_line_idle_off(&line) == 500u);
  CHECK(idle_off_steps(&line, 6000u) > 600u);
  /* 52 C: inside the hysteresis, still on. 50 C: off, and the line stays powered again. */
  temp_bytes(52000, &msb, &lsb);
  (void)yy_thermal_sample(&th, true, msb, lsb);
  CHECK(th.fallback);
  temp_bytes(50000, &msb, &lsb);
  (void)yy_thermal_sample(&th, true, msb, lsb);
  CHECK(!th.fallback);
  yy_line_set_idle_fallback(&line, th.fallback ? 500u : 0u);
  (void)idle_off_steps(&line, 1000u);
  CHECK(idle_off_steps(&line, 5000u) == 0u);
  /* Off-hook, then the fall-back comes on: the call keeps its power for as long as it lasts. */
  for (i = 0u; i < 100u; i++) (void)yy_line_step(&line, 5u, true, false);
  CHECK(line.offhook && line.slic_on);
  yy_line_set_idle_fallback(&line, 500u);
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, true, false);
    CHECK(line.slic_on);
  }
  /* The fall-back's time is clamped, and the longer of the build's and the fall-back's stands. */
  yy_line_set_idle_fallback(&line, 1u);
  CHECK(yy_line_idle_off(&line) == YY_LINE_FALLBACK_MIN_MS);
  yy_line_set_idle_fallback(&line, 60000u);
  CHECK(yy_line_idle_off(&line) == YY_LINE_FALLBACK_MAX_MS);
  cfg.idle_off_ms = 2000u;
  line_init_rested(&line, &cfg);
  yy_line_set_idle_fallback(&line, 500u);
  CHECK(yy_line_idle_off(&line) == 2000u);
  yy_line_set_idle_fallback(&line, 0u);
  CHECK(yy_line_idle_off(&line) == 2000u);
  yy_line_set_idle_fallback(NULL, 500u);
  CHECK(yy_line_idle_off(NULL) == 0u);
}

/*
 * 60 C: a ring request that begins now is refused; one already ringing is not cut. The line sees only what the
 * gate passes, so with the gate closed RM never rises.
 */
static void test_line_no_new_ring(void) {
  yy_line line;
  yy_ring_gate gate;
  unsigned i;
  bool rang = false;
  line_init_rested(&line, NULL);
  yy_ring_gate_init(&gate);
  for (i = 0u; i < 1000u; i++) (void)yy_line_step(&line, 5u, false, false);
  /* Too warm as the request begins: 10 s of request, no burst. */
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, true, line.ringing));
    CHECK(!line.rm && !line.ringing);
  }
  CHECK(gate.refused == 1u);
  (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, false, GEN, false, line.ringing));
  /* A cool start, then the board crosses 60 C in mid-ring: the ring goes on, gaps included. */
  for (i = 0u; i < 400u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, false, line.ringing));
    rang = rang || line.rm;
  }
  CHECK(rang && line.ringing);
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, true, line.ringing));
    CHECK(line.ringing);
  }
  CHECK(gate.refused == 1u);
  /* That offer ends and another follows at once, still hot: no new ring. */
  (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, false, GEN, true, line.ringing));
  for (i = 0u; i < 1000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, true, line.ringing));
    CHECK(!line.ringing);
  }
  CHECK(gate.refused == 2u);
}

/* No reading on a board that has the sensor: kept cool at once, back to the levels when readings return. */
/* A withdraw and a new offer with no gap in `want`: the generation ends the ring, and the new one is judged as new. */
static void test_ring_generation(void) {
  yy_line line;
  yy_ring_gate gate;
  unsigned i;
  bool rang = false;
  uint32_t gen = 7u;
  line_init_rested(&line, NULL);
  yy_ring_gate_init(&gate);
  for (i = 0u; i < 1000u; i++) (void)yy_line_step(&line, 5u, false, false);
  /* Offer 7, cool, the line idle: it passes at once and rings. */
  CHECK(yy_ring_gate_step(&gate, true, gen, false, line.ringing));
  for (i = 0u; i < 400u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, false, line.ringing));
    rang = rang || line.rm;
  }
  CHECK(rang && line.ringing);
  /* It is withdrawn and offer 8 arrives inside one pass, while the board is too warm: no gap in `want`. */
  gen++;
  (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, true, line.ringing));
  CHECK(!line.ringing);
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, true, line.ringing));
    CHECK(!line.ringing);
    /* RM falls once the stop hold is over, and does not rise again. */
    if (i >= 4u) CHECK(!line.rm);
  }
  CHECK(gate.refused == 1u);
  /* The same in the 15 ms stop hold at the end of a burst: still a new request. */
  line_init_rested(&line, NULL);
  yy_ring_gate_init(&gate);
  gen = 20u;
  for (i = 0u; i < 1000u; i++) (void)yy_line_step(&line, 5u, false, false);
  (void)yy_ring_gate_step(&gate, true, gen, false, line.ringing);
  for (i = 0u; i < 404u; i++) (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, false, line.ringing));
  /* Now about at the end of the first 2 s burst; step until the stop hold begins (F/R forward, RM still high). */
  for (i = 0u; i < 200u && !(line.rm && line.stop_left_ms > 0u); i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, false, line.ringing));
  }
  CHECK(line.rm && line.stop_left_ms > 0u);
  gen++;
  (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, true, line.ringing));
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, gen, true, line.ringing));
    /* The hold finishes (15 ms at most), the ring ends, and it does not come back. */
    if (i >= 4u) CHECK(!line.ringing && !line.rm);
  }
}

static void test_heat_policy(void) {
  yy_thermal th;
  yy_heat_policy p;
  unsigned b;
  yy_thermal_init(&th, NULL);
  /* No sensor (rc15): nothing, whatever the readings say. */
  (void)feed(&th, C(80));
  yy_heat_policy_get(YY_HEAT_NO_SENSOR, true, &th, &p);
  CHECK(!p.fault && !p.too_warm && !p.keep_idle_off && !p.refuse_rings);
  /* Sensor, hot: both on, not a fault. */
  yy_heat_policy_get(YY_HEAT_SENSOR, true, &th, &p);
  CHECK(!p.fault && p.too_warm && p.keep_idle_off && p.refuse_rings);
  /* Sensor, cool: nothing. */
  (void)feed(&th, C(30));
  (void)feed(&th, C(30));
  yy_heat_policy_get(YY_HEAT_SENSOR, true, &th, &p);
  CHECK(!p.fault && !p.too_warm && !p.keep_idle_off && !p.refuse_rings);
  /* Sensor, no poll, or no reading: a fault, both on. */
  yy_heat_policy_get(YY_HEAT_SENSOR, false, NULL, &p);
  CHECK(p.fault && p.keep_idle_off && p.refuse_rings && !p.too_warm);
  yy_thermal_init(&th, NULL);
  yy_heat_policy_get(YY_HEAT_SENSOR, true, &th, &p);
  CHECK(p.fault && p.keep_idle_off && p.refuse_rings);
  /* Unknown board: no reading, so the idle line powers down, but rings are allowed. */
  yy_heat_policy_get(YY_HEAT_UNKNOWN, false, NULL, &p);
  CHECK(p.fault && p.keep_idle_off && !p.refuse_rings && !p.too_warm);
  /* Every board kind, every poll state: a ring is refused only on a board with the sensor. */
  for (b = 0u; b < 3u; b++) {
    yy_heat_policy_get((yy_heat_board)b, b == 1u, &th, &p);
    if (p.refuse_rings) CHECK(b == (unsigned)YY_HEAT_SENSOR);
    if (b != (unsigned)YY_HEAT_NO_SENSOR) CHECK(p.keep_idle_off);
  }
  yy_heat_policy_get(YY_HEAT_SENSOR, true, NULL, NULL);
}

/* An unknown board rings, with the idle line powered down between looks. */
static void test_unknown_board_rings(void) {
  yy_line_config cfg;
  yy_line line;
  yy_ring_gate gate;
  yy_heat_policy p;
  unsigned i;
  unsigned off = 0u;
  bool rang = false;
  yy_heat_policy_get(YY_HEAT_UNKNOWN, false, NULL, &p);
  yy_line_default_config(&cfg);
  cfg.idle_off_ms = 0u;
  yy_line_init(&line, &cfg);
  yy_ring_gate_init(&gate);
  yy_line_set_idle_fallback(&line, p.keep_idle_off ? 500u : 0u);
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, false);
    if (i >= 1000u && !line.slic_on) off++;
  }
  CHECK(off > 500u);
  /* A ring request: after the 4.1 s rest from boot, it rings. */
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, 1u, p.refuse_rings, line.ringing));
    rang = rang || line.rm;
  }
  CHECK(rang);
}

static void test_sensor_fault(void) {
  yy_thermal th;
  int i;
  yy_thermal_init(&th, NULL);
  /* Before the first reading: a fault. */
  CHECK(yy_thermal_sensor_fault(&th) && yy_thermal_keep_idle_off(&th) && yy_thermal_refuse_rings(&th));
  /* A failed first read at boot: still a fault. */
  (void)fail(&th);
  CHECK(yy_thermal_sensor_fault(&th));
  /* A good cool reading: no fault, nothing on. */
  (void)feed(&th, C(30));
  CHECK(!yy_thermal_sensor_fault(&th) && !yy_thermal_keep_idle_off(&th) && !yy_thermal_refuse_rings(&th));
  /* Two failures: the last reading still stands. The third: a fault again. */
  (void)fail(&th);
  (void)fail(&th);
  CHECK(!yy_thermal_sensor_fault(&th));
  (void)fail(&th);
  CHECK(yy_thermal_sensor_fault(&th) && yy_thermal_keep_idle_off(&th) && yy_thermal_refuse_rings(&th));
  for (i = 0; i < 100; i++) (void)fail(&th);
  CHECK(yy_thermal_refuse_rings(&th));
  /* Back at 57 C: the fault clears and the levels decide, with their hysteresis: fall-back on, rings allowed. */
  (void)feed(&th, C(57));
  CHECK(!yy_thermal_sensor_fault(&th) && yy_thermal_keep_idle_off(&th) && !yy_thermal_refuse_rings(&th));
  (void)feed(&th, C(52));
  CHECK(yy_thermal_keep_idle_off(&th));
  (void)feed(&th, C(50));
  CHECK(!yy_thermal_keep_idle_off(&th));
  CHECK(yy_thermal_sensor_fault(NULL) && yy_thermal_keep_idle_off(NULL) && yy_thermal_refuse_rings(NULL));
}

/* The sensor fails in mid-call: the call keeps its power; a ring that was going goes on; no new ring starts. */
static void test_sensor_fault_mid_call(void) {
  yy_line_config cfg;
  yy_line line;
  yy_thermal th;
  yy_ring_gate gate;
  unsigned i;
  bool rang = false;
  yy_line_default_config(&cfg);
  cfg.idle_off_ms = 0u;
  line_init_rested(&line, &cfg);
  yy_thermal_init(&th, NULL);
  yy_ring_gate_init(&gate);
  (void)feed(&th, C(30));
  for (i = 0u; i < 1000u; i++) (void)yy_line_step(&line, 5u, false, false);
  /* Off-hook, in a call. */
  for (i = 0u; i < 100u; i++) (void)yy_line_step(&line, 5u, true, false);
  CHECK(line.offhook && line.slic_on);
  /* Three failed reads: the fault, and the fall-back with it. The call goes on with the SLIC powered. */
  (void)fail(&th);
  (void)fail(&th);
  (void)fail(&th);
  CHECK(yy_thermal_sensor_fault(&th));
  for (i = 0u; i < 4000u; i++) {
    yy_line_set_idle_fallback(&line, yy_thermal_keep_idle_off(&th) ? 500u : 0u);
    (void)yy_line_step(&line, 5u, true, yy_ring_gate_step(&gate, false, GEN, yy_thermal_refuse_rings(&th), line.ringing));
    CHECK(line.offhook && line.slic_on);
  }
  /* Hung up: the idle line now powers down between looks. */
  for (i = 0u; i < 400u; i++) (void)yy_line_step(&line, 5u, false, false);
  CHECK(!line.offhook);
  {
    unsigned off = 0u;
    for (i = 0u; i < 1200u; i++) {
      (void)yy_line_step(&line, 5u, false, false);
      if (!line.slic_on) off++;
    }
    CHECK(off > 600u);
  }
  /* A ring request while the fault stands: held back. */
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, yy_thermal_refuse_rings(&th), line.ringing));
    CHECK(!line.rm);
  }
  /* The sensor answers again, cool: the same request now rings. */
  (void)feed(&th, C(30));
  yy_line_set_idle_fallback(&line, yy_thermal_keep_idle_off(&th) ? 500u : 0u);
  for (i = 0u; i < 2000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, yy_thermal_refuse_rings(&th), line.ringing));
    rang = rang || line.rm;
  }
  CHECK(rang);
  /* And the sensor fails in mid-ring: the ring goes on. */
  (void)fail(&th);
  (void)fail(&th);
  (void)fail(&th);
  for (i = 0u; i < 1000u; i++) {
    (void)yy_line_step(&line, 5u, false, yy_ring_gate_step(&gate, true, GEN, yy_thermal_refuse_rings(&th), line.ringing));
    CHECK(line.ringing);
  }
}

int main(void) {
  test_conversion();
  test_fallback_enters_at_55_and_clears_at_50();
  test_no_ring_and_hot_levels();
  test_no_ring_needs_two_readings();
  test_three_failures_are_no_reading();
  test_without_a_reading_the_fallback_cannot_act();
  test_config_and_log();
  test_random_walk();
  test_ring_gate();
  test_line_fallback();
  test_line_no_new_ring();
  test_ring_generation();
  test_heat_policy();
  test_unknown_board_rings();
  test_sensor_fault();
  test_sensor_fault_mid_call();
  printf("thermal_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
