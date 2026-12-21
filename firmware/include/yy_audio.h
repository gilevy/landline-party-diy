#ifndef YY_AUDIO_H
#define YY_AUDIO_H

/*
 * Audio helpers for the device build. Host-testable C, no heap, no I/O.
 *
 * The contract carries 16 kHz PCM up and 24 kHz PCM down. The rc15 pin map asks for an 8 kHz telephony rate at the
 * codec, which is all a phone line passes anyway. So there are two conversions: 24 kHz to 8 kHz on the way down
 * (divide by three) and 8 kHz to 16 kHz on the way up (multiply by two). Both are low-pass filters just under
 * 4 kHz, so nothing folds back into the speech band.
 *
 * Nothing here stores, logs or inspects speech. Samples pass through fixed-size buffers and are overwritten.
 */

#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ---- 24 kHz to 8 kHz: streaming decimator ---- */

#define YY_DECIM_TAPS 72u

typedef struct yy_decim3 {
  int16_t coef[YY_DECIM_TAPS];
  int16_t hist[YY_DECIM_TAPS];
  uint8_t head;
  uint8_t phase;
} yy_decim3;

void yy_decim3_init(yy_decim3 *d);
void yy_decim3_reset(yy_decim3 *d);
static inline size_t yy_decim3_out_max(size_t in_samples) { return in_samples / 3u + 1u; }
/* Consumes every input sample. Returns the number of output samples written, or 0 if `cap` is too small. */
size_t yy_decim3_process(yy_decim3 *d, const int16_t *in, size_t in_samples, int16_t *out, size_t cap);

/* ---- 8 kHz to 16 kHz: streaming interpolator ---- */

#define YY_INTERP_PHASE_TAPS 24u

typedef struct yy_interp2 {
  int16_t coef[2][YY_INTERP_PHASE_TAPS];
  int16_t hist[YY_INTERP_PHASE_TAPS];
  uint8_t head;
} yy_interp2;

void yy_interp2_init(yy_interp2 *u);
void yy_interp2_reset(yy_interp2 *u);
/* Writes exactly 2 * in_samples outputs, or returns 0 if `cap` is smaller than that. */
size_t yy_interp2_process(yy_interp2 *u, const int16_t *in, size_t in_samples, int16_t *out, size_t cap);

/* ---- single-producer, single-consumer sample ring ---- */

typedef struct yy_ring {
  int16_t *buf;
  uint32_t cap;
  atomic_uint head;
  atomic_uint tail;
} yy_ring;

/* `cap` slots hold at most cap - 1 samples. */
void yy_ring_init(yy_ring *ring, int16_t *storage, uint32_t cap);
uint32_t yy_ring_used(const yy_ring *ring);
uint32_t yy_ring_space(const yy_ring *ring);
/* Producer side. All or nothing. */
bool yy_ring_push(yy_ring *ring, const int16_t *samples, uint32_t count);
/* Consumer side. Returns how many samples were copied (may be fewer than asked). */
uint32_t yy_ring_pop(yy_ring *ring, int16_t *samples, uint32_t count);
/* Consumer side. Drops everything queued. */
void yy_ring_drop(yy_ring *ring);

/* ---- echo gate ---- */

/*
 * A two-wire phone line reflects what the kit plays back into what it hears. The echo canceller takes most of that
 * out, but what is left is still enough for the agent to hear itself and stop mid-sentence. The gate deals with the
 * rest. It has three settings:
 *
 *   off        the microphone is never muted. The agent hears whatever echo the canceller leaves.
 *   on         the microphone is muted while the far end is audible and for a short hang time after. Safe, but
 *              nobody can talk over the agent.
 *   talk-over  as `on`, except that the microphone opens when the person at the handset is clearly louder than the
 *              echo, and stays open while they keep talking. This is the default.
 *
 * How talk-over tells a voice from echo. Echo is a fixed fraction of what is being played, so the gate learns that
 * fraction (the loudest the microphone has been, relative to the loudest recent playback, while the far end was
 * audible) and expects the echo to be that fraction of whatever is playing now. A frame several times louder than
 * that, and louder than a fixed floor, is someone speaking. It takes two such frames in a row to open, so a click
 * does not, and for the first half second of far-end sound in a call the gate only learns and never opens.
 */
