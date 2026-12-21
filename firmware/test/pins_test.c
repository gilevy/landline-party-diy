/*
 * Host test for src/pins.c, the last word on the SLIC control pins, and for the way the device's line task uses
 * it. The second half is a model of that task (esp/main/link_task.c and board.c): the real line logic, supply
 * decision and pin module, driven with the delays a device has, a guard that takes the pins when the task stalls,
 * and a watcher that sees every single GPIO write with its time, as a scope on the board would.
 */
#include "yy_line.h"
#include "yy_pins.h"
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

/*
 * Most tests start from a line whose RM has long been at rest. yy_line_init starts one that has only just booted, so
 * it owes the 4.1 s rest first (as src/pins.c does); this clears that, as if boot was more than 4.1 s ago.
 */
static void line_init_rested(yy_line *line, const yy_line_config *cfg) {
  yy_line_init(line, cfg);
  if (line != NULL) line->cooldown_ms = 0u;
}

/* ---- the watcher: physical pin levels, one write at a time ---- */

typedef struct watch {
  bool on;
  bool rm;
  bool fr;
  int64_t fr_high_us;
  /* When F/R last changed either way: the ring waveform's own clock. */
  int64_t fr_change_us;
  int64_t on_us;
  int64_t rm_rise_us;
  int64_t rm_fall_us;
  int64_t last_burst_us;
  int64_t longest_burst_us;
  int64_t shortest_gap_us;
  int64_t last_rm_high_us;
  uint32_t rm_falls;
  uint32_t rm_rises;
  /* The line task has been shown an off-hook reading. No burst may start after that. */
  bool lift_shown;
  /* The SHK sample of the pass now writing: whether it meant anything, and what it read. */
  bool sample_valid;
  bool sample_high;
  /* Slack allowed on the rest between bursts, for millisecond rounding in the accounting. */
  int64_t gap_slack_us;
} watch;

static void watch_init(watch *w, int64_t now) {
  w->on = false;
  w->rm = false;
  w->fr = true;
  w->fr_high_us = now;
  w->fr_change_us = now;
  w->on_us = now;
  w->rm_rise_us = now;
  w->rm_fall_us = now;
  w->last_burst_us = 0;
  w->longest_burst_us = 0;
  w->shortest_gap_us = INT64_MAX;
  w->last_rm_high_us = 0;
  w->rm_falls = 0u;
  w->rm_rises = 0u;
  w->lift_shown = false;
  w->sample_valid = true;
  w->sample_high = false;
  w->gap_slack_us = 10000;
}

/* One GPIO write. Every rule in yy_pins.h is checked on the levels as they stand after it. */
static void watch_write(watch *w, yy_pin pin, bool level, int64_t now) {
  if (pin == YY_PIN_PD_ON) {
    if (level && !w->on) w->on_us = now;
    /* The SLIC is never powered down in ring mode. */
    if (!level) CHECK(!w->rm);
    w->on = level;
  } else if (pin == YY_PIN_FR) {
    if (level && !w->fr) w->fr_high_us = now;
    if (level != w->fr) w->fr_change_us = now;
    /* F/R reverses only in ring mode. */
    if (!level) CHECK(w->rm);
    w->fr = level;
  } else if (level && !w->rm) {
    /* RM rises: SLIC powered for 100 ms, F/R forward at that instant, and the rest owed has been served. */
    CHECK(w->on && now - w->on_us >= 100000);
    CHECK(w->fr);
    CHECK(!w->lift_shown);
    /* And only on a pass whose own SHK sample was valid and on-hook. */
    CHECK(w->sample_valid && !w->sample_high);
    if (w->rm_rises > 0u) {
      int64_t gap = now - w->rm_fall_us;
      /* 4.1 s, with no slack: the pin module itself refuses an earlier rise. */
      CHECK(gap >= YY_PINS_MIN_REST_US);
      CHECK(gap + w->gap_slack_us >= 2 * w->last_burst_us);
      if (gap < w->shortest_gap_us) w->shortest_gap_us = gap;
    }
    w->rm_rise_us = now;
    w->rm_rises++;
    w->rm = true;
  } else if (!level && w->rm) {
    /* RM falls: F/R is forward and has been for more than 10 ms. */
    CHECK(w->fr);
    CHECK(now - w->fr_high_us > 10000);
    w->last_burst_us = now - w->rm_rise_us;
    if (w->last_burst_us > w->longest_burst_us) w->longest_burst_us = w->last_burst_us;
    w->rm_fall_us = now;
    w->last_rm_high_us = now;
    w->rm_falls++;
    w->rm = false;
  }
  if (!w->rm) CHECK(w->fr || pin == YY_PIN_RM);
  if (w->rm) CHECK(w->on);
}

