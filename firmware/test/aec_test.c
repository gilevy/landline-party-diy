/*
 * Host test for the echo canceller wrapper (src/aec.c over third_party/speexdsp).
 * A synthetic far-end signal is played into a made-up line echo (delay, two reflections) and the canceller must
 * remove most of it, while leaving a near-end talker alone. This shows the wrapper and build settings work.
 * It says nothing about a real phone line or the real board.
 */
#include "yy_aec.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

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

#define PI 3.14159265358979323846
#define ECHO_DELAY 260 /* samples: 32.5 ms, like a codec buffer plus the line */
#define HIST 1024

static uint32_t g_seed = 12345u;
static double g_lp;
static int16_t g_hist[HIST];
static unsigned g_hist_at;

/* Speech-band noise in bursts: half a second of sound, a fifth of a second of quiet. */
static int16_t far_sample(unsigned n) {
  double white;
  g_seed = g_seed * 1664525u + 1013904223u;
  white = ((double)(g_seed >> 8) / 8388608.0) - 1.0;
  g_lp += 0.25 * (white - g_lp);
  if ((n % 5600u) >= 4000u) return 0;
  return (int16_t)lround(g_lp * 14000.0);
}

static int16_t echo_of(int16_t played) {
  double v;
  g_hist[g_hist_at] = played;
  v = 0.35 * (double)g_hist[(g_hist_at + HIST - ECHO_DELAY) % HIST] -
      0.12 * (double)g_hist[(g_hist_at + HIST - ECHO_DELAY - 5) % HIST] +
      0.05 * (double)g_hist[(g_hist_at + HIST - ECHO_DELAY - 20) % HIST];
  g_hist_at = (g_hist_at + 1u) % HIST;
  return (int16_t)lround(v);
}

static double frame_energy(const int16_t *x) {
  double sum = 0.0;
  unsigned n;
  for (n = 0u; n < YY_AEC_FRAME; n++) sum += (double)x[n] * (double)x[n];
  return sum;
}

/* Runs `frames` frames. Returns energy in and out over the last `tail` frames. */
static void run(yy_aec *aec, unsigned frames, unsigned tail, double near_amp, double *in, double *out, double *near) {
  static unsigned n_total;
  int16_t far[YY_AEC_FRAME];
  int16_t mic[YY_AEC_FRAME];
  int16_t clean[YY_AEC_FRAME];
  int16_t talker[YY_AEC_FRAME];
  unsigned f;
  unsigned n;
  *in = *out = *near = 0.0;
  for (f = 0u; f < frames; f++) {
    for (n = 0u; n < YY_AEC_FRAME; n++, n_total++) {
      far[n] = far_sample(n_total);
      talker[n] = (int16_t)lround(near_amp * sin(2.0 * PI * 800.0 * (double)n_total / 8000.0));
      mic[n] = (int16_t)(echo_of(far[n]) + talker[n]);
    }
    yy_aec_process(aec, mic, far, clean);
    if (f + tail >= frames) {
      *in += frame_energy(mic);
      *out += frame_energy(clean);
      *near += frame_energy(talker);
    }
  }
}