typedef enum yy_gate_mode { YY_GATE_OFF = 0, YY_GATE_ON, YY_GATE_TALK_OVER } yy_gate_mode;

/* How many frames of far-end peak are remembered: the echo of a sound arrives a little after it is played. */
#define YY_GATE_FAR_HISTORY 12u

typedef struct yy_echo_gate {
  /* True for `on` and `talk-over`. Kept as a field of its own so existing callers can simply switch the gate off. */
  bool enabled;
  yy_gate_mode mode;
  uint16_t threshold;
  uint16_t hang_ms;
  uint32_t hang_left_ms;
  uint32_t gated_frames;
  /* Talk-over: how many times louder than the expected echo a voice must be, and the least it must be. */
  uint16_t talk_factor;
  uint16_t talk_floor;
  /* Frames in a row it takes to open, and how long it stays open after the last loud frame. */
  uint16_t talk_frames;
  uint16_t talk_hold_ms;
  /* Far-end frames it only learns from before it may open. */
  uint16_t learn_frames;
  /*
   * How long after the far end starts speaking (from silence) the gate will not open. The echo canceller lets more
   * through for the first moments of each reply, and on the bench that was enough to open the gate and clip the
   * agent's first word.
   */
  uint16_t onset_guard_ms;
  /* How long the far end has been audible in this stretch. */
  uint32_t far_run_ms;
  /*
   * A pause in the far end shorter than this is the same reply going on, for the onset guard. Kept apart from the
   * hang time: the hang only has to cover the echo arriving (43 ms on the bench), but a pause between words must
   * not restart the guard.
   */
  uint16_t run_gap_ms;
  uint32_t quiet_ms;
  /*
   * Frames muted by the hang time after the far end had finished, and the loudest of them before muting, in this
   * call. Only frames from `tail_after_ms` into the quiet count (before that the microphone still carries the echo of
   * the last sound played, 43 ms on the bench), and only once the quiet has lasted `run_gap_ms`, so a pause between
   * words is not counted. A loud one is someone answering straight away and losing their first syllable. Levels only.
   */
  uint16_t tail_after_ms;
  uint32_t tail_frames;
  uint16_t tail_peak;
  uint32_t tail_pending;
  uint16_t tail_pending_peak;
  /* State. The echo fraction is in 1/65536ths. */
  uint32_t echo_q16;
  uint16_t far_peaks[YY_GATE_FAR_HISTORY];
  uint8_t far_at;
  uint16_t learned;
  uint16_t over;
  uint32_t open_left_ms;
  /* Frames let through while the far end was audible, and the number of times the gate opened. */
  uint32_t passed_frames;
  uint32_t opens;
  /* The level a voice had to beat on the latest far-end frame. For the console, to tune by. */
  uint32_t last_limit;
  /*
   * The least a voice must be to open the gate in talk-over, set each frame from the room level (yy_room_voice): a
   * voice across the room is not the caller talking over the agent. 0: no room level, the echo alone decides.
   */
  uint32_t room_limit;
} yy_echo_gate;

void yy_echo_gate_init(yy_echo_gate *gate);
/* The samples about to be played, and how long they last. */
void yy_echo_gate_far(yy_echo_gate *gate, const int16_t *far, size_t count, uint32_t frame_ms);
/* Zeroes `mic` when the gate is closed. Returns true if it did. */
bool yy_echo_gate_apply(yy_echo_gate *gate, int16_t *mic, size_t count);
/*
 * True while the person at the handset is talking over the far end (talk-over only). The platform stops playing
 * for as long as this holds: what is queued is the rest of an answer the caller has just cut off.
 */
bool yy_echo_gate_talking(const yy_echo_gate *gate);
/* Sets the mode, and `enabled` to match. */
void yy_echo_gate_set_mode(yy_echo_gate *gate, yy_gate_mode mode);
/* Forgets what was learned about the line and closes the gate. Call when a call starts. */
void yy_echo_gate_reset(yy_echo_gate *gate);
/*
 * True once the far end has been quiet for the whole hang time and `extra_ms` more: what the microphone hears now is
 * not its echo. The extra covers what the hang does not, such as the echo canceller's reference delay.
 */
bool yy_echo_gate_far_quiet(const yy_echo_gate *gate, uint32_t extra_ms);

/* ---- uplink makeup gain ---- */

