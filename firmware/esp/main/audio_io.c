#include "audio.h"

#include <math.h>
#include <stdatomic.h>
#include <string.h>

#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "yy_aec.h"
#include "yy_probe.h"
#include "yy_audio.h"

_Static_assert(AUDIO_FRAME % YY_MAKEUP_BLOCK == 0u && AUDIO_FRAME <= YY_MAKEUP_MAX_FRAME, "audio frame is whole limiter blocks");
_Static_assert(AUDIO_FRAME == YY_AEC_FRAME && AUDIO_RATE_HZ == YY_AEC_RATE_HZ, "audio task and echo canceller agree");

#define ES8388_ADDR 0x10
#define PLAY_RING_SAMPLES (AUDIO_RATE_HZ * 2 + 1)
/*
 * How much of the agent's speech the kit will hold: 400 ms, though the ring has room for two seconds. The agent's
 * reply arrives much faster than it is spoken. What the kit has not yet taken waits on the Worker, and the Worker
 * throws that away the moment the agent is interrupted; what the kit has taken, it plays. With two seconds held
 * here the agent went on talking for "a couple of beats" after being cut off (bench, 2026-11-13).
 */
#define PLAY_HOLD_SAMPLES (AUDIO_RATE_HZ * 2 / 5)
#define CAPTURE_RING_SAMPLES (AUDIO_RATE_HZ / 5 + 1)
/* How much must be queued before playback starts: 260 ms. And how long to wait for that much: 360 ms. */
#define PRIME_SAMPLES (AUDIO_FRAME * 13)
#define PRIME_WAIT_FRAMES 18u
/* Playback that starts again this soon after running dry was a gap in the middle of speech, not the end of a reply. */
#define GAP_FRAMES 30u
#define TEST_MAX_S 10u
#define ECHO_RECORD_FRAMES 90 /* 1.8 s */
#define PROBE_FRAMES (YY_PROBE_CAPTURE / AUDIO_FRAME) /* 600 ms */

static const char *TAG = "yy_audio";

static i2c_master_dev_handle_t g_codec;
static i2s_chan_handle_t g_tx;
static i2s_chan_handle_t g_rx;
static yy_media_region *g_region;
static yy_ring g_play;
static yy_ring g_capture;
static yy_echo_gate g_gate;
static yy_aec g_aec;
static bool g_aec_ready;
static atomic_int g_aec_db;
static atomic_uint g_frame_max_us;
/* Frames the audio task has read from the codec since start: shows it is really running. */
static atomic_uint g_frames_read;
static bool g_available;

static atomic_uint g_mode;
/* The audio task alone changes g_mode. Other tasks ask: the link task with g_call_wanted, the console with g_test_request. */
static atomic_bool g_call_wanted;
static atomic_bool g_call_live;
/* A console test waiting to start: mode in the top 16 bits, frame count in the low 16. 0 = none. */
static atomic_uint g_test_request;
static atomic_uint g_gated;
static int16_t *g_play_store;
static int16_t *g_capture_store;
static atomic_int g_mic_peak;
static atomic_int g_play_peak;
/* The echo delay probe's recording, and where it stands: 0 idle, 1 running, 2 finished and waiting to be read. */
static int16_t g_probe_capture[YY_PROBE_CAPTURE];
static atomic_int g_probe_state;
/* Frames to hold the played signal back by before the echo canceller sees it. Settable from the console. */
static atomic_uint g_aec_delay = CONFIG_YY_AEC_DELAY_FRAMES;
/* The canceller's second stage (leftover-echo suppression). On unless the console turns it off. */
static atomic_bool g_aec_suppress = true;
static atomic_uint g_underruns;
/* Times playback ran dry and started again within 600 ms: a gap in the middle of the agent's speech. */
static atomic_uint g_gaps;
static atomic_uint g_overruns;
/* yy_gate_mode. Talk-over unless the console says otherwise. */
static atomic_int g_gate_mode = YY_GATE_TALK_OVER;
static atomic_uint g_gate_passed;
static atomic_uint g_gate_opens;
/* For tuning the gate: its learned echo fraction (tenths of a percent), the level a voice had to beat, and the
   loudest the microphone was after the echo canceller, since last asked. Levels only. */
static atomic_uint g_gate_echo_permille;
static atomic_uint g_gate_limit;
static atomic_int g_clean_peak;
static atomic_uint g_cut_frames;
/* Frames muted in the hang time after the agent stopped, and the loudest of them, in this call. Levels only. */
static atomic_uint g_tail_frames;
static atomic_int g_tail_peak;
static atomic_int g_mic_gain_db = CONFIG_YY_MIC_GAIN_DB;
static atomic_int g_volume_db = CONFIG_YY_VOLUME_DB;
/*
 * Digital gain on the caller's voice, after the canceller and the gate (yy_makeup in src/audio.c). The setting,
 * the loudest the sent signal was since last asked, and frames the limiter turned down in this call. Levels only.
 */
