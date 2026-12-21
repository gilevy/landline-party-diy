#include "yy_aec.h"

#include <string.h>

#include "speex/speex_echo.h"
#include "speex/speex_preprocess.h"

#define FAR_ACTIVE_PEAK 300

bool yy_aec_init(yy_aec *aec, uint32_t tail_samples, uint32_t delay_frames) {
  int rate = YY_AEC_RATE_HZ;
  if (aec == NULL) return false;
  memset(aec, 0, sizeof *aec);
  if (tail_samples < YY_AEC_FRAME || tail_samples > 4000u || delay_frames > YY_AEC_MAX_DELAY_FRAMES) return false;
  aec->state = speex_echo_state_init((int)YY_AEC_FRAME, (int)tail_samples);
  if (aec->state == NULL) return false;
  (void)speex_echo_ctl(aec->state, SPEEX_ECHO_SET_SAMPLING_RATE, &rate);
  aec->delay_frames = delay_frames;
  /*
   * The second stage. It is told which echo canceller it follows, and asks it each frame what echo is left.
   * Noise reduction comes with it and cannot be switched off without switching the echo suppression off too, so
   * it is set as light as it goes: this is here for the echo, not to clean up the line.
   *
   * SpeexDSP does not check its own allocations, here or in the first stage above: if memory ran out, the program
   * would stop inside these calls, not get NULL back. The checks below are for form. Both stages are set up once,
   * at start, and never again, so this cannot happen in the middle of a call.
   */
  aec->suppressor = speex_preprocess_state_init((int)YY_AEC_FRAME, rate);
  if (aec->suppressor != NULL) {
    spx_int32_t noise_db = -3;
    spx_int32_t echo_db = -40;
    spx_int32_t echo_active_db = -15;
    spx_int32_t off = 0;
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_ECHO_STATE, aec->state);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_NOISE_SUPPRESS, &noise_db);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_ECHO_SUPPRESS, &echo_db);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_ECHO_SUPPRESS_ACTIVE, &echo_active_db);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_AGC, &off);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_VAD, &off);
    (void)speex_preprocess_ctl(aec->suppressor, SPEEX_PREPROCESS_SET_DEREVERB, &off);
  }
  aec->suppress = true;
  return true;
}

void yy_aec_set_suppress(yy_aec *aec, bool on) {
  if (aec != NULL) aec->suppress = on;
}

void yy_aec_free(yy_aec *aec) {
  if (aec == NULL || aec->state == NULL) return;
  if (aec->suppressor != NULL) speex_preprocess_state_destroy(aec->suppressor);
  aec->suppressor = NULL;
  speex_echo_state_destroy(aec->state);
  aec->state = NULL;
}

void yy_aec_reset(yy_aec *aec) {
  if (aec == NULL || aec->state == NULL) return;
  speex_echo_state_reset(aec->state);
  memset(aec->delay, 0, sizeof aec->delay);
  aec->delay_at = 0u;
  aec->in_energy = 0u;
  aec->out_energy = 0u;
  if (aec->suppressor != NULL) {
    /*
     * The second stage has no reset of its own, and it keeps the last frame it was given and half of the last one
     * it produced, to overlap with the next. Two frames of silence push both out, so nothing of one call's sound
     * is in the first frame of the next. Its running estimates of noise and echo level stay; they are levels, not
     * sound, and settle to the new call within a second.
     */
    int16_t quiet[YY_AEC_FRAME];
    unsigned n;
    for (n = 0u; n < 2u; n++) {
      memset(quiet, 0, sizeof quiet);
      (void)speex_preprocess_run(aec->suppressor, quiet);
    }
  }
}

bool yy_aec_set_delay(yy_aec *aec, uint32_t delay_frames) {
  if (aec == NULL || delay_frames > YY_AEC_MAX_DELAY_FRAMES) return false;
  aec->delay_frames = delay_frames;
  yy_aec_reset(aec);
  return true;
}

static uint64_t energy(const int16_t *x) {
  uint64_t sum = 0u;
  unsigned n;
  for (n = 0u; n < YY_AEC_FRAME; n++) sum += (uint64_t)((int32_t)x[n] * (int32_t)x[n]);
  return sum;
}

void yy_aec_process(yy_aec *aec, const int16_t *mic, const int16_t *far, int16_t *out) {
  int16_t result[YY_AEC_FRAME];
  const int16_t *ref = far;
  bool active = false;
  unsigned n;
  if (aec == NULL || mic == NULL || far == NULL || out == NULL) return;
  if (aec->state == NULL) {
    if (out != mic) memcpy(out, mic, sizeof result);
    return;
  }
  if (aec->delay_frames > 0u) {
    /* Swap the newest played frame in and take the one from delay_frames ago out. */
    int16_t *slot = aec->delay[aec->delay_at];
    memcpy(result, slot, sizeof result);
    memcpy(slot, far, sizeof result);
    aec->delay_at = (aec->delay_at + 1u) % aec->delay_frames;
    ref = result;
  }
  for (n = 0u; n < YY_AEC_FRAME && !active; n++) active = ref[n] > FAR_ACTIVE_PEAK || ref[n] < -FAR_ACTIVE_PEAK;
  if (active) aec->in_energy += energy(mic);
  {
    int16_t cleaned[YY_AEC_FRAME];
    speex_echo_cancellation(aec->state, mic, ref, cleaned);
    /* Second stage: turn down what the first left, using its own estimate of it. */
    if (aec->suppress && aec->suppressor != NULL) (void)speex_preprocess_run(aec->suppressor, cleaned);
    if (active) aec->out_energy += energy(cleaned);
    memcpy(out, cleaned, sizeof cleaned);
  }
}

int yy_aec_reduction_db(yy_aec *aec) {
  uint64_t in;
  uint64_t out;
  int db = 0;
  if (aec == NULL) return 0;
  in = aec->in_energy;
  out = aec->out_energy;
  aec->in_energy = 0u;
  aec->out_energy = 0u;
  if (in == 0u) return 0;
  if (out == 0u) out = 1u;
  /* Each factor of two in energy is about 3 dB. Integer only, so this is usable in a console line. */
  while (in >= out * 2u && db < 90) {
    out *= 2u;
    db += 3;
  }
  return db;
}
