#include "yy_line.h"

#include <stddef.h>

/* The least rest after any stretch of ring mode. */
#define YY_LINE_MIN_GAP_MS 4100u

void yy_line_default_config(yy_line_config *cfg) {
  if (cfg == NULL) return;
  cfg->offhook_ms = 10u;
  cfg->hangup_ms = 600u;
  cfg->ring_hz = 20u;
  cfg->ring_on_ms = 2000u;
  cfg->ring_off_ms = 4100u;
  cfg->trip_window_ms = 200u;
  cfg->trip_pct = 50u;
  cfg->settle_ms = 60u;
  cfg->ring_cap_ms = 35000u;
  cfg->wake_ignore_ms = 100u;
  cfg->idle_off_ms = 500u;
  cfg->probe_ms = 40u;
  cfg->ring_stop_ms = 15u;
}

void yy_line_init(yy_line *line, const yy_line_config *cfg) {
  yy_line_config d;
  yy_line_config *c;
  if (line == NULL) return;
  yy_line_default_config(&d);
  line->cfg = cfg != NULL ? *cfg : d;
  c = &line->cfg;
  if (c->offhook_ms < 5u || c->offhook_ms > 200u) c->offhook_ms = d.offhook_ms;
  if (c->hangup_ms < 100u || c->hangup_ms > 2000u) c->hangup_ms = d.hangup_ms;
  if (c->ring_hz < 15u || c->ring_hz > 70u) c->ring_hz = d.ring_hz;
  /* A longer burst would put more than a third of some six seconds in ring mode, whatever its gap. */
  if (c->ring_on_ms < 200u || c->ring_on_ms > 2000u) c->ring_on_ms = d.ring_on_ms;
  /*
   * The gap is at least 4.1 seconds whatever the burst: with bursts of two seconds at most, no six seconds can
   * then hold more than two seconds of ring mode. (Twice a shorter burst would let two of them into one window.)
   */
  if (c->ring_off_ms < YY_LINE_MIN_GAP_MS) c->ring_off_ms = (uint16_t)YY_LINE_MIN_GAP_MS;
  if (c->trip_window_ms < 50u || c->trip_window_ms > 1000u) c->trip_window_ms = d.trip_window_ms;
  if (c->trip_pct < 10u || c->trip_pct > 100u) c->trip_pct = d.trip_pct;
  if (c->settle_ms > 500u) c->settle_ms = d.settle_ms;
  if (c->ring_cap_ms < 1000u || c->ring_cap_ms > 35000u) c->ring_cap_ms = d.ring_cap_ms;
  /* The pin map asks for at least 100 ms, and more than 10 ms between F/R high and RM low. */
  if (c->wake_ignore_ms < 100u || c->wake_ignore_ms > 1000u) c->wake_ignore_ms = d.wake_ignore_ms;
  if (c->idle_off_ms > 5000u) c->idle_off_ms = d.idle_off_ms;
  if (c->probe_ms < 2u * c->offhook_ms || c->probe_ms > 1000u) c->probe_ms = (uint16_t)(2u * c->offhook_ms + 20u);
  if (c->ring_stop_ms < 11u || c->ring_stop_ms > 100u) c->ring_stop_ms = d.ring_stop_ms;
  line->offhook = false;
  line->slic_on = false;
  line->rm = false;
  line->fr = true;
  line->ringing = false;
  line->capped = false;
  line->cycle_ms = 0u;
  line->ring_total_ms = 0u;
  line->pending_ms = 0u;
  line->settle_left_ms = 0u;
  line->stop_left_ms = 0u;
  line->burst_ms = 0u;
  /* RM has been low only since boot: the pin module counts its 4.1 s rest from there too (src/pins.c). */
  line->cooldown_ms = YY_LINE_MIN_GAP_MS;
  /* Take the first look at the hook switch straight away. */
  line->power_ms = c->idle_off_ms;
  line->window_ms = 0u;
  line->window_high_ms = 0u;
  line->ring_trips = 0u;
  line->ring_caps = 0u;
  line->pin_rm = false;
  line->shk_blind = false;
  line->fallback_off_ms = 0u;
}

