#include "yy_audio.h"

#include <math.h>
#include <string.h>

/* ---- converters ---- */

#define CV_PI 3.14159265358979323846
/* Just under the 4 kHz edge of an 8 kHz stream, with room for the filter's roll-off. */
#define CV_CUTOFF_HZ 3700.0

/* Hamming-windowed sinc, `taps` long, cutoff as a fraction of the rate the filter runs at. */
static double sinc_tap(unsigned j, unsigned taps, double fc) {
  double m = (double)j - ((double)taps - 1.0) / 2.0;
  double x = 2.0 * CV_PI * fc * m;
  double sinc = fabs(m) < 1e-9 ? 1.0 : sin(x) / x;
  return sinc * (0.54 - 0.46 * cos(2.0 * CV_PI * (double)j / ((double)taps - 1.0)));
}

static int16_t q15(double v) {
  long q = lround(v * 32768.0);
  if (q > 32767) q = 32767;
  if (q < -32768) q = -32768;
  return (int16_t)q;
}

static int16_t fir(const int16_t *coef, const int16_t *hist, unsigned taps, unsigned head) {
  int32_t acc = 0;
  unsigned i;
  unsigned at = head; /* one past the newest sample */
  for (i = 0u; i < taps; i++) {
    at = at == 0u ? taps - 1u : at - 1u;
    acc += (int32_t)coef[i] * (int32_t)hist[at];
  }
  acc = (acc + 16384) / 32768;
  if (acc > 32767) acc = 32767;
  if (acc < -32768) acc = -32768;
  return (int16_t)acc;
}

void yy_decim3_reset(yy_decim3 *d) {
  if (d == NULL) return;
  memset(d->hist, 0, sizeof d->hist);
  d->head = 0u;
  d->phase = 0u;
}

void yy_decim3_init(yy_decim3 *d) {
  double h[YY_DECIM_TAPS];
  double sum = 0.0;
  unsigned j;
  if (d == NULL) return;
  for (j = 0u; j < YY_DECIM_TAPS; j++) {
    h[j] = sinc_tap(j, YY_DECIM_TAPS, CV_CUTOFF_HZ / 24000.0);
    sum += h[j];
  }
  for (j = 0u; j < YY_DECIM_TAPS; j++) d->coef[j] = q15(h[j] / sum);
  yy_decim3_reset(d);
}

size_t yy_decim3_process(yy_decim3 *d, const int16_t *in, size_t in_samples, int16_t *out, size_t cap) {
  size_t n;
  size_t wrote = 0u;
  if (d == NULL || in == NULL || out == NULL) return 0u;
  if (cap < yy_decim3_out_max(in_samples)) return 0u;
  for (n = 0u; n < in_samples; n++) {
    d->hist[d->head] = in[n];
    d->head = (uint8_t)((d->head + 1u) % YY_DECIM_TAPS);
    if (d->phase == 0u) out[wrote++] = fir(d->coef, d->hist, YY_DECIM_TAPS, d->head);
    d->phase = (uint8_t)((d->phase + 1u) % 3u);
  }
  return wrote;
}

void yy_interp2_reset(yy_interp2 *u) {
  if (u == NULL) return;
  memset(u->hist, 0, sizeof u->hist);
  u->head = 0u;
}

void yy_interp2_init(yy_interp2 *u) {
  double h[2u * YY_INTERP_PHASE_TAPS];
  double sum[2] = {0.0, 0.0};
  unsigned j;
  if (u == NULL) return;
  for (j = 0u; j < 2u * YY_INTERP_PHASE_TAPS; j++) {
    h[j] = sinc_tap(j, 2u * YY_INTERP_PHASE_TAPS, CV_CUTOFF_HZ / 16000.0);
    sum[j & 1u] += h[j];
  }
  /* Each output sees every second tap, so each set is normalised to unity gain on its own. */
  for (j = 0u; j < 2u * YY_INTERP_PHASE_TAPS; j++) u->coef[j & 1u][j / 2u] = q15(h[j] / sum[j & 1u]);
  yy_interp2_reset(u);
}

size_t yy_interp2_process(yy_interp2 *u, const int16_t *in, size_t in_samples, int16_t *out, size_t cap) {
  size_t n;
  if (u == NULL || in == NULL || out == NULL || cap < 2u * in_samples) return 0u;
  for (n = 0u; n < in_samples; n++) {
    u->hist[u->head] = in[n];
    u->head = (uint8_t)((u->head + 1u) % YY_INTERP_PHASE_TAPS);
    out[2u * n] = fir(u->coef[0], u->hist, YY_INTERP_PHASE_TAPS, u->head);
    out[2u * n + 1u] = fir(u->coef[1], u->hist, YY_INTERP_PHASE_TAPS, u->head);
  }
  return 2u * in_samples;
}

/* ---- ring ---- */

