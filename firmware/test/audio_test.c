/* Host test for src/audio.c: the 24 kHz to 8 kHz and 8 kHz to 16 kHz converters, the sample ring, the echo gate and
   the uplink makeup gain. */
#include "yy_audio.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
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
#define BUF_N 9600u

static int16_t g_in[BUF_N];
static int16_t g_out[BUF_N];

static void sine(double hz, double amp, double rate, size_t count) {
  size_t n;
  for (n = 0u; n < count; n++) g_in[n] = (int16_t)lround(amp * sin(2.0 * PI * hz * (double)n / rate));
}

/* Amplitude of one frequency in the output, measured after the filter has settled. */
static double level(double hz, double rate, size_t count) {
  double re = 0.0;
  double im = 0.0;
  size_t n;
  size_t skip = 200u;
  for (n = skip; n < count; n++) {
    double w = 2.0 * PI * hz * (double)n / rate;
    re += (double)g_out[n] * cos(w);
    im += (double)g_out[n] * sin(w);
  }
  return 2.0 * sqrt(re * re + im * im) / (double)(count - skip);
}

static void test_decimator(void) {
  yy_decim3 d;
  size_t wrote;
  size_t n;
  yy_decim3_init(&d);

  /* 300 ms at 24 kHz in gives 300 ms at 8 kHz out. */
  sine(1000.0, 10000.0, 24000.0, 7200u);
  wrote = yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N);
  CHECK(wrote == 2400u);
  /* 1 kHz, the middle of the telephone band, comes through at its own level. */
  CHECK(level(1000.0, 8000.0, wrote) > 9700.0 && level(1000.0, 8000.0, wrote) < 10300.0);

  /* 3 kHz is still close to full level. */
  yy_decim3_reset(&d);
  sine(3000.0, 10000.0, 24000.0, 7200u);
  wrote = yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N);
  CHECK(level(3000.0, 8000.0, wrote) > 9000.0 && level(3000.0, 8000.0, wrote) < 10500.0);

  /* 5 kHz cannot exist at 8 kHz. It would fold down to 3 kHz; it must be removed instead. */
  yy_decim3_reset(&d);
  sine(5000.0, 10000.0, 24000.0, 7200u);
  wrote = yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N);
  CHECK(level(3000.0, 8000.0, wrote) < 300.0);
  /* So must 9 kHz, which would fold down to 1 kHz. */
  yy_decim3_reset(&d);
  sine(9000.0, 10000.0, 24000.0, 7200u);
  wrote = yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N);
  CHECK(level(1000.0, 8000.0, wrote) < 100.0);

  /* A constant stays the same constant. */
  yy_decim3_reset(&d);
  for (n = 0u; n < 7200u; n++) g_in[n] = 12000;
  wrote = yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N);
  for (n = 200u; n < wrote; n++) CHECK(g_out[n] >= 11990 && g_out[n] <= 12010);

  /* Full scale does not wrap around. */
  yy_decim3_reset(&d);
  for (n = 0u; n < 7200u; n++) g_in[n] = (n / 24u) % 2u == 0u ? 32767 : -32768;
  CHECK(yy_decim3_process(&d, g_in, 7200u, g_out, BUF_N) == 2400u);

  /* Odd-sized pieces give exactly what one call gives. */
  {
    static int16_t whole[BUF_N];
    static int16_t pieces[BUF_N];
    static const size_t sizes[] = {1u, 7u, 480u, 2u, 1199u, 5u, 5506u};
    size_t at = 0u;
    size_t got = 0u;
    unsigned i;
    sine(700.0, 9000.0, 24000.0, 7200u);
    yy_decim3_reset(&d);
    wrote = yy_decim3_process(&d, g_in, 7200u, whole, BUF_N);
    yy_decim3_reset(&d);
    for (i = 0u; i < sizeof sizes / sizeof sizes[0]; i++) {
      got += yy_decim3_process(&d, g_in + at, sizes[i], pieces + got, BUF_N - got);
      at += sizes[i];
    }
    CHECK(at == 7200u);
    CHECK(got == wrote);
    CHECK(memcmp(whole, pieces, wrote * sizeof(int16_t)) == 0);
  }

  /* Too little room writes nothing rather than overrunning. */
  CHECK(yy_decim3_process(&d, g_in, 300u, g_out, 50u) == 0u);
  CHECK(yy_decim3_process(NULL, g_in, 3u, g_out, 8u) == 0u);
}

static void test_interpolator(void) {
  yy_interp2 u;
  size_t wrote;
  size_t n;
  yy_interp2_init(&u);

  /* 300 ms at 8 kHz in gives 300 ms at 16 kHz out, at the same level. */
  sine(1000.0, 10000.0, 8000.0, 2400u);
  wrote = yy_interp2_process(&u, g_in, 2400u, g_out, BUF_N);
  CHECK(wrote == 4800u);
  CHECK(level(1000.0, 16000.0, wrote) > 9700.0 && level(1000.0, 16000.0, wrote) < 10300.0);
  /* Doubling the rate creates a mirror image at 7 kHz. It must be filtered out. */
  CHECK(level(7000.0, 16000.0, wrote) < 100.0);

  yy_interp2_reset(&u);
  sine(3000.0, 10000.0, 8000.0, 2400u);
  wrote = yy_interp2_process(&u, g_in, 2400u, g_out, BUF_N);
  CHECK(level(3000.0, 16000.0, wrote) > 9000.0 && level(3000.0, 16000.0, wrote) < 10500.0);
  CHECK(level(5000.0, 16000.0, wrote) < 300.0);

  /* A constant stays the same constant on both output phases. */
  yy_interp2_reset(&u);
  for (n = 0u; n < 2400u; n++) g_in[n] = -9000;
  wrote = yy_interp2_process(&u, g_in, 2400u, g_out, BUF_N);
  for (n = 200u; n < wrote; n++) CHECK(g_out[n] >= -9010 && g_out[n] <= -8990);

  /* Split input gives the same output. */
  {
    static int16_t whole[BUF_N];
    static int16_t pieces[BUF_N];
    sine(450.0, 8000.0, 8000.0, 2400u);
    yy_interp2_reset(&u);
    (void)yy_interp2_process(&u, g_in, 2400u, whole, BUF_N);
    yy_interp2_reset(&u);
    (void)yy_interp2_process(&u, g_in, 777u, pieces, BUF_N);
    (void)yy_interp2_process(&u, g_in + 777u, 1623u, pieces + 1554u, BUF_N - 1554u);
    CHECK(memcmp(whole, pieces, 4800u * sizeof(int16_t)) == 0);
  }

  CHECK(yy_interp2_process(&u, g_in, 100u, g_out, 199u) == 0u);
  CHECK(yy_interp2_process(NULL, g_in, 3u, g_out, 8u) == 0u);
}