/* The board's write_pins(): the three levels, in the order pins.c gives, each seen by the watcher. */
static void flush(watch *w, const yy_pins *p, int64_t now) {
  yy_pin_write order[3];
  unsigned i;
  yy_pins_order(p, order);
  for (i = 0u; i < 3u; i++) watch_write(w, order[i].pin, order[i].level, now);
  CHECK(w->on == p->on && w->rm == p->rm && w->fr == p->fr);
}

/* ---- the rules alone ---- */

static void test_the_rules_alone(void) {
  yy_pins p;
  watch w;
  int64_t t = 1000000;
  yy_pins_init(&p, t - YY_PINS_MIN_REST_US);
  watch_init(&w, t);
  CHECK(!p.on && !p.rm && p.fr);
  CHECK(!yy_pins_shk_valid(&p, t, 100000));
  /* Ring mode asked for with the SLIC off: it is powered, and RM waits out the wake time. */
  yy_pins_request(&p, t, true, true, false);
  flush(&w, &p, t);
  CHECK(p.on && !p.rm && p.fr);
  yy_pins_request(&p, t + 99999, true, true, false);
  CHECK(!p.rm);
  CHECK(!yy_pins_shk_valid(&p, t + 99999, 100000));
  t += 100000;
  CHECK(yy_pins_shk_valid(&p, t, 100000));
  /* Into ring mode with F/R reversed at once: RM is written before F/R, so F/R is never low with RM low. */
  yy_pins_request(&p, t, true, true, false);
  flush(&w, &p, t);
  CHECK(p.rm && !p.fr);
  CHECK(yy_pins_rm_high_us(&p, t + 7000) == 7000);
  /* RM dropped with F/R reversed, in one request: F/R goes high, RM stays, the SLIC stays powered. */
  t += 25000;
  yy_pins_request(&p, t, false, false, true);
  flush(&w, &p, t);
  CHECK(p.rm && p.fr && p.on);
  /* Asked again just short of the hold: still not. */
  yy_pins_request(&p, t + YY_PINS_HOLD_US - 1, false, false, true);
  CHECK(p.rm && p.on);
  /* F/R reversed again in between (a caller that changed its mind): the hold starts over. */
  yy_pins_request(&p, t + 5000, true, true, false);
  flush(&w, &p, t + 5000);
  CHECK(p.rm && !p.fr);
  t += 6000;
  yy_pins_request(&p, t, true, false, true);
  flush(&w, &p, t);
  CHECK(p.rm && p.fr);
  yy_pins_request(&p, t + YY_PINS_HOLD_US - 1, true, false, true);
  CHECK(p.rm);
  t += YY_PINS_HOLD_US;
  yy_pins_request(&p, t, true, false, true);
  flush(&w, &p, t);
  CHECK(!p.rm && p.fr && p.on);
  /* The time RM was high is the time between the two writes, and stops counting once it is low. */
  CHECK(yy_pins_rm_high_us(&p, t) == 25000 + 6000 + YY_PINS_HOLD_US);
  CHECK(yy_pins_rm_high_us(&p, t + 500000) == 25000 + 6000 + YY_PINS_HOLD_US);
  /* At rest F/R cannot be reversed. */
  yy_pins_request(&p, t + 10, true, false, false);
  CHECK(p.fr);
  /* The guard's stop: nothing to do at rest, and the SLIC is left as it was. */
  CHECK(yy_pins_stop(&p, t + 20));
  CHECK(p.on && !p.rm && p.fr);
  /* In ring mode with F/R reversed: F/R at once, RM and power only after the hold, however often it is called. */
  t += 5000000;
  yy_pins_request(&p, t, true, true, false);
  flush(&w, &p, t);
  CHECK(p.rm && !p.fr);
  CHECK(!yy_pins_stop(&p, t + 100));
  flush(&w, &p, t + 100);
  CHECK(p.rm && p.fr && p.on);
  CHECK(!yy_pins_stop(&p, t + 101));
  CHECK(!yy_pins_stop(&p, t + 100 + YY_PINS_HOLD_US - 1));
  CHECK(yy_pins_stop(&p, t + 100 + YY_PINS_HOLD_US));
  flush(&w, &p, t + 100 + YY_PINS_HOLD_US);
  CHECK(!p.rm && p.fr && !p.on);
  CHECK(w.rm_falls == 2u && w.rm_rises == 2u);
  yy_pins_init(NULL, 0);
  yy_pins_request(NULL, 0, true, true, true);
  yy_pins_order(NULL, NULL);
  CHECK(yy_pins_stop(NULL, 0));
  CHECK(!yy_pins_shk_valid(NULL, 0, 0));
  CHECK(yy_pins_rm_high_us(NULL, 0) == 0);
}

