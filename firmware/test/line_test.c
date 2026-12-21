/* Host test for the hook-switch, SLIC power and ring cadence logic in src/line.c. No GPIO, no board. */
#include "yy_line.h"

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

#define STEP_MS 5u

/* How long F/R has been continuously forward while RM is high. Reset whenever F/R reverses or RM is low. */
static uint32_t g_forward_ms;

typedef struct tally {
  uint32_t rm_ms;
  uint32_t on_ms;
  /* Longest time RM stayed high after the logic reported off-hook. */
  uint32_t rm_after_offhook_ms;
} tally;

/* One sample, with every invariant from the pin map checked on the way. */
static yy_line_event step(yy_line *line, bool shk, bool ring, tally *t) {
  bool rm_before = line->rm;
  bool fr_before = line->fr;
  bool on_before = line->slic_on;
  yy_line_event e = yy_line_step(line, STEP_MS, shk, ring);
  /* Ring mode only with the SLIC powered. */
  if (line->rm) CHECK(line->slic_on);
  /* Ring mode is never switched off while F/R is still reversed: F/R goes forward first, then RM. */
  if (rm_before && !line->rm) CHECK(fr_before && line->fr);
  /*
   * And F/R has been forward for more than 10 ms by the time RM falls, on every path. The interval that just
   * passed was spent at the levels the pins had before this step, so only those count.
   */
  if (rm_before && fr_before) g_forward_ms += STEP_MS;
  else g_forward_ms = 0u;
  if (rm_before && !line->rm) CHECK(g_forward_ms > 10u);
  /* At rest the SLIC is in forward mode. */
  if (!line->rm) CHECK(line->fr);
  /* The SLIC is not powered down in ring mode or with the handset up. */
  if (on_before && !line->slic_on) CHECK(!rm_before && !line->offhook);
  if (line->offhook) CHECK(line->slic_on);
  if (t != NULL) {
    /* Time actually spent with the pin high: the level it had during the interval, not after it. */
    if (rm_before) t->rm_ms += STEP_MS;
    if (on_before) t->on_ms += STEP_MS;
  }
  return e;
}

static yy_line_event run(yy_line *line, uint32_t ms, bool shk, bool ring, tally *t) {
  yy_line_event last = YY_LINE_NONE;
  uint32_t at;
  for (at = 0u; at < ms; at += STEP_MS) {
    yy_line_event e = step(line, shk, ring, t);
    if (e != YY_LINE_NONE) last = e;
  }
  return last;
}

/* Runs until the SLIC is powered and past its ignore time, so a test can start from a known point. */
static void until_awake(yy_line *line, bool ring) {
  int guard = 0;
  while (!line->slic_on && guard++ < 1000) (void)step(line, false, ring, NULL);
  (void)run(line, line->cfg.wake_ignore_ms, false, ring, NULL);
}

static yy_line_config always_on(void) {
  yy_line_config cfg;
  yy_line_default_config(&cfg);
  cfg.idle_off_ms = 0u;
  return cfg;
}

static void test_boot_and_idle_power(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  line_init_rested(&line, NULL);
  /* Before the first step the SLIC is off and the control pins are at rest. */
  CHECK(!line.slic_on && !line.rm && line.fr && !line.offhook);
  /* Idle for ten seconds: powered only for short looks, never ringing, no hook events. */
  CHECK(run(&line, 10000u, false, false, &t) == YY_LINE_NONE);
  CHECK(t.rm_ms == 0u);
  CHECK(t.on_ms > 1500u && t.on_ms < 3000u);
  /* Each look is at least the 100 ms ignore time plus a debounced sample, with RM low and F/R high throughout. */
  {
    uint32_t look = 0u;
    uint32_t at;
    line_init_rested(&line, NULL);
    for (at = 0u; at < 1000u; at += STEP_MS) {
      (void)step(&line, false, false, NULL);
      CHECK(!line.rm && line.fr);
      if (line.slic_on) look += STEP_MS;
      else if (look > 0u) break;
    }
    CHECK(look >= 100u + 10u && look <= 160u);
  }
}

static void test_wake_ignore(void) {
  yy_line line;
  uint32_t at;
  line_init_rested(&line, NULL);
  (void)step(&line, false, false, NULL);
  CHECK(line.slic_on);
  /* SHK is not believed for the first 100 ms after power-up, whatever it says. */
  for (at = 0u; at < 100u; at += STEP_MS) CHECK(step(&line, true, false, NULL) == YY_LINE_NONE);
  CHECK(!line.offhook);
  /* After that, 10 ms of high is off-hook. */
  CHECK(run(&line, 10u, true, false, NULL) == YY_LINE_OFFHOOK);
  CHECK(line.offhook && line.slic_on);
}

static void test_offhook_from_powered_down(void) {
  yy_line line;
  uint32_t waited = 0u;
  line_init_rested(&line, NULL);
  /* Get into the powered-down part of the idle cycle. */
  (void)run(&line, 200u, false, false, NULL);
  CHECK(!line.slic_on);
  /* Handset lifted while the SLIC is off. SHK reads low until it is powered; model that. */
  while (!line.offhook && waited < 2000u) {
    (void)step(&line, line.slic_on, false, NULL);
    waited += STEP_MS;
  }
  CHECK(line.offhook);
  /* Worst case is one off period, the ignore time and the debounce. */
  CHECK(waited <= 500u + 100u + 10u + 2u * STEP_MS);
}

