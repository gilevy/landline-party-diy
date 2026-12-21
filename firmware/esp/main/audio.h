#pragma once
/*
 * Audio for the v1.9-rc15 board, following docs/PINMAP-RC15.md: ES8388 codec on I2C and I2S at the 8 kHz
 * telephony rate, wired to the AG1171 SLIC. DAC LOUT1 and ROUT1 are summed into the SLIC, so both channels carry
 * the same signal. The ADC takes the differential pair LIN2 minus RIN2, with its high-pass filter on.
 *
 * Speech is never stored or logged. Samples live in fixed RAM buffers for at most two seconds and are overwritten.
 */
#include "driver/i2c_master.h"
#include <stdbool.h>
#include <stdint.h>

#include "yy_firmware.h"

#define AUDIO_RATE_HZ 8000
#define AUDIO_FRAME 160 /* 20 ms */

typedef enum { AUDIO_IDLE = 0, AUDIO_CALL, AUDIO_TONE, AUDIO_ECHO_RECORD, AUDIO_ECHO_PLAY, AUDIO_PROBE } audio_mode;

typedef struct audio_stats {
  bool available;
  audio_mode mode;
  int mic_peak;
  int play_peak;
  uint32_t play_buffered_ms;
  uint32_t underruns;
  /* Of those, how many were gaps in mid-speech: playback started again within 600 ms. The rest are replies ending. */
  uint32_t gaps;
  uint32_t capture_overruns;
  uint32_t gated_frames;
  /* yy_gate_mode: 0 off, 1 on, 2 talk-over. */
  int gate_mode;
  /* Talk-over: frames let through while the far end was audible, and how many times the gate opened. */
  uint32_t gate_passed_frames;
  uint32_t gate_opens;
  /* For tuning: the echo fraction the gate has learned (tenths of a percent), the level a voice had to beat on
     the latest far-end frame, the microphone's peak after the echo canceller since last asked, and how many frames
     of playback were dropped because the caller was talking over them. */
  uint32_t gate_echo_permille;
  uint32_t gate_limit;
  int clean_peak;
  uint32_t cut_frames;
  /* In this call: frames muted by the hang time 60 ms or more after the agent finished (past its echo; pauses between
     its words are not counted), and the loudest of them before muting. */
  uint32_t tail_frames;
  int tail_peak;
  unsigned hang_ms;
  bool aec_running;
  /* Frames (20 ms each) the played signal is held back by before the echo canceller sees it. */
  unsigned aec_delay_frames;
  /* The canceller's second stage, which turns down the echo the first leaves, is on. */
  bool aec_suppress;
  /* Echo removed while the far end was audible, since last asked. 0 when unknown. */
  int aec_reduction_db;
  /* Longest time one 20 ms frame took to process, since last asked. */
  uint32_t frame_max_us;
  int mic_gain_db;
  int volume_db;
  /* Digital gain on the caller's voice, the loudest the sent signal was since last asked, and frames the limiter
     turned down in this call. */
  int caller_gain_db;
  int sent_peak;
  uint32_t limited_frames;
  /* The automatic gain: on, its target, the gain in use now (tenths of a dB; the configured gain when off), and, in
     this call, frames it adapted on and frames it held because the agent was audible. caller_gain_db is the start. */
  bool agc_on;
  int agc_target_dbfs;
  int agc_gain_d10;
  uint32_t agc_speech_frames;
  uint32_t agc_far_frames;
  /* Frames sent as silence because the handset's loop was open (going down, or a hook flash), in this call. */
  uint32_t hook_muted_frames;
  /* The background noise filter: strength (0 off to 100), the room level this call (a frame peak, 0 until known),
     and frames sent turned down in this call. */
  int room_strength;
  uint32_t room_level;
  uint32_t room_ducked_frames;
} audio_stats;

/*
 * Starts the codec and the audio task on `bus`, the shared I2C bus from boardvar.c. False if the bus, the codec,
 * PSRAM or the echo canceller is missing.
 */
bool audio_init(i2c_master_bus_handle_t bus);
/* Codec frames read since start. Grows about every 20 ms while the audio task runs. */
uint32_t audio_frames_read(void);
bool audio_available(void);
/* PSRAM region the kit core uses for frames in flight. NULL when audio is unavailable. */
yy_media_region *audio_media_region(void);

/* Link task. */
void audio_call_start(void);
void audio_call_end(void);
/* True once the audio task is in call mode with clean buffers. Playback may be queued only then. */
bool audio_call_live(void);
uint32_t audio_play_space(void);
bool audio_play_push(const int16_t *samples, uint32_t count);
uint32_t audio_capture_used(void);
uint32_t audio_capture_pop(int16_t *samples, uint32_t count);

/* Console. A test starts only when no call audio is running, and a call that becomes ready ends it. */
bool audio_test_tone(uint32_t seconds);
bool audio_test_echo(void);
bool audio_set_mic_gain_db(int db);
bool audio_set_volume_db(int db);
/* Line task, every pass: the handset's loop is open while the call is still up (yy_line_loop_open). */
void audio_set_loop_open(bool open);
/* Digital gain on the caller's voice before it is sent, 0 to 24 dB, until restart. With the automatic gain on, the
   gain each call starts at, and the gain from now in a call that is up. */
bool audio_set_caller_gain_db(int db);
/* The automatic gain on the caller's voice, until restart. Off, the caller gain is fixed. */
void audio_set_agc(bool on);
/* 0 off, 1 on (mute while the far end is audible), 2 talk-over (as on, but opens for a voice louder than the echo). */
void audio_set_gate_mode(int mode);
/* The background noise filter strength, 0 (off) to 100, from the Worker's audio_settings or the console, until
   restart (the Worker sends it again on every connection). False, and nothing changed, outside that. */
bool audio_set_room_filter(int strength);
/*
 * The echo delay probe: plays 200 ms of noise into the line and records 600 ms from the same moment. Refused
 * during a call or another test. The result is ready about 0.7 s later; reading it clears the recording.
 */
struct yy_probe_result;
bool audio_probe_start(void);
bool audio_probe_result(struct yy_probe_result *out);
/* Frames to hold the played signal back by before the echo canceller. 0 to 12, until restart. */
bool audio_set_aec_delay(unsigned frames);
/* The echo canceller's second stage (leftover-echo suppression), until restart. On at boot. */
void audio_set_aec_suppress(bool on);
void audio_get_stats(audio_stats *out);