static yy_makeup g_makeup;
/* The handset's loop is open (going down, or a flash): the uplink is silence. Set by the line task every 5 ms. */
static yy_hook_mute g_hook_mute;
static atomic_bool g_loop_open;
static atomic_uint g_hook_muted;
static atomic_int g_caller_gain_db = CONFIG_YY_CALLER_GAIN_DB;
static atomic_int g_sent_peak;
static atomic_uint g_limited_frames;
/*
 * The automatic gain (yy_agc in src/audio.c), which sets g_makeup's gain each frame of a call. On or off, a new
 * start gain from the console (which also moves the gain now, so `callergain` can be tried live), and what it is
 * doing, for the console. Levels and counters only.
 */
static yy_agc g_agc;
#ifdef CONFIG_YY_AGC
static atomic_bool g_agc_on = true;
#else
static atomic_bool g_agc_on = false;
#endif
static atomic_bool g_caller_gain_new;
static atomic_int g_agc_gain_d10 = CONFIG_YY_CALLER_GAIN_DB * 10;
static atomic_uint g_agc_speech_frames;
static atomic_uint g_agc_far_frames;
/*
 * The background noise filter (yy_room in src/audio.c): the strength the Worker last sent (0 off to 100), and the
 * room level and frames turned down in this call, for the console. Levels and counters only.
 */
static yy_room g_room;
static atomic_int g_room_strength = YY_ROOM_DEFAULT_STRENGTH;
static atomic_uint g_room_level;
static atomic_uint g_room_ducked;

/* ---- ES8388 ---- */

static bool reg_write(uint8_t reg, uint8_t value) {
  uint8_t buf[2] = {reg, value};
  return i2c_master_transmit(g_codec, buf, sizeof buf, 100) == ESP_OK;
}

static bool codec_apply_gain(void) {
  /* ADC PGA: 3 dB steps, 0 to 24 dB, same on both channels. */
  int db = atomic_load(&g_mic_gain_db);
  uint8_t step = (uint8_t)(db / 3);
  return reg_write(0x09, (uint8_t)((step << 4) | step));
}

static bool codec_apply_volume(void) {
  /* DAC digital volume: 0.5 dB of attenuation per step. */
  int db = atomic_load(&g_volume_db);
  uint8_t step = (uint8_t)(-db * 2);
  return reg_write(0x1a, step) && reg_write(0x1b, step);
}

static bool codec_start(void) {
  /* Register, value. Slave mode, 16-bit I2S, MCLK = 256 x 8 kHz, ADC from LIN2 - RIN2, DAC to LOUT1/ROUT1 only. */
  static const uint8_t seq[][2] = {
      {0x19, 0x04}, /* DAC muted while it is set up */
      {0x01, 0x50}, /* control 2: reference and bias for low power off */
      {0x02, 0x00}, /* chip power: everything on */
      {0x35, 0xa0}, /* these three turn the codec's internal DLL off, as Espressif's driver does: */
      {0x37, 0xd0}, /* with it on, low sample rates such as 8 kHz are degraded */
      {0x39, 0xd0},
      {0x08, 0x00}, /* slave: the ESP32 supplies the clocks */
      {0x04, 0xc0}, /* DAC powered down for now */
      {0x00, 0x12}, /* control 1: play and record, VMID divider on */
      {0x17, 0x18}, /* DAC: I2S, 16 bit */
      {0x18, 0x02}, /* DAC: MCLK / LRCK = 256 */
      {0x26, 0x00}, /* mixers take the DAC, not the line inputs */
      {0x27, 0x90}, /* left DAC to left mixer, 0 dB */
      {0x2a, 0x90}, /* right DAC to right mixer, 0 dB */
      {0x2b, 0x80}, /* ADC and DAC share LRCK */
      {0x2d, 0x00}, /* output resistance for line loads */
      {0x2e, 0x1e}, /* LOUT1 0 dB */
      {0x2f, 0x1e}, /* ROUT1 0 dB */
      {0x30, 0x00}, /* LOUT2 off: not connected on this board */
      {0x31, 0x00}, /* ROUT2 off */
      {0x03, 0xff}, /* ADC powered down for now */
      {0x0a, 0xf0}, /* ADC input: differential on both channels (LINSEL = RINSEL = 11) */
      {0x0b, 0x82}, /* ADC: the differential pair is LIN2 minus RIN2 (DS = 1) */
      {0x0c, 0x0c}, /* ADC: I2S, 16 bit */
      {0x0d, 0x02}, /* ADC: MCLK / LRCK = 256 */
      {0x0e, 0x30}, /* ADC high-pass filter on, both channels */
      {0x10, 0x00}, /* left ADC digital volume 0 dB */
      {0x11, 0x00}, /* right ADC digital volume 0 dB */
      {0x12, 0x00}, /* automatic level control off: it would pump the line echo */
      {0x03, 0x09}, /* ADC on, microphone bias off */
      {0x04, 0x30}, /* DAC on, LOUT1 and ROUT1 enabled, LOUT2 and ROUT2 off */
      {0x02, 0xf0}, /* restart the internal state machines ... */
      {0x02, 0x00}, /* ... and run */
  };
  for (unsigned i = 0; i < sizeof seq / sizeof seq[0]; i++) {
    if (!reg_write(seq[i][0], seq[i][1])) return false;
  }
  if (!codec_apply_gain() || !codec_apply_volume()) return false;
  return reg_write(0x19, 0x00); /* unmute */
}