uint16_t yy_line_idle_off(const yy_line *line) {
  if (line == NULL) return 0u;
  return line->fallback_off_ms > line->cfg.idle_off_ms ? line->fallback_off_ms : line->cfg.idle_off_ms;
}

void yy_line_set_idle_fallback(yy_line *line, uint16_t idle_off_ms) {
  if (line == NULL) return;
  if (idle_off_ms != 0u && idle_off_ms < YY_LINE_FALLBACK_MIN_MS) idle_off_ms = (uint16_t)YY_LINE_FALLBACK_MIN_MS;
  if (idle_off_ms > YY_LINE_FALLBACK_MAX_MS) idle_off_ms = (uint16_t)YY_LINE_FALLBACK_MAX_MS;
  line->fallback_off_ms = idle_off_ms;
}

/*
 * Ends a ring. If a burst is in progress it starts the stop sequence: F/R high now, RM low after the hold. If RM
 * was asked for and the pin never rose, the request for it is simply taken back: left standing through a stop
 * hold, it could be granted then, into a ring that is already over.
 */
static void end_ring(yy_line *line) {
  line->ringing = false;
  line->cycle_ms = 0u;
  line->ring_total_ms = 0u;
  line->window_ms = 0u;
  line->window_high_ms = 0u;
  line->fr = true;
  if (line->rm && !line->pin_rm) line->rm = false;
  if (line->rm) line->stop_left_ms = line->cfg.ring_stop_ms;
}

static yy_line_event debounce(yy_line *line, uint32_t elapsed_ms, bool shk_high) {
  uint32_t need;
  if (shk_high == line->offhook) {
    line->pending_ms = 0u;
    return YY_LINE_NONE;
  }
  line->pending_ms += elapsed_ms;
  need = line->offhook ? line->cfg.hangup_ms : line->cfg.offhook_ms;
  if (line->pending_ms < need) return YY_LINE_NONE;
  line->pending_ms = 0u;
  line->offhook = shk_high;
  return shk_high ? YY_LINE_OFFHOOK : YY_LINE_ONHOOK;
}

