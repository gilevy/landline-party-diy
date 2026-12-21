#ifndef YY_PROBE_H
#define YY_PROBE_H

/*
 * Finding out how late the line's echo comes back.
 *
 * The echo canceller is given two signals: what the kit played and what it then heard. It can only take the echo
 * out if the two are lined up, and the delay between them (the codec's output and input buffering, and the line
 * itself) is not known until it is measured. With the two out of step the canceller removes little: on the bench
 * it managed 9 to 15 dB.
 *
 * The probe plays a short burst of noise, records what comes back, and finds the shift at which the recording
 * best matches the burst. Noise is used because it matches itself at one shift only. It is a test sound made
 * here; nothing anyone said is recorded by it. Host-testable C, no platform.
 */

#include <stdbool.h>
#include <stdint.h>

/* The burst: 200 ms at 8 kHz. The recording: 600 ms, so an echo up to 400 ms late is still caught whole. */
#define YY_PROBE_PLAY 1600u
#define YY_PROBE_CAPTURE 4800u
#define YY_PROBE_AMPLITUDE 8000

/* Sample `index` of the burst (0 outside it). The same every time, so the recording can be matched against it. */
int16_t yy_probe_sample(uint32_t index);

typedef struct yy_probe_result {
  /* The recording holds a clear copy of the burst. False if nothing matched well enough to trust. */
  bool found;
  /* How late the copy is, in samples and in milliseconds. */
  uint32_t delay_samples;
  uint32_t delay_ms;
  /* How well it matched at that shift, 0 to 100. Noise against noise scores near 0; a clean echo near 100. */
  uint32_t match_pct;
  /* How loud the copy is, as tenths of a percent of the burst. */
  uint32_t level_permille;
  /* The whole frames to hold the played signal back by, so the echo falls just inside the canceller's reach. */
  uint32_t suggested_delay_frames;
} yy_probe_result;

/* `capture` holds `count` samples recorded from the moment the burst began playing. */
void yy_probe_analyse(const int16_t *capture, uint32_t count, uint32_t frame_samples, yy_probe_result *out);

#endif