/* ---- audio task ---- */

static void fill_tone(int16_t *out, uint32_t *phase) {
  /* Dial-tone pair, 350 Hz + 440 Hz, a quarter of full scale in total. */
  for (int i = 0; i < AUDIO_FRAME; i++) {
    float t = (float)(*phase)++ / (float)AUDIO_RATE_HZ;
    out[i] = (int16_t)(4000.0f * sinf(6.2831853f * 350.0f * t) + 4000.0f * sinf(6.2831853f * 440.0f * t));
  }
  if (*phase >= (uint32_t)AUDIO_RATE_HZ * 100u) *phase = 0u;
}

/* The audio task's four working frames. */
static int16_t g_in[AUDIO_FRAME * 2];
static int16_t g_outs[AUDIO_FRAME * 2];
static int16_t g_mic[AUDIO_FRAME];
static int16_t g_out[AUDIO_FRAME];

/* Clears every place speech can be left once a call or a test is over. Runs in the audio task. */
static void wipe(void) {
  memset(g_in, 0, sizeof g_in);
  memset(g_outs, 0, sizeof g_outs);
  memset(g_mic, 0, sizeof g_mic);
  memset(g_out, 0, sizeof g_out);
  yy_ring_drop(&g_play);
  /* Neither ring is being written or read by the link task now: it only does so while a call is live. */
  memset(g_play_store, 0, PLAY_RING_SAMPLES * sizeof(int16_t));
  memset(g_capture_store, 0, CAPTURE_RING_SAMPLES * sizeof(int16_t));
  yy_aec_reset(&g_aec);
  /*
   * A delay probe that was cut short, by a call starting, has recorded up to 600 ms from the line and nobody will
   * come to read it. It goes now. One that finished (state 2) is left for the console, which clears it on reading.
   */
  if (atomic_load(&g_probe_state) == 1) {
    memset(g_probe_capture, 0, sizeof g_probe_capture);
    atomic_store(&g_probe_state, 0);
  }
  /* Each call learns its own line: the echo depends on the phone that is plugged in. */
  yy_echo_gate_reset(&g_gate);
  /* Each call starts at the configured caller gain, and the automatic gain learns this caller afresh. */
  yy_agc_reset(&g_agc);
  (void)yy_makeup_set_q12(&g_makeup, yy_agc_q12(g_agc.gain_d10));
  yy_makeup_reset(&g_makeup);
  atomic_store(&g_agc_gain_d10, g_agc.gain_d10);
  yy_hook_mute_reset(&g_hook_mute);
  /* Each call learns its own room. */
  yy_room_reset(&g_room);
  atomic_store(&g_room_level, 0u);
  atomic_store(&g_room_ducked, 0u);
}