/*
 * The caller's voice reaches the codec quietly on some phones (a real call on 2026-11-19 had speech peaking at -30
 * to -50 dBFS), and the rc15 baseline is to level digitally rather than raise the codec's analogue gain, which
 * clipped at +9 dB. This is that digital level: a fixed gain on what is sent to the agent, with a limiter so that a
 * loud sound is turned down instead of clipped.
 *
 * It runs after the echo canceller and the echo gate, so it never changes what the canceller learns from or what
 * the gate measures. It does turn up whatever they let through, leftover echo and line noise included, by the
 * same amount as the voice.
 *
 * The limiter works in 2 ms blocks (16 samples) and holds one block back, so the sound goes out 2 ms late and the
 * limiter always sees the next block before it sends this one. When the next block at the gain now in use would go
 * over the ceiling (-3 dBFS), the gain ramps down across this block to the level that just reaches the ceiling, so
 * the loud block starts at that level and nothing overshoots. Afterwards the gain comes back up by at most 0.1 dB
 * per block (1 dB per 20 ms), ramped. It never goes below unity: a sound that is already loud is sent as it came.
 */
#define YY_MAKEUP_MAX_DB 24
/* -3 dBFS. */
#define YY_MAKEUP_CEILING 23198
/* 2 ms at 8 kHz. A frame must be a whole number of blocks, at most YY_MAKEUP_MAX_FRAME samples. */
#define YY_MAKEUP_BLOCK 16u
#define YY_MAKEUP_MAX_FRAME 320u

typedef struct yy_makeup {
  int db;
  /* Gains in 1/4096ths: the one set, and the one in use now (lower while the limiter is holding back). */
  uint32_t gain_q12;
  uint32_t now_q12;
  /* Frames in which the limiter held the gain below the setting. For the console. */
  uint32_t limited_frames;
  /* The block held back for look-ahead. Sound: cleared by yy_makeup_reset. */
  int16_t held[YY_MAKEUP_BLOCK];
} yy_makeup;

void yy_makeup_init(yy_makeup *makeup, int db);
/* 0 to YY_MAKEUP_MAX_DB. False, and nothing changed, outside that. */
bool yy_makeup_set_db(yy_makeup *makeup, int db);
/* The limiter lets go, the counter is cleared and the held block is zeroed. Call when a call starts or ends. The set
   gain stays. */
void yy_makeup_reset(yy_makeup *makeup);
/* In place, 2 ms late. False, and the samples untouched, if `count` is not a whole number of blocks up to the max. */
bool yy_makeup_apply(yy_makeup *makeup, int16_t *samples, size_t count);

/*
 * Sets the gain in 1/4096ths, for the automatic gain below, which moves in tenths of a dB. Clamped to unity..+24 dB.
 * `db` becomes the whole dB under it, for the console. False only for a NULL makeup.
 */
bool yy_makeup_set_q12(yy_makeup *makeup, uint32_t gain_q12);

/* ---- automatic gain on the caller's voice ---- */

/*
 * Phones and talkers differ by 20 dB or more at the codec (a real call on 2026-11-21 had the caller 10-15 dB under
 * the agent at +12 dB), so a fixed makeup gain suits some calls and not others. The automatic gain sets the makeup
 * gain for each call instead, so the caller ends up near the target level whatever phone is on the line.
 *
 * What it measures. The loudest sample of each 20 ms frame after the echo canceller and the gate, before the makeup
 * gain (so the limiter never fools it). A smoothed level of those peaks over the caller's speech is what is brought
 * to the target: speech-frame peaks, like every other level this firmware reports, so the louder syllables land a few
 * dB over the target and the -3 dBFS limiter only catches the odd one.
 *
 * The line's noise. The quietest frame peak heard while the far end was quiet, over the last one to two seconds
 * (two one-second windows), whatever the frames were. Speech has gaps, so this is the noise between words; a steady
 * hum or hiss has none, so its floor is itself and it is never taken for a voice.
 *
 * When it moves. Only on frames where the caller is speaking and the far end is quiet (the caller passes that in:
 * on the kit, the gate's hang time plus the echo canceller's delay has run out, so what is heard is not the agent's
 * echo), and the frame is three times (9.5 dB) the line's noise and over an absolute floor, for three frames in a
 * row (a click is not a voice). It does not turn up at all until it has heard a second of the line with the far end
 * quiet, so it knows the noise first, and it turns up only in the first half second of a stretch of loud frames:
 * speech dips between syllables and words, but a hum or hiss that starts in the middle of a call is one endless
 * stretch: after half a second of it, whatever the stretch added to the gain is taken back (gliding), so a noise
 * that starts mid-call ends up neither louder nor turned up once the noise window learns it. At every other time, the agent talking, the caller talking over the agent, a
 * handset going down (yy_agc_hold), silence and the gaps between words, the gain is held where it is, so echo and
 * line noise are never turned up in the gaps.
 *
 * How fast. Up by at most 0.2 dB per speech frame (10 dB in a second of speech), down by at most 0.6 dB, and not at
 * all within 1 dB of where it should be, so it settles instead of chasing each syllable. Never below 0 dB, never
 * above +24 dB. Each call starts at the configured caller gain. A new start gain during a call (yy_agc_steer), or
 * turning the automatic gain off, glides to the new gain at 1 dB per frame rather than stepping.
 *
 * Levels and counters only: nothing here keeps or reports audio content.
 */
