#include "yy_thermal.h"

#include <stddef.h>

#define TMP102_MIN_MC (-40000)
#define TMP102_MAX_MC 125000

int32_t yy_tmp102_to_mc(uint8_t msb, uint8_t lsb) {
  /* Twelve bits, left-justified: the top eight in the first byte, the low four in the top of the second. */
  int32_t counts = (int32_t)(((uint32_t)msb << 4) | ((uint32_t)lsb >> 4));
  if (counts >= 2048) counts -= 4096;
  /* 0.0625 C per count is 62.5 thousandths: counts * 125 / 2, which C rounds toward zero. */
  return counts * 125 / 2;
}

bool yy_tmp102_plausible(uint8_t msb, uint8_t lsb) {
  int32_t mc;
  if ((lsb & 0x0fu) != 0u) return false;
  /*
   * Exactly 0x0000 (0.0 C) is the part's power-up value, before its first conversion, and also what a bus with SDA
   * held low reads back: SDA low looks like an acknowledgement and then all-zero data. Taken as a reading, a stuck bus
   * would read as a cool board and switch the no-reading fail-safe off. So it counts as a failed read, here and for
   * the latch. A real board at exactly 0.0 C indoors only loses that one reading.
   */
  if (msb == 0u && lsb == 0u) return false;
  mc = yy_tmp102_to_mc(msb, lsb);
  return mc >= TMP102_MIN_MC && mc <= TMP102_MAX_MC;
}

void yy_thermal_default_config(yy_thermal_config *cfg) {
  if (cfg == NULL) return;
  cfg->fallback_mc = 55000;
  cfg->no_ring_mc = 60000;
  cfg->hot_mc = 70000;
  cfg->hysteresis_mc = 5000;
  cfg->log_every = 12u;
}

static bool config_ok(const yy_thermal_config *c) {
  /* 35..60 C, the same range as CONFIG_YY_THERMAL_FALLBACK_C. */
  if (c->fallback_mc < 35000 || c->fallback_mc > 60000) return false;
  if (c->no_ring_mc < c->fallback_mc || c->hot_mc < c->no_ring_mc || c->hot_mc > TMP102_MAX_MC) return false;
  if (c->hysteresis_mc < 1000 || c->hysteresis_mc > 20000) return false;
  return true;
}

void yy_thermal_init(yy_thermal *th, const yy_thermal_config *cfg) {
  yy_thermal_config d;
  if (th == NULL) return;
  yy_thermal_default_config(&d);
  th->cfg = cfg != NULL && config_ok(cfg) ? *cfg : d;
  th->have = false;
  th->ever = false;
  th->fails = 0u;
  th->last_mc = 0;
  th->min_mc = 0;
  th->max_mc = 0;
  th->fallback = false;
  th->no_ring = false;
  th->no_ring_cool = 0u;
  th->hot = false;
  th->reads_ok = 0u;
  th->reads_failed = 0u;
  th->fallback_entries = 0u;
  th->since_log = 0u;
}

/* One level with hysteresis: on at `level` or above, off at `level - hysteresis` or below, unchanged in between. */
static bool latch(bool was, int32_t mc, int32_t level, int32_t hysteresis) {
  if (mc >= level) return true;
  if (mc <= level - hysteresis) return false;
  return was;
}