static void audio_task(void *arg) {
  int16_t *const in = g_in;
  int16_t *const outs = g_outs;
  int16_t *const mic = g_mic;
  int16_t *const out = g_out;
  bool primed = false;
  uint32_t waiting_frames = 0u;
  /* Frames since playback last ran dry. 0 = it has not, or that has been accounted for. */
  uint32_t dry_frames = 0u;
  uint32_t test_frames = 0u;
  uint32_t tone_phase = 0u;
  uint32_t aec_frames = 0u;
  unsigned mode = AUDIO_IDLE;
  (void)arg;
  for (;;) {
    size_t got = 0;
    unsigned next;
    unsigned request;
    int peak;
    int64_t started;
    uint32_t took;
    if (i2s_channel_read(g_rx, in, sizeof g_in, &got, portMAX_DELAY) != ESP_OK || got != sizeof g_in) continue;
    atomic_fetch_add(&g_frames_read, 1u);
    started = esp_timer_get_time();
    for (int i = 0; i < AUDIO_FRAME; i++) {
      /* Both ADC channels carry the same differential signal. */
      mic[i] = in[2 * i];
    }
    peak = yy_peak(mic, AUDIO_FRAME);
    if (peak > atomic_load(&g_mic_peak)) atomic_store(&g_mic_peak, peak);

    /* Decide this frame's mode. A call always wins over a test; a test starts only from idle. */
    next = mode;
    if (atomic_load(&g_call_wanted)) {
      next = AUDIO_CALL;
    } else if (mode == AUDIO_CALL) {
      next = AUDIO_IDLE;
    }
    request = atomic_exchange(&g_test_request, 0u);
    if (request != 0u && next == AUDIO_IDLE) {
      next = request >> 16;
      test_frames = request & 0xffffu;
    } else if ((request >> 16) == AUDIO_PROBE) {
      /* A probe asked for in the same moment a call began never runs. Say so, so the console stops waiting. */
      atomic_store(&g_probe_state, 0);
    }
    if (next != mode) {
      /* Nothing recorded or queued in one mode is ever heard, or left behind, in another. */
      /* The frame just captured belongs to the old mode and goes with it. */
      if (!(mode == AUDIO_ECHO_RECORD && next == AUDIO_ECHO_PLAY)) wipe();
      primed = false;
      waiting_frames = 0u;
      mode = next;
      atomic_store(&g_mode, mode);
    }
    /* The link task may queue playback only once this task is in call mode and the old contents are gone. */
    atomic_store(&g_call_live, mode == AUDIO_CALL);

    memset(out, 0, sizeof g_out);
    if ((int)g_gate.mode != atomic_load(&g_gate_mode)) yy_echo_gate_set_mode(&g_gate, (yy_gate_mode)atomic_load(&g_gate_mode));
    /* A new delay from the console. The canceller starts learning again from it. */
    if (g_aec_ready && g_aec.delay_frames != atomic_load(&g_aec_delay)) (void)yy_aec_set_delay(&g_aec, atomic_load(&g_aec_delay));
    if (g_aec_ready) yy_aec_set_suppress(&g_aec, atomic_load(&g_aec_suppress));
    g_agc.enabled = atomic_load(&g_agc_on);
    if (g_room.strength != atomic_load(&g_room_strength)) (void)yy_room_set_strength(&g_room, atomic_load(&g_room_strength));
    if (atomic_exchange(&g_caller_gain_new, false)) {
      /* `callergain` from the console: the start gain for later calls, and, gliding there 1 dB a frame rather than
         stepping, the gain from now in this one. */
      (void)yy_agc_set_start_db(&g_agc, atomic_load(&g_caller_gain_db));
      yy_agc_steer(&g_agc, g_agc.start_d10);
    }

    switch (mode) {
      case AUDIO_CALL: {
        uint32_t queued = yy_ring_used(&g_play);
        if (!primed) {
          /*
           * Start once 260 ms is queued. The agent's speech arrives over Wi-Fi in uneven pieces. On the bench a
           * 60 ms start ran dry straight away and the first words of each reply stuttered; 160 ms was better and
           * still not smooth. A reply shorter than that would otherwise wait for ever, so anything queued is played
           * after 360 ms regardless.
           */
          waiting_frames = queued > 0u ? waiting_frames + 1u : 0u;
          if (queued >= PRIME_SAMPLES || waiting_frames >= PRIME_WAIT_FRAMES) {
            primed = true;
            /* Starting again shortly after running dry: that was a gap the caller heard, in the middle of speech. */
            if (dry_frames > 0u && dry_frames <= GAP_FRAMES) atomic_fetch_add(&g_gaps, 1u);
            dry_frames = 0u;
          }
        }
        if (dry_frames > 0u && dry_frames < 1000u) dry_frames++;
        if (primed) {
          uint32_t n = yy_ring_pop(&g_play, out, AUDIO_FRAME);
          if (n < AUDIO_FRAME) {
            if (n == 0u) atomic_fetch_add(&g_underruns, 1u);
            primed = false;
            waiting_frames = 0u;
            dry_frames = 1u;
          }
        }
        /*
         * Echo canceller first: it keeps learning the line even while the gate below mutes the result. The gate
         * then shuts out what the canceller leaves, and in its talk-over setting opens for a voice louder than that.
         */
        yy_aec_process(&g_aec, mic, out, mic);
        {
          int clean = yy_peak(mic, AUDIO_FRAME);
          if (clean > atomic_load(&g_clean_peak)) atomic_store(&g_clean_peak, clean);
        }
        yy_echo_gate_far(&g_gate, out, AUDIO_FRAME, 20u);
        /*
         * The room level is learned from the canceller's output while the agent and its echo are quiet, the same
         * test the automatic gain uses. Only a voice well above it opens the gate or moves the gain (yy_room).
         */
        {
          uint32_t extra_ms = atomic_load(&g_aec_delay) * 20u + 40u;
          if (!atomic_load(&g_loop_open)) {
            yy_room_hear(&g_room, (uint16_t)yy_peak(mic, AUDIO_FRAME), yy_echo_gate_far_quiet(&g_gate, extra_ms));
          }
          g_gate.room_limit = yy_room_voice(&g_room);
          g_agc.room_floor = g_gate.room_limit;
          atomic_store(&g_room_level, g_room.level);
        }
        (void)yy_echo_gate_apply(&g_gate, mic, AUDIO_FRAME);
        atomic_store(&g_gated, g_gate.gated_frames);
        atomic_store(&g_gate_passed, g_gate.passed_frames);
        atomic_store(&g_gate_opens, g_gate.opens);
        atomic_store(&g_gate_echo_permille, (unsigned)(((uint64_t)g_gate.echo_q16 * 1000u) >> 16));
        atomic_store(&g_gate_limit, g_gate.last_limit);
        atomic_store(&g_tail_frames, g_gate.tail_frames);
        atomic_store(&g_tail_peak, (int)g_gate.tail_peak);
        /*
         * Last, the caller's voice is turned up to a level the agent hears well. After the canceller and the gate,
         * so neither sees the gain: the canceller's model and the gate's thresholds are in the codec's own levels.
         */
        {
          /*
           * The automatic gain hears the voice as the makeup gain is about to get it. It holds while the agent's echo
           * may still be on the line: the gate's hang time counts from when a frame is queued here, and the echo of
           * it comes back up to the canceller's reference delay later than that, so the hold is the hang, plus that
           * delay, plus 40 ms. It also holds while the handset's loop is open (the clatter of it going down is not a
           * voice, nor the far end). Off, it glides back to the configured gain.
           */
          int d10;
          if (atomic_load(&g_loop_open)) {
            d10 = yy_agc_hold(&g_agc);
          } else {
            uint32_t extra_ms = atomic_load(&g_aec_delay) * 20u + 40u;
            d10 = yy_agc_update(&g_agc, mic, AUDIO_FRAME, yy_echo_gate_far_quiet(&g_gate, extra_ms));
          }
          (void)yy_makeup_set_q12(&g_makeup, yy_agc_q12(d10));
          atomic_store(&g_agc_gain_d10, d10);
          atomic_store(&g_agc_speech_frames, g_agc.speech_frames);
          atomic_store(&g_agc_far_frames, g_agc.far_frames);
        }
        /* What is only the room goes out turned down, before the makeup gain turns everything up. */
        (void)yy_room_apply(&g_room, mic, AUDIO_FRAME);
        atomic_store(&g_room_ducked, g_room.ducked_frames);
        (void)yy_makeup_apply(&g_makeup, mic, AUDIO_FRAME);
        {
          int sent = yy_peak(mic, AUDIO_FRAME);
          if (sent > atomic_load(&g_sent_peak)) atomic_store(&g_sent_peak, sent);
        }
        atomic_store(&g_limited_frames, g_makeup.limited_frames);
        /* Last of all: nothing from a handset that is going down is sent, however loud. */
        (void)yy_hook_mute_apply(&g_hook_mute, atomic_load(&g_loop_open), mic, AUDIO_FRAME, 20u);
        atomic_store(&g_hook_muted, g_hook_mute.muted_frames);
        if (yy_echo_gate_talking(&g_gate)) {
          /*
           * The caller is talking over the agent. What is queued, and whatever arrives while they go on, is the rest
           * of the answer they have just cut off: it is dropped, not played. This frame's samples are already on
           * their way out; the next ones are silence. Playback starts again, primed afresh, once they stop.
           */
          yy_ring_drop(&g_play);
          primed = false;
          waiting_frames = 0u;
          /* A cut the caller asked for is not a gap. */
          dry_frames = 0u;
          atomic_fetch_add(&g_cut_frames, 1u);
        }
        /* If the link task is behind, the newest 20 ms is dropped rather than letting delay build up. */
        if (!yy_ring_push(&g_capture, mic, AUDIO_FRAME)) atomic_fetch_add(&g_overruns, 1u);
        if (++aec_frames >= 50u) {
          int db = yy_aec_reduction_db(&g_aec);
          aec_frames = 0u;
          if (db > 0) atomic_store(&g_aec_db, db);
        }
        break;
      }
      case AUDIO_PROBE: {
        /* The burst goes out and whatever comes back is recorded, sample for sample from the same moment. */
        uint32_t at = (PROBE_FRAMES - test_frames) * AUDIO_FRAME;
        for (int i = 0; i < AUDIO_FRAME; i++) out[i] = yy_probe_sample(at + (uint32_t)i);
        if (at + AUDIO_FRAME <= YY_PROBE_CAPTURE) memcpy(&g_probe_capture[at], mic, AUDIO_FRAME * sizeof(int16_t));
        if (test_frames <= 1u) {
          next = AUDIO_IDLE;
          atomic_store(&g_probe_state, 2);
        } else {
          test_frames--;
        }
        break;
      }
      case AUDIO_TONE:
        fill_tone(out, &tone_phase);
        if (test_frames <= 1u) next = AUDIO_IDLE;
        else test_frames--;
        break;
      case AUDIO_ECHO_RECORD:
        /* In the two echo modes this task is the play ring's only writer and reader. */
        (void)yy_ring_push(&g_play, mic, AUDIO_FRAME);
        if (test_frames <= 1u) next = AUDIO_ECHO_PLAY;
        else test_frames--;
        break;
      case AUDIO_ECHO_PLAY:
        if (yy_ring_pop(&g_play, out, AUDIO_FRAME) < AUDIO_FRAME) next = AUDIO_IDLE;
        break;
      default:
        break;
    }
    if (next != mode) {
      /* A test finished. The recording is erased as soon as it has been played once. */
      if (next == AUDIO_IDLE) wipe();
      mode = next;
      atomic_store(&g_mode, mode);
    }

    peak = yy_peak(out, AUDIO_FRAME);
    if (peak > atomic_load(&g_play_peak)) atomic_store(&g_play_peak, peak);
    for (int i = 0; i < AUDIO_FRAME; i++) {
      outs[2 * i] = out[i];
      outs[2 * i + 1] = out[i];
    }
    took = (uint32_t)(esp_timer_get_time() - started);
    if (took > atomic_load(&g_frame_max_us)) atomic_store(&g_frame_max_us, took);
    (void)i2s_channel_write(g_tx, outs, sizeof g_outs, &got, portMAX_DELAY);
  }
}