void yy_ring_init(yy_ring *ring, int16_t *storage, uint32_t cap) {
  if (ring == NULL) return;
  ring->buf = storage;
  ring->cap = storage != NULL ? cap : 0u;
  atomic_store(&ring->head, 0u);
  atomic_store(&ring->tail, 0u);
}

uint32_t yy_ring_used(const yy_ring *ring) {
  uint32_t head;
  uint32_t tail;
  if (ring == NULL || ring->cap < 2u) return 0u;
  head = atomic_load(&ring->head);
  tail = atomic_load(&ring->tail);
  return head >= tail ? head - tail : ring->cap - tail + head;
}

uint32_t yy_ring_space(const yy_ring *ring) {
  if (ring == NULL || ring->cap < 2u) return 0u;
  return ring->cap - 1u - yy_ring_used(ring);
}

bool yy_ring_push(yy_ring *ring, const int16_t *samples, uint32_t count) {
  uint32_t head;
  uint32_t first;
  if (ring == NULL || samples == NULL || ring->cap < 2u) return false;
  if (count > yy_ring_space(ring)) return false;
  head = atomic_load(&ring->head);
  first = ring->cap - head;
  if (first > count) first = count;
  memcpy(ring->buf + head, samples, (size_t)first * sizeof(int16_t));
  memcpy(ring->buf, samples + first, (size_t)(count - first) * sizeof(int16_t));
  atomic_store(&ring->head, (head + count) % ring->cap);
  return true;
}

uint32_t yy_ring_pop(yy_ring *ring, int16_t *samples, uint32_t count) {
  uint32_t used;
  uint32_t tail;
  uint32_t first;
  if (ring == NULL || samples == NULL || ring->cap < 2u) return 0u;
  used = yy_ring_used(ring);
  if (count > used) count = used;
  tail = atomic_load(&ring->tail);
  first = ring->cap - tail;
  if (first > count) first = count;
  memcpy(samples, ring->buf + tail, (size_t)first * sizeof(int16_t));
  memcpy(samples + first, ring->buf, (size_t)(count - first) * sizeof(int16_t));
  atomic_store(&ring->tail, (tail + count) % ring->cap);
  return count;
}

void yy_ring_drop(yy_ring *ring) {
  if (ring == NULL) return;
  atomic_store(&ring->tail, atomic_load(&ring->head));
}

/* ---- echo gate ---- */

int16_t yy_peak(const int16_t *samples, size_t count) {
  int32_t peak = 0;
  size_t n;
  if (samples == NULL) return 0;
  for (n = 0u; n < count; n++) {
    int32_t v = samples[n] < 0 ? -(int32_t)samples[n] : (int32_t)samples[n];
    if (v > peak) peak = v;
  }
  return (int16_t)(peak > 32767 ? 32767 : peak);
}

void yy_echo_gate_reset(yy_echo_gate *gate) {
  if (gate == NULL) return;
  gate->hang_left_ms = 0u;
  gate->echo_q16 = 0u;
  memset(gate->far_peaks, 0, sizeof gate->far_peaks);
  gate->far_at = 0u;
  gate->learned = 0u;
  gate->over = 0u;
  gate->open_left_ms = 0u;
  gate->far_run_ms = 0u;
  gate->quiet_ms = 600000u;
  gate->tail_frames = 0u;
  gate->tail_peak = 0u;
  gate->tail_pending = 0u;
  gate->tail_pending_peak = 0u;
}

bool yy_echo_gate_far_quiet(const yy_echo_gate *gate, uint32_t extra_ms) {
  return gate == NULL || (gate->hang_left_ms == 0u && gate->quiet_ms >= (uint32_t)gate->hang_ms + extra_ms);
}

bool yy_echo_gate_talking(const yy_echo_gate *gate) {
  return gate != NULL && gate->enabled && gate->mode == YY_GATE_TALK_OVER && gate->open_left_ms > 0u;
}

void yy_echo_gate_set_mode(yy_echo_gate *gate, yy_gate_mode mode) {
  if (gate == NULL) return;
  if (mode != YY_GATE_OFF && mode != YY_GATE_ON && mode != YY_GATE_TALK_OVER) mode = YY_GATE_ON;
  gate->mode = mode;
  gate->enabled = mode != YY_GATE_OFF;
}