static void test_ring(void) {
  yy_ring ring;
  int16_t store[8];
  int16_t in[8] = {1, 2, 3, 4, 5, 6, 7, 8};
  int16_t out[8];
  yy_ring_init(&ring, store, 8u);
  CHECK(yy_ring_used(&ring) == 0u && yy_ring_space(&ring) == 7u);
  CHECK(!yy_ring_push(&ring, in, 8u));
  CHECK(yy_ring_push(&ring, in, 5u));
  CHECK(yy_ring_used(&ring) == 5u && yy_ring_space(&ring) == 2u);
  CHECK(yy_ring_pop(&ring, out, 3u) == 3u && out[0] == 1 && out[2] == 3);
  /* Wraps around the end of the storage. */
  CHECK(yy_ring_push(&ring, in, 5u));
  CHECK(yy_ring_used(&ring) == 7u);
  CHECK(!yy_ring_push(&ring, in, 1u));
  CHECK(yy_ring_pop(&ring, out, 8u) == 7u);
  CHECK(out[0] == 4 && out[1] == 5 && out[2] == 1 && out[6] == 5);
  CHECK(yy_ring_pop(&ring, out, 4u) == 0u);
  CHECK(yy_ring_push(&ring, in, 4u));
  yy_ring_drop(&ring);
  CHECK(yy_ring_used(&ring) == 0u);
  yy_ring_init(&ring, NULL, 8u);
  CHECK(!yy_ring_push(&ring, in, 1u) && yy_ring_pop(&ring, out, 1u) == 0u);
}

static void test_gate(void) {
  yy_echo_gate gate;
  int16_t quiet[320];
  int16_t loud[320];
  int16_t mic[320];
  unsigned n;
  memset(quiet, 0, sizeof quiet);
  for (n = 0u; n < 320u; n++) {
    loud[n] = (int16_t)((n % 2u) == 0u ? 4000 : -4000);
    mic[n] = 1234;
  }
  yy_echo_gate_init(&gate);
  /* Talk-over is the default. This test is of the plain setting. */
  CHECK(gate.mode == YY_GATE_TALK_OVER && gate.enabled);
  yy_echo_gate_set_mode(&gate, YY_GATE_ON);
  yy_echo_gate_far(&gate, quiet, 320u, 20u);
  CHECK(!yy_echo_gate_apply(&gate, mic, 320u) && mic[0] == 1234);
  yy_echo_gate_far(&gate, loud, 320u, 20u);
  CHECK(yy_echo_gate_apply(&gate, mic, 320u) && mic[0] == 0 && mic[319] == 0);
  /* Stays closed through the hang time, then opens. */
  CHECK(gate.hang_ms == 100u);
  for (n = 0u; n < gate.hang_ms / 20u - 1u; n++) {
    yy_echo_gate_far(&gate, quiet, 320u, 20u);
    mic[0] = 1234;
    CHECK(yy_echo_gate_apply(&gate, mic, 320u));
  }
  yy_echo_gate_far(&gate, quiet, 320u, 20u);
  mic[0] = 1234;
  CHECK(!yy_echo_gate_apply(&gate, mic, 320u) && mic[0] == 1234);
  /* Switched off, it never touches the microphone. */
  gate.enabled = false;
  yy_echo_gate_far(&gate, loud, 320u, 20u);
  CHECK(!yy_echo_gate_apply(&gate, mic, 320u) && mic[0] == 1234);
  CHECK(yy_peak(loud, 320u) == 4000 && yy_peak(NULL, 3u) == 0);
}

/* ---- talk-over ---- */

#define GF 160u /* one 20 ms frame at 8 kHz */

static uint32_t g_noise = 2463534242u;
static int16_t noise(int amplitude) {
  g_noise ^= g_noise << 13;
  g_noise ^= g_noise >> 17;
  g_noise ^= g_noise << 5;
  return (int16_t)((int)(g_noise % (uint32_t)(2 * amplitude + 1)) - amplitude);
}

typedef struct phone_line {
  int16_t history[8][GF]; /* what was played, a few frames back */
  unsigned at;
} phone_line;

/*
 * One frame of a call. `far_amp` is how loud the agent is (0 = silent), `near_amp` how loud the person at the handset
 * is. The microphone hears 4 % of what was played three frames ago (the line's echo after the canceller), plus the
 * person. Returns true if the gate muted the frame.
 */
static bool call_frame(yy_echo_gate *gate, phone_line *line, int far_amp, int near_amp) {
  int16_t far[GF];
  int16_t mic[GF];
  const int16_t *echoed;
  unsigned n;
  for (n = 0u; n < GF; n++) far[n] = far_amp > 0 ? noise(far_amp) : 0;
  memcpy(line->history[line->at % 8u], far, sizeof far);
  echoed = line->history[(line->at + 8u - 3u) % 8u];
  line->at++;
  for (n = 0u; n < GF; n++) {
    int v = echoed[n] / 25 + (near_amp > 0 ? noise(near_amp) : 0);
    mic[n] = (int16_t)(v > 32767 ? 32767 : v < -32768 ? -32768 : v);
  }
  yy_echo_gate_far(gate, far, GF, 20u);
  return yy_echo_gate_apply(gate, mic, GF);
}

static unsigned run_call(yy_echo_gate *gate, phone_line *line, unsigned frames, int far_amp, int near_amp) {
  unsigned muted = 0u;
  unsigned f;
  for (f = 0u; f < frames; f++) {
    if (call_frame(gate, line, far_amp, near_amp)) muted++;
  }
  return muted;
}