static yy_line_event ring_step(yy_line *line, uint32_t elapsed_ms, uint32_t real_ms, bool shk_high) {
  uint32_t cycle = (uint32_t)line->cfg.ring_on_ms + line->cfg.ring_off_ms;
  uint32_t toggle_end = (uint32_t)line->cfg.ring_on_ms - line->cfg.ring_stop_ms;
  uint32_t half;

  /* RM is not high on the pin yet: either the logic has not asked, or it asked and the pin module refused. */
  bool rising = !line->rm || !line->pin_rm;

  if (!line->ringing) {
    /* Never start a ring into a lifted handset, nor on a sample that cannot say. */
    if (shk_high || line->shk_blind) return debounce(line, elapsed_ms, shk_high);
    line->ringing = true;
    line->cycle_ms = 0u;
    line->pending_ms = 0u;
    line->window_ms = 0u;
    line->window_high_ms = 0u;
  } else {
    line->cycle_ms += real_ms;
  }
  if (line->ring_total_ms >= line->cfg.ring_cap_ms) {
    line->capped = true;
    line->ring_caps++;
    end_ring(line);
    return YY_LINE_NONE;
  }
  if (line->rm && !rising && line->cycle_ms >= toggle_end) {
    /*
     * The burst is over, by however much this step overshot. Checked before the cycle wraps, so a step long
     * enough to land in the next cycle's burst still ends this one. The rest owed keeps the next one away.
     */
    if (line->cycle_ms >= cycle) line->cycle_ms %= cycle;
    line->fr = true;
    line->window_ms = 0u;
    line->window_high_ms = 0u;
    line->stop_left_ms = line->cfg.ring_stop_ms;
    return YY_LINE_NONE;
  }
  if (line->cycle_ms >= cycle) line->cycle_ms %= cycle;

  if (line->cycle_ms < toggle_end) {
    if (rising && (line->cooldown_ms > 0u || line->burst_ms > 0u || shk_high || line->shk_blind)) {
      /*
       * RM is about to rise, or was asked to and has not. It waits while rest is still owed for an earlier stretch
       * of ring mode, and it never rises on a sample that reads off-hook or says nothing: with RM low SHK is a
       * plain reading, and a handset lifted in the gap (or while the guard held the pins, or while the pin module
       * was refusing the rise) is an answer, not something to ring into. The hook switch is watched meanwhile.
       */
      line->rm = false;
      line->cycle_ms = 0u;
      line->fr = true;
      if (debounce(line, elapsed_ms, shk_high) == YY_LINE_OFFHOOK) {
        line->capped = true;
        end_ring(line);
        return YY_LINE_OFFHOOK;
      }
      return YY_LINE_NONE;
    }
    half = 500u / line->cfg.ring_hz;
    if (half == 0u) half = 1u;
    line->rm = true;
    line->fr = ((line->cycle_ms / half) & 1u) != 0u;
    /* Ring trip: SHK chatters with the ring voltage, so judge it over a window. */
    line->window_ms += elapsed_ms;
    if (shk_high) line->window_high_ms += elapsed_ms;
    if (line->window_ms >= line->cfg.trip_window_ms) {
      bool tripped = line->window_high_ms * 100u >= line->window_ms * line->cfg.trip_pct;
      line->window_ms = 0u;
      line->window_high_ms = 0u;
      if (tripped) {
        line->ring_trips++;
        line->offhook = true;
        line->pending_ms = 0u;
        /* Answered. This request is finished even if it is still raised when the handset goes down again. */
        line->capped = true;
        end_ring(line);
        return YY_LINE_OFFHOOK;
      }
    }
    return YY_LINE_NONE;
  }
  /* Past the toggling part of the cycle. */
  line->fr = true;
  line->window_ms = 0u;
  line->window_high_ms = 0u;
  if (line->rm && rising) {
    /* Asked for and never granted, and its time has gone by. Nothing to stop: the pin is low. */
    line->rm = false;
    return YY_LINE_NONE;
  }
  if (line->rm) {
    /*
     * End of the burst, whenever this step happened to arrive. F/R is forward from now; RM follows after the hold,
     * through the stop sequence at the top of yy_line_step. RM is never dropped in the same step as F/R is raised.
     */
    line->stop_left_ms = line->cfg.ring_stop_ms;
    return YY_LINE_NONE;
  }
  if (debounce(line, elapsed_ms, shk_high) == YY_LINE_OFFHOOK) {
    line->capped = true;
    end_ring(line);
    return YY_LINE_OFFHOOK;
  }
  return YY_LINE_NONE;
}

static yy_line_event step(yy_line *line, uint32_t elapsed_ms, uint32_t real_ms, bool shk_high, bool ring_wanted);

/* Rest owed for the stretch of ring mode just ended: twice its length, and at least 4.1 seconds. */
static uint32_t rest_owed(const yy_line *line) {
  uint32_t owed = 2u * line->burst_ms;
  return owed > YY_LINE_MIN_GAP_MS ? owed : YY_LINE_MIN_GAP_MS;
}