/* ---- setup ---- */

bool audio_available(void) { return g_available; }
uint32_t audio_frames_read(void) { return atomic_load(&g_frames_read); }
yy_media_region *audio_media_region(void) { return g_available ? g_region : NULL; }

bool audio_init(i2c_master_bus_handle_t bus) {
  static const int16_t silence[AUDIO_FRAME * 2 * 2];
  i2c_device_config_t dev_cfg = {
      .dev_addr_length = I2C_ADDR_BIT_LEN_7,
      .device_address = ES8388_ADDR,
      .scl_speed_hz = 100000,
  };
  i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  i2s_std_config_t std_cfg = {
      .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(AUDIO_RATE_HZ),
      .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
      .gpio_cfg = {.mclk = CONFIG_YY_PIN_I2S_MCLK,
                   .bclk = CONFIG_YY_PIN_I2S_BCLK,
                   .ws = CONFIG_YY_PIN_I2S_WS,
                   .dout = CONFIG_YY_PIN_I2S_DOUT,
                   .din = CONFIG_YY_PIN_I2S_DIN},
  };
  size_t preloaded = 0;

  /* The kit core accepts media memory only from PSRAM, and says so by tag. Do not fake the tag with internal RAM. */
  g_region = heap_caps_calloc(1, sizeof *g_region, MALLOC_CAP_SPIRAM);
  g_play_store = heap_caps_calloc(PLAY_RING_SAMPLES, sizeof(int16_t), MALLOC_CAP_SPIRAM);
  g_capture_store = heap_caps_calloc(CAPTURE_RING_SAMPLES, sizeof(int16_t), MALLOC_CAP_SPIRAM);
  if (g_region == NULL || g_play_store == NULL || g_capture_store == NULL) {
    ESP_LOGE(TAG, "no PSRAM: audio stays off");
    return false;
  }
  yy_ring_init(&g_play, g_play_store, PLAY_RING_SAMPLES);
  yy_ring_init(&g_capture, g_capture_store, CAPTURE_RING_SAMPLES);
  yy_echo_gate_init(&g_gate);
  yy_makeup_init(&g_makeup, CONFIG_YY_CALLER_GAIN_DB);
  yy_agc_init(&g_agc, CONFIG_YY_AGC_TARGET_DBFS, CONFIG_YY_CALLER_GAIN_DB);
  g_agc.enabled = atomic_load(&g_agc_on);
  yy_hook_mute_init(&g_hook_mute);
  yy_room_init(&g_room);
  (void)yy_room_set_strength(&g_room, atomic_load(&g_room_strength));

  /*
   * The pin map requires firmware echo cancelling. Without it there is no call audio at all, rather than audio
   * that sends the far end its own voice back.
   */
  if (!yy_aec_init(&g_aec, (uint32_t)CONFIG_YY_AEC_TAIL_MS * (AUDIO_RATE_HZ / 1000u), CONFIG_YY_AEC_DELAY_FRAMES)) {
    ESP_LOGE(TAG, "echo canceller did not start: audio stays off");
    return false;
  }
  g_aec_ready = true;

  /* Clocks first: the codec needs MCLK before it will take its settings. */
  chan_cfg.auto_clear = true;
  chan_cfg.dma_desc_num = 6;
  chan_cfg.dma_frame_num = AUDIO_FRAME;
  std_cfg.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_256;
  if (i2s_new_channel(&chan_cfg, &g_tx, &g_rx) != ESP_OK || i2s_channel_init_std_mode(g_tx, &std_cfg) != ESP_OK ||
      i2s_channel_init_std_mode(g_rx, &std_cfg) != ESP_OK) {
    ESP_LOGE(TAG, "I2S did not start: audio stays off");
    return false;
  }
  /*
   * Two frames of silence are queued before the transmitter starts, so the distance between "written" and "heard"
   * is the same on every boot. The echo canceller's delay setting is measured against that.
   */
  (void)i2s_channel_preload_data(g_tx, silence, sizeof silence, &preloaded);
  if (i2s_channel_enable(g_tx) != ESP_OK || i2s_channel_enable(g_rx) != ESP_OK) {
    ESP_LOGE(TAG, "I2S did not start: audio stays off");
    return false;
  }
  vTaskDelay(pdMS_TO_TICKS(20));
  /* The bus is made, and kept, by boardvar.c: the board probe and the temperature poll share it with the codec. */
  if (bus == NULL) {
    ESP_LOGE(TAG, "the I2C bus did not start: audio stays off");
    return false;
  }
  if (i2c_master_probe(bus, ES8388_ADDR, 100) != ESP_OK ||
      i2c_master_bus_add_device(bus, &dev_cfg, &g_codec) != ESP_OK || !codec_start()) {
    ESP_LOGE(TAG, "codec did not answer at 0x10: audio stays off");
    return false;
  }
  /* Available only once its task exists: a new image on trial counts audio as working only then. */
  if (xTaskCreate(audio_task, "yy_audio", 8192, NULL, 11, NULL) != pdPASS) {
    ESP_LOGE(TAG, "the audio task did not start: audio stays off");
    return false;
  }
  g_available = true;
  ESP_LOGI(TAG, "codec running at %d Hz", AUDIO_RATE_HZ);
  return true;
}