/* ---- a model of the device's line task and guard ---- */

static uint32_t g_seed;
static uint32_t rnd(uint32_t n) {
  g_seed = g_seed * 1103515245u + 12345u;
  return (g_seed >> 16) % n;
}

typedef struct plan {
  uint32_t jitter_us;   /* extra time before a pass, 0..jitter */
  uint32_t delay_us;    /* time between a pass reading the clock and writing the pins, 0..delay */
  uint32_t late_every;  /* every so many passes the write is this late (0 = never). Under the guard's 150 ms. */
  uint32_t late_us;
  uint32_t stall_every; /* every so many passes the task does not run for this long (0 = never). The guard acts. */
  uint32_t stall_min_us;
  uint32_t stall_max_us;
  uint32_t drop_at_ms;  /* the ring request is withdrawn here (0 = never) */
  uint32_t lift_at_ms;  /* the handset is lifted here (0 = never) */
  uint32_t sag_at_ms;   /* +5V reads low for 60 ms from here (0 = never) */
  uint32_t mid_every;   /* every so many passes the task stalls (same lengths) in mid-pass: before the claim, and
                           half-way between those, between reading the RM pin and reading +5V */
  uint32_t sag_ms;      /* how long the sag lasts (0 = 60 ms) */
} plan;

#define STAGE_LINE 0
#define STAGE_FORWARD 1
#define STAGE_HELD 2

typedef struct device {
  yy_line line;
  yy_pins pins;
  yy_supply supply;
  watch w;
  int stage;
  int64_t kick_us;
  int64_t guard_at_us;
  uint32_t guard_trips;
  uint32_t waits;
  /* A low reading was presented to the supply check while RM was physically high. */
  bool sag_under_load;
} device;

/* board.c guard_tick(), every 20 ms. */
static void guard_until(device *d, int64_t until) {
  while (d->guard_at_us <= until) {
    int64_t t = d->guard_at_us;
    if (d->stage == STAGE_LINE && t - d->kick_us > 150000) {
      d->stage = STAGE_FORWARD;
      d->guard_trips++;
    }
    if (d->stage == STAGE_FORWARD) {
      if (yy_pins_stop(&d->pins, t)) d->stage = STAGE_HELD;
      flush(&d->w, &d->pins, t);
    }
    d->guard_at_us += 20000;
  }
}