void yy_echo_gate_init(yy_echo_gate *gate) {
  if (gate == NULL) return;
  gate->threshold = 300u;
  /*
   * Long enough for the echo of the last sound played to arrive and die away: the bench measured it 43 ms after
   * playback, and a frame later it is gone. It was 160 ms until 2026-11-20, when callers answering straight after
   * the agent were heard with their first syllable missing: a quiet answer cannot open the gate, so it was muted
   * until the hang ran out.
   */
  gate->hang_ms = 100u;
  gate->run_gap_ms = 160u;
  gate->tail_after_ms = 60u;
  gate->gated_frames = 0u;
  /*
   * From the first bench call (2026-11-12): with the agent at full level the echo left after the canceller peaked
   * near 300, and a voice at an ordinary distance near 1100 to 3000. Twice the expected echo, and at least 400.
   */
  gate->talk_factor = 2u;
  gate->talk_floor = 400u;
  gate->talk_frames = 2u;
  gate->talk_hold_ms = 400u;
  gate->learn_frames = 25u;
  gate->onset_guard_ms = 300u;
  gate->passed_frames = 0u;
  gate->opens = 0u;
  gate->last_limit = 0u;
  gate->room_limit = 0u;
  yy_echo_gate_set_mode(gate, YY_GATE_TALK_OVER);
  yy_echo_gate_reset(gate);
}

/* The loudest the far end has been over the frames whose echo could be arriving now. */
static uint32_t far_recent(const yy_echo_gate *gate) {
  uint32_t most = 0u;
  unsigned i;
  for (i = 0u; i < YY_GATE_FAR_HISTORY; i++) {
    if (gate->far_peaks[i] > most) most = gate->far_peaks[i];
  }
  return most;
}

void yy_echo_gate_far(yy_echo_gate *gate, const int16_t *far, size_t count, uint32_t frame_ms) {
  uint16_t peak;
  if (gate == NULL) return;
  peak = far != NULL ? (uint16_t)yy_peak(far, count) : 0u;
  gate->far_peaks[gate->far_at] = peak;
  gate->far_at = (uint8_t)((gate->far_at + 1u) % YY_GATE_FAR_HISTORY);
  /* A new stretch of far-end sound begins when it becomes audible after a pause of at least `run_gap_ms`. */
  if (peak > gate->threshold) {
    if (gate->quiet_ms >= gate->run_gap_ms) gate->far_run_ms = 0u;
    gate->quiet_ms = 0u;
    /* The far end carried on: what was muted in that pause was a pause between words, not after a reply. */
    gate->tail_pending = 0u;
    gate->tail_pending_peak = 0u;
  } else if (gate->quiet_ms < 600000u) {
    gate->quiet_ms += frame_ms;
    if (gate->quiet_ms >= gate->run_gap_ms && gate->tail_pending > 0u) {
      gate->tail_frames += gate->tail_pending;
      if (gate->tail_pending_peak > gate->tail_peak) gate->tail_peak = gate->tail_pending_peak;
      gate->tail_pending = 0u;
      gate->tail_pending_peak = 0u;
    }
  }
  if (peak > gate->threshold || gate->quiet_ms < gate->run_gap_ms) {
    if (gate->far_run_ms < 600000u) gate->far_run_ms += frame_ms;
  }
  if (peak > gate->threshold) {
    gate->hang_left_ms = gate->hang_ms;
  } else {
    gate->hang_left_ms = gate->hang_left_ms > frame_ms ? gate->hang_left_ms - frame_ms : 0u;
  }
  gate->open_left_ms = gate->open_left_ms > frame_ms ? gate->open_left_ms - frame_ms : 0u;
}

static bool gate_apply(yy_echo_gate *gate, int16_t *mic, size_t count);

bool yy_echo_gate_apply(yy_echo_gate *gate, int16_t *mic, size_t count) {
  bool tail;
  uint16_t before;
  if (gate == NULL || mic == NULL) return false;
  /* The far end has been quiet past the echo of its last sound, and only the hang time keeps the microphone shut. */
  tail = gate->hang_left_ms > 0u && gate->quiet_ms >= gate->tail_after_ms && gate->quiet_ms < gate->run_gap_ms;
  before = (uint16_t)yy_peak(mic, count);
  if (!gate_apply(gate, mic, count)) return false;
  if (tail) {
    /* Counted once the quiet has lasted long enough to be the end of a reply (yy_echo_gate_far). */
    gate->tail_pending++;
    if (before > gate->tail_pending_peak) gate->tail_pending_peak = before;
  }
  return true;
}