static void test_talk_over(void) {
  yy_echo_gate gate;
  static phone_line line;
  unsigned f;
  unsigned first_open;
  unsigned muted;
  uint32_t opens;

  /* The agent talks for ten seconds and nobody else does: every frame is muted. Its own echo never opens the gate. */
  yy_echo_gate_init(&gate);
  memset(&line, 0, sizeof line);
  CHECK(run_call(&gate, &line, 500u, 20000, 0) == 500u);
  CHECK(gate.opens == 0u && gate.passed_frames == 0u);
  /* It has learned roughly what fraction comes back: about 4 %. */
  CHECK(gate.echo_q16 > 65536u / 40u && gate.echo_q16 < 65536u / 12u);

  /* The agent gets louder and quieter. The expected echo follows what is being played, so it still stays shut. */
  CHECK(run_call(&gate, &line, 100u, 30000, 0) == 100u);
  CHECK(run_call(&gate, &line, 100u, 6000, 0) == 100u);
  CHECK(run_call(&gate, &line, 100u, 28000, 0) == 100u);
  CHECK(gate.opens == 0u);

  /* Someone speaks over it at an ordinary level. The gate opens within 60 ms and stays open while they talk. */
  first_open = 0u;
  for (f = 0u; f < 100u; f++) {
    bool was_muted = call_frame(&gate, &line, 20000, 4000);
    if (!was_muted && first_open == 0u) first_open = f + 1u;
    if (first_open != 0u) CHECK(!was_muted);
  }
  CHECK(first_open >= 2u && first_open <= 3u);
  CHECK(gate.opens == 1u && gate.passed_frames >= 97u);
  /* While it is open the platform is told the caller is talking, so it can stop playing the answer they cut off. */
  CHECK(yy_echo_gate_talking(&gate));
  CHECK(gate.last_limit >= gate.talk_floor);

  /* They stop. The gate closes again after its hold, and the agent's echo is shut out as before. */
  muted = run_call(&gate, &line, 100u, 20000, 0);
  CHECK(muted >= 100u - 400u / 20u - 1u && muted < 100u);
  CHECK(run_call(&gate, &line, 100u, 20000, 0) == 100u);
  CHECK(!yy_echo_gate_talking(&gate));
  opens = gate.opens;
  CHECK(opens == 1u);

  /* A quieter talker, about a quarter of the level above and only a little over the echo, still gets through. */
  (void)run_call(&gate, &line, 25u, 20000, 1200);
  CHECK(gate.opens == opens + 1u);
  (void)run_call(&gate, &line, 100u, 20000, 0);
  CHECK(!yy_echo_gate_talking(&gate));
  opens = gate.opens;

  /*
   * A voice that starts quietly and builds, as speech does, still opens it. (Found on the bench: the gate used to
   * learn from the quiet start of a word and raise its limit just ahead of the rest.)
   */
  {
    unsigned ramp;
    for (ramp = 0u; ramp < 12u; ramp++) (void)call_frame(&gate, &line, 20000, 200 + (int)ramp * 250);
    CHECK(gate.opens == opens + 1u);
    (void)run_call(&gate, &line, 100u, 20000, 0);
    opens = gate.opens;
  }
  /* And a voice held just under the limit for two seconds does not teach it to ignore a louder one afterwards. */
  {
    uint32_t before = gate.echo_q16;
    (void)run_call(&gate, &line, 100u, 20000, 500);
    CHECK(gate.echo_q16 < before * 3u);
    (void)run_call(&gate, &line, 20u, 20000, 3500);
    CHECK(gate.opens == opens + 1u);
    (void)run_call(&gate, &line, 150u, 20000, 0);
    opens = gate.opens;
  }

  /*
   * The first 300 ms of each reply: the canceller lets more echo through as the agent starts, so nothing opens the
   * gate then, however loud the microphone is. After that a voice opens it as usual.
   */
  (void)run_call(&gate, &line, 30u, 0, 0);
  CHECK(run_call(&gate, &line, 15u, 20000, 6000) == 15u);
  CHECK(gate.opens == opens);
  (void)run_call(&gate, &line, 10u, 20000, 6000);
  CHECK(gate.opens == opens + 1u);
  (void)run_call(&gate, &line, 150u, 20000, 0);
  opens = gate.opens;
  /* A pause shorter than the hang time is the same reply going on, not a new start. */
  (void)run_call(&gate, &line, 5u, 0, 0);
  (void)run_call(&gate, &line, 4u, 20000, 6000);
  CHECK(gate.opens == opens + 1u);
  (void)run_call(&gate, &line, 150u, 20000, 0);
  opens = gate.opens;

  /*
   * Answering straight after the agent stops. The caller is quiet (under the voice floor, so they cannot open the
   * gate), and starts in the very next frame. Only the hang time is muted: four frames (80 ms), which still covers
   * the echo of the last frame played (three frames late on this simulated line). It was seven at 160 ms. Of those,
   * the two from 60 ms on are counted for the console (the first two carry the echo), with the caller's level, once
   * the quiet has lasted long enough to be the end of the reply.
   */
  {
    uint32_t tail_before = gate.tail_frames;
    unsigned muted_now = 0u;
    (void)run_call(&gate, &line, 50u, 20000, 0);
    for (f = 0u; f < 10u; f++) {
      if (call_frame(&gate, &line, 0, 300)) muted_now++;
    }
    CHECK(muted_now == 4u);
    CHECK(gate.tail_frames == tail_before + 2u);
    CHECK(gate.tail_peak >= 300u);
    /* A pause between the agent's words (100 ms) mutes the same frames but is not counted. */
    (void)run_call(&gate, &line, 50u, 20000, 0);
    tail_before = gate.tail_frames;
    (void)run_call(&gate, &line, 5u, 0, 300);
    CHECK(gate.tail_pending == 2u);
    (void)run_call(&gate, &line, 20u, 20000, 0);
    CHECK(gate.tail_frames == tail_before && gate.tail_pending == 0u);
    /* Nobody answering: what passes once the hang has run out is silence, not the agent's echo. */
    (void)run_call(&gate, &line, 50u, 20000, 0);
    muted_now = 0u;
    for (f = 0u; f < 10u; f++) {
      int16_t far[GF];
      int16_t mic[GF];
      const int16_t *echoed;
      unsigned k;
      memset(far, 0, sizeof far);
      memcpy(line.history[line.at % 8u], far, sizeof far);
      echoed = line.history[(line.at + 8u - 3u) % 8u];
      line.at++;
      for (k = 0u; k < GF; k++) mic[k] = (int16_t)(echoed[k] / 25);
      yy_echo_gate_far(&gate, far, GF, 20u);
      if (yy_echo_gate_apply(&gate, mic, GF)) muted_now++;
      else CHECK(yy_peak(mic, GF) == 0);
    }
    CHECK(muted_now == 4u);
    (void)run_call(&gate, &line, 150u, 20000, 0);
    opens = gate.opens;
  }

  /* A single loud frame (a click on the line) does not open it. */
  CHECK(call_frame(&gate, &line, 20000, 9000));
  CHECK(run_call(&gate, &line, 50u, 20000, 0) == 50u);
  CHECK(gate.opens == opens);

  /* Someone speaking very quietly, under the echo, is not let through: there is nothing to tell them apart by. */
  CHECK(run_call(&gate, &line, 100u, 20000, 150) == 100u);
  CHECK(gate.opens == opens);

  /* With the agent silent the microphone is never touched, in any setting. */
  (void)run_call(&gate, &line, 20u, 0, 0);
  CHECK(run_call(&gate, &line, 100u, 0, 4000) == 0u);

  /* In the first half second of far-end sound it only learns, even if someone is already talking. */
  yy_echo_gate_init(&gate);
  memset(&line, 0, sizeof line);
  CHECK(run_call(&gate, &line, 25u, 20000, 4000) == 25u);
  CHECK(gate.opens == 0u);
  /* That taught it a fraction that is too high. It comes back down while only the agent talks... */
  (void)run_call(&gate, &line, 300u, 20000, 0);
  /* ...and then a voice opens it again. */
  (void)run_call(&gate, &line, 20u, 20000, 4000);
  CHECK(gate.opens == 1u);

  /* A new call starts from nothing: what was learned on the last line is forgotten. */
  yy_echo_gate_reset(&gate);
  CHECK(gate.echo_q16 == 0u && gate.learned == 0u && gate.open_left_ms == 0u && gate.hang_left_ms == 0u);
  CHECK(gate.tail_frames == 0u && gate.tail_peak == 0u && gate.tail_pending == 0u);
  CHECK(gate.mode == YY_GATE_TALK_OVER);

  /* The plain setting never opens, whoever talks. Off never mutes. An unknown setting is taken as the safe one. */
  yy_echo_gate_init(&gate);
  yy_echo_gate_set_mode(&gate, YY_GATE_ON);
  memset(&line, 0, sizeof line);
  CHECK(run_call(&gate, &line, 200u, 20000, 8000) == 200u);
  yy_echo_gate_set_mode(&gate, YY_GATE_OFF);
  CHECK(!gate.enabled);
  CHECK(run_call(&gate, &line, 200u, 20000, 8000) == 0u);
  CHECK(!yy_echo_gate_talking(&gate) && !yy_echo_gate_talking(NULL));
  yy_echo_gate_set_mode(&gate, (yy_gate_mode)7);
  CHECK(gate.mode == YY_GATE_ON && gate.enabled);
  yy_echo_gate_set_mode(NULL, YY_GATE_ON);
  yy_echo_gate_reset(NULL);
}

static void fill(int16_t *frame, size_t count, double amp, double hz, size_t *at) {
  size_t n;
  for (n = 0u; n < count; n++) {
    frame[n] = (int16_t)lround(amp * sin(2.0 * PI * hz * (double)(*at) / 8000.0));
    (*at)++;
  }
}

/* Runs `frames` frames of a steady tone through the gain; returns the loudest sample sent in the last of them. */
static int16_t makeup_run(yy_makeup *m, unsigned frames, double amp, size_t *at) {
  int16_t frame[160];
  unsigned f;
  for (f = 0u; f < frames; f++) {
    fill(frame, 160u, amp, 400.0, at);
    CHECK(yy_makeup_apply(m, frame, 160u));
  }
  return yy_peak(frame, 160u);
}