void yy_line_account(yy_line *line, uint32_t elapsed_ms, uint32_t rm_high_ms, bool rm_now) {
  uint32_t low_ms;
  uint32_t owed;
  if (line == NULL) return;
  if (elapsed_ms > 60000u) elapsed_ms = 60000u;
  if (rm_high_ms > elapsed_ms) rm_high_ms = elapsed_ms;
  low_ms = elapsed_ms - rm_high_ms;
  line->pin_rm = rm_now;
  /*
   * Duty bookkeeping, independent of why ring mode started or stopped, and counted on what the RM pin did.
   * Every stretch of ring mode, however short, is followed by at least 4.1 seconds without it and never
   * less than twice its own length, so no six seconds can hold more than about a third in ring mode.
   */
  if (rm_high_ms > 0u && line->burst_ms < 600000u) line->burst_ms += rm_high_ms;
  if (!rm_now && line->burst_ms > 0u) {
    /* The stretch is over. Its rest starts where it ended, so only the low part of this interval counts. */
    owed = rest_owed(line);
    if (owed > line->cooldown_ms) line->cooldown_ms = owed;
    line->burst_ms = 0u;
  }
  if (line->cooldown_ms > 0u) line->cooldown_ms = line->cooldown_ms > low_ms ? line->cooldown_ms - low_ms : 0u;
}

yy_line_event yy_line_advance(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool ring_wanted) {
  return yy_line_advance_valid(line, elapsed_ms, shk_high, true, ring_wanted);
}

yy_line_event yy_line_advance_valid(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool shk_valid,
                                    bool ring_wanted) {
  uint32_t hook_ms;
  if (line == NULL) return YY_LINE_NONE;
  line->shk_blind = !shk_valid;
  /* A sample that says nothing is never read as a lift. */
  if (!shk_valid) shk_high = false;
  /*
   * Two clocks. Everything that times the ring pins (burst length, stop hold, cap) runs on the real elapsed
   * time, so a caller that keeps arriving late cannot stretch a burst: the pins really were held that long.
   * Everything that judges the hook switch runs on at most 50 ms a step, so one late sample cannot become an
   * instant hangup or answer.
   */
  if (elapsed_ms > 60000u) elapsed_ms = 60000u;
  hook_ms = elapsed_ms > 50u ? 50u : elapsed_ms;
  return step(line, hook_ms, elapsed_ms, shk_high, ring_wanted);
}

bool yy_line_loop_open(const yy_line *line) {
  return line != NULL && line->offhook && !line->shk_blind && line->pending_ms > 0u;
}

void yy_line_wait(yy_line *line, uint32_t elapsed_ms) {
  if (line == NULL) return;
  if (elapsed_ms > 60000u) elapsed_ms = 60000u;
  /* The request is still running towards its cap while the line cannot be stepped. */
  if (line->ringing) line->ring_total_ms += elapsed_ms;
}

yy_line_event yy_line_step(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool ring_wanted) {
  bool rm_before;
  yy_line_event event;
  if (line == NULL) return YY_LINE_NONE;
  /* The interval that has just passed was spent at the level RM had before this step. */
  rm_before = line->rm;
  line->pin_rm = rm_before;
  event = yy_line_advance(line, elapsed_ms, shk_high, ring_wanted);
  yy_line_account(line, elapsed_ms, rm_before ? elapsed_ms : 0u, line->rm);
  return event;
}

void yy_line_force_rest(yy_line *line) {
  if (line == NULL) return;
  /*
   * Something outside this logic took the pins to rest and may have powered the SLIC down. Believe it. A stretch
   * of ring mode still open stays open: the next yy_line_account closes it with whatever part of it the pin
   * reports after this, so its rest is worked out from its whole length. No burst starts while one is open.
   */
  line->rm = false;
  line->pin_rm = false;
  line->fr = true;
  /*
   * The ring request itself is not forgotten: `ringing` and the time it has run stay, so a line task that keeps
   * stalling cannot ring past the cap by starting the count again each time.
   */
  line->cycle_ms = 0u;
  line->stop_left_ms = 0u;
  line->settle_left_ms = 0u;
  line->pending_ms = 0u;
  line->window_ms = 0u;
  line->window_high_ms = 0u;
  /* Start again from "powered down": the next step powers up, and SHK is ignored for the full time after that. */
  line->slic_on = false;
  line->power_ms = yy_line_idle_off(line);
}