static bool gate_apply(yy_echo_gate *gate, int16_t *mic, size_t count) {
  uint32_t peak;
  uint32_t far;
  uint32_t expected;
  uint32_t limit;
  if (gate == NULL || mic == NULL || !gate->enabled || gate->mode == YY_GATE_OFF) return false;
  if (gate->hang_left_ms == 0u) {
    /* The far end is quiet: nothing to guard against, and nothing to learn. */
    gate->over = 0u;
    return false;
  }
  if (gate->mode == YY_GATE_TALK_OVER) {
    peak = (uint32_t)yy_peak(mic, count);
    far = far_recent(gate);
    /* What the echo should be now: the learned fraction of what is playing. */
    expected = (uint32_t)(((uint64_t)gate->echo_q16 * far) >> 16);
    limit = expected * gate->talk_factor;
    if (limit < gate->talk_floor) limit = gate->talk_floor;
    /* A voice across the room is not the caller talking over the agent (yy_room). */
    if (limit < gate->room_limit) limit = gate->room_limit;
    gate->last_limit = limit;
    if (gate->learned < gate->learn_frames) {
      /* Still learning this line. Everything heard now is taken as echo, and nothing opens the gate. */
    } else if (gate->open_left_ms == 0u && gate->far_run_ms <= gate->onset_guard_ms) {
      /*
       * The far end has only just started. The canceller is still catching up and lets more echo through than it
       * will in a moment, so nothing opens the gate yet, and nothing is learned from these frames either.
       */
      gate->over = 0u;
      memset(mic, 0, count * sizeof(int16_t));
      gate->gated_frames++;
      return true;
    } else if (gate->open_left_ms > 0u) {
      /*
       * Open. It stays open while the voice goes on. Three quarters of the opening level keeps it: enough for the
       * dips in ordinary speech, and still above the echo, which sits at half the opening level or less.
       */
      if (peak * 4u > limit * 3u) gate->open_left_ms = gate->talk_hold_ms;
      gate->passed_frames++;
      return false;
    } else if (peak > limit) {
      if (++gate->over >= gate->talk_frames) {
        gate->over = 0u;
        gate->open_left_ms = gate->talk_hold_ms;
        gate->opens++;
        gate->passed_frames++;
        return false;
      }
      /* Loud, but not for long enough yet. Not learned from either: it may be a voice. */
      memset(mic, 0, count * sizeof(int16_t));
      gate->gated_frames++;
      return true;
    } else {
      gate->over = 0u;
    }
    /*
     * Learn the echo fraction from this frame. While the line is still being learned it follows quickly. After
     * that it moves slowly in both directions: the echo is a property of the line and does not jump about, but a
     * voice does. Learning quickly from every frame under the limit let the first, quieter part of a word raise
     * the limit just ahead of the rest of it, so a voice that did not start abruptly shut itself out (bench,
     * 2026-11-12: some calls could be interrupted and some could not).
     */
    if (far > gate->threshold) {
      uint32_t now_q16 = (uint32_t)(((uint64_t)peak << 16) / far);
      bool learning = gate->learned < gate->learn_frames;
      if (now_q16 > gate->echo_q16) {
        gate->echo_q16 += (now_q16 - gate->echo_q16) / (learning ? 2u : 32u);
      } else {
        gate->echo_q16 -= (gate->echo_q16 - now_q16) / (learning ? 8u : 64u);
      }
    }
    if (gate->learned < gate->learn_frames) gate->learned++;
  }
  memset(mic, 0, count * sizeof(int16_t));
  gate->gated_frames++;
  return true;
}

/* ---- uplink makeup gain ---- */

/* 10^(dB/20) in 1/4096ths, for 0 to 24 dB. */
static const uint32_t k_makeup_q12[YY_MAKEUP_MAX_DB + 1] = {4096,  4596,  5157,  5786,  6492,  7284,  8173,
                                                            9170,  10289, 11544, 12953, 14533, 16306, 18296,
                                                            20529, 23034, 25844, 28997, 32536, 36506, 40960,
                                                            45958, 51566, 57858, 64917};
/* +0.1 dB, the most the gain comes back up by in one block: 1 dB per 20 ms. 4096 * 10^(0.1/20). */
#define MAKEUP_RELEASE_Q12 4143u

bool yy_makeup_set_db(yy_makeup *makeup, int db) {
  if (makeup == NULL || db < 0 || db > YY_MAKEUP_MAX_DB) return false;
  makeup->db = db;
  makeup->gain_q12 = k_makeup_q12[db];
  if (makeup->now_q12 > makeup->gain_q12 || makeup->now_q12 < 4096u) makeup->now_q12 = makeup->gain_q12;
  return true;
}

void yy_makeup_reset(yy_makeup *makeup) {
  if (makeup == NULL) return;
  makeup->now_q12 = makeup->gain_q12;
  makeup->limited_frames = 0u;
  memset(makeup->held, 0, sizeof makeup->held);
}

void yy_makeup_init(yy_makeup *makeup, int db) {
  if (makeup == NULL) return;
  memset(makeup, 0, sizeof *makeup);
  if (!yy_makeup_set_db(makeup, db)) (void)yy_makeup_set_db(makeup, 0);
  yy_makeup_reset(makeup);
}

/* The most a block can be gained by without going over the ceiling, but never less than unity, nor more than set. */
static uint32_t makeup_block_limit(const yy_makeup *makeup, const int16_t *block) {
  uint32_t peak = (uint32_t)yy_peak(block, YY_MAKEUP_BLOCK);
  uint32_t limit = makeup->gain_q12;
  if (peak > 0u && (uint64_t)peak * limit > (uint64_t)YY_MAKEUP_CEILING * 4096u) {
    limit = (uint32_t)(((uint64_t)YY_MAKEUP_CEILING * 4096u) / peak);
    if (limit < 4096u) limit = 4096u;
  }
  return limit;
}