static void test_hook(void) {
  yy_line line;
  line_init_rested(&line, NULL);
  until_awake(&line, false);
  /* A glitch shorter than the off-hook time is ignored. */
  CHECK(run(&line, 5u, true, false, NULL) == YY_LINE_NONE);
  CHECK(run(&line, 5u, false, false, NULL) == YY_LINE_NONE);
  CHECK(!line.offhook);
  CHECK(run(&line, 10u, true, false, NULL) == YY_LINE_OFFHOOK);
  /* A hook flash or rotary pulse does not hang up, and the SLIC stays powered through it. */
  CHECK(!yy_line_loop_open(&line));
  CHECK(run(&line, 500u, false, false, NULL) == YY_LINE_NONE);
  /* The loop is open throughout, from the first sample: the kit stops sending the handset's sound then. */
  CHECK(yy_line_loop_open(&line));
  CHECK(run(&line, 50u, true, false, NULL) == YY_LINE_NONE);
  CHECK(line.offhook && line.slic_on);
  CHECK(!yy_line_loop_open(&line));
  CHECK(run(&line, 5u, false, false, NULL) == YY_LINE_NONE);
  CHECK(yy_line_loop_open(&line));
  CHECK(run(&line, 590u, false, false, NULL) == YY_LINE_NONE);
  CHECK(yy_line_loop_open(&line));
  CHECK(run(&line, 5u, false, false, NULL) == YY_LINE_ONHOOK);
  CHECK(!line.offhook);
  /* Hung up is not "loop open": there is no call to protect. */
  CHECK(!yy_line_loop_open(&line) && !yy_line_loop_open(NULL));
  /* Hung up: one more look, then powered down. */
  (void)run(&line, 100u, false, false, NULL);
  CHECK(!line.slic_on);
  /* A long call does not end by itself. */
  line_init_rested(&line, NULL);
  until_awake(&line, false);
  (void)run(&line, 10u, true, false, NULL);
  CHECK(run(&line, 600000u, true, false, NULL) == YY_LINE_NONE);
  CHECK(line.offhook);
}

static void test_cadence_and_duty(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  uint32_t toggles = 0u;
  uint32_t at;
  bool prev = true;
  line_init_rested(&line, NULL);
  /* A ring request wakes the SLIC, waits out the ignore time, then starts the burst. */
  (void)step(&line, false, true, NULL);
  CHECK(line.slic_on && !line.rm);
  for (at = 0u; at < 100u; at += STEP_MS) {
    (void)step(&line, false, true, NULL);
    CHECK(!line.rm);
  }
  /* Burst: 2 s of ring mode. F/R toggles at 20 Hz and is forward for the last 15 ms before RM drops. */
  for (at = 0u; at < 2000u; at += STEP_MS) {
    (void)step(&line, false, true, NULL);
    CHECK(line.rm);
    if (line.fr != prev) toggles++;
    prev = line.fr;
    if (at >= 1985u) CHECK(line.fr);
  }
  CHECK(toggles >= 78u && toggles <= 81u);
  /* Then 4.1 s quiet, SLIC still powered so the next burst needs no wake. */
  for (at = 0u; at < 4100u; at += STEP_MS) {
    (void)step(&line, false, true, NULL);
    CHECK(!line.rm && line.fr && line.slic_on);
  }
  /* The next burst starts once the rest owed for the last one (twice its length) has been served. */
  (void)step(&line, false, true, NULL);
  (void)step(&line, false, true, NULL);
  CHECK(line.rm);

  /* Duty over four whole cycles stays at or under one third. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 24000u, false, true, &t);
  CHECK(t.rm_ms <= 8000u + STEP_MS);
  CHECK(t.rm_ms >= 7900u);
}

static void test_duty_clamp(void) {
  yy_line line;
  yy_line_config cfg;
  tally t = {0u, 0u, 0u};
  yy_line_default_config(&cfg);
  /* A burst over two seconds or a cap over 35 s cannot be configured. */
  cfg.ring_on_ms = 3000u;
  cfg.ring_cap_ms = 60000u;
  line_init_rested(&line, &cfg);
  CHECK(line.cfg.ring_on_ms == 2000u && line.cfg.ring_off_ms == 4100u && line.cfg.ring_cap_ms == 35000u);
  cfg.ring_on_ms = 1500u;
  cfg.ring_off_ms = 500u;
  cfg.ring_cap_ms = 35000u;
  cfg.wake_ignore_ms = 5u;
  cfg.ring_stop_ms = 1u;
  line_init_rested(&line, &cfg);
  /* The gap is 4.1 seconds at least, however short the burst. */
  CHECK(line.cfg.ring_off_ms == 4100u);
  /* The pin map's minimums cannot be configured away. */
  CHECK(line.cfg.wake_ignore_ms == 100u);
  CHECK(line.cfg.ring_stop_ms > 10u);
  until_awake(&line, true);
  (void)run(&line, 27000u, false, true, &t);
  CHECK(t.rm_ms <= 9000u + STEP_MS);
}

static void test_ring_trip_in_burst(void) {
  yy_line line;
  uint32_t at;
  uint32_t rm_after = 0u;
  yy_line_event seen = YY_LINE_NONE;
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  /* On-hook ringing: SHK shows short spikes, well under half the window. Must not trip. */
  for (at = 0u; at < 1000u; at += STEP_MS) {
    bool spike = (at % 50u) >= 40u;
    CHECK(step(&line, spike, true, NULL) == YY_LINE_NONE);
  }
  CHECK(line.rm && !line.offhook);
  /* Handset lifted mid-burst: SHK mostly high. Trips within two windows. */
  for (at = 0u; at < 400u && seen == YY_LINE_NONE; at += STEP_MS) {
    bool high = (at % 50u) < 40u;
    seen = step(&line, high, true, NULL);
  }
  CHECK(seen == YY_LINE_OFFHOOK);
  CHECK(line.offhook && !line.ringing && line.ring_trips == 1u);
  /* F/R is forward at once. RM follows more than 10 ms later and well inside 500 ms. */
  CHECK(line.fr && line.rm);
  while (line.rm && rm_after < 1000u) {
    (void)step(&line, true, true, NULL);
    rm_after += STEP_MS;
  }
  CHECK(rm_after > 10u && rm_after <= 20u);
  /* The ring request may still be up for a moment. The line stays quiet and the call stays up. */
  CHECK(run(&line, 3000u, true, true, NULL) == YY_LINE_NONE);
  CHECK(!line.rm && line.offhook);
}