static void run_plan(const plan *pl, uint32_t run_ms, uint32_t max_late_ms) {
  static device d;
  int64_t now = 5000000;
  int64_t start = now;
  int64_t last = now;
  int64_t due = now;
  int64_t end = now + (int64_t)run_ms * 1000;
  int64_t high_seen = 0;
  uint32_t pass = 0u;
  int64_t sampled_us = now - 20000;
  int64_t sample_start_us = now - 20000;
  int64_t sample_gap_us = 20000;
  uint32_t phases[5] = {0u, 0u, 0u, 0u, 0u};
  uint32_t loaded_samples = 0u;
  uint32_t samples = 0u;
  bool stall_before_sample = false;
  uint32_t rail_raw = 5000u;
  uint32_t rail_avg = 5000u;
  uint32_t answers = 0u;
  uint32_t low_run = 0u;
  uint32_t answered_ms = 0u;
  line_init_rested(&d.line, NULL);
  yy_pins_init(&d.pins, now - YY_PINS_MIN_REST_US);
  yy_supply_init(&d.supply, 4400u);
  watch_init(&d.w, now);
  d.stage = STAGE_LINE;
  d.kick_us = now;
  d.guard_at_us = now + 20000;
  d.guard_trips = 0u;
  d.waits = 0u;
  d.sag_under_load = false;
  while (now < end) {
    uint32_t elapsed;
    uint32_t at_ms;
    uint32_t high_ms;
    int64_t high_us;
    int64_t write_at;
    bool rm_pin;
    bool want;
    bool allowed;
    bool low;
    bool shk;
    yy_supply_reading reading = {true, false, 5000u, 5000u, false};
    bool valid;
    yy_line_event ev;
    pass++;
    /* vTaskDelayUntil: passes are due every 5 ms, and one that is overdue starts at once. */
    due += 5000;
    if (now < due) now = due;
    now += pl->jitter_us > 0u ? rnd(pl->jitter_us + 1u) : 0u;
    if (pl->stall_every > 0u && pass % pl->stall_every == 0u) {
      now += pl->stall_min_us + rnd(pl->stall_max_us - pl->stall_min_us + 1u);
    }
    /* The guard runs whether or not this task does. */
    guard_until(&d, now);
    d.kick_us = now;
    elapsed = (uint32_t)((now - last) / 1000);
    if (elapsed == 0u) continue;
    last += (int64_t)elapsed * 1000;
    at_ms = (uint32_t)((now - start) / 1000);
    /* link_task.c, in its order: the pin's own account, the supply, the claim, the line logic, the write. */
    rm_pin = d.pins.rm;
    high_us = yy_pins_rm_high_us(&d.pins, now);
    high_ms = (uint32_t)((high_us - high_seen) / 1000);
    if (high_ms > elapsed) high_ms = elapsed;
    high_seen += (int64_t)high_ms * 1000;
    yy_line_account(&d.line, elapsed, high_ms, rm_pin);
    want = pl->drop_at_ms == 0u || at_ms < pl->drop_at_ms;
    /* Every other mid-pass stall falls just before the next +5V reading instead of before the claim. */
    if (pl->mid_every > 0u && pass % pl->mid_every == pl->mid_every / 2u) stall_before_sample = true;
    /*
     * link_task.c and power.c: readings start at least 20 ms apart and at least 15 ms after the last one ended,
     * each gap lengthened by zero to two passes at random, and a running average of about four. Other passes
     * reuse the last one. The RM pin is read on both sides of the reading, which takes a little time itself.
     */
    if (now - sample_start_us >= sample_gap_us && now - sampled_us >= 15000) {
      bool rm_before = d.pins.rm;
      bool high_before = d.w.rm;
      if (stall_before_sample) {
        /* Stalled between reading the pin and reading +5V: the guard may end the ring in between. */
        stall_before_sample = false;
        now += pl->stall_min_us + rnd(pl->stall_max_us - pl->stall_min_us + 1u);
        guard_until(&d, now);
      }
      /* Readings are never closer together than the 20 ms the pin map allows, nor back to back. */
      CHECK(now - sample_start_us >= 20000 && now - sampled_us >= 15000);
      sample_start_us = now;
      samples++;
      low = pl->sag_at_ms != 0u && (uint32_t)((now - start) / 1000) >= pl->sag_at_ms &&
            (uint32_t)((now - start) / 1000) < pl->sag_at_ms + (pl->sag_ms != 0u ? pl->sag_ms : 60u);
      rail_raw = low ? 4000u : 5000u;
      rail_avg = (rail_avg * 3u + rail_raw) / 4u;
      reading.loaded = rm_before && d.pins.rm;
      /* The watcher's view of RM is the physical pin. Two low samples in a row taken with it high must be
         remembered; a good one taken with it high ends the run. A sample taken with it low, or while it fell,
         neither counts nor ends a run. */
      if (high_before && d.w.rm) low_run = low ? low_run + 1u : 0u;
      if (low_run >= 2u) d.sag_under_load = true;
      if (high_before && d.w.rm) {
        /* Where in the ring waveform this loaded sample fell: time since F/R last reversed, in 5 ms steps. */
        int64_t phase = (now - d.w.fr_change_us) / 5000;
        phases[phase < 0 ? 0 : phase > 4 ? 4 : phase]++;
        loaded_samples++;
      }
      /* The three conversions take a moment; the next reading is timed from both ends of this one. */
      now += 50 + rnd(251u);
      sampled_us = now;
      sample_gap_us = 20000 + (int64_t)rnd(3u) * 5000;
    }
    reading.raw_mv = rail_raw;
    reading.avg_mv = rail_avg;
    allowed = yy_supply_step(&d.supply, want, rm_pin, &reading);
    /* Nothing but a sample taken under load is ever held against the supply. */
    if (!d.sag_under_load) CHECK(!d.supply.latched);
    if (d.sag_under_load) CHECK(d.supply.latched);
    if (pl->mid_every > 0u && pass % pl->mid_every == 0u) {
      /* Stalled after reading the pin and before asking for it: the guard may start and finish a stop here. */
      now += pl->stall_min_us + rnd(pl->stall_max_us - pl->stall_min_us + 1u);
      guard_until(&d, now);
    }
    if (d.stage == STAGE_FORWARD) {
      yy_line_wait(&d.line, elapsed);
      d.waits++;
      continue;
    }
    if (d.stage == STAGE_HELD) {
      d.stage = STAGE_LINE;
      yy_line_force_rest(&d.line);
    }
    /* board_shk_high(): read now, after any stall in this pass, and masked until the SLIC has really woken. */
    valid = yy_pins_shk_valid(&d.pins, now, YY_PINS_WAKE_US);
    shk = valid && pl->lift_at_ms != 0u && (uint32_t)((now - start) / 1000) >= pl->lift_at_ms;
    if (shk) d.w.lift_shown = true;
    d.w.sample_valid = valid;
    d.w.sample_high = shk;
    ev = yy_line_advance_valid(&d.line, elapsed, shk, valid, want && allowed);
    if (ev == YY_LINE_OFFHOOK) {
      answers++;
      if (answered_ms == 0u) answered_ms = (uint32_t)((now - start) / 1000);
    }
    write_at = now + (pl->delay_us > 0u ? rnd(pl->delay_us + 1u) : 0u);
    if (pl->late_every > 0u && pass % pl->late_every == 0u) write_at += pl->late_us;
    guard_until(&d, write_at);
    if (d.stage == STAGE_LINE) {
      yy_pins_request(&d.pins, write_at, d.line.slic_on, d.line.rm, d.line.fr);
      flush(&d.w, &d.pins, write_at);
    }
    if (write_at > now) now = write_at;
    now += 50;
  }
  /* The run rang, so the watcher's checks were exercised. */
  if (d.w.rm_rises == 0u && pl->sag_at_ms != 0u && d.supply.blocks > 0u && !d.supply.latched) {
    /* +5V was already low, by the average, before the first burst: a weak source is refused without a ring. */
    CHECK(d.supply.fault);
  } else if (pl->lift_at_ms == 0u || pl->lift_at_ms >= 300u) {
    CHECK(d.w.rm_rises >= 1u);
  } else {
    /* Lifted before the SLIC had woken: the phone never rings at all. */
    CHECK(d.w.rm_rises == 0u);
  }
  /* No burst outlasts two seconds by more than the task's lateness allows. */
  CHECK(d.w.longest_burst_us <= (int64_t)(2000u + 2u * max_late_ms + 40u) * 1000);
  /* The request stopped driving the line 35 s after it began, whatever the guard and the stalls did. */
  CHECK(d.w.last_rm_high_us - start <= (int64_t)(35000u + 400u + 2u * max_late_ms) * 1000);
  if (pl->drop_at_ms != 0u || pl->lift_at_ms != 0u || run_ms >= 40000u) CHECK(!d.pins.rm && !d.w.rm);
  if (pl->stall_every > 0u || pl->mid_every > 0u) CHECK(d.guard_trips >= 1u);
  /* The supply was read throughout the run (long stalls cost readings), and never more often than every 20 ms. */
  CHECK(samples >= run_ms / 250u && samples <= run_ms / 20u + 1u);
  if (pl->stall_every == 0u && pl->mid_every == 0u && pl->late_every == 0u) CHECK(samples >= run_ms / 45u);
  if (loaded_samples >= 100u && pl->stall_every == 0u && pl->mid_every == 0u && pl->late_every == 0u) {
    /*
     * The samples taken under load are spread over the ring waveform, not all at one point of it. Judged only
     * for a task that keeps time: writes that are late on a fixed beat distort the waveform itself.
     */
    uint32_t used = 0u;
    uint32_t most = 0u;
    unsigned k;
    for (k = 0u; k < 5u; k++) {
      if (phases[k] > 0u) used++;
      if (phases[k] > most) most = phases[k];
    }
    CHECK(used >= 4u);
    CHECK(most * 2u <= loaded_samples);
  }
  if (pl->lift_at_ms != 0u) {
    /* The lift was seen as an answer, once, and soon: a stall, a wake after the guard, and a ring-trip window. */
    CHECK(d.w.lift_shown && d.line.offhook && answers == 1u);
    CHECK(answered_ms >= pl->lift_at_ms);
    CHECK(answered_ms <= pl->lift_at_ms + 700u + 2u * max_late_ms + 2u * (pl->stall_max_us / 1000u));
  }
  if (pl->sag_at_ms != 0u && d.sag_under_load) CHECK(d.w.rm_rises == 1u);
}