int main(void) {
  yy_aec aec;
  double in;
  double out;
  double near;
  int16_t a[YY_AEC_FRAME];
  int16_t b[YY_AEC_FRAME];

  CHECK(!yy_aec_init(&aec, 10u, 0u));
  CHECK(!yy_aec_init(&aec, 1280u, YY_AEC_MAX_DELAY_FRAMES + 1u));
  CHECK(!yy_aec_init(NULL, 1280u, 0u));
  CHECK(yy_aec_init(&aec, 1280u, 1u));

  /* Five seconds of far-end sound only. In the last second the echo must be at least 20 dB down. */
  run(&aec, 250u, 50u, 0.0, &in, &out, &near);
  printf("echo only: %.1f dB removed\n", 10.0 * log10(in / (out + 1.0)));
  CHECK(in > 0.0);
  CHECK(out * 100.0 < in);
  CHECK(yy_aec_reduction_db(&aec) >= 6);

  /* Someone on the handset talks over it. Their voice must come through close to its own level. */
  run(&aec, 150u, 50u, 3000.0, &in, &out, &near);
  printf("talk-over: near talker %.1f dB relative to its own level\n", 10.0 * log10(out / near));
  CHECK(out > near * 0.5);
  CHECK(out < near * 2.0);

  /* Reset forgets the line and starts again without crashing. */
  yy_aec_reset(&aec);
  run(&aec, 10u, 10u, 0.0, &in, &out, &near);
  CHECK(yy_aec_reduction_db(&aec) >= 0);

  /*
   * The two stages against the first alone, on the same line from a fresh start. The first models the line and
   * subtracts; the second turns down what is left. Together they must take out a good deal more.
   */
  {
    yy_aec one;
    yy_aec two;
    double in1;
    double out1;
    double in2;
    double out2;
    double n1;
    double n2;
    double first_db;
    double both_db;
    CHECK(yy_aec_init(&one, 1280u, 1u));
    CHECK(yy_aec_init(&two, 1280u, 1u));
    CHECK(one.suppressor != NULL && two.suppressor != NULL && two.suppress);
    yy_aec_set_suppress(&one, false);
    g_seed = 12345u;
    g_lp = 0.0;
    memset(g_hist, 0, sizeof g_hist);
    g_hist_at = 0u;
    run(&one, 250u, 50u, 0.0, &in1, &out1, &n1);
    g_seed = 12345u;
    g_lp = 0.0;
    memset(g_hist, 0, sizeof g_hist);
    g_hist_at = 0u;
    run(&two, 250u, 50u, 0.0, &in2, &out2, &n2);
    first_db = 10.0 * log10(in1 / (out1 + 1.0));
    both_db = 10.0 * log10(in2 / (out2 + 1.0));
    printf("first stage alone: %.1f dB removed; both stages: %.1f dB\n", first_db, both_db);
    CHECK(both_db >= first_db + 8.0);
    CHECK(both_db >= 30.0);
    /* With the second stage on, someone talking over the far end still comes through near their own level. */
    run(&two, 150u, 50u, 3000.0, &in2, &out2, &n2);
    CHECK(out2 > n2 * 0.4 && out2 < n2 * 2.0);
    /* And with nobody at the far end, a talker is not turned down by it. */
    {
      int16_t quiet[YY_AEC_FRAME];
      int16_t voice[YY_AEC_FRAME];
      int16_t result[YY_AEC_FRAME];
      double e_in = 0.0;
      double e_out = 0.0;
      unsigned f;
      unsigned n;
      memset(quiet, 0, sizeof quiet);
      for (f = 0u; f < 100u; f++) {
        for (n = 0u; n < YY_AEC_FRAME; n++) voice[n] = (int16_t)lround(3000.0 * sin(2.0 * PI * 700.0 * (double)(f * YY_AEC_FRAME + n) / 8000.0));
        yy_aec_process(&two, voice, quiet, result);
        if (f >= 50u) {
          e_in += frame_energy(voice);
          e_out += frame_energy(result);
        }
      }
      CHECK(e_out > e_in * 0.5 && e_out < e_in * 1.5);
    }
    /*
     * Reset leaves nothing of the sound that went before, in either stage, whether or not the second was in use:
     * silence in gives exact silence out from the first frame.
     */
    {
      unsigned pass;
      for (pass = 0u; pass < 2u; pass++) {
        yy_aec *which = pass == 0u ? &one : &two;
        int16_t loud[YY_AEC_FRAME];
        int16_t zero[YY_AEC_FRAME];
        int16_t result[YY_AEC_FRAME];
        unsigned f;
        unsigned i;
        bool silent = true;
        yy_aec_set_suppress(which, true);
        for (f = 0u; f < 5u; f++) {
          for (i = 0u; i < YY_AEC_FRAME; i++) loud[i] = (int16_t)(((f * YY_AEC_FRAME + i) * 7919u) % 20000u) - 10000;
          memset(zero, 0, sizeof zero);
          yy_aec_process(which, loud, zero, result);
        }
        /* The pass with the second stage switched off at reset still has it cleared. */
        if (pass == 0u) yy_aec_set_suppress(which, false);
        yy_aec_reset(which);
        yy_aec_set_suppress(which, true);
        memset(zero, 0, sizeof zero);
        memset(result, 0x55, sizeof result);
        yy_aec_process(which, zero, zero, result);
        for (i = 0u; i < YY_AEC_FRAME; i++) silent = silent && result[i] == 0;
        CHECK(silent);
      }
    }
    yy_aec_set_suppress(NULL, true);
    yy_aec_free(&one);
    yy_aec_free(&two);
    CHECK(one.suppressor == NULL && two.suppressor == NULL);
  }

  /* The delay can be changed while it runs, up to the longest the delay line holds, and it learns again after. */
  CHECK(!yy_aec_set_delay(&aec, YY_AEC_MAX_DELAY_FRAMES + 1u));
  CHECK(aec.delay_frames == 1u);
  CHECK(yy_aec_set_delay(&aec, YY_AEC_MAX_DELAY_FRAMES));
  CHECK(aec.delay_frames == YY_AEC_MAX_DELAY_FRAMES);
  run(&aec, 20u, 10u, 0.0, &in, &out, &near);
  CHECK(yy_aec_set_delay(&aec, 0u));
  run(&aec, 20u, 10u, 0.0, &in, &out, &near);
  CHECK(yy_aec_set_delay(&aec, 1u));
  /* Lined up again, it removes the echo again. */
  run(&aec, 250u, 50u, 0.0, &in, &out, &near);
  CHECK(out * 100.0 < in);
  CHECK(!yy_aec_set_delay(NULL, 1u));

  /* Freed, the state is gone and freeing again is harmless. Nothing is left allocated when the test ends. */
  yy_aec_free(&aec);
  CHECK(aec.state == NULL);
  yy_aec_free(&aec);
  yy_aec_free(NULL);

  /* With no canceller state the microphone passes through untouched. */
  memset(&aec, 0, sizeof aec);
  memset(a, 0, sizeof a);
  a[5] = 777;
  yy_aec_process(&aec, a, a, b);
  CHECK(b[5] == 777);
  yy_aec_process(NULL, a, a, b);

  printf("aec_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