static void test_answer_in_gap_and_settle(void) {
  yy_line line;
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 2000u, false, true, NULL);
  /* Just after the burst SHK is ignored while the line settles. */
  CHECK(run(&line, 55u, true, true, NULL) == YY_LINE_NONE);
  CHECK(!line.offhook);
  CHECK(run(&line, 40u, true, true, NULL) == YY_LINE_OFFHOOK);
  CHECK(line.offhook && !line.rm);
}

static void test_no_ring_into_lifted_handset(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  line_init_rested(&line, NULL);
  /* The handset is already up when a ring is offered: off-hook is reported and RM never goes high. */
  CHECK(run(&line, 400u, true, true, &t) == YY_LINE_OFFHOOK);
  CHECK(t.rm_ms == 0u);
}

static void test_cap_withdraw_and_rearm(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  uint32_t rm_after = 0u;
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 36000u, false, true, NULL);
  CHECK(line.capped && !line.rm && !line.ringing && line.ring_caps == 1u);
  /* Still requested: stays silent, and the idle power cycle resumes. */
  (void)run(&line, 20000u, false, true, &t);
  CHECK(t.rm_ms == 0u);
  CHECK(t.on_ms < 8000u);
  /* Dropped and raised again: rings again. */
  (void)run(&line, 10u, false, false, NULL);
  CHECK(!line.capped);
  t.rm_ms = 0u;
  (void)run(&line, 400u, false, true, &t);
  CHECK(t.rm_ms > 0u && line.rm);
  /* Withdrawn mid-burst: F/R forward on the next sample, RM low after the hold, then back to idle. */
  (void)step(&line, false, false, NULL);
  CHECK(line.fr && line.rm);
  while (line.rm && rm_after < 1000u) {
    (void)step(&line, false, false, NULL);
    rm_after += STEP_MS;
  }
  CHECK(rm_after > 10u && rm_after <= 20u);
  (void)run(&line, 300u, false, false, NULL);
  CHECK(!line.slic_on);
}

/* The same invariants as step(), for a step of any length. */
static void late_step(yy_line *line, uint32_t ms, bool shk, bool ring) {
  bool rm_before = line->rm;
  bool fr_before = line->fr;
  (void)yy_line_step(line, ms, shk, ring);
  /* The pins held their old levels for the whole of a late step, so all of it counts. */
  if (rm_before && fr_before) g_forward_ms += ms;
  else g_forward_ms = 0u;
  if (rm_before && !line->rm) CHECK(fr_before && line->fr && g_forward_ms > 10u);
}

static void test_late_steps_keep_the_stop_order(void) {
  yy_line line;
  uint32_t late;
  uint32_t at;
  /* The line task is held up for 10 to 50 ms at every point near the end of a burst. F/R still leads RM. */
  for (late = 10u; late <= 50u; late += 5u) {
    for (at = 1900u; at <= 2000u; at += 5u) {
      uint32_t guard = 0u;
      line_init_rested(&line, NULL);
      until_awake(&line, true);
      (void)run(&line, at, false, true, NULL);
      late_step(&line, late, false, true);
      while (line.rm && guard++ < 100u) late_step(&line, STEP_MS, false, true);
      CHECK(!line.rm && line.fr);
    }
  }
  /* The same when the delay lands on a withdrawal or a ring-trip. */
  for (late = 10u; late <= 50u; late += 10u) {
    uint32_t guard = 0u;
    line_init_rested(&line, NULL);
    until_awake(&line, true);
    (void)run(&line, 700u, false, true, NULL);
    late_step(&line, late, false, false);
    while (line.rm && guard++ < 100u) late_step(&line, late, false, false);
    CHECK(!line.rm && line.fr);
    guard = 0u;
    line_init_rested(&line, NULL);
    until_awake(&line, true);
    (void)run(&line, 700u, false, true, NULL);
    while (!line.offhook && guard++ < 100u) late_step(&line, late, true, true);
    CHECK(line.offhook);
    guard = 0u;
    while (line.rm && guard++ < 100u) late_step(&line, late, true, true);
    CHECK(!line.rm && line.fr);
  }
}

/* Ring-mode time in the worst six-second window of a run, sliding in 5 ms steps. */
static uint32_t g_trace[20000];
static uint32_t worst_window(uint32_t steps) {
  uint32_t window = 6000u / STEP_MS;
  uint32_t sum = 0u;
  uint32_t worst = 0u;
  uint32_t i;
  for (i = 0u; i < steps; i++) {
    sum += g_trace[i];
    if (i >= window) sum -= g_trace[i - window];
    if (sum > worst) worst = sum;
  }
  return worst;
}

/* Runs a minute with `want(at)` deciding the ring request, and records when RM was really high. */
static uint32_t traced_minute(yy_line *line, bool (*want)(uint32_t at)) {
  uint32_t i;
  uint32_t total = 0u;
  for (i = 0u; i < 12000u; i++) {
    bool rm_before = line->rm;
    (void)step(line, false, want(i * STEP_MS), NULL);
    g_trace[i] = rm_before ? STEP_MS : 0u;
    total += g_trace[i];
  }
  return total;
}