static void test_makeup(void) {
  yy_makeup m;
  int16_t frame[160];
  int16_t copy[160];
  size_t at = 0u;
  int i;
  int16_t peak;

  /* Settings: 0 to 24 dB. Anything else is refused and changes nothing; a bad starting value means 0 dB. */
  yy_makeup_init(&m, 99);
  CHECK(m.db == 0 && m.gain_q12 == 4096u);
  yy_makeup_init(&m, 12);
  CHECK(m.db == 12 && m.now_q12 == m.gain_q12);
  CHECK(!yy_makeup_set_db(&m, -3) && !yy_makeup_set_db(&m, 25) && m.db == 12);
  CHECK(!yy_makeup_set_db(NULL, 6));
  /* A frame that is not whole 2 ms blocks, or too long, is refused and left alone. */
  for (i = 0; i < 160; i++) frame[i] = 100;
  CHECK(!yy_makeup_apply(&m, frame, 150u) && frame[0] == 100);
  CHECK(!yy_makeup_apply(&m, frame, 0u) && !yy_makeup_apply(NULL, frame, 160u) && !yy_makeup_apply(&m, NULL, 160u));

  /* 0 dB sends the frame as it came, 2 ms (one block) late; the first block of a call is silence. */
  yy_makeup_init(&m, 0);
  fill(frame, 160u, 20000.0, 400.0, &at);
  memcpy(copy, frame, sizeof frame);
  CHECK(yy_makeup_apply(&m, frame, 160u));
  CHECK(yy_peak(frame, YY_MAKEUP_BLOCK) == 0);
  CHECK(memcmp(&frame[YY_MAKEUP_BLOCK], copy, (160u - YY_MAKEUP_BLOCK) * sizeof(int16_t)) == 0);
  CHECK(memcmp(m.held, &copy[160u - YY_MAKEUP_BLOCK], sizeof m.held) == 0);

  /* +12 dB on a quiet voice: four times as loud (10^(12/20) = 3.98), from the start of a call. */
  yy_makeup_init(&m, 12);
  peak = makeup_run(&m, 2u, 1000.0, &at);
  CHECK(peak > 3900 && peak < 4060);
  CHECK(m.limited_frames == 0u);

  /* Silence, and a frame the gate muted, stay silent. */
  memset(frame, 0, sizeof frame);
  CHECK(yy_makeup_apply(&m, frame, 160u));
  memset(frame, 0, sizeof frame);
  CHECK(yy_makeup_apply(&m, frame, 160u));
  CHECK(yy_peak(frame, 160u) == 0);

  /* A loud sustained sound is held at the ceiling, not clipped: nothing over -3 dBFS, nothing at full scale. */
  for (i = 0; i < 10; i++) {
    peak = makeup_run(&m, 1u, 12000.0, &at);
    CHECK(peak <= YY_MAKEUP_CEILING);
  }
  CHECK(peak > YY_MAKEUP_CEILING - 400);
  CHECK(m.limited_frames >= 10u);
  CHECK(m.now_q12 < m.gain_q12);

  /*
   * The turn-down edge. Quiet at full gain, then a loud step in the middle of a frame. The gain ramps down across
   * the 2 ms before the loud part, in small steps, so the first loud sample is already at the ceiling and the gain
   * never drops by more than a step between samples. DC, so every sample shows the gain.
   */
  {
    int16_t two[320];
    int32_t g_prev = -1;
    unsigned n;
    yy_makeup_init(&m, 12);
    for (n = 0u; n < 320u; n++) two[n] = n < 248u ? 1000 : 8000;
    CHECK(yy_makeup_apply(&m, two, 160u));
    CHECK(yy_makeup_apply(&m, &two[160], 160u));
    /* Out 16 samples late: input n is output n + 16. */
    for (n = 16u; n < 320u; n++) {
      int32_t in = n - 16u < 248u ? 1000 : 8000;
      int32_t g = (int32_t)two[n] * 4096 / in;
      CHECK(two[n] <= YY_MAKEUP_CEILING);
      if (g_prev >= 0) CHECK(g <= g_prev + 8 && g >= g_prev - 1500);
      g_prev = g;
    }
    /*
     * The loud part starts at sample 248, inside the block 240..255. Full gain up to the end of the block before the
     * ramp (223), the ramp across 224..239, and the ceiling's gain from 240, so sample 248 is already at the ceiling.
     */
    CHECK(two[16u + 223u] > 3950);
    CHECK(two[16u + 239u] < 3000);
    CHECK(two[16u + 248u] <= YY_MAKEUP_CEILING && two[16u + 248u] > YY_MAKEUP_CEILING - 200);
  }

  /* Already over the ceiling: sent as it came, never made quieter than it arrived. */
  yy_makeup_init(&m, 12);
  (void)makeup_run(&m, 1u, 30000.0, &at);
  fill(frame, 160u, 30000.0, 400.0, &at);
  memcpy(copy, frame, sizeof frame);
  CHECK(yy_makeup_apply(&m, frame, 160u));
  CHECK(memcmp(&frame[YY_MAKEUP_BLOCK], copy, (160u - YY_MAKEUP_BLOCK) * sizeof(int16_t)) == 0);
  CHECK(m.now_q12 == 4096u);

  /*
   * Afterwards the gain comes back by at most 1 dB per 20 ms, smoothly: a steady level rises from sample to sample
   * and frame to frame, never jumps, and is at the full 12 dB again within about a quarter of a second.
   */
  {
    int32_t last = 1000;
    int k;
    for (k = 0; k < 16; k++) {
      int n;
      for (n = 0; n < 160; n++) frame[n] = 1000;
      CHECK(yy_makeup_apply(&m, frame, 160u));
      for (n = k == 0 ? YY_MAKEUP_BLOCK : 0; n < 160; n++) {
        CHECK(frame[n] >= last);
        CHECK((double)frame[n] <= (double)last * 1.01 + 1.0);
        last = frame[n];
      }
      /* The held loud block goes out first at unity; nine blocks of 0.1 dB follow: 0.9 dB, 1109. */
      if (k == 0) CHECK(frame[159] > 1100 && frame[159] < 1120);
    }
    CHECK(m.now_q12 == m.gain_q12);
    CHECK(frame[159] > 3970 && frame[159] < 3990);
  }

  /* A call starting: the limiter lets go, the count is cleared and the held block is zeroed; the gain stays. */
  m.now_q12 = 4096u;
  yy_makeup_reset(&m);
  CHECK(m.now_q12 == m.gain_q12 && m.limited_frames == 0u && m.db == 12);
  CHECK(yy_peak(m.held, YY_MAKEUP_BLOCK) == 0);
  /* Turning the gain down mid-call takes effect at once. */
  CHECK(yy_makeup_set_db(&m, 6) && m.now_q12 == m.gain_q12);
  for (i = 0; i < 160; i++) frame[i] = -1000;
  CHECK(yy_makeup_apply(&m, frame, 160u));
  CHECK(frame[YY_MAKEUP_BLOCK] == -1995);
  /* The full range: 24 dB on full-scale negative samples is limited, not wrapped. */
  CHECK(yy_makeup_set_db(&m, 24));
  for (i = 0; i < 160; i++) frame[i] = -32768;
  CHECK(yy_makeup_apply(&m, frame, 160u));
  for (i = 0; i < 160; i++) frame[i] = -32768;
  CHECK(yy_makeup_apply(&m, frame, 160u));
  CHECK(frame[100] == -32768 && frame[159] == -32768);
  yy_makeup_reset(NULL);
}