bool yy_makeup_apply(yy_makeup *makeup, int16_t *samples, size_t count) {
  int16_t work[YY_MAKEUP_MAX_FRAME + YY_MAKEUP_BLOCK];
  size_t blocks;
  size_t b;
  bool limited = false;
  uint32_t limit_here;
  if (makeup == NULL || samples == NULL || count == 0u || count > YY_MAKEUP_MAX_FRAME || count % YY_MAKEUP_BLOCK != 0u) {
    return false;
  }
  /* The held block, then this frame. All but the last block go out now; the last is held for the next frame. */
  memcpy(work, makeup->held, sizeof makeup->held);
  memcpy(&work[YY_MAKEUP_BLOCK], samples, count * sizeof(int16_t));
  blocks = count / YY_MAKEUP_BLOCK;
  limit_here = makeup_block_limit(makeup, work);
  for (b = 0u; b < blocks; b++) {
    int16_t *block = &work[b * YY_MAKEUP_BLOCK];
    uint32_t limit_next = makeup_block_limit(makeup, &work[(b + 1u) * YY_MAKEUP_BLOCK]);
    uint32_t from = makeup->now_q12;
    uint32_t to;
    int32_t g;
    int32_t step;
    unsigned n;
    /* At the end of this block the gain must suit both this block and the next; coming up, no faster than release. */
    to = limit_here < limit_next ? limit_here : limit_next;
    if (to > from) {
      uint32_t up = (uint32_t)(((uint64_t)from * MAKEUP_RELEASE_Q12) >> 12);
      if (up < from + 1u) up = from + 1u;
      if (to > up) to = up;
    }
    /*
     * `from` already suits this block (it was the last block's `to`, which looked ahead to this one), so a ramp
     * between the two never goes over this block's limit. Fixed steps; the last sample lands on `to` exactly.
     */
    step = ((int32_t)to - (int32_t)from) / (int32_t)YY_MAKEUP_BLOCK;
    g = (int32_t)from;
    for (n = 0u; n < YY_MAKEUP_BLOCK; n++) {
      int32_t v;
      g = n + 1u == YY_MAKEUP_BLOCK ? (int32_t)to : g + step;
      v = ((int32_t)block[n] * g) / 4096;
      if (v > 32767) v = 32767;
      if (v < -32768) v = -32768;
      block[n] = (int16_t)v;
    }
    /* Counted only when a loud block held the gain down, not while it is still coming up to a new setting. */
    if ((limit_here < limit_next ? limit_here : limit_next) < makeup->gain_q12) limited = true;
    makeup->now_q12 = to;
    limit_here = limit_next;
  }
  memcpy(samples, work, count * sizeof(int16_t));
  memcpy(makeup->held, &work[count], sizeof makeup->held);
  memset(work, 0, sizeof work);
  if (limited) makeup->limited_frames++;
  return true;
}

bool yy_makeup_set_q12(yy_makeup *makeup, uint32_t gain_q12) {
  int db = 0;
  if (makeup == NULL) return false;
  if (gain_q12 < 4096u) gain_q12 = 4096u;
  if (gain_q12 > k_makeup_q12[YY_MAKEUP_MAX_DB]) gain_q12 = k_makeup_q12[YY_MAKEUP_MAX_DB];
  while (db < YY_MAKEUP_MAX_DB && k_makeup_q12[db + 1] <= gain_q12) db++;
  makeup->db = db;
  makeup->gain_q12 = gain_q12;
  /* Turning down: the limiter's ramp takes it there within the next block. Turning up: its release does, 1 dB per
     20 ms at most. Either way, no step. */
  if (makeup->now_q12 < 4096u) makeup->now_q12 = gain_q12;
  return true;
}

/* ---- automatic gain on the caller's voice ---- */

/* 10^(k/200) in 1/4096ths, for the tenths of a dB between whole dB. */
static const uint32_t k_agc_tenth_q12[10] = {4096, 4143, 4191, 4240, 4289, 4339, 4389, 4440, 4491, 4543};

uint32_t yy_agc_q12(int d10) {
  if (d10 < 0) d10 = 0;
  if (d10 > YY_AGC_MAX_D10) d10 = YY_AGC_MAX_D10;
  return (uint32_t)(((uint64_t)k_makeup_q12[d10 / 10] * k_agc_tenth_q12[d10 % 10] + 2048u) >> 12);
}

bool yy_agc_set_start_db(yy_agc *agc, int start_db) {
  if (agc == NULL || start_db < 0 || start_db > YY_MAKEUP_MAX_DB) return false;
  agc->start_d10 = start_db * 10;
  return true;
}