static bool want_always(uint32_t at) {
  (void)at;
  return true;
}
static bool want_dropped_every_2100(uint32_t at) { return (at % 2100u) != 0u; }
static bool want_one_second_tests(uint32_t at) { return (at % 1000u) < 990u; }
static bool want_short_stabs(uint32_t at) { return (at % 700u) > 20u; }
/* A caller who hangs up 1.3 s into the first burst and rings straight back. */
static bool want_redial(uint32_t at) { return at < 1300u || at > 1320u; }

static void test_duty_holds_across_requests(void) {
  static bool (*const patterns[])(uint32_t) = {want_always, want_dropped_every_2100, want_one_second_tests,
                                               want_short_stabs, want_redial};
  yy_line line;
  tally t = {0u, 0u, 0u};
  unsigned p;
  /*
   * Whatever is done to the ring request, ring mode never takes more than a third of a minute, and no six-second
   * window anywhere in it holds more than one full burst (plus one step of rounding).
   */
  for (p = 0u; p < sizeof patterns / sizeof patterns[0]; p++) {
    uint32_t total;
    line_init_rested(&line, NULL);
    until_awake(&line, true);
    total = traced_minute(&line, patterns[p]);
    CHECK(total * 3u <= 60000u + 3u * STEP_MS);
    CHECK(worst_window(12000u) <= 2000u + STEP_MS);
  }
  /* An uninterrupted ring still gets its full bursts, six of them before the 35 s cap: ordinary ringing is not starved. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  CHECK(traced_minute(&line, want_always) >= 6u * 2000u - 6u * STEP_MS);
  /* The cap, then an immediate new request, still waits out the rest owed. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 35000u - 2000u, false, true, NULL);
  t.rm_ms = 0u;
  (void)run(&line, 2500u, false, true, &t);
  (void)step(&line, false, false, &t);
  (void)run(&line, 3000u, false, true, &t);
  CHECK(t.rm_ms <= 2000u + STEP_MS);
}

/*
 * A caller that is late at every step, by up to just under the guard's 150 ms. The pins are held for the real
 * time, so that is what is measured here, to the millisecond: `g_real[t]` is whether RM was high during
 * millisecond t.
 */
static uint8_t g_real[70000];
static uint32_t slow_minute(yy_line *line, uint32_t fixed_ms, uint32_t *longest) {
  uint32_t t = 0u;
  uint32_t seed = 12345u;
  uint32_t run_len = 0u;
  uint32_t sum = 0u;
  uint32_t worst = 0u;
  uint32_t i;
  *longest = 0u;
  while (t < 60000u) {
    uint32_t ms = fixed_ms;
    bool rm_before = line->rm;
    if (ms == 0u) {
      seed = seed * 1103515245u + 12345u;
      ms = 5u + (seed >> 16) % 136u;
    }
    late_step(line, ms, false, true);
    for (i = 0u; i < ms; i++) g_real[t + i] = rm_before ? 1u : 0u;
    t += ms;
  }
  for (i = 0u; i < 60000u; i++) {
    run_len = g_real[i] ? run_len + 1u : 0u;
    if (run_len > *longest) *longest = run_len;
    sum += g_real[i];
    if (i >= 6000u) sum -= g_real[i - 6000u];
    if (sum > worst) worst = sum;
  }
  return worst;
}

static void test_duty_holds_for_a_slow_caller(void) {
  static const uint32_t steps[] = {20u, 50u, 60u, 100u, 140u, 0u};
  yy_line line;
  unsigned i;
  for (i = 0u; i < sizeof steps / sizeof steps[0]; i++) {
    uint32_t late = steps[i] == 0u ? 140u : steps[i];
    uint32_t longest;
    uint32_t worst;
    line_init_rested(&line, NULL);
    until_awake(&line, true);
    worst = slow_minute(&line, steps[i], &longest);
    /* A burst overruns by at most one late step to notice its end and one more to finish the stop hold. */
    CHECK(longest >= 1900u && longest <= 2000u + 2u * late);
    /* And the rest that follows is long enough that no six-second window holds more than that one burst. */
    CHECK(worst <= 2000u + 2u * late);
  }
}

static void test_a_very_late_step_ends_the_burst(void) {
  static const uint32_t jumps[] = {150u, 1000u, 3990u, 4000u, 5000u, 6000u, 11000u, 60000u, 4000000u};
  yy_line line;
  unsigned i;
  uint32_t at;
  /* However long a step took, a burst in progress never outlasts its two seconds by more than that step. */
  for (i = 0u; i < sizeof jumps / sizeof jumps[0]; i++) {
    for (at = 0u; at <= 1900u; at += 475u) {
      uint32_t guard = 0u;
      uint32_t held = 0u;
      line_init_rested(&line, NULL);
      until_awake(&line, true);
      (void)run(&line, at + STEP_MS, false, true, NULL);
      CHECK(line.rm);
      late_step(&line, jumps[i], false, true);
      while (line.rm && guard++ < 500u) {
        late_step(&line, STEP_MS, false, true);
        held += STEP_MS;
      }
      CHECK(!line.rm && line.fr);
      if (at + STEP_MS + jumps[i] >= 1985u) {
        /* The jump reached the end of the burst or passed it: RM is gone within the stop hold after it. */
        CHECK(held <= 20u);
      } else {
        /* The jump fell inside the burst, which then ends at its ordinary time. */
        CHECK(at + STEP_MS + jumps[i] + held <= 2000u + 2u * STEP_MS);
      }
    }
  }
}

static void test_the_cap_runs_on_real_time(void) {
  yy_line line;
  uint32_t t;
  uint32_t last_rm = 0u;
  uint32_t trips;
  /* A slow caller: 100 ms steps. The request stops driving the line 35 s after it began, by the clock. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  for (t = 0u; t < 60000u; t += 100u) {
    late_step(&line, 100u, false, true);
    if (line.rm) last_rm = t + 100u;
  }
  CHECK(line.capped && last_rm >= 30000u && last_rm <= 35000u + 200u);
  /* The guard takes the pins once in every burst. The cap still counts from the start of the request. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  last_rm = 0u;
  trips = 0u;
  for (t = 0u; t < 120000u; t += STEP_MS) {
    bool was = line.rm;
    (void)step(&line, false, true, NULL);
    if (line.rm) last_rm = t;
    if (line.rm && was && line.burst_ms >= 1000u) {
      yy_line_force_rest(&line);
      trips++;
    }
  }
  CHECK(trips >= 3u && line.capped);
  CHECK(last_rm <= 35000u + 200u);
}

static void test_the_three_call_form(void) {
  yy_line line;
  uint32_t t;
  /* A platform that reports the RM pin itself. Passes it cannot step still count towards the cap. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 1000u, false, true, NULL);
  CHECK(line.rm && line.ringing);
  /* The guard has the pins for 34.5 s (absurdly long; the point is the arithmetic). The pin fell at once. */
  yy_line_account(&line, 5u, 5u, false);
  for (t = 0u; t < 34500u; t += 5u) {
    yy_line_account(&line, 5u, 0u, false);
    yy_line_wait(&line, 5u);
  }
  yy_line_force_rest(&line);
  /* The request began 35.5 s ago: it is over, though the line logic was stepped for only one of them. */
  for (t = 0u; t < 3000u; t += 5u) {
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, 0u, false);
    CHECK(!line.rm);
  }
  CHECK(line.capped);
  /*
   * The pin, not the logic's belief, decides the rest owed. The logic thinks RM fell; the pin stayed high another
   * 180 ms (a drop held over, or the guard finishing a stop while the task was stalled).
   */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  for (t = 0u; t < 1900u; t += 5u) {
    bool was = line.rm;
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, was ? 5u : 0u, line.rm);
  }
  CHECK(line.rm && line.burst_ms >= 1890u);
  /*
   * One pass covers a two-second stall: the pin was high for the first 180 ms of it and low for the rest. The
   * account comes first, as in the device's line task, and then the logic is told the guard took the pins.
   */
  yy_line_account(&line, 2000u, 180u, false);
  yy_line_force_rest(&line);
  /* Owed: twice the real 2075 ms or so, less the 1820 ms already rested. Not the full gap less two seconds. */
  CHECK(line.cooldown_ms >= 2u * 2070u - 1820u && line.cooldown_ms <= 2u * 2085u - 1820u);
  /* With the pin still high the stretch is not over, and no new burst may start however the logic stands. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  for (t = 0u; t < 8000u; t += 5u) {
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, 5u, true);
  }
  CHECK(line.burst_ms >= 7990u);
  yy_line_account(&line, 5u, 0u, false);
  CHECK(line.cooldown_ms >= 2u * 7990u);
  /*
   * The guard finishes a stop after this pass has already read the pin high: the claim then says REGAINED with
   * the burst still open. Its tail arrives with the next account, and the rest is owed for the whole of it.
   */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  for (t = 0u; t < 1990u; t += 5u) {
    bool was = line.rm;
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, was ? 5u : 0u, line.rm);
  }
  CHECK(line.rm && line.burst_ms >= 1975u);
  yy_line_account(&line, 5u, 5u, true);
  yy_line_force_rest(&line);
  CHECK(line.burst_ms >= 1980u);
  (void)yy_line_advance(&line, 5u, false, true);
  /* 180 ms later: the pin was high for 160 ms of it. */
  yy_line_account(&line, 180u, 160u, false);
  CHECK(line.burst_ms == 0u);
  CHECK(line.cooldown_ms >= 2u * (1980u + 160u) - 20u);
  yy_line_account(NULL, 5u, 0u, false);
  yy_line_wait(NULL, 5u);
  CHECK(yy_line_advance(NULL, 5u, false, false) == YY_LINE_NONE);
}

