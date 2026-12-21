#include "yy_probe.h"

#include <stddef.h>
#include <string.h>

/* A match below this is not trusted: a line with no phone on it, or noise louder than the echo. */
#define PROBE_MIN_MATCH_PCT 30u
/* The echo is placed this many samples into the canceller's reach, not at its very edge. */
#define PROBE_LEAD_SAMPLES 40u

int16_t yy_probe_sample(uint32_t index) {
  uint32_t x;
  if (index >= YY_PROBE_PLAY) return 0;
  /* A fixed scramble of the index: the same burst every time, with no pattern that repeats inside it. */
  x = index * 2654435761u + 0x9e3779b9u;
  x ^= x >> 15;
  x *= 2246822519u;
  x ^= x >> 13;
  x *= 3266489917u;
  x ^= x >> 16;
  return (int16_t)((int32_t)(x % (2u * YY_PROBE_AMPLITUDE + 1u)) - YY_PROBE_AMPLITUDE);
}

static uint64_t isqrt64(uint64_t v) {
  uint64_t r = 0u;
  uint64_t bit = (uint64_t)1 << 62;
  while (bit > v) bit >>= 2;
  while (bit != 0u) {
    if (v >= r + bit) {
      v -= r + bit;
      r = (r >> 1) + bit;
    } else {
      r >>= 1;
    }
    bit >>= 2;
  }
  return r;
}

void yy_probe_analyse(const int16_t *capture, uint32_t count, uint32_t frame_samples, yy_probe_result *out) {
  uint64_t ref_energy = 0u;
  uint64_t window_energy = 0u;
  uint64_t best_energy = 0u;
  int64_t best_corr = 0;
  uint64_t best_score = 0u;
  uint32_t best_lag = 0u;
  uint32_t lags;
  uint32_t lag;
  uint32_t i;
  if (out == NULL) return;
  memset(out, 0, sizeof *out);
  if (capture == NULL || count < YY_PROBE_PLAY || frame_samples == 0u) return;
  lags = count - YY_PROBE_PLAY + 1u;
  for (i = 0u; i < YY_PROBE_PLAY; i++) {
    int32_t r = yy_probe_sample(i);
    ref_energy += (uint64_t)(r * r);
    window_energy += (uint64_t)((int32_t)capture[i] * (int32_t)capture[i]);
  }
  for (lag = 0u; lag < lags; lag++) {
    int64_t corr = 0;
    uint64_t mag;
    uint64_t score;
    for (i = 0u; i < YY_PROBE_PLAY; i++) corr += (int64_t)yy_probe_sample(i) * (int64_t)capture[lag + i];
    mag = (uint64_t)(corr < 0 ? -corr : corr);
    /*
     * The match is the correlation against the energy in this stretch of the recording, so a loud stretch that is
     * not the burst does not win. Compared as mag^2 / energy to stay in whole numbers.
     */
    score = window_energy > 0u ? (mag / 256u) * (mag / 256u) / (window_energy / 256u + 1u) : 0u;
    if (score > best_score) {
      best_score = score;
      best_corr = corr;
      best_lag = lag;
      best_energy = window_energy;
    }
    if (lag + 1u < lags) {
      /* Slide the stretch one sample on. */
      int32_t gone = capture[lag];
      int32_t come = capture[lag + YY_PROBE_PLAY];
      window_energy -= (uint64_t)(gone * gone);
      window_energy += (uint64_t)(come * come);
    }
  }
  if (best_energy == 0u || ref_energy == 0u) return;
  {
    uint64_t mag = (uint64_t)(best_corr < 0 ? -best_corr : best_corr);
    uint64_t norm = isqrt64(ref_energy) * isqrt64(best_energy);
    out->match_pct = norm > 0u ? (uint32_t)(mag * 100u / norm) : 0u;
    if (out->match_pct > 100u) out->match_pct = 100u;
    out->level_permille = (uint32_t)(isqrt64(best_energy) * 1000u / isqrt64(ref_energy));
  }
  out->delay_samples = best_lag;
  out->delay_ms = best_lag * 1000u / 8000u;
  out->found = out->match_pct >= PROBE_MIN_MATCH_PCT;
  out->suggested_delay_frames = best_lag > PROBE_LEAD_SAMPLES ? (best_lag - PROBE_LEAD_SAMPLES) / frame_samples : 0u;
}