/* ---- link task side ---- */

void audio_call_start(void) {
  if (!g_available) return;
  /* The link task is the capture ring's only reader, so it may drop what is queued. */
  yy_ring_drop(&g_capture);
  atomic_store(&g_call_wanted, true);
}

void audio_call_end(void) {
  if (!g_available) return;
  /* The audio task leaves call mode on its next frame and erases both buffers. */
  atomic_store(&g_call_wanted, false);
}

bool audio_call_live(void) { return g_available && atomic_load(&g_call_wanted) && atomic_load(&g_call_live); }

uint32_t audio_play_space(void) {
  uint32_t used;
  uint32_t space;
  if (!g_available) return 0u;
  used = yy_ring_used(&g_play);
  space = yy_ring_space(&g_play);
  /* Offer room only up to the hold. A frame that does not fit waits in the core, and its credit with it. */
  if (used >= PLAY_HOLD_SAMPLES) return 0u;
  return space < PLAY_HOLD_SAMPLES - used ? space : PLAY_HOLD_SAMPLES - used;
}
bool audio_play_push(const int16_t *samples, uint32_t count) {
  return audio_call_live() && yy_ring_push(&g_play, samples, count);
}
uint32_t audio_capture_used(void) { return audio_call_live() ? yy_ring_used(&g_capture) : 0u; }
uint32_t audio_capture_pop(int16_t *samples, uint32_t count) {
  return audio_call_live() ? yy_ring_pop(&g_capture, samples, count) : 0u;
}