static yy_line_event step(yy_line *line, uint32_t elapsed_ms, uint32_t real_ms, bool shk_high, bool ring_wanted) {
  bool want;
  yy_line_event event;
  if (!ring_wanted) line->capped = false;
  /* A handset lifted while a ring is requested ends that request, however the lift was noticed. */
  if (ring_wanted && line->offhook) line->capped = true;
  want = ring_wanted && !line->capped && !line->offhook;
  /*
   * A ring request runs towards its cap from the step that first sees it, through the SLIC's wake time and
   * whatever else the line is doing meanwhile.
   */
  if (want || line->ringing) {
    line->ring_total_ms += real_ms;
  } else {
    line->ring_total_ms = 0u;
  }

  /* Finishing a burst: F/R went forward, RM drops when the hold runs out. Nothing else happens meanwhile. */
  if (line->stop_left_ms > 0u) {
    line->fr = true;
    /* The ring cycle and its cap keep counting through the hold. */
    if (line->ringing) line->cycle_ms += real_ms;
    if (line->stop_left_ms > real_ms) {
      line->stop_left_ms -= real_ms;
      return YY_LINE_NONE;
    }
    line->stop_left_ms = 0u;
    line->rm = false;
    line->settle_left_ms = line->cfg.settle_ms;
    line->pending_ms = 0u;
    return YY_LINE_NONE;
  }
  if (line->ringing && !want) {
    end_ring(line);
    if (line->stop_left_ms > 0u) return YY_LINE_NONE;
  }

  if (line->offhook) {
    /*
     * In use: the SLIC stays powered until the handset has been down for the hangup time. If it had to be powered
     * again in mid-call, SHK reads low for a moment; that is far shorter than the hangup time.
     */
    line->slic_on = true;
    if (line->shk_blind) {
      /* The SLIC is not awake (the guard powered it down as a ring was answered). No evidence of a hangup. */
      line->pending_ms = 0u;
      return YY_LINE_NONE;
    }
    event = debounce(line, elapsed_ms, shk_high);
    /* Back on-hook: take one ordinary look, then power down. */
    if (event == YY_LINE_ONHOOK) line->power_ms = line->cfg.wake_ignore_ms;
    return event;
  }

  if (!line->slic_on) {
    line->power_ms += elapsed_ms;
    if (want || line->power_ms >= yy_line_idle_off(line)) {
      line->slic_on = true;
      line->power_ms = 0u;
      line->pending_ms = 0u;
    }
    return YY_LINE_NONE;
  }

  /* Powered and on-hook. */
  if (line->power_ms < line->cfg.wake_ignore_ms) {
    line->power_ms += elapsed_ms;
    line->pending_ms = 0u;
    return YY_LINE_NONE;
  }
  if (line->settle_left_ms > 0u) {
    line->settle_left_ms = line->settle_left_ms > elapsed_ms ? line->settle_left_ms - elapsed_ms : 0u;
    line->pending_ms = 0u;
    /* The ring cycle and its cap keep counting through the settle time. */
    if (line->ringing) line->cycle_ms += real_ms;
    return YY_LINE_NONE;
  }
  if (want) return ring_step(line, elapsed_ms, real_ms, shk_high);

  /* Idle look at the hook switch. */
  event = debounce(line, elapsed_ms, shk_high);
  if (event == YY_LINE_OFFHOOK) return event;
  if (line->power_ms < 60000u) line->power_ms += elapsed_ms;
  if (yy_line_idle_off(line) > 0u && !shk_high &&
      line->power_ms >= (uint32_t)line->cfg.wake_ignore_ms + line->cfg.probe_ms) {
    line->slic_on = false;
    line->power_ms = 0u;
  }
  return YY_LINE_NONE;
}
