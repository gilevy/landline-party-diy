#ifndef YY_LINE_H
#define YY_LINE_H

/*
 * Phone-line logic for one AG1171 ringing SLIC on the v1.9-rc15 board. Four logic signals: an off-hook sense input
 * (SHK, high = off-hook), a ring-mode output (RM), a forward/reverse output (F/R, high = forward) and a power
 * request (slic_on). Host-testable C. It touches no GPIO: the platform samples SHK, calls yy_line_step with the
 * elapsed time, and copies `slic_on`, `rm` and `fr` to the pins.
 *
 * What it guarantees regardless of the caller, following the rc15 pin map:
 *   - The SLIC is powered down while the line is idle. It is woken briefly at intervals to look at the hook switch.
 *   - SHK is ignored for `wake_ignore_ms` after every power-up.
 *   - RM is high for about one third of any ring cycle at most. Every stretch of ring mode, however short, is
 *     followed by at least 4.1 seconds without it (and never less than twice its own length), and that rest is owed
 *     across ring requests: withdrawing a ring and offering another, or repeating a test, cannot start a burst
 *     early. These times run on the real elapsed time, so a caller that is always late cannot stretch a burst
 *     by more than about two of its late steps.
 *   - Ring mode always ends F/R high first, then RM low `ring_stop_ms` later, however late a step arrives. That
 *     includes ring-trip, withdrawal and the end of every burst.
 *   - Ringing stops on its own `ring_cap_ms` after the request was first seen (35 s at most), and stays stopped
 *     until the request is dropped and raised again.
 *   - No burst starts on a sample that reads off-hook, in the gap as at the start of the ring, and none until the
 *     RM pin has really risen on such a sample.
 *   - Every stretch of ring mode is followed by at least 4.1 seconds without it, whatever cadence is set, so no
 *     six seconds hold more than about two seconds of it.
 *   - Once the handset has been lifted during a ring request, that request never rings again.
 * It is not a thermal model of the SLIC and proves nothing about a board.
 */

#include <stdbool.h>
#include <stdint.h>

typedef struct yy_line_config {
  /* SHK must stay high this long, outside a ring burst, to count as off-hook. */
  uint16_t offhook_ms;
  /* SHK must stay low this long to count as hung up. Longer than a hook flash or a rotary pulse. */
  uint16_t hangup_ms;
  uint16_t ring_hz;
  uint16_t ring_on_ms;
  uint16_t ring_off_ms;
  /* During a burst SHK chatters. Off-hook is `trip_pct` percent high over a `trip_window_ms` window. */
  uint16_t trip_window_ms;
  uint8_t trip_pct;
  /* SHK is ignored for this long after a burst ends, while the line settles. */
  uint16_t settle_ms;
  /* Longest one ring request may drive the line. */
  uint32_t ring_cap_ms;
  /* SHK is ignored for this long after the SLIC is powered up. */
  uint16_t wake_ignore_ms;
  /*
   * How long the SLIC stays powered down between looks at the hook switch. 0 keeps it powered all the time, which
   * is what the device build uses by default (a bell phone ticks at each look otherwise). The pin map asks for the
   * SLIC to be powered down when idle; see "Idle power" in docs/BOARD-RC15.md.
   */
  uint16_t idle_off_ms;
  /* How long each look lasts, after the ignore time. */
  uint16_t probe_ms;
  /* Time between F/R going high and RM going low at the end of a burst. */
  uint16_t ring_stop_ms;
} yy_line_config;

/* Limits on the heat fall-back's powered-down time between looks at the hook switch. */
#define YY_LINE_FALLBACK_MIN_MS 100u
#define YY_LINE_FALLBACK_MAX_MS 5000u

typedef enum yy_line_event { YY_LINE_NONE = 0, YY_LINE_OFFHOOK, YY_LINE_ONHOOK } yy_line_event;