/* Tenths of a dB. */
#define YY_AGC_MAX_D10 240
/* Up and down, per speech frame, the band around the right gain where it stays put, and the glide to a gain that
   was set. Tenths of a dB. */
#define YY_AGC_UP_D10 2
#define YY_AGC_DOWN_D10 6
#define YY_AGC_DEADBAND_D10 10
#define YY_AGC_GLIDE_D10 10
/* A voice: this many frames in a row above both floors. */
#define YY_AGC_SPEECH_FRAMES 3u
/* The absolute floor: a frame peak under this (-50 dBFS) is never taken for a voice. */
#define YY_AGC_FLOOR 104u
/* A voice is more than this many times the line's noise peak (9.5 dB). */
#define YY_AGC_NOISE_FACTOR 3u
/* Loud frames in a row after which it no longer turns up (half a second). */
#define YY_AGC_RUN_UP_FRAMES 25u
/* The noise window: frames (one second), two of them remembered. Also the far-quiet frames it hears before it
   may turn up. */
#define YY_AGC_NOISE_WINDOW 50u

typedef struct yy_agc {
  bool enabled;
  /* The target for the smoothed speech-frame peak, and the gain each call starts at (tenths of a dB). */
  uint16_t target;
  int start_d10;
  /* The gain now, tenths of a dB, 0..YY_AGC_MAX_D10, and a gain it is gliding to (-1: none). */
  int gain_d10;
  int glide_d10;
  /* The smoothed speech-frame peak, in 1/16ths, at the codec's level. */
  uint32_t level_q4;
  /* The quietest far-quiet frame peak in this window and in the last one (UINT16_MAX: none yet), frames into this
     window, and far-quiet frames heard in this call (capped at YY_AGC_NOISE_WINDOW). */
  uint16_t noise_now;
  uint16_t noise_last;
  uint16_t window_frames;
  uint16_t heard;
  /* Loud frames in a row (capped at 1000), and the gain when this stretch began. */
  uint16_t run;
  int run_start_d10;
  /* Out of the dead band and still on its way to the right gain. */
  bool moving;
  /* Frames it adapted on, and frames where it held because the far end was audible, in this call. Zero while off. */
  uint32_t speech_frames;
  uint32_t far_frames;
  /* The least a frame peak must be to count as the caller's voice, set each frame from the room level
     (yy_room_voice). 0: none, the line's noise floor alone decides. */
  uint32_t room_floor;
} yy_agc;

/* `target_dbfs` from -24 to -6, `start_db` from 0 to 24 (out of range: -18 and 0). Enabled. */
void yy_agc_init(yy_agc *agc, int target_dbfs, int start_db);
/* The gain each call starts at, 0..24 dB. False, and nothing changed, outside that. The gain now is not changed. */
bool yy_agc_set_start_db(yy_agc *agc, int start_db);
/* Glide from the gain now to `d10` (clamped to 0..YY_AGC_MAX_D10), 1 dB per frame; it adapts again once there,
   from the speech heard after this (the level measured before is forgotten). */
void yy_agc_steer(yy_agc *agc, int d10);
/* Back to the start gain, levels and counters cleared. Call when a call starts. */
void yy_agc_reset(yy_agc *agc);
/*
 * One frame, as the makeup gain is about to get it, and whether the far end is quiet. Returns the gain to use, in
 * tenths of a dB. When disabled it glides to the start gain and learns nothing.
 */