static void test_forced_rest_after_the_guard(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  uint32_t at;
  /* Mid-burst, the board's guard takes the pins to rest and powers the SLIC down. The logic is told. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 800u, false, true, NULL);
  CHECK(line.rm && line.slic_on);
  yy_line_force_rest(&line);
  CHECK(!line.rm && line.fr && !line.slic_on);
  /* It powers up again in the ordinary way: SHK is ignored for 100 ms, whatever it reads. */
  (void)step(&line, false, true, NULL);
  CHECK(line.slic_on && !line.rm);
  for (at = 0u; at < 100u; at += STEP_MS) {
    CHECK(step(&line, true, true, NULL) == YY_LINE_NONE);
    CHECK(!line.rm && !line.offhook);
  }
  /* And the interrupted burst still earned its rest: no ring mode for a full gap. */
  (void)run(&line, 3800u, false, true, &t);
  CHECK(t.rm_ms == 0u);
  (void)run(&line, 500u, false, true, &t);
  CHECK(t.rm_ms > 0u);
  /* During a call the hook state is kept, and the short loss of power is not read as a hangup. */
  line_init_rested(&line, NULL);
  until_awake(&line, false);
  CHECK(run(&line, 20u, true, false, NULL) == YY_LINE_OFFHOOK);
  yy_line_force_rest(&line);
  CHECK(line.offhook);
  CHECK(run(&line, 150u, false, false, NULL) == YY_LINE_NONE);
  CHECK(line.offhook && line.slic_on);
  CHECK(run(&line, 1000u, true, false, NULL) == YY_LINE_NONE);
  CHECK(line.offhook);
  /* Idle: a look at the hook switch that was cut short starts again with the full ignore time. */
  line_init_rested(&line, NULL);
  (void)step(&line, false, false, NULL);
  (void)run(&line, 50u, false, false, NULL);
  yy_line_force_rest(&line);
  (void)step(&line, false, false, NULL);
  for (at = 0u; at < 100u; at += STEP_MS) CHECK(step(&line, true, false, NULL) == YY_LINE_NONE);
  CHECK(!line.offhook);
  CHECK(run(&line, 10u, true, false, NULL) == YY_LINE_OFFHOOK);
  yy_line_force_rest(NULL);
}