void yy_agc_steer(yy_agc *agc, int d10) {
  if (agc == NULL) return;
  if (d10 < 0) d10 = 0;
  if (d10 > YY_AGC_MAX_D10) d10 = YY_AGC_MAX_D10;
  agc->glide_d10 = d10;
  agc->moving = false;
  /* Adapt afresh from the speech heard after this, not from the level measured before it. */
  agc->level_q4 = 0u;
}

void yy_agc_reset(yy_agc *agc) {
  if (agc == NULL) return;
  agc->gain_d10 = agc->start_d10;
  agc->glide_d10 = -1;
  agc->level_q4 = 0u;
  agc->noise_now = UINT16_MAX;
  agc->noise_last = UINT16_MAX;
  agc->window_frames = 0u;
  agc->heard = 0u;
  agc->run = 0u;
  agc->moving = false;
  agc->speech_frames = 0u;
  agc->far_frames = 0u;
}

void yy_agc_init(yy_agc *agc, int target_dbfs, int start_db) {
  if (agc == NULL) return;
  memset(agc, 0, sizeof *agc);
  agc->enabled = true;
  if (target_dbfs < -24 || target_dbfs > -6) target_dbfs = -18;
  /* Full scale turned down by the target. */
  agc->target = (uint16_t)((32767u * 4096u + yy_agc_q12(-target_dbfs * 10) / 2u) / yy_agc_q12(-target_dbfs * 10));
  if (!yy_agc_set_start_db(agc, start_db)) (void)yy_agc_set_start_db(agc, 0);
  yy_agc_reset(agc);
}