/* ---- console side ---- */

static bool start_test(audio_mode mode, uint32_t frames) {
  unsigned none = 0u;
  if (!g_available || atomic_load(&g_call_wanted) || atomic_load(&g_mode) != AUDIO_IDLE) return false;
  /* One request at a time. The audio task starts it on its next frame, if it is still idle then. */
  return atomic_compare_exchange_strong(&g_test_request, &none, ((unsigned)mode << 16) | (frames & 0xffffu));
}

bool audio_test_tone(uint32_t seconds) {
  if (seconds == 0u || seconds > TEST_MAX_S) seconds = 3u;
  return start_test(AUDIO_TONE, seconds * 50u);
}

bool audio_test_echo(void) { return start_test(AUDIO_ECHO_RECORD, ECHO_RECORD_FRAMES); }

bool audio_probe_start(void) {
  memset(g_probe_capture, 0, sizeof g_probe_capture);
  atomic_store(&g_probe_state, 1);
  if (!start_test(AUDIO_PROBE, PROBE_FRAMES)) {
    atomic_store(&g_probe_state, 0);
    return false;
  }
  return true;
}

bool audio_probe_result(yy_probe_result *out) {
  if (atomic_load(&g_probe_state) != 2) return false;
  yy_probe_analyse(g_probe_capture, YY_PROBE_CAPTURE, AUDIO_FRAME, out);
  /* The recording is of a test burst, not of anyone. It is cleared all the same once it has been measured. */
  memset(g_probe_capture, 0, sizeof g_probe_capture);
  atomic_store(&g_probe_state, 0);
  return true;
}