static void test_no_burst_starts_into_a_lifted_handset(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  uint32_t at;
  yy_line_event e = YY_LINE_NONE;
  /*
   * The sixth review's case. In the gap, with a little rest still owed, the guard takes the pins; the handset
   * goes up meanwhile. After the hand-back SHK is ignored for the wake time, so the lift has not been seen when
   * the ring cycle comes round to its next burst. That burst must not start.
   */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 5900u, false, true, NULL);
  CHECK(line.ringing && !line.rm && line.cooldown_ms > 0u && line.cooldown_ms < 300u);
  yy_line_force_rest(&line);
  for (at = 0u; at < 600u && e == YY_LINE_NONE; at += STEP_MS) {
    e = step(&line, true, true, &t);
    CHECK(!line.rm);
  }
  CHECK(e == YY_LINE_OFFHOOK && line.offhook && line.capped && !line.ringing);
  CHECK(t.rm_ms == 0u);
  /* The same with no guard: lifted on the very step the gap ends. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 2100u, false, true, NULL);
  CHECK(!line.rm);
  line.pending_ms = 0u;
  while (line.ringing && line.cycle_ms < 5990u) (void)step(&line, false, true, NULL);
  t.rm_ms = 0u;
  e = YY_LINE_NONE;
  for (at = 0u; at < 100u && e == YY_LINE_NONE; at += STEP_MS) e = step(&line, true, true, &t);
  CHECK(e == YY_LINE_OFFHOOK && t.rm_ms == 0u);
  /* One off-hook sample that goes away only delays the burst. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 5990u, false, true, NULL);
  (void)step(&line, true, true, NULL);
  t.rm_ms = 0u;
  (void)run(&line, 500u, false, true, &t);
  CHECK(t.rm_ms > 0u && !line.offhook);
}

static uint8_t g_six[9000];

/* Most ring mode, in ms, in any six seconds of a 45 s trace of 5 ms steps. */
static uint32_t worst_six_seconds(void) {
  uint32_t i;
  uint32_t sum = 0u;
  uint32_t worst = 0u;
  for (i = 0u; i < 9000u; i++) {
    sum += g_six[i];
    if (i >= 1200u) sum -= g_six[i - 1200u];
    if (sum > worst) worst = sum;
  }
  return worst * STEP_MS;
}

static void test_six_second_windows_for_every_cadence(void) {
  static const uint16_t on[] = {200u, 500u, 1000u, 1400u, 1500u, 1900u, 2000u};
  static const uint16_t off[] = {0u, 400u, 3000u, 4000u, 5000u};
  unsigned a;
  unsigned b;
  unsigned mode;
  for (a = 0u; a < sizeof on / sizeof on[0]; a++) {
    for (b = 0u; b < sizeof off / sizeof off[0]; b++) {
      /* A steady request; one withdrawn and re-made every 2.3 s; one re-made every 700 ms. */
      for (mode = 0u; mode < 3u; mode++) {
        yy_line line;
        yy_line_config cfg;
        uint32_t i;
        uint32_t period = mode == 1u ? 2300u : 700u;
        yy_line_default_config(&cfg);
        cfg.ring_on_ms = on[a];
        cfg.ring_off_ms = off[b];
        line_init_rested(&line, &cfg);
        for (i = 0u; i < 9000u; i++) {
          uint32_t at = i * STEP_MS;
          bool want = mode == 0u || at % period >= 100u;
          (void)yy_line_step(&line, STEP_MS, false, want);
          g_six[i] = line.rm ? 1u : 0u;
        }
        /* About a third: the burst, and the stop hold's few milliseconds. */
        CHECK(worst_six_seconds() <= 2000u + 20u);
        if (mode == 0u) CHECK(worst_six_seconds() >= on[a]);
      }
    }
  }
}