int yy_agc_update(yy_agc *agc, const int16_t *frame, size_t count, bool far_quiet);
/* A frame that is neither the caller nor the far end (the handset's loop is open): held, learns nothing, not counted
   as far end. Returns the gain to use. */
int yy_agc_hold(yy_agc *agc);
/* 10^(d10/200) in 1/4096ths, d10 clamped to 0..YY_AGC_MAX_D10. */
uint32_t yy_agc_q12(int d10);

/* ---- room level ---- */

/*
 * Background sound at the caller's end. On 2026-12-02 two calls with a podcast playing on a phone near the handset
 * went badly: the podcast opened the echo gate and cut the agent off, Gemini took it for the caller talking over
 * the agent, and the agent answered words the caller never said. The noise floor the automatic gain keeps (the
 * quietest frame in a second or two) cannot see this: speech has gaps, so a podcast's floor is its gaps.
 *
 * What it measures. The room level: a low percentile (the 10th) of the frame peaks heard over the last six seconds
 * while the far end was quiet, after the echo canceller. A quiet room's level is its hiss. A podcast or television
 * playing on and on fills the window with its speech, and the level comes up to near its quieter moments.
 *
 * Keeping the caller's own voice out of it. The caller talks while the far end is quiet too, so their voice must not
 * become the "room": that would turn them down and stop them interrupting (review, 2026-12-02). Three things keep it
 * out. A frame at or over YY_ROOM_NEAR (the voice of a caller at the handset on the bench, 1100 to 3000) is never
 * stored. The percentile is low and the window long: every turn of the caller is followed by at least a second of
 * quiet before the agent answers (Gemini's silenceDurationMs is 1000), so their speech cannot fill nine tenths of six
 * seconds of far-quiet frames (this leans on the Worker's ACTIVITY_DETECTION.silenceDurationMs: shorten that and keep
 * it in mind here). And a frame is stored at no more than four times the level now (twice YY_ROOM_BUSY while no level
 * is known yet), so the level climbs at most 12 dB per six seconds of listening. Last, whatever the level, the limits it sets are capped at
 * YY_ROOM_VOICE_MAX and YY_ROOM_OPEN_MAX: a caller at an ordinary level always gets through.
 *
 * What it cannot do. Background as loud as a caller at the handset (YY_ROOM_NEAR or more) is not learned and passes
 * the capped limits like a voice: a level cannot tell the two apart. Gemini's own detection and instructions
 * (worker/backend/src/provider/gemini-live.ts) have to carry that case.
 *
 * What it does, only once the room level is over YY_ROOM_BUSY (a quiet room is left exactly as it was), at a
 * strength from 0 to 100 that the owner sets per kit on the dashboard (the Worker sends `audio_settings`):
 *   - A voice must beat the room level by the voice margin, 6 dB plus a tenth of a dB per point (11 dB at 50,
 *     16 dB at 100), to open the talk-over gate or to count as the caller for the automatic gain (yy_room_voice,
 *     into yy_echo_gate.room_limit and yy_agc.room_floor).
 *   - Frames under the room level plus the margin less 2.5 dB are turned down by 0.24 dB per point (12 dB at 50,
 *     24 dB at 100), unless the caller spoke in the last YY_ROOM_HOLD_FRAMES, so the ends of their words are kept.
 *     Turned down, not muted: what the agent hears of the room is quieter, and the caller is never cut out entirely
 *     if this has it wrong.
 * At 0 it does nothing at all, and the gate and the automatic gain work as before.
 *
 * Until it has heard a second of far-quiet frames in this call it knows no room level and does nothing.
 * Levels and counters only: nothing here keeps or reports audio content.
 */