void audio_set_aec_suppress(bool on) { atomic_store(&g_aec_suppress, on); }

bool audio_set_aec_delay(unsigned frames) {
  if (frames > YY_AEC_MAX_DELAY_FRAMES) return false;
  atomic_store(&g_aec_delay, frames);
  return true;
}

bool audio_set_mic_gain_db(int db) {
  if (!g_available || db < 0 || db > 24 || db % 3 != 0) return false;
  atomic_store(&g_mic_gain_db, db);
  return codec_apply_gain();
}

void audio_set_loop_open(bool open) { atomic_store(&g_loop_open, open); }

bool audio_set_caller_gain_db(int db) {
  if (!g_available || db < 0 || db > YY_MAKEUP_MAX_DB) return false;
  atomic_store(&g_caller_gain_db, db);
  atomic_store(&g_caller_gain_new, true);
  return true;
}

void audio_set_agc(bool on) { atomic_store(&g_agc_on, on); }

bool audio_set_volume_db(int db) {
  if (!g_available || db > 0 || db < -60) return false;
  atomic_store(&g_volume_db, db);
  return codec_apply_volume();
}

void audio_set_gate_mode(int mode) { atomic_store(&g_gate_mode, mode); }

bool audio_set_room_filter(int strength) {
  if (strength < 0 || strength > 100) return false;
  atomic_store(&g_room_strength, strength);
  return true;
}

void audio_get_stats(audio_stats *out) {
  memset(out, 0, sizeof *out);
  out->available = g_available;
  out->mode = (audio_mode)atomic_load(&g_mode);
  /* Peaks are since the last read. Levels only: no samples leave this module. */
  out->mic_peak = atomic_exchange(&g_mic_peak, 0);
  out->play_peak = atomic_exchange(&g_play_peak, 0);
  out->play_buffered_ms = g_available ? yy_ring_used(&g_play) * 1000u / AUDIO_RATE_HZ : 0u;
  out->underruns = atomic_load(&g_underruns);
  out->gaps = atomic_load(&g_gaps);
  out->capture_overruns = atomic_load(&g_overruns);
  out->gated_frames = atomic_load(&g_gated);
  out->gate_mode = atomic_load(&g_gate_mode);
  out->gate_passed_frames = atomic_load(&g_gate_passed);
  out->gate_opens = atomic_load(&g_gate_opens);
  out->gate_echo_permille = atomic_load(&g_gate_echo_permille);
  out->gate_limit = atomic_load(&g_gate_limit);
  out->clean_peak = atomic_exchange(&g_clean_peak, 0);
  out->cut_frames = atomic_load(&g_cut_frames);
  out->tail_frames = atomic_load(&g_tail_frames);
  out->tail_peak = atomic_load(&g_tail_peak);
  out->hang_ms = g_gate.hang_ms;
  out->aec_running = g_aec_ready;
  out->aec_delay_frames = atomic_load(&g_aec_delay);
  out->aec_suppress = atomic_load(&g_aec_suppress);
  out->aec_reduction_db = atomic_exchange(&g_aec_db, 0);
  out->frame_max_us = atomic_exchange(&g_frame_max_us, 0u);
  out->mic_gain_db = atomic_load(&g_mic_gain_db);
  out->volume_db = atomic_load(&g_volume_db);
  out->caller_gain_db = atomic_load(&g_caller_gain_db);
  out->sent_peak = atomic_exchange(&g_sent_peak, 0);
  out->limited_frames = atomic_load(&g_limited_frames);
  out->agc_on = atomic_load(&g_agc_on);
  out->agc_target_dbfs = CONFIG_YY_AGC_TARGET_DBFS;
  out->agc_gain_d10 = atomic_load(&g_agc_gain_d10);
  /* Off, it adapts on nothing and holds for nothing: no counts left over from when it was on. */
  out->agc_speech_frames = out->agc_on ? atomic_load(&g_agc_speech_frames) : 0u;
  out->agc_far_frames = out->agc_on ? atomic_load(&g_agc_far_frames) : 0u;
  out->room_strength = atomic_load(&g_room_strength);
  out->room_level = atomic_load(&g_room_level);
  out->room_ducked_frames = atomic_load(&g_room_ducked);
  out->hook_muted_frames = atomic_load(&g_hook_muted);
}