/* The least gain, in tenths of a dB, that brings `level_q4` up to the target. */
static int agc_wanted(const yy_agc *agc) {
  int lo = 0;
  int hi = YY_AGC_MAX_D10;
  uint64_t goal = (uint64_t)agc->target * 4096u * 16u;
  if ((uint64_t)agc->level_q4 * yy_agc_q12(hi) < goal) return hi;
  while (lo < hi) {
    int mid = (lo + hi) / 2;
    if ((uint64_t)agc->level_q4 * yy_agc_q12(mid) >= goal) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/* One step of a glide. True while gliding (it does not adapt then). */
static bool agc_glide(yy_agc *agc) {
  int err;
  if (agc->glide_d10 < 0) return false;
  err = agc->glide_d10 - agc->gain_d10;
  if (err > YY_AGC_GLIDE_D10) err = YY_AGC_GLIDE_D10;
  if (err < -YY_AGC_GLIDE_D10) err = -YY_AGC_GLIDE_D10;
  agc->gain_d10 += err;
  if (agc->gain_d10 == agc->glide_d10) agc->glide_d10 = -1;
  return true;
}

/* The line's noise: the quietest far-quiet frame peak over this window and the last. */
static uint32_t agc_noise(const yy_agc *agc) {
  uint16_t n = agc->noise_now < agc->noise_last ? agc->noise_now : agc->noise_last;
  return n == UINT16_MAX ? 0u : n;
}

int yy_agc_hold(yy_agc *agc) {
  if (agc == NULL) return 0;
  agc->run = 0u;
  if (!agc->enabled) {
    agc->speech_frames = 0u;
    agc->far_frames = 0u;
    if (agc->gain_d10 != agc->start_d10 && agc->glide_d10 != agc->start_d10) agc->glide_d10 = agc->start_d10;
  }
  (void)agc_glide(agc);
  return agc->gain_d10;
}

int yy_agc_update(yy_agc *agc, const int16_t *frame, size_t count, bool far_quiet) {
  uint16_t peak;
  uint32_t floor;
  int wanted;
  int err;
  if (agc == NULL) return 0;
  if (!agc->enabled || frame == NULL || count == 0u) return yy_agc_hold(agc);
  if (!far_quiet) {
    /* The agent, or its echo, or the caller talking over it: held. */
    agc->far_frames++;
    return yy_agc_hold(agc);
  }
  peak = (uint16_t)yy_peak(frame, count);
  /* Every far-quiet frame goes into the noise window, voice or not: the quietest of them is the noise. */
  if (peak < agc->noise_now) agc->noise_now = peak;
  if (++agc->window_frames >= YY_AGC_NOISE_WINDOW) {
    agc->noise_last = agc->noise_now;
    agc->noise_now = UINT16_MAX;
    agc->window_frames = 0u;
  }
  if (agc->heard < YY_AGC_NOISE_WINDOW) agc->heard++;
  floor = agc_noise(agc) * YY_AGC_NOISE_FACTOR;
  if (floor < YY_AGC_FLOOR) floor = YY_AGC_FLOOR;
  /* Nor is a voice across the room (yy_room): it is not turned up, and it does not set the level. */
  if (floor < agc->room_floor) floor = agc->room_floor;
  if (peak <= floor) {
    /* Not a voice: the line's noise, or a gap between words. Held (or gliding). */
    agc->run = 0u;
    (void)agc_glide(agc);
    return agc->gain_d10;
  }
  /* Loud stretches are counted through a glide too, so the take-back below happens once per stretch. */
  if (agc->run < 1000u) agc->run++;
  if (agc->run == 1u) agc->run_start_d10 = agc->glide_d10 >= 0 ? agc->glide_d10 : agc->gain_d10;
  if (agc->run == YY_AGC_RUN_UP_FRAMES + 1u && agc->gain_d10 > agc->run_start_d10 && agc->glide_d10 < 0) {
    /*
     * Loud for half a second without a dip: most likely a noise that has just started, which the noise window
     * has not learned yet. What this stretch added is taken back, gliding, so the noise is not sent hotter for
     * the rest of the call once the window has learned it and holds. A voice that really went on that long is
     * adapted on again after its next gap.
     */
    yy_agc_steer(agc, agc->run_start_d10);
  }
  if (agc_glide(agc)) return agc->gain_d10;
  if (agc->run < YY_AGC_SPEECH_FRAMES) return agc->gain_d10;
  agc->speech_frames++;
  if (agc->level_q4 == 0u) {
    agc->level_q4 = (uint32_t)peak * 16u;
  } else if ((uint32_t)peak * 16u > agc->level_q4) {
    agc->level_q4 += ((uint32_t)peak * 16u - agc->level_q4) / 8u;
  } else {
    agc->level_q4 -= (agc->level_q4 - (uint32_t)peak * 16u) / 16u;
  }
  wanted = agc_wanted(agc);
  /* Until a second of the line has been heard, the noise is not known yet: it may come down, never up. */
  if (agc->heard < YY_AGC_NOISE_WINDOW && wanted > agc->gain_d10) wanted = agc->gain_d10;
  /* Loud for more than half a second without a dip is more likely a noise the window has not caught up with than a
     voice: it may come down, not up, until the next gap. */
  if (agc->run > YY_AGC_RUN_UP_FRAMES && wanted > agc->gain_d10) wanted = agc->gain_d10;
  err = wanted - agc->gain_d10;
  if (err > YY_AGC_DEADBAND_D10 || err < -YY_AGC_DEADBAND_D10) agc->moving = true;
  if (agc->moving) {
    if (err > 0) {
      agc->gain_d10 += err < YY_AGC_UP_D10 ? err : YY_AGC_UP_D10;
    } else if (err < 0) {
      agc->gain_d10 -= -err < YY_AGC_DOWN_D10 ? -err : YY_AGC_DOWN_D10;
    }
    if (agc->gain_d10 == wanted) agc->moving = false;
  }
  if (agc->gain_d10 < 0) agc->gain_d10 = 0;
  if (agc->gain_d10 > YY_AGC_MAX_D10) agc->gain_d10 = YY_AGC_MAX_D10;
  return agc->gain_d10;
}

/* ---- room level ---- */

void yy_room_reset(yy_room *room) {
  if (room == NULL) return;
  memset(room->peaks, 0, sizeof room->peaks);
  room->stored = 0u;
  room->at = 0u;
  room->since = 0u;
  room->level = 0u;
  room->hold = 0u;
  room->gain_q12 = 4096u;
  room->ducked_frames = 0u;
}

bool yy_room_set_strength(yy_room *room, int strength) {
  int voice_d10;
  if (room == NULL || strength < 0 || strength > 100) return false;
  /* Off learns nothing, so what it knew is stale: turned on again, it learns the room afresh. */
  if (room->strength == 0 && strength > 0) {
    uint32_t ducked = room->ducked_frames;
    yy_room_reset(room);
    room->ducked_frames = ducked;
  }
  room->strength = strength;
  /* 6 dB plus a tenth per point; the open margin 2.5 dB under it; down by 0.24 dB per point. */
  voice_d10 = 60 + strength;
  room->voice_q12 = yy_agc_q12(voice_d10);
  room->open_q12 = yy_agc_q12(voice_d10 - 25);
  room->duck_q12 = (4096u * 4096u + yy_agc_q12(strength * 24 / 10) / 2u) / yy_agc_q12(strength * 24 / 10);
  return true;
}

void yy_room_init(yy_room *room) {
  if (room == NULL) return;
  memset(room, 0, sizeof *room);
  (void)yy_room_set_strength(room, YY_ROOM_DEFAULT_STRENGTH);
  yy_room_reset(room);
}

/* The room level times a gain in 1/4096ths, capped at `most`. */
static uint32_t room_times(const yy_room *room, uint32_t q12, uint32_t most) {
  uint32_t v = (uint32_t)(((uint64_t)room->level * q12 + 2048u) >> 12);
  return v < most ? v : most;
}

/* The YY_ROOM_RANK-th quietest stored peak. A counting pass per candidate would be slow; a copy and a partial
   selection sort of the quiet end is at most YY_ROOM_RANK passes over 300 values, twice a second (600 bytes of stack). */
static uint16_t room_rank(const yy_room *room) {
  uint16_t work[YY_ROOM_WINDOW];
  unsigned n = room->stored;
  unsigned rank = n * YY_ROOM_RANK / YY_ROOM_WINDOW;
  unsigned i;
  unsigned j;
  memcpy(work, room->peaks, n * sizeof work[0]);
  for (i = 0u; i <= rank && i < n; i++) {
    unsigned least = i;
    uint16_t t;
    for (j = i + 1u; j < n; j++) {
      if (work[j] < work[least]) least = j;
    }
    t = work[i];
    work[i] = work[least];
    work[least] = t;
  }
  return work[rank < n ? rank : n - 1u];
}

void yy_room_hear(yy_room *room, uint16_t peak, bool far_quiet) {
  uint32_t most;
  if (room == NULL || room->strength == 0 || !far_quiet) return;
  /* The caller at the handset, not the room. */
  if (peak >= YY_ROOM_NEAR) return;
  /* Stored at no more than four times the level now (twice YY_ROOM_BUSY before one is known), so the caller talking cannot
     run the level up fast. */
  most = room->level > 0u ? 4u * (uint32_t)room->level : 2u * YY_ROOM_BUSY;
  if (peak > most) peak = (uint16_t)most;
  room->peaks[room->at] = peak;
  room->at = (uint16_t)((room->at + 1u) % YY_ROOM_WINDOW);
  if (room->stored < YY_ROOM_WINDOW) room->stored++;
  if (++room->since >= YY_ROOM_EVERY) {
    room->since = 0u;
    if (room->stored >= YY_ROOM_MIN_FRAMES) {
      uint16_t level = room_rank(room);
      /* 0 means not known: a dead-silent room is level 1. */
      room->level = level > 0u ? level : 1u;
    }
  }
}

uint32_t yy_room_voice(const yy_room *room) {
  if (room == NULL || room->strength == 0 || room->level <= YY_ROOM_BUSY) return 0u;
  return room_times(room, room->voice_q12, YY_ROOM_VOICE_MAX);
}

bool yy_room_apply(yy_room *room, int16_t *samples, size_t count) {
  uint32_t from;
  uint32_t to;
  uint32_t peak;
  size_t i;
  if (room == NULL || samples == NULL || count == 0u) return false;
  from = room->gain_q12;
  peak = (uint32_t)yy_peak(samples, count);
  if (room->strength == 0 || room->level <= YY_ROOM_BUSY) {
    room->hold = 0u;
    to = 4096u;
  } else if (peak >= room_times(room, room->open_q12, YY_ROOM_OPEN_MAX)) {
    /* The caller: full level, from this frame. */
    room->hold = YY_ROOM_HOLD_FRAMES;
    to = 4096u;
  } else if (room->hold > 0u) {
    room->hold--;
    to = 4096u;
  } else {
    /* Only the room: down, over YY_ROOM_DOWN_FRAMES. */
    uint32_t step = (4096u - room->duck_q12) / YY_ROOM_DOWN_FRAMES + 1u;
    to = from > room->duck_q12 + step ? from - step : room->duck_q12;
  }
  room->gain_q12 = to;
  if (from == 4096u && to == 4096u) return false;
  /* Ramped across the frame, so the change makes no click. */
  for (i = 0u; i < count; i++) {
    int64_t g = (int64_t)from + ((int64_t)to - (int64_t)from) * (int64_t)(i + 1u) / (int64_t)count;
    samples[i] = (int16_t)(((int64_t)samples[i] * g) / 4096);
  }
  /* Counted only for sound: a frame the gate muted while the agent spoke is not the room being turned down. */
  if (to < 4096u && peak > 0u) room->ducked_frames++;
  return true;
}

/* ---- hook mute ---- */

void yy_hook_mute_reset(yy_hook_mute *mute) {
  if (mute == NULL) return;
  mute->left_ms = 0u;
  mute->muted_frames = 0u;
}

void yy_hook_mute_init(yy_hook_mute *mute) {
  if (mute == NULL) return;
  /* Two frames: the switch closing again on a flash clicks too. */
  mute->after_ms = 40u;
  yy_hook_mute_reset(mute);
}

bool yy_hook_mute_apply(yy_hook_mute *mute, bool loop_open, int16_t *mic, size_t count, uint32_t frame_ms) {
  if (mute == NULL || mic == NULL) return false;
  if (loop_open) {
    mute->left_ms = mute->after_ms;
  } else if (mute->left_ms > 0u) {
    mute->left_ms = mute->left_ms > frame_ms ? mute->left_ms - frame_ms : 0u;
  } else {
    return false;
  }
  memset(mic, 0, count * sizeof(int16_t));
  mute->muted_frames++;
  return true;
}