typedef struct yy_line {
  yy_line_config cfg;
  bool offhook;
  /* Levels the platform must apply after every step. slic_on true means "release power-down". */
  bool slic_on;
  bool rm;
  bool fr;
  bool ringing;
  /* The cap ended this ring request. Cleared when the request is dropped. */
  bool capped;
  uint32_t cycle_ms;
  uint32_t ring_total_ms;
  uint32_t pending_ms;
  uint32_t settle_left_ms;
  uint32_t stop_left_ms;
  /* How long RM has been high in the current stretch, and how much rest is still owed before the next one. */
  uint32_t burst_ms;
  uint32_t cooldown_ms;
  uint32_t power_ms;
  uint32_t window_ms;
  uint32_t window_high_ms;
  uint32_t ring_trips;
  uint32_t ring_caps;
  /* The RM pin's level as last reported to yy_line_account. It can lag `rm` when a rise was refused. */
  bool pin_rm;
  /* The latest SHK sample said nothing (the SLIC was not awake when it was taken). */
  bool shk_blind;
  /* Heat fall-back: powered-down time between looks while idle, in force over `cfg.idle_off_ms`. 0 = off. */
  uint16_t fallback_off_ms;
} yy_line;

/*
 * Defaults: 10 ms off-hook, 600 ms hangup, 20 Hz, 2 s on / 4.1 s off, 50 % over 200 ms, 60 ms settle, 35 s cap,
 * 100 ms wake ignore, 500 ms powered down between 40 ms looks, 15 ms ring stop.
 */
void yy_line_default_config(yy_line_config *cfg);

/* Starts on-hook, SLIC powered down, RM low and F/R high. Out-of-range values are replaced by the defaults. */
void yy_line_init(yy_line *line, const yy_line_config *cfg);

/*
 * The pins were taken to rest from outside (the board's ring guard), and the SLIC may have been powered down.
 * Stops driving the burst in progress but leaves its length open, so the next yy_line_account closes it at its
 * whole length and the rest owed is worked out from that. Keeps the time the ring request has run towards its
 * cap, and starts again from "powered down" so the SLIC is powered up and SHK ignored in the ordinary way. The
 * hook state is kept.
 */
void yy_line_force_rest(yy_line *line);

/*
 * One sample. `elapsed_ms` is the time since the previous call. At most one hook event per call. This form takes
 * the pins to have followed `rm` exactly; a platform that can say what the RM pin really did uses the three
 * calls below instead, once each per pass, in that order.
 */
yy_line_event yy_line_step(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool ring_wanted);

/*
 * What the RM pin did over the interval just passed: high for `rm_high_ms` of it, and `rm_now` at its end. Burst
 * length and the rest owed are counted from this, so they stay true when a pin change was held over or made by
 * the guard.
 */
void yy_line_account(yy_line *line, uint32_t elapsed_ms, uint32_t rm_high_ms, bool rm_now);
/* The line logic alone, with no duty accounting. */
yy_line_event yy_line_advance(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool ring_wanted);
/*
 * The same for a platform that knows when an SHK sample means nothing (the SLIC was not powered, or not yet
 * awake, when it was taken). Such a sample is passed as `shk_valid` false. RM is never asked to rise, for the
 * first time or again after a refusal, except on a pass whose sample was valid and on-hook.
 */
yy_line_event yy_line_advance_valid(yy_line *line, uint32_t elapsed_ms, bool shk_high, bool shk_valid,
                                    bool ring_wanted);
/*
 * Off-hook as far as the call is concerned, but the latest real sample says the loop is open: the handset is on its
 * way down (hung up, not yet for long enough to count), or a hook flash or rotary pulse. Nothing worth hearing comes
 * from the handset then; the switch and the handset hitting the cradle do. True from the first such sample, 600 ms
 * before the hangup is reported. A blind sample does not count.
 */
bool yy_line_loop_open(const yy_line *line);

/*
 * The heat fall-back (rc18 and later: the TMP102 reads too warm to keep the SLIC powered while idle, see
 * yy_thermal.h). `idle_off_ms` not 0: while the line is idle the SLIC is powered down for that long between looks
 * at the hook switch (clamped to YY_LINE_FALLBACK_MIN_MS..YY_LINE_FALLBACK_MAX_MS), whatever `cfg.idle_off_ms`
 * says; if the build already powers down for longer, the longer time stands. 0: back to `cfg.idle_off_ms` alone.
 * It may be called at any time, every pass. A call or a ring in progress is not touched: the SLIC is only ever
 * powered down from an idle, on-hook look, as before.
 */
void yy_line_set_idle_fallback(yy_line *line, uint16_t idle_off_ms);
/* The powered-down time between looks now in force: the larger of the build's and the fall-back's. */
uint16_t yy_line_idle_off(const yy_line *line);

/* A pass in which the line could not be stepped (the pins were not the caller's). Time still passes for the cap. */
void yy_line_wait(yy_line *line, uint32_t elapsed_ms);

#endif
