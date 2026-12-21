#ifndef YY_AEC_H
#define YY_AEC_H

/*
 * Echo canceller for the phone line: a thin wrapper over the SpeexDSP echo canceller in third_party/speexdsp.
 * It removes, from what the handset side sends, the part that is the kit's own playback coming back off the line,
 * so the far end does not hear itself and the caller can still talk over it.
 *
 * Unlike the rest of the firmware core this allocates memory, once, in yy_aec_init. It is not part of libyy_core.
 * It keeps no audio beyond the filter's own short history.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define YY_AEC_FRAME 160u /* 20 ms at 8 kHz */
#define YY_AEC_RATE_HZ 8000
/* Up to 240 ms. The first bench line needed more than the 80 ms this used to allow. */
#define YY_AEC_MAX_DELAY_FRAMES 12u

typedef struct yy_aec {
  void *state;
  /* The second stage: suppresses what the first leaves. Set by yy_aec_init, NULL only after yy_aec_free. */
  void *suppressor;
  bool suppress;
  uint32_t delay_frames;
  uint32_t delay_at;
  int16_t delay[YY_AEC_MAX_DELAY_FRAMES][YY_AEC_FRAME];
  /* Running sums over frames where the far end was audible, for a rough "how much echo was removed" figure. */
  uint64_t in_energy;
  uint64_t out_energy;
} yy_aec;

/*
 * tail_samples: how long an echo the filter can model. delay_frames: whole frames by which the played signal is
 * held back before the canceller sees it, to line it up with the codec's own input and output latency.
 */
bool yy_aec_init(yy_aec *aec, uint32_t tail_samples, uint32_t delay_frames);
void yy_aec_reset(yy_aec *aec);
/*
 * Changes how many frames the played signal is held back by, and starts the filter learning again: what it had
 * learned was for the old alignment. False (and nothing changed) if `delay_frames` is out of range.
 */
bool yy_aec_set_delay(yy_aec *aec, uint32_t delay_frames);
/*
 * Turns the second stage on or off. The first stage models the line and subtracts the echo, which on its own took
 * out 9 to 15 dB on the bench. The second, SpeexDSP's preprocessor, is given the first stage's own estimate of the
 * echo it failed to remove and turns that part of the spectrum down: by up to 40 dB while only the far end is
 * talking, and by 15 dB while the caller is talking too, so the caller is not turned down with it. On by default.
 */
void yy_aec_set_suppress(yy_aec *aec, bool on);
/* Gives back what yy_aec_init allocated. The kit never calls this; a host program that exits cleanly does. */
void yy_aec_free(yy_aec *aec);
/* One 20 ms frame. `mic` is what was captured, `far` what was played during it. `out` may be `mic`. */
void yy_aec_process(yy_aec *aec, const int16_t *mic, const int16_t *far, int16_t *out);
/* Echo removed so far, in whole dB (0 when unknown). Resets the running sums. */
int yy_aec_reduction_db(yy_aec *aec);

#endif