static void test_a_refused_rise_is_not_granted_into_a_lift(void) {
  yy_line line;
  uint32_t t;
  yy_line_event e = YY_LINE_NONE;
  /*
   * The seventh review's case. The logic asks for RM while the SLIC is, on the pin's own clock, a few milliseconds
   * short of awake: SHK is masked, and the pin module refuses the rise. On the next pass SHK is valid and reads
   * off-hook. The request for RM must be taken back, not left standing for the pin module to grant.
   */
  line_init_rested(&line, NULL);
  (void)yy_line_advance_valid(&line, 5u, false, false, true);
  yy_line_account(&line, 5u, 0u, false);
  CHECK(line.slic_on && !line.rm);
  /* The logic's own 100 ms pass. The samples are still blind, so it does not ask. */
  for (t = 0u; t < 120u; t += 5u) {
    (void)yy_line_advance_valid(&line, 5u, false, false, true);
    yy_line_account(&line, 5u, 0u, false);
    CHECK(!line.rm);
  }
  /* One valid on-hook sample: it asks. The pin stays low (refused, or simply not written yet). */
  (void)yy_line_advance_valid(&line, 5u, false, true, true);
  yy_line_account(&line, 5u, 0u, false);
  CHECK(line.rm);
  /* The handset is up on the next sample. */
  for (t = 0u; t < 50u && e == YY_LINE_NONE; t += 5u) {
    e = yy_line_advance_valid(&line, 5u, true, true, true);
    yy_line_account(&line, 5u, 0u, false);
    CHECK(!line.rm);
  }
  CHECK(e == YY_LINE_OFFHOOK && line.offhook && !line.ringing);
  /* Refused and then blind again (the guard powered the SLIC down): the request is taken back just the same. */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 150u; t += 5u) {
    (void)yy_line_advance_valid(&line, 5u, false, true, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  CHECK(line.rm && line.ringing);
  (void)yy_line_advance_valid(&line, 5u, true, false, true);
  CHECK(!line.rm && !line.offhook);
  /* A refusal with the handset down costs nothing: the pin rises a pass later and the burst is an ordinary one. */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 150u; t += 5u) {
    (void)yy_line_advance_valid(&line, 5u, false, true, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  CHECK(line.rm);
  for (t = 0u; t < 1000u; t += 5u) {
    (void)yy_line_advance_valid(&line, 5u, false, true, true);
    yy_line_account(&line, 5u, 5u, true);
    CHECK(line.rm);
  }
  /* A request never granted at all runs out with its burst, and nothing is owed for it. */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 2200u; t += 5u) {
    (void)yy_line_advance_valid(&line, 5u, false, true, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  CHECK(!line.rm && line.ringing && line.cooldown_ms == 0u && line.stop_left_ms == 0u);
  /*
   * The eighth review's case: the rise is refused and the request ends on the next pass (withdrawn here). RM must
   * not be left asked-for through a stop hold, where the pin module could grant it into a ring that is over.
   */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 150u && !line.rm; t += 5u) {
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  CHECK(line.rm && line.ringing);
  (void)yy_line_advance(&line, 5u, false, false);
  CHECK(!line.rm && line.fr && !line.ringing && line.stop_left_ms == 0u);
  for (t = 0u; t < 100u; t += 5u) {
    yy_line_account(&line, 5u, 0u, false);
    (void)yy_line_advance(&line, 5u, false, false);
    CHECK(!line.rm);
  }
  /* The same when the handset is found up by the idle debounce path's rule (a lift ends the request). */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 150u && !line.rm; t += 5u) {
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  CHECK(line.rm);
  for (t = 0u; t < 40u; t += 5u) {
    (void)yy_line_advance(&line, 5u, true, true);
    yy_line_account(&line, 5u, 0u, false);
    CHECK(!line.rm);
  }
  CHECK(line.offhook && !line.ringing);
  /* A burst that did reach the pin still gets its full stop. */
  line_init_rested(&line, NULL);
  for (t = 0u; t < 150u && !line.rm; t += 5u) {
    (void)yy_line_advance(&line, 5u, false, true);
    yy_line_account(&line, 5u, 0u, false);
  }
  yy_line_account(&line, 5u, 5u, true);
  (void)yy_line_advance(&line, 5u, false, false);
  CHECK(line.rm && line.fr && line.stop_left_ms > 0u);
  CHECK(yy_line_advance_valid(NULL, 5u, false, true, false) == YY_LINE_NONE);
}

static void test_the_cap_counts_from_the_request(void) {
  yy_line line;
  uint32_t at;
  uint32_t last_rm = 0u;
  uint32_t capped_at = 0u;
  /* From powered down: the wake time before the first burst is part of the 35 s. */
  line_init_rested(&line, NULL);
  (void)run(&line, 300u, false, false, NULL);
  for (at = 0u; at < 40000u; at += STEP_MS) {
    (void)step(&line, false, true, NULL);
    if (line.rm) last_rm = at + STEP_MS;
    if (line.capped && capped_at == 0u) capped_at = at + STEP_MS;
  }
  CHECK(line.capped && last_rm > 0u && last_rm <= 35000u + 20u);
  CHECK(capped_at >= 34900u && capped_at <= 35000u + 2u * STEP_MS);
  /* A request that is refused or dropped leaves nothing behind for the next one. */
  (void)run(&line, 100u, false, false, NULL);
  CHECK(line.ring_total_ms == 0u);
}

static void test_blind_samples_are_not_a_hangup(void) {
  yy_line line;
  yy_line_config cfg;
  uint32_t t;
  yy_line_event e = YY_LINE_NONE;
  /*
   * The ninth review's case, at the shortest hangup time that can be set. A ring is answered; the task stalls and
   * the guard powers the SLIC down. After the hand-back SHK reads nothing for 100 ms. That is not a hangup.
   */
  yy_line_default_config(&cfg);
  cfg.hangup_ms = 100u;
  line_init_rested(&line, &cfg);
  CHECK(line.cfg.hangup_ms == 100u);
  for (t = 0u; t < 300u && !line.rm; t += 5u) (void)yy_line_step(&line, 5u, false, true);
  CHECK(line.rm);
  for (t = 0u; t < 400u && !line.offhook; t += 5u) (void)yy_line_step(&line, 5u, true, true);
  CHECK(line.offhook);
  yy_line_force_rest(&line);
  /* The first pass back covers the 200 ms stall. */
  CHECK(yy_line_advance_valid(&line, 200u, false, false, true) == YY_LINE_NONE);
  yy_line_account(&line, 200u, 0u, false);
  CHECK(line.offhook && line.slic_on);
  for (t = 0u; t < 300u; t += 5u) {
    CHECK(yy_line_advance_valid(&line, 5u, false, false, true) == YY_LINE_NONE);
    yy_line_account(&line, 5u, 0u, false);
    CHECK(line.offhook && line.pending_ms == 0u);
    /* A sample that says nothing does not mute the call either. */
    CHECK(!yy_line_loop_open(&line));
  }
  /* Awake again and the handset is still up: nothing. Then it really goes down, and that takes the full time. */
  for (t = 0u; t < 200u; t += 5u) CHECK(yy_line_advance_valid(&line, 5u, true, true, true) == YY_LINE_NONE);
  for (t = 0u; t < 95u; t += 5u) CHECK(yy_line_advance_valid(&line, 5u, false, true, true) == YY_LINE_NONE);
  /* A blind sample in the middle starts the count again. */
  CHECK(yy_line_advance_valid(&line, 5u, false, false, true) == YY_LINE_NONE);
  for (t = 0u; t < 95u; t += 5u) CHECK(yy_line_advance_valid(&line, 5u, false, true, true) == YY_LINE_NONE);
  e = yy_line_advance_valid(&line, 5u, false, true, true);
  CHECK(e == YY_LINE_ONHOOK && !line.offhook);
}

static void test_answered_ring_does_not_ring_again(void) {
  yy_line line;
  tally t = {0u, 0u, 0u};
  uint32_t guard = 0u;
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 500u, false, true, NULL);
  /* Answered mid-burst. The link task is stuck, so the ring request stays raised throughout. */
  while (!line.offhook && guard++ < 200u) (void)step(&line, true, true, NULL);
  CHECK(line.offhook);
  (void)run(&line, 2000u, true, true, NULL);
  /* The child hangs up. The same request must not ring the phone again. */
  CHECK(run(&line, 700u, false, true, NULL) == YY_LINE_ONHOOK);
  (void)run(&line, 20000u, false, true, &t);
  CHECK(t.rm_ms == 0u);
  /* Answered in the gap between bursts: the same. */
  line_init_rested(&line, NULL);
  until_awake(&line, true);
  (void)run(&line, 2200u, false, true, NULL);
  CHECK(run(&line, 100u, true, true, NULL) == YY_LINE_OFFHOOK);
  CHECK(run(&line, 700u, false, true, NULL) == YY_LINE_ONHOOK);
  t.rm_ms = 0u;
  (void)run(&line, 20000u, false, true, &t);
  CHECK(t.rm_ms == 0u);
  /* A new request, after the old one is dropped, rings. */
  (void)run(&line, 10u, false, false, NULL);
  (void)run(&line, 5000u, false, true, &t);
  CHECK(t.rm_ms > 0u);
}

static void test_always_on_option(void) {
  yy_line line;
  yy_line_config cfg = always_on();
  tally t = {0u, 0u, 0u};
  line_init_rested(&line, &cfg);
  (void)run(&line, 5000u, false, false, &t);
  CHECK(t.on_ms >= 5000u - STEP_MS);
  CHECK(run(&line, 10u, true, false, NULL) == YY_LINE_OFFHOOK);
}

static void test_stalled_caller(void) {
  yy_line line;
  line_init_rested(&line, NULL);
  until_awake(&line, false);
  (void)run(&line, 10u, true, false, NULL);
  CHECK(line.offhook);
  /* One sample claiming ten seconds passed is not a hangup. */
  CHECK(yy_line_step(&line, 10000u, false, false) == YY_LINE_NONE);
  CHECK(line.offhook);
  CHECK(yy_line_step(NULL, 5u, false, false) == YY_LINE_NONE);
}

/* After every burst, however short, RM stays low for 4.1 s, with no slack, and then rings again. */
static void test_min_gap_4100(void) {
  yy_line_config cfg;
  yy_line line;
  uint32_t low_ms = 0u;
  uint32_t shortest = 0xffffffffu;
  unsigned rises = 0u;
  unsigned i;
  bool was = false;
  yy_line_default_config(&cfg);
  cfg.ring_on_ms = 200u;
  cfg.ring_off_ms = 100u;
  line_init_rested(&line, &cfg);
  CHECK(line.cfg.ring_off_ms == 4100u);
  for (i = 0u; i < 6000u; i++) {
    (void)step(&line, false, true, NULL);
    if (line.rm && !was) {
      if (rises > 0u && low_ms < shortest) shortest = low_ms;
      rises++;
    }
    if (!line.rm) low_ms += STEP_MS;
    else low_ms = 0u;
    was = line.rm;
  }
  CHECK(rises >= 4u);
  CHECK(shortest >= 4100u);
  CHECK(shortest <= 4100u + 2u * STEP_MS);
}

/* From boot, the line owes the same 4.1 s rest the pin module does: no burst before it. */
static void test_rest_from_boot(void) {
  yy_line line;
  unsigned i;
  uint32_t first = 0u;
  yy_line_init(&line, NULL);
  CHECK(line.cooldown_ms == 4100u);
  for (i = 0u; i < 2000u && first == 0u; i++) {
    (void)step(&line, false, true, NULL);
    if (line.rm) first = (i + 1u) * STEP_MS;
  }
  CHECK(first >= 4100u && first <= 4100u + 2u * STEP_MS);
}

int main(void) {
  test_rest_from_boot();
  test_min_gap_4100();
  test_boot_and_idle_power();
  test_wake_ignore();
  test_offhook_from_powered_down();
  test_hook();
  test_cadence_and_duty();
  test_duty_clamp();
  test_ring_trip_in_burst();
  test_answer_in_gap_and_settle();
  test_no_ring_into_lifted_handset();
  test_cap_withdraw_and_rearm();
  test_late_steps_keep_the_stop_order();
  test_duty_holds_across_requests();
  test_duty_holds_for_a_slow_caller();
  test_a_very_late_step_ends_the_burst();
  test_the_cap_runs_on_real_time();
  test_the_three_call_form();
  test_forced_rest_after_the_guard();
  test_no_burst_starts_into_a_lifted_handset();
  test_six_second_windows_for_every_cadence();
  test_a_refused_rise_is_not_granted_into_a_lift();
  test_the_cap_counts_from_the_request();
  test_blind_samples_are_not_a_hangup();
  test_answered_ring_does_not_ring_again();
  test_always_on_option();
  test_stalled_caller();
  printf("line_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