#define YY_ROOM_WINDOW 300u
/* The level is worked out again every this many stored frames (half a second). */
#define YY_ROOM_EVERY 25u
/* The 10th percentile: the 30th quietest of 300. */
#define YY_ROOM_RANK (YY_ROOM_WINDOW / 10u)
/* A frame peak at or over this is the caller at the handset, never the room, and is not stored. */
#define YY_ROOM_NEAR 1100u
/* The most the voice limit (gate and automatic gain) and the full-level limit (turn-down) can be, whatever the room. */
#define YY_ROOM_VOICE_MAX 1000u
#define YY_ROOM_OPEN_MAX 700u
/* Far-quiet frames heard before a level is known (one second). */
#define YY_ROOM_MIN_FRAMES 50u
/*
 * A room level over this (frame peak, about -50 dBFS, the automatic gain's own floor for a voice) is background sound
 * worth acting on. The level is a low percentile, so a podcast's level sits near its quiet moments: 180 left a
 * wide-dynamics podcast (gaps near 80) never acted on in simulation (review, 2026-12-02). Check on the bench that
 * `audio` shows a room level over this with the podcast playing.
 */
#define YY_ROOM_BUSY 100u
#define YY_ROOM_HOLD_FRAMES 15u
/* The frames it takes to come down once the hold has run out. */
#define YY_ROOM_DOWN_FRAMES 5u
/* The strength each kit starts at until the Worker says otherwise. */
#define YY_ROOM_DEFAULT_STRENGTH 50

typedef struct yy_room {
  /* 0 (off) to 100, and what it works out to: the voice margin and the open margin as gains over the room level, and
     the turned-down gain, all in 1/4096ths. */
  int strength;
  uint32_t voice_q12;
  uint32_t open_q12;
  uint32_t duck_q12;
  /* Far-quiet frame peaks, a ring of YY_ROOM_WINDOW, how many are stored (capped), the next slot, and stored frames
     since the level was last worked out. */
  uint16_t peaks[YY_ROOM_WINDOW];
  uint16_t stored;
  uint16_t at;
  uint16_t since;
  /* The room level, a frame peak. 0 until known. */
  uint16_t level;
  /* Frames left in which the caller's voice keeps the uplink at full level, and the gain now, in 1/4096ths. */
  uint16_t hold;
  uint32_t gain_q12;
  /* Frames sent turned down, in this call. For the console. */
  uint32_t ducked_frames;
} yy_room;

/* At YY_ROOM_DEFAULT_STRENGTH, nothing heard. */
void yy_room_init(yy_room *room);
/* 0 (off) to 100. False, and nothing changed, outside that. Takes effect from the next frame, in a call too. */
bool yy_room_set_strength(yy_room *room, int strength);
/* Forgets the room and the counter; full level. Call when a call starts. The strength stays. */
void yy_room_reset(yy_room *room);
/* One frame's peak after the echo canceller, before the gate, and whether the far end is quiet. Learns only then. */
void yy_room_hear(yy_room *room, uint16_t peak, bool far_quiet);
/* What a frame peak must beat to be the caller's voice (the room level plus the voice margin), or 0 while off,
   while the level is not known, or while the room is quiet. */
uint32_t yy_room_voice(const yy_room *room);
/* In place, after the gate and before the makeup gain: turns the frame down if it is only the room. Returns true if
   any of it was turned down. While off, not known, or the room is quiet, the gain comes back up to full. */
bool yy_room_apply(yy_room *room, int16_t *samples, size_t count);

/* ---- hook mute ---- */

/*
 * When the handset goes down, the kit only reports a hangup after 600 ms on-hook (so a hook flash does not end a
 * call), and until then it went on sending the line's sound. That is the switch, the handset hitting the cradle,
 * and the line settling: in testing, a 0.3 s clunk after the agent's goodbye reached the AI as a word. The kit
 * knows within 5 ms that the loop has opened (yy_line_loop_open), so from then on, and for `after_ms` once it
 * closes again (the switch bouncing back on a flash), the uplink is silence. No voice comes through an open loop, so
 * nothing the caller says is lost.
 */
typedef struct yy_hook_mute {
  uint16_t after_ms;
  uint32_t left_ms;
  /* Frames muted in this call. For the console. */
  uint32_t muted_frames;
} yy_hook_mute;

void yy_hook_mute_init(yy_hook_mute *mute);
/* Call when a call starts or ends. */
void yy_hook_mute_reset(yy_hook_mute *mute);
/* Zeroes `mic` while the loop is open and for a little after. Returns true if it did. */
bool yy_hook_mute_apply(yy_hook_mute *mute, bool loop_open, int16_t *mic, size_t count, uint32_t frame_ms);

int16_t yy_peak(const int16_t *samples, size_t count);

#endif