static void test_the_device_model(void) {
  static const plan plans[] = {
      /* A task that keeps time. */
      {0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      /* Writes that land 6 to 140 ms after the pass read the clock (a flash write between the two). */
      {0u, 0u, 7u, 6000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {0u, 0u, 7u, 14000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {0u, 0u, 3u, 15000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {0u, 0u, 5u, 30000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {0u, 0u, 11u, 60000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {2000u, 20000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      {500u, 4000u, 13u, 140000u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u},
      /* The same with the request withdrawn in mid-burst, and with the handset lifted in mid-burst. */
      {0u, 0u, 3u, 15000u, 0u, 0u, 0u, 1200u, 0u, 0u, 0u, 0u},
      {1000u, 20000u, 5u, 40000u, 0u, 0u, 0u, 700u, 0u, 0u, 0u, 0u},
      {0u, 0u, 3u, 15000u, 0u, 0u, 0u, 0u, 900u, 0u, 0u, 0u},
      {1000u, 20000u, 5u, 40000u, 0u, 0u, 0u, 0u, 1500u, 0u, 0u, 0u},
      /* The task stalls long enough for the guard to end the ring, and comes back long after. */
      {0u, 0u, 0u, 0u, 97u, 200000u, 2500000u, 0u, 0u, 0u, 0u, 0u},
      {1000u, 4000u, 9u, 20000u, 211u, 160000u, 900000u, 0u, 0u, 0u, 0u, 0u},
      /* It comes back while the guard is still in the middle of its stop. */
      {0u, 0u, 0u, 0u, 61u, 152000u, 178000u, 0u, 0u, 0u, 0u, 0u},
      {500u, 2000u, 0u, 0u, 43u, 150000u, 200000u, 0u, 0u, 0u, 0u, 0u},
      /* +5V sags for 60 ms somewhere in the first bursts, with late writes and a withdrawal about then. */
      {0u, 0u, 3u, 20000u, 0u, 0u, 0u, 0u, 0u, 1000u, 0u, 0u},
      {0u, 0u, 2u, 20000u, 0u, 0u, 0u, 1990u, 0u, 1995u, 0u, 0u},
      {0u, 0u, 2u, 25000u, 0u, 0u, 0u, 1500u, 0u, 1510u, 0u, 0u},
      {1000u, 10000u, 3u, 30000u, 0u, 0u, 0u, 800u, 0u, 815u, 0u, 0u},
      {0u, 0u, 0u, 0u, 61u, 152000u, 400000u, 0u, 0u, 1700u, 0u, 0u},
      /* The handset goes up in a gap, or about when one ends, while the task keeps stalling into the guard. */
      {0u, 0u, 0u, 0u, 397u, 150000u, 260000u, 0u, 6010u, 0u, 0u, 0u},
      {0u, 0u, 0u, 0u, 397u, 150000u, 260000u, 0u, 17900u, 0u, 0u, 0u},
      {0u, 0u, 0u, 0u, 97u, 150000u, 260000u, 0u, 5950u, 0u, 0u, 0u},
      {500u, 2000u, 0u, 0u, 97u, 150000u, 260000u, 0u, 11980u, 0u, 0u, 0u},
      {0u, 0u, 0u, 0u, 61u, 152000u, 200000u, 0u, 3000u, 0u, 0u, 0u},
      {0u, 0u, 0u, 0u, 0u, 150000u, 260000u, 0u, 5990u, 0u, 131u, 0u},
      /* The handset is up from the start, and the first writes land late: SHK is still masked when the logic
         first wants RM, and the pin module refuses that rise. It must not be granted later into the lift. */
      {0u, 0u, 1u, 6000u, 0u, 0u, 0u, 0u, 1u, 0u, 0u, 0u},
      {0u, 0u, 1u, 9000u, 0u, 0u, 0u, 0u, 4u, 0u, 0u, 0u},
      {3000u, 12000u, 2u, 8000u, 0u, 0u, 0u, 0u, 100u, 0u, 0u, 0u},
      {0u, 0u, 1u, 6000u, 0u, 0u, 0u, 0u, 108u, 0u, 0u, 0u},
      {0u, 0u, 1u, 6000u, 0u, 0u, 0u, 0u, 112u, 0u, 0u, 0u},
      /* The stall falls in the middle of a pass: the guard stops a ring this pass has already read as high. */
      {0u, 0u, 0u, 0u, 0u, 155000u, 200000u, 0u, 0u, 0u, 97u, 0u},
      {0u, 0u, 0u, 0u, 0u, 155000u, 200000u, 0u, 0u, 0u, 397u, 0u},
      {500u, 2000u, 0u, 0u, 0u, 152000u, 260000u, 0u, 0u, 0u, 61u, 0u},
      {0u, 0u, 0u, 0u, 211u, 160000u, 400000u, 0u, 0u, 0u, 97u, 0u},
      {0u, 0u, 0u, 0u, 0u, 152000u, 260000u, 1990u, 0u, 0u, 53u, 0u},
      /* A sag about when such a stall lets the guard end the burst between the pin being read and +5V. */
      {0u, 0u, 0u, 0u, 0u, 152000u, 200000u, 0u, 0u, 300u, 38u, 0u},
      {0u, 0u, 0u, 0u, 0u, 152000u, 200000u, 0u, 0u, 1100u, 46u, 0u},
      {0u, 0u, 2u, 9000u, 0u, 152000u, 260000u, 0u, 0u, 700u, 30u, 0u},
      {0u, 0u, 0u, 0u, 0u, 152000u, 200000u, 0u, 0u, 6400u, 26u, 0u},
  };
  unsigned i;
  unsigned seed;
  for (i = 0u; i < sizeof plans / sizeof plans[0]; i++) {
    uint32_t late = (plans[i].late_us + plans[i].delay_us + plans[i].jitter_us) / 1000u;
    /* A stall the guard ends costs at most the guard's 150 ms, a 20 ms tick and its hold. */
    if ((plans[i].stall_every > 0u || plans[i].mid_every > 0u) && late < 100u) late = 100u;
    for (seed = 1u; seed <= 24u; seed++) {
      g_seed = seed * 7919u + i;
      run_plan(&plans[i], 45000u, late);
    }
  }
  /*
   * The ninth review's case, swept so that it is hit exactly: a long sag begins, one sample is taken under load,
   * and the next sample's pass stalls after reading the RM pin, so the guard ends the burst before +5V is read.
   * That second sample is low but was not taken under load, and must not complete the run.
   */
  for (i = 240u; i <= 300u; i++) {
    plan p = {0u, 0u, 0u, 0u, 0u, 152000u, 200000u, 0u, 0u, 0u, 38u, 400u};
    p.sag_at_ms = i;
    for (seed = 1u; seed <= 4u; seed++) {
      g_seed = seed * 104729u + i;
      run_plan(&p, 12000u, 100u);
    }
  }
}

/*
 * The case the fifth review traced: a withdrawn ring whose F/R write was late, so the pin module holds RM high
 * for a pass after the line logic believes it low, and +5V sags in exactly that pass.
 */
static void test_a_sag_while_a_drop_is_held_over(void) {
  yy_line line;
  yy_pins pins;
  yy_supply supply;
  watch w;
  yy_supply_reading good = {true, false, 5000u, 5000u, true};
  yy_supply_reading sagged = {true, false, 4000u, 4000u, true};
  int64_t now = 1000000;
  int64_t seen = 0;
  uint32_t i;
  bool allowed;
  line_init_rested(&line, NULL);
  yy_pins_init(&pins, now - YY_PINS_MIN_REST_US);
  yy_supply_init(&supply, 4400u);
  watch_init(&w, now);
  /* On-time passes until the first burst is a second old. */
  for (i = 0u; i < 400u && !(pins.rm && yy_pins_rm_high_us(&pins, now) >= 1000000); i++) {
    uint32_t high;
    now += 5000;
    high = (uint32_t)((yy_pins_rm_high_us(&pins, now) - seen) / 1000);
    if (high > 5u) high = 5u;
    seen += (int64_t)high * 1000;
    yy_line_account(&line, 5u, high, pins.rm);
    allowed = yy_supply_step(&supply, true, pins.rm, &good);
    (void)yy_line_advance(&line, 5u, false, allowed);
    yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
    flush(&w, &pins, now);
  }
  CHECK(pins.rm && line.rm && !supply.latched);
  /* Reverse F/R if it is not already, so the stop below really has to raise it. */
  for (i = 0u; i < 20u && pins.fr; i++) {
    now += 5000;
    yy_line_account(&line, 5u, 5u, true);
    (void)yy_supply_step(&supply, true, pins.rm, &good);
    (void)yy_line_advance(&line, 5u, false, true);
    yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
    flush(&w, &pins, now);
  }
  CHECK(pins.rm && !pins.fr);
  /* The request is withdrawn. The line logic raises F/R, but the write lands 20 ms late. */
  now += 5000;
  yy_line_account(&line, 5u, 5u, true);
  (void)yy_supply_step(&supply, false, pins.rm, &good);
  (void)yy_line_advance(&line, 5u, false, false);
  CHECK(line.rm && line.fr);
  now += 20000;
  yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
  flush(&w, &pins, now);
  /* The next pass starts at once, counts those 20 ms as the hold, and asks for RM low. The pins refuse. */
  now += 50;
  yy_line_account(&line, 20u, 20u, true);
  /* A first low sample, with the pin and the logic still agreeing that RM is high. One alone is let go. */
  (void)yy_supply_step(&supply, false, pins.rm, &sagged);
  CHECK(!supply.latched);
  (void)yy_line_advance(&line, 20u, false, false);
  yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
  flush(&w, &pins, now);
  CHECK(!line.rm && pins.rm && w.rm && pins.fr && pins.on);
  /* The rail is still low. The pin is high, so this second sample is a sag under load, whatever the line
     logic believes. */
  now += 5000;
  yy_line_account(&line, 5u, 5u, pins.rm);
  CHECK(line.burst_ms > 0u && line.cooldown_ms == 0u);
  (void)yy_supply_step(&supply, false, pins.rm, &sagged);
  CHECK(supply.latched);
  /* And the rest owed has not started counting while the pin is still high. */
  (void)yy_line_advance(&line, 5u, false, false);
  yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
  flush(&w, &pins, now);
  now += 10000;
  yy_pins_request(&pins, now, line.slic_on, line.rm, line.fr);
  flush(&w, &pins, now);
  CHECK(!pins.rm && w.rm_falls == 1u);
  yy_line_account(&line, 10u, 10u, pins.rm);
  CHECK(line.burst_ms == 0u && line.cooldown_ms >= 4000u);
}

/* RM rests 4.1 s at least, on the pin clock, with no slack: from boot, and after every fall. */
static void test_min_rest(void) {
  yy_pins p;
  const int64_t t0 = 5000000;
  int64_t fall;
  CHECK(YY_PINS_MIN_REST_US == 4100000);
  yy_pins_init(&p, t0);
  /* Powered long before, asked for RM over and over: not one microsecond before 4.1 s after boot. */
  yy_pins_request(&p, t0, true, false, true);
  yy_pins_request(&p, t0 + 1000000, true, true, false);
  CHECK(!p.rm && p.fr && p.on);
  yy_pins_request(&p, t0 + YY_PINS_MIN_REST_US - 1, true, true, false);
  CHECK(!p.rm && p.fr && p.on);
  yy_pins_request(&p, t0 + YY_PINS_MIN_REST_US, true, true, false);
  CHECK(p.rm);
  /* Out of ring mode: F/R forward, then RM low after the hold. */
  yy_pins_request(&p, t0 + YY_PINS_MIN_REST_US + 500000, true, false, true);
  fall = t0 + YY_PINS_MIN_REST_US + 500000 + YY_PINS_HOLD_US;
  yy_pins_request(&p, fall, true, false, true);
  CHECK(!p.rm);
  yy_pins_request(&p, fall + YY_PINS_MIN_REST_US - 1, true, true, false);
  CHECK(!p.rm && p.fr);
  yy_pins_request(&p, fall + YY_PINS_MIN_REST_US, true, true, false);
  CHECK(p.rm);
  /* The guard's stop counts as a fall too. */
  CHECK(!yy_pins_stop(&p, fall + YY_PINS_MIN_REST_US + 1000));
  CHECK(yy_pins_stop(&p, fall + YY_PINS_MIN_REST_US + 1000 + YY_PINS_HOLD_US));
  fall = fall + YY_PINS_MIN_REST_US + 1000 + YY_PINS_HOLD_US;
  yy_pins_request(&p, fall + 200000, true, true, false);
  CHECK(!p.rm);
  yy_pins_request(&p, fall + YY_PINS_MIN_REST_US - 1, true, true, false);
  CHECK(!p.rm);
  yy_pins_request(&p, fall + YY_PINS_MIN_REST_US, true, true, false);
  CHECK(p.rm);
}

int main(void) {
  test_min_rest();
  test_the_rules_alone();
  test_the_device_model();
  test_a_sag_while_a_drop_is_held_over();
  printf("pins_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