static void test_hook_mute(void) {
  yy_hook_mute mute;
  int16_t mic[160];
  int i;
  yy_hook_mute_init(&mute);
  /* Loop closed: the caller is sent as they are. */
  for (i = 0; i < 160; i++) mic[i] = 1234;
  CHECK(!yy_hook_mute_apply(&mute, false, mic, 160u, 20u) && mic[0] == 1234);
  /* The handset goes down: silence from the first frame, for as long as the loop is open. */
  for (i = 0; i < 30; i++) {
    mic[0] = 9000;
    mic[159] = -9000;
    CHECK(yy_hook_mute_apply(&mute, true, mic, 160u, 20u) && mic[0] == 0 && mic[159] == 0);
  }
  /* A hook flash: the loop closes again; two more frames are muted for the switch closing, then the caller is back. */
  for (i = 0; i < 2; i++) {
    mic[0] = 9000;
    CHECK(yy_hook_mute_apply(&mute, false, mic, 160u, 20u) && mic[0] == 0);
  }
  mic[0] = 1234;
  CHECK(!yy_hook_mute_apply(&mute, false, mic, 160u, 20u) && mic[0] == 1234);
  CHECK(mute.muted_frames == 32u);
  yy_hook_mute_reset(&mute);
  CHECK(mute.muted_frames == 0u && mute.left_ms == 0u && mute.after_ms == 40u);
  CHECK(!yy_hook_mute_apply(NULL, true, mic, 160u, 20u) && !yy_hook_mute_apply(&mute, true, NULL, 160u, 20u));
}


/* One frame of a 400 Hz tone at `amp` through the automatic gain; returns the gain it gave. */
static int agc_frame(yy_agc *agc, double amp, bool far_quiet, size_t *at) {
  int16_t frame[160];
  fill(frame, 160u, amp, 400.0, at);
  return yy_agc_update(agc, frame, 160u, far_quiet);
}

/* The line between words: a faint hiss-level tone, far end quiet. */
#define AGC_HISS 20.0

static int agc_quiet(yy_agc *agc, unsigned frames, size_t *at) {
  int g = agc->gain_d10;
  unsigned f;
  for (f = 0u; f < frames; f++) g = agc_frame(agc, AGC_HISS, true, at);
  return g;
}

/* `words` words of a talker at `amp`, far end quiet: 200 ms of voice, then a 100 ms gap. */
static int agc_words(yy_agc *agc, double amp, unsigned words, size_t *at) {
  int g = agc->gain_d10;
  unsigned w;
  unsigned f;
  for (w = 0u; w < words; w++) {
    for (f = 0u; f < 15u; f++) g = agc_frame(agc, f < 10u ? amp : AGC_HISS, true, at);
  }
  return g;
}

/* Steady noise, far end quiet: 60 Hz hum, or white noise whose loudest sample is about `amp`. */
static uint32_t g_noise_seed = 12345u;
static int agc_noise(yy_agc *agc, double amp, bool hum, unsigned frames, size_t *at) {
  int16_t frame[160];
  int g = agc->gain_d10;
  unsigned f;
  size_t n;
  for (f = 0u; f < frames; f++) {
    if (hum) {
      fill(frame, 160u, amp, 60.0, at);
    } else {
      for (n = 0u; n < 160u; n++) {
        /* Sum of three uniforms: roughly Gaussian, so the frame peak varies from frame to frame. */
        double v = 0.0;
        int k;
        for (k = 0; k < 3; k++) {
          g_noise_seed = g_noise_seed * 1664525u + 1013904223u;
          v += ((double)(g_noise_seed >> 8) / 8388608.0 - 1.0);
        }
        frame[n] = (int16_t)lround(v * amp / 2.4);
      }
    }
    g = yy_agc_update(agc, frame, 160u, true);
  }
  return g;
}

/* The gain that brings a speech-frame peak of `amp` to the -18 dBFS target, in tenths of a dB. */
static int agc_ideal(double amp) { return (int)lround(200.0 * log10((32767.0 * pow(10.0, -18.0 / 20.0)) / amp)); }