unsigned yy_thermal_sample(yy_thermal *th, bool read_ok, uint8_t msb, uint8_t lsb) {
  unsigned events = 0u;
  int32_t mc;
  bool now;
  if (th == NULL) return 0u;
  if (!read_ok || !yy_tmp102_plausible(msb, lsb)) {
    if (th->reads_failed < UINT32_MAX) th->reads_failed++;
    if (th->fails < YY_THERMAL_FAIL_LIMIT) {
      th->fails++;
      if (th->fails == YY_THERMAL_FAIL_LIMIT) {
        /*
         * No reading, reported once per run of failures (also when there never was one). Not a fault by itself:
         * nothing comes on because of it. What was on stays on, since the last thing known is that the board was
         * that warm, and it clears only on evidence that it has cooled.
         */
        th->have = false;
        events |= YY_THERMAL_EV_READING;
      }
    }
    return events;
  }
  mc = yy_tmp102_to_mc(msb, lsb);
  if (th->reads_ok < UINT32_MAX) th->reads_ok++;
  th->fails = 0u;
  if (!th->have) {
    th->have = true;
    events |= YY_THERMAL_EV_READING;
  }
  if (!th->ever) {
    th->ever = true;
    th->min_mc = mc;
    th->max_mc = mc;
    /* The first reading is always logged. */
    events |= YY_THERMAL_EV_LOG;
    th->since_log = 0u;
  }
  th->last_mc = mc;
  if (mc < th->min_mc) th->min_mc = mc;
  if (mc > th->max_mc) th->max_mc = mc;

  now = latch(th->fallback, mc, th->cfg.fallback_mc, th->cfg.hysteresis_mc);
  if (now != th->fallback) {
    th->fallback = now;
    if (now && th->fallback_entries < UINT32_MAX) th->fallback_entries++;
    events |= YY_THERMAL_EV_FALLBACK;
  }
  /* "No new ring" clears only on two readings in a row at or below its clear level: one glitched low one is not enough. */
  now = latch(th->no_ring, mc, th->cfg.no_ring_mc, th->cfg.hysteresis_mc);
  if (th->no_ring && !now) {
    th->no_ring_cool++;
    if (th->no_ring_cool < 2u) now = true;
    else th->no_ring_cool = 0u;
  } else {
    th->no_ring_cool = 0u;
  }
  if (now != th->no_ring) {
    th->no_ring = now;
    events |= YY_THERMAL_EV_NO_RING;
  }
  now = latch(th->hot, mc, th->cfg.hot_mc, th->cfg.hysteresis_mc);
  if (now != th->hot) {
    th->hot = now;
    events |= YY_THERMAL_EV_HOT;
  }

  if (th->cfg.log_every > 0u && (events & YY_THERMAL_EV_LOG) == 0u) {
    th->since_log++;
    if (th->since_log >= th->cfg.log_every) {
      th->since_log = 0u;
      events |= YY_THERMAL_EV_LOG;
    }
  }
  return events;
}

bool yy_thermal_sensor_fault(const yy_thermal *th) { return th == NULL || !th->have; }

bool yy_thermal_keep_idle_off(const yy_thermal *th) { return yy_thermal_sensor_fault(th) || th->fallback; }

bool yy_thermal_refuse_rings(const yy_thermal *th) { return yy_thermal_sensor_fault(th) || th->no_ring; }

void yy_heat_policy_get(yy_heat_board board, bool polling, const yy_thermal *th, yy_heat_policy *out) {
  if (out == NULL) return;
  out->fault = false;
  out->too_warm = false;
  out->keep_idle_off = false;
  out->refuse_rings = false;
  if (board == YY_HEAT_SENSOR) {
    out->fault = !polling || yy_thermal_sensor_fault(th);
    out->too_warm = polling && th != NULL && th->no_ring;
    out->keep_idle_off = out->fault || (polling && th != NULL && th->fallback);
    out->refuse_rings = out->fault || out->too_warm;
  } else if (board == YY_HEAT_UNKNOWN) {
    out->fault = true;
    out->keep_idle_off = true;
  }
}

void yy_ring_gate_init(yy_ring_gate *gate) {
  if (gate == NULL) return;
  gate->gen = 0u;
  gate->ending = false;
  gate->blocked = false;
  gate->refused = 0u;
}

bool yy_ring_gate_step(yy_ring_gate *gate, bool want, uint32_t gen, bool no_ring, bool ringing) {
  bool pass;
  bool blocked;
  if (gate == NULL) return false;
  if (gen != gate->gen) {
    /* A new request: the line ends whatever it was ringing first (its stop hold included), then this is judged new. */
    gate->gen = gen;
    gate->ending = true;
  }
  if (gate->ending) {
    if (ringing) return false;
    gate->ending = false;
  }
  pass = want && (ringing || !no_ring);
  blocked = want && !pass;
  if (blocked && !gate->blocked && gate->refused < UINT32_MAX) gate->refused++;
  gate->blocked = blocked;
  return pass;
}