static void test_agc(void) {
  yy_agc agc;
  yy_makeup m;
  size_t at = 0u;
  int g;
  int i;

  /* The gain table: whole dB match the makeup's, tenths in between. */
  CHECK(yy_agc_q12(0) == 4096u && yy_agc_q12(-5) == 4096u);
  CHECK(yy_agc_q12(120) == 16306u && yy_agc_q12(240) == 64917u && yy_agc_q12(999) == 64917u);
  CHECK(fabs((double)yy_agc_q12(125) - 4096.0 * pow(10.0, 0.625)) < 8.0);
  for (i = 1; i <= 240; i++) CHECK(yy_agc_q12(i) > yy_agc_q12(i - 1));

  /* Settings. A bad target means -18 dBFS, a bad start gain 0 dB. */
  yy_agc_init(&agc, -18, 12);
  CHECK(agc.enabled && agc.start_d10 == 120 && agc.gain_d10 == 120);
  CHECK(agc.target > 4100u && agc.target < 4150u);
  yy_agc_init(&agc, 3, 99);
  CHECK(agc.target > 4100u && agc.target < 4150u && agc.start_d10 == 0);
  CHECK(!yy_agc_set_start_db(&agc, -1) && !yy_agc_set_start_db(&agc, 25) && !yy_agc_set_start_db(NULL, 6));
  CHECK(yy_agc_set_start_db(&agc, 6) && agc.start_d10 == 60 && agc.gain_d10 == 0);
  yy_agc_reset(&agc);
  CHECK(agc.gain_d10 == 60);
  CHECK(yy_agc_update(NULL, NULL, 160u, true) == 0 && yy_agc_hold(NULL) == 0);
  CHECK(yy_agc_update(&agc, NULL, 160u, true) == 60);

  /*
   * A quiet phone: -40 dBFS speech-frame peaks, which want about +22 dB. The line is heard for a second first. From
   * +12 it climbs no faster than 0.2 dB a frame, and settles within the dead band in a few seconds of speech.
   */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  CHECK(agc.gain_d10 == 120);
  g = agc_words(&agc, 328.0, 3u, &at);
  CHECK(g > 120 && g <= 120 + 30 * YY_AGC_UP_D10);
  g = agc_words(&agc, 328.0, 40u, &at);
  CHECK(abs(g - agc_ideal(328.0)) <= YY_AGC_DEADBAND_D10);
  CHECK(agc.speech_frames > 200u);
  /* Settled, it stays put. */
  {
    int before = g;
    g = agc_words(&agc, 328.0, 30u, &at);
    CHECK(abs(g - before) <= 2);
  }

  /* Talking from the very start of a call: not turned up until a second of the line has been heard. */
  yy_agc_init(&agc, -18, 12);
  for (i = 0; i < (int)YY_AGC_NOISE_WINDOW - 1; i++) CHECK(agc_frame(&agc, i % 15 < 10 ? 328.0 : AGC_HISS, true, &at) == 120);
  g = agc_words(&agc, 328.0, 40u, &at);
  CHECK(abs(g - agc_ideal(328.0)) <= YY_AGC_DEADBAND_D10);

  /* Quieter still (-45 dBFS wants +27 dB): capped at +24. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  g = agc_words(&agc, 184.0, 60u, &at);
  CHECK(g == YY_AGC_MAX_D10);

  /* A loud phone: -10 dBFS wants 0 dB. Down quickly, 0.6 dB a frame, and allowed before the line is known. */
  yy_agc_init(&agc, -18, 12);
  g = agc_words(&agc, 10362.0, 4u, &at);
  CHECK(g == 0);
  /* -24 dBFS: about +6 dB. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  g = agc_words(&agc, 2068.0, 20u, &at);
  CHECK(abs(g - agc_ideal(2068.0)) <= YY_AGC_DEADBAND_D10);

  /*
   * Steady noise on the line, over the absolute floor: hum and white noise at -47 and -40 dBFS, from the start of
   * the call and for 6 s. Not a voice: the gain stays at the start.
   */
  {
    static const double levels[2] = {146.0, 328.0};
    int l;
    int hum;
    for (l = 0; l < 2; l++) {
      for (hum = 0; hum < 2; hum++) {
        yy_agc_init(&agc, -18, 12);
        g = agc_noise(&agc, levels[l], hum != 0, 300u, &at);
        CHECK(abs(g - 120) <= 5);
        CHECK(agc.speech_frames < 10u);
      }
    }
    /* And noise 6 dB over the absolute floor that starts after a quiet second: a few dB at most while the noise
       window catches up, taken back after half a second, then held. */
    for (hum = 0; hum < 2; hum++) {
      int top = 0;
      yy_agc_init(&agc, -18, 12);
      (void)agc_quiet(&agc, 2u * YY_AGC_NOISE_WINDOW, &at);
      for (i = 0; i < 150; i++) {
        g = agc_noise(&agc, 208.0, hum != 0, 1u, &at);
        if (g > top) top = g;
      }
      CHECK(top <= 120 + (int)YY_AGC_RUN_UP_FRAMES * YY_AGC_UP_D10);
      CHECK(abs(g - 120) <= YY_AGC_DEADBAND_D10);
      CHECK(agc_noise(&agc, 208.0, hum != 0, 300u, &at) == g);
      /* A voice over that noise still counts. */
      CHECK(agc_words(&agc, 1500.0, 20u, &at) != g);
    }
  }

  /*
   * Hum or hiss at -47 and -40 dBFS that starts 3 s into a call, after the caller has been talking and the gain has
   * moved: once the noise window has it, the gain is back within 1 dB of where it was when the noise began, and
   * stays there.
   */
  {
    static const double levels[2] = {146.0, 328.0};
    int l;
    int hum;
    for (l = 0; l < 2; l++) {
      for (hum = 0; hum < 2; hum++) {
        int before;
        yy_agc_init(&agc, -18, 12);
        (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
        before = agc_words(&agc, 600.0, 10u, &at);
        CHECK(before != 120);
        g = agc_noise(&agc, levels[l], hum != 0, 150u, &at);
        CHECK(abs(g - before) <= YY_AGC_DEADBAND_D10);
        CHECK(abs(agc_noise(&agc, levels[l], hum != 0, 300u, &at) - before) <= YY_AGC_DEADBAND_D10);
      }
    }
  }

  /* The far end audible: held, however quiet or loud the microphone is, and counted. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  for (i = 0; i < 200; i++) CHECK(agc_frame(&agc, (i & 1) ? 300.0 : 12000.0, false, &at) == 120);
  CHECK(agc.far_frames == 200u && agc.speech_frames == 0u);
  /* The handset going down: held, and not counted as the far end. */
  for (i = 0; i < 30; i++) CHECK(yy_agc_hold(&agc) == 120);
  CHECK(agc.far_frames == 200u && agc.speech_frames == 0u);

  /* Silence: held, and never turned up. */
  for (i = 0; i < 200; i++) CHECK(agc_frame(&agc, 40.0, true, &at) == 120);
  {
    int16_t zero[160];
    memset(zero, 0, sizeof zero);
    for (i = 0; i < 50; i++) CHECK(yy_agc_update(&agc, zero, 160u, true) == 120);
  }
  CHECK(agc.speech_frames == 0u);
  /* Under the absolute floor: never a voice. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  CHECK(agc_words(&agc, 80.0, 30u, &at) == 120 && agc.speech_frames == 0u);

  /* A click, two loud frames then quiet, is not a voice. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  for (i = 0; i < 20; i++) {
    (void)agc_frame(&agc, 20000.0, true, &at);
    (void)agc_frame(&agc, 20000.0, true, &at);
    (void)agc_frame(&agc, AGC_HISS, true, &at);
  }
  CHECK(agc.gain_d10 == 120 && agc.speech_frames == 0u);

  /* The caller stops to let the agent speak: the gain holds through the reply and the quiet after it. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  g = agc_words(&agc, 600.0, 20u, &at);
  for (i = 0; i < 150; i++) CHECK(agc_frame(&agc, 3000.0, false, &at) == g);
  for (i = 0; i < 150; i++) CHECK(agc_frame(&agc, 30.0, true, &at) == g);

  /*
   * With the real echo gate deciding when the far end is quiet. The agent speaks for 400 ms; its echo comes back
   * through a canceller whose reference is held back 120 ms, so the microphone carries it for 200 ms after the last
   * far frame was queued, louder than any voice floor. The hang alone (100 ms) would let the AGC hear the end of
   * that echo; the hang plus the delay plus 40 ms does not. Then the caller answers, and it adapts.
   */
  {
    yy_echo_gate gate;
    int16_t far[160];
    int16_t mic[160];
    const uint32_t extra_ms = 6u * 20u + 40u;
    bool hang_alone_heard_echo = false;
    yy_echo_gate_init(&gate);
    yy_agc_init(&agc, -18, 12);
    for (i = 0; i < (int)YY_AGC_NOISE_WINDOW; i++) {
      yy_echo_gate_far(&gate, NULL, 160u, 20u);
      fill(mic, 160u, AGC_HISS, 400.0, &at);
      (void)yy_agc_update(&agc, mic, 160u, yy_echo_gate_far_quiet(&gate, extra_ms));
    }
    for (i = 0; i < 30; i++) {
      bool talking = i < 20;
      size_t far_at = at;
      if (talking) {
        fill(far, 160u, 8000.0, 400.0, &far_at);
        yy_echo_gate_far(&gate, far, 160u, 20u);
      } else {
        yy_echo_gate_far(&gate, NULL, 160u, 20u);
      }
      /* The echo: from the first frame, until 10 frames after the agent stopped. */
      fill(mic, 160u, i < 30 ? 1200.0 : AGC_HISS, 400.0, &at);
      if (yy_echo_gate_far_quiet(&gate, 0u)) hang_alone_heard_echo = true;
      CHECK(yy_agc_update(&agc, mic, 160u, yy_echo_gate_far_quiet(&gate, extra_ms)) == 120);
    }
    CHECK(hang_alone_heard_echo);
    CHECK(agc.speech_frames == 0u && agc.far_frames > 20u);
    for (i = 0; i < 60; i++) {
      yy_echo_gate_far(&gate, NULL, 160u, 20u);
      fill(mic, 160u, i % 15 < 10 ? 328.0 : AGC_HISS, 400.0, &at);
      (void)yy_agc_update(&agc, mic, 160u, yy_echo_gate_far_quiet(&gate, extra_ms));
    }
    CHECK(agc.speech_frames > 0u && agc.gain_d10 > 120);
    CHECK(yy_echo_gate_far_quiet(NULL, 0u));
  }

  /* Speech-like: 200 ms words of uneven loudness, 100 ms gaps. Settles, and then does not pump. */
  yy_agc_init(&agc, -18, 12);
  {
    int lo = 999;
    int hi = -1;
    unsigned f;
    for (f = 0u; f < 1500u; f++) {
      unsigned in_word = f % 15u;
      double amp = in_word >= 10u ? 30.0 : ((f / 15u) % 2u ? 250.0 : 500.0) * (in_word % 2u ? 0.7 : 1.0);
      g = agc_frame(&agc, amp, true, &at);
      if (f >= 750u) {
        if (g < lo) lo = g;
        if (g > hi) hi = g;
      }
    }
    CHECK(hi - lo <= 20);
    CHECK(lo > 120);
  }

  /* `callergain` during a call: a glide at 1 dB a frame, not a step, either way; then it adapts again. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  CHECK(yy_agc_set_start_db(&agc, 0));
  yy_agc_steer(&agc, agc.start_d10);
  {
    int prev = agc.gain_d10;
    for (i = 0; i < 12; i++) {
      g = agc_frame(&agc, 2068.0, true, &at);
      CHECK(prev - g == YY_AGC_GLIDE_D10);
      prev = g;
    }
    CHECK(g == 0 && agc.glide_d10 == -1);
  }
  /* The level measured before the change is forgotten: it adapts from what it hears next. */
  yy_agc_init(&agc, -18, 12);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  (void)agc_words(&agc, 328.0, 5u, &at);
  CHECK(agc.level_q4 > 0u);
  yy_agc_steer(&agc, 60);
  CHECK(agc.level_q4 == 0u);
  yy_agc_steer(&agc, 0);
  for (i = 0; i < 30; i++) (void)yy_agc_hold(&agc);
  yy_agc_steer(&agc, 999);
  for (i = 0; i < 3; i++) CHECK(yy_agc_hold(&agc) == (i + 1) * YY_AGC_GLIDE_D10);
  yy_agc_steer(NULL, 0);

  /* Off: glides back to the start gain, learns nothing, and its counters read zero. */
  yy_agc_init(&agc, -18, 9);
  (void)agc_quiet(&agc, YY_AGC_NOISE_WINDOW, &at);
  (void)agc_words(&agc, 328.0, 20u, &at);
  for (i = 0; i < 10; i++) (void)agc_frame(&agc, 300.0, false, &at);
  CHECK(agc.gain_d10 > 120 && agc.speech_frames > 0u && agc.far_frames == 10u);
  agc.enabled = false;
  {
    int prev = agc.gain_d10;
    for (i = 0; i < 30; i++) {
      g = agc_frame(&agc, 328.0, true, &at);
      CHECK(prev - g >= 0 && prev - g <= YY_AGC_GLIDE_D10);
      prev = g;
    }
  }
  CHECK(g == 90 && agc.speech_frames == 0u && agc.far_frames == 0u);
  CHECK(agc_words(&agc, 328.0, 20u, &at) == 90 && agc.speech_frames == 0u);

  /* Fine makeup gain: clamped to unity..+24 dB, `db` the whole dB under it. */
  yy_makeup_init(&m, 0);
  CHECK(yy_makeup_set_q12(&m, yy_agc_q12(175)) && m.db == 17 && m.gain_q12 == yy_agc_q12(175));
  CHECK(yy_makeup_set_q12(&m, 100u) && m.db == 0 && m.gain_q12 == 4096u);
  CHECK(yy_makeup_set_q12(&m, 900000u) && m.db == 24 && m.gain_q12 == 64917u);
  CHECK(!yy_makeup_set_q12(NULL, 4096u));

  /*
   * With the limiter. A quiet talker brings the gain to +24 dB; then they lean into the handset and are 26 dB
   * louder. The limiter holds every sent frame at or under -3 dBFS from the first, the automatic gain (which
   * measures before the makeup gain, so the limiter does not fool it) then turns the gain down, and once it has
   * the limiter has nothing left to do.
   */
  {
    int16_t frame[160];
    unsigned f;
    uint32_t limited_before;
    int16_t loudest = 0;
    yy_agc_init(&agc, -18, 12);
    yy_makeup_init(&m, 12);
    for (f = 0u; f < 60u * 15u + YY_AGC_NOISE_WINDOW; f++) {
      double amp = f < YY_AGC_NOISE_WINDOW || (f - YY_AGC_NOISE_WINDOW) % 15u >= 10u ? AGC_HISS : 184.0;
      fill(frame, 160u, amp, 400.0, &at);
      CHECK(yy_makeup_set_q12(&m, yy_agc_q12(yy_agc_update(&agc, frame, 160u, true))));
      CHECK(yy_makeup_apply(&m, frame, 160u));
    }
    CHECK(agc.gain_d10 == YY_AGC_MAX_D10 && m.limited_frames == 0u);
    for (f = 0u; f < 60u * 15u; f++) {
      fill(frame, 160u, f % 15u >= 10u ? AGC_HISS : 3700.0, 400.0, &at);
      CHECK(yy_makeup_set_q12(&m, yy_agc_q12(yy_agc_update(&agc, frame, 160u, true))));
      CHECK(yy_makeup_apply(&m, frame, 160u));
      CHECK(yy_peak(frame, 160u) <= YY_MAKEUP_CEILING);
    }
    CHECK(m.limited_frames > 0u);
    CHECK(abs(agc.gain_d10 - agc_ideal(3700.0)) <= YY_AGC_DEADBAND_D10);
    limited_before = m.limited_frames;
    for (f = 0u; f < 10u * 15u; f++) {
      fill(frame, 160u, f % 15u >= 10u ? AGC_HISS : 3700.0, 400.0, &at);
      CHECK(yy_makeup_set_q12(&m, yy_agc_q12(yy_agc_update(&agc, frame, 160u, true))));
      CHECK(yy_makeup_apply(&m, frame, 160u));
      if (f % 15u >= 2u && f % 15u < 10u && yy_peak(frame, 160u) > loudest) loudest = yy_peak(frame, 160u);
    }
    CHECK(m.limited_frames == limited_before);
    /* And the voice is sent near the target: -18 dBFS, within the dead band. */
    CHECK(loudest > 3500 && loudest < 4700);
  }

  /* A new call starts again from the start gain. */
  yy_agc_reset(&agc);
  CHECK(agc.gain_d10 == 120 && agc.speech_frames == 0u && agc.level_q4 == 0u && agc.heard == 0u);
}

/* A frame of `count` samples at +/- `level` (a square wave: its peak is `level`). */
static void room_frame(int16_t *frame, size_t count, int16_t level) {
  size_t i;
  for (i = 0u; i < count; i++) frame[i] = (int16_t)((i & 1u) ? level : -level);
}

/* Far-quiet frames of a podcast: `loud` most of the time, `gap` one frame in five. */
static void room_podcast(yy_room *room, int frames, uint16_t loud, uint16_t gap) {
  int i;
  for (i = 0; i < frames; i++) yy_room_hear(room, (i % 5 == 0) ? gap : loud, true);
}

static void test_room(void) {
  yy_room room;
  yy_echo_gate gate;
  yy_agc agc;
  int16_t frame[160];
  int i;

  yy_room_init(&room);
  CHECK(room.strength == YY_ROOM_DEFAULT_STRENGTH && room.gain_q12 == 4096u && room.level == 0u);
  CHECK(!yy_room_set_strength(&room, -1) && !yy_room_set_strength(&room, 101) && room.strength == 50);
  /* 50: an 11 dB voice margin, 8.5 dB to stay at full level, down 12 dB. */
  CHECK(room.voice_q12 == yy_agc_q12(110) && room.open_q12 == yy_agc_q12(85));
  CHECK(room.duck_q12 > 1020u && room.duck_q12 < 1036u);
  CHECK(yy_room_set_strength(&room, 100) && room.voice_q12 == yy_agc_q12(160) && room.duck_q12 < 270u);
  (void)yy_room_set_strength(&room, 50);

  /* Nothing known until a second of far-quiet frames, and far-active frames teach it nothing. */
  for (i = 0; i < 400; i++) yy_room_hear(&room, 2000u, false);
  CHECK(room.stored == 0u && room.level == 0u && yy_room_voice(&room) == 0u);
  for (i = 0; i < 49; i++) yy_room_hear(&room, 60u, true);
  CHECK(room.level == 0u);
  yy_room_hear(&room, 60u, true);
  CHECK(room.level == 60u);
  /* A quiet room: no limit, and frames pass untouched. */
  CHECK(yy_room_voice(&room) == 0u);
  room_frame(frame, 160u, 50);
  CHECK(!yy_room_apply(&room, frame, 160u) && frame[0] == -50 && frame[1] == 50);

  /* The caller at the handset, talking on and on with no pause: never stored, the room is still quiet. */
  for (i = 0; i < 600; i++) yy_room_hear(&room, (uint16_t)(1100 + (i % 7) * 300), true);
  CHECK(room.level == 60u && yy_room_voice(&room) == 0u);
  /* A caller on a quiet line (700) answering in 3 s turns, each followed by the second Gemini waits before it
     answers: the room level stays the room's. */
  for (i = 0; i < 1200; i++) yy_room_hear(&room, (i % 200) < 150 ? 700u : 60u, true);
  CHECK(room.level == 60u);

  /* A podcast starts: 500 most of the time, 200 in its gaps. Learned within a few seconds of listening. */
  room_podcast(&room, 900, 500u, 200u);
  CHECK(room.level == 200u);
  /* 200 plus 11 dB. */
  CHECK(yy_room_voice(&room) > 700u && yy_room_voice(&room) < 720u);
  /* The caller talking over it, near (not stored) and on a quiet line: the level stays where it is. */
  for (i = 0; i < 1200; i++) yy_room_hear(&room, (i % 200) < 150 ? ((i % 2) ? 2500u : 700u) : ((i % 5 == 0) ? 200u : 500u), true);
  /* At most the podcast's own level, never the caller's 700. */
  CHECK(room.level >= 200u && room.level <= 500u);
  room_podcast(&room, 400, 500u, 200u);
  CHECK(room.level == 200u);

  /* However loud the room, a caller at an ordinary level gets through: the limits are capped. */
  {
    yy_room loud;
    yy_room_init(&loud);
    (void)yy_room_set_strength(&loud, 100);
    for (i = 0; i < 2000; i++) yy_room_hear(&loud, 1000u, true);
    CHECK(loud.level == 1000u);
    CHECK(yy_room_voice(&loud) == YY_ROOM_VOICE_MAX);
    room_frame(frame, 160u, (int16_t)YY_ROOM_OPEN_MAX);
    (void)yy_room_apply(&loud, frame, 160u);
    CHECK(loud.gain_q12 == 4096u && frame[159] == (int16_t)YY_ROOM_OPEN_MAX);
  }

  /* The room alone goes down 12 dB over five frames; the caller's voice is at full level at once and held. */
  for (i = 0; i < 6; i++) {
    room_frame(frame, 160u, 400);
    CHECK(yy_room_apply(&room, frame, 160u));
  }
  CHECK(room.gain_q12 == room.duck_q12 && room.ducked_frames == 6u);
  CHECK(abs(frame[159]) > 90 && abs(frame[159]) < 110);
  /* A frame the gate muted is not counted as turned down. */
  memset(frame, 0, sizeof frame);
  (void)yy_room_apply(&room, frame, 160u);
  CHECK(room.ducked_frames == 6u);
  room_frame(frame, 160u, 8000);
  (void)yy_room_apply(&room, frame, 160u);
  CHECK(room.gain_q12 == 4096u && frame[159] == 8000);
  for (i = 0; i < (int)YY_ROOM_HOLD_FRAMES; i++) {
    room_frame(frame, 160u, 400);
    (void)yy_room_apply(&room, frame, 160u);
    CHECK(frame[159] == 400);
  }
  room_frame(frame, 160u, 400);
  (void)yy_room_apply(&room, frame, 160u);
  CHECK(room.gain_q12 < 4096u);

  /* The room limit raises what opens the talk-over gate and what counts as a voice for the automatic gain. */
  yy_echo_gate_init(&gate);
  gate.room_limit = yy_room_voice(&room);
  CHECK(gate.room_limit > gate.talk_floor);
  {
    int16_t far[160];
    int16_t mic[160];
    room_frame(far, 160u, 3000);
    /* Learn the line, then past the onset guard. */
    for (i = 0; i < 40; i++) {
      yy_echo_gate_far(&gate, far, 160u, 20u);
      room_frame(mic, 160u, 30);
      (void)yy_echo_gate_apply(&gate, mic, 160u);
    }
    /* The podcast over the agent: louder than the echo and the talk floor, under the room limit. Stays shut. */
    for (i = 0; i < 5; i++) {
      yy_echo_gate_far(&gate, far, 160u, 20u);
      room_frame(mic, 160u, 600);
      CHECK(yy_echo_gate_apply(&gate, mic, 160u));
    }
    CHECK(!yy_echo_gate_talking(&gate) && gate.last_limit == gate.room_limit);
    /* The caller over the agent: opens. */
    for (i = 0; i < 2; i++) {
      yy_echo_gate_far(&gate, far, 160u, 20u);
      room_frame(mic, 160u, 1500);
      (void)yy_echo_gate_apply(&gate, mic, 160u);
    }
    CHECK(yy_echo_gate_talking(&gate));
  }
  yy_agc_init(&agc, -18, 0);
  agc.room_floor = yy_room_voice(&room);
  for (i = 0; i < 300; i++) {
    room_frame(frame, 160u, (i % 4 == 0) ? 50 : 600);
    (void)yy_agc_update(&agc, frame, 160u, true);
  }
  /* The podcast never counted as speech, so the gain was never turned up for it. */
  CHECK(agc.speech_frames == 0u && agc.gain_d10 == 0);

  /* Turned off mid-call: straight back to full level, and nothing learned. */
  (void)yy_room_set_strength(&room, 0);
  CHECK(yy_room_voice(&room) == 0u);
  room_frame(frame, 160u, 400);
  (void)yy_room_apply(&room, frame, 160u);
  CHECK(room.gain_q12 == 4096u && frame[159] == 400);
  room_frame(frame, 160u, 400);
  CHECK(!yy_room_apply(&room, frame, 160u));
  /* On again: what it knew is stale, so it learns the room afresh. */
  (void)yy_room_set_strength(&room, 50);
  CHECK(room.level == 0u && room.stored == 0u);

  yy_room_reset(&room);
  CHECK(room.level == 0u && room.stored == 0u && room.ducked_frames == 0u && room.strength == 50);
}

int main(void) {
  test_decimator();
  test_interpolator();
  test_ring();
  test_gate();
  test_talk_over();
  test_makeup();
  test_agc();
  test_hook_mute();
  test_room();
  printf("audio_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
