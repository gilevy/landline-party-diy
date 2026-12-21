/**
 * Ends a caller turn that background sound would otherwise keep open forever (2026-12-02).
 *
 * Gemini ends the caller's turn after `silenceDurationMs` of non-speech (gemini-live.ts, ACTIVITY_DETECTION). A
 * podcast near the handset never goes quiet, so on a bench call with a podcast playing (Dec 2) the turn never ended
 * and the agent never answered. Google documents no maximum turn length, and `activityEnd` is only allowed with
 * automatic detection off (Live API reference, read 2026-12-02). So once the caller side has been sounding with no
 * quiet break for `LONG_TURN_MS` since the agent was last audible, the Worker sends the model silence in place of the
 * caller's audio. After `silenceDurationMs` of it the detector commits end-of-speech and the agent answers what it has
 * heard. The silence goes on until the agent's reply arrives, plus `REPLY_TAIL_MS` (the kit takes a moment to start
 * playing it), so the background cannot start a new turn and cancel the reply before it is heard; `SILENCE_MAX_MS`
 * bounds it when no reply comes. The recording keeps the real audio; only what the model hears is replaced.
 *
 * A quiet run of `QUIET_RESET_MS` starts the count again, so in a quiet room a caller who is silent while thinking is
 * not blanked when they start to speak. With loud background there is no quiet run, so the count runs from when the
 * agent was last audible: a caller who thinks for most of `LONG_TURN_MS` and then answers can lose the start of it.
 * A caller who talks for more than `LONG_TURN_MS` without a pause that long is answered at that point.
 *
 * Time is audio time, from the byte length of the frames (16 kHz, 16-bit: 32 bytes per ms), not the wall clock, so a
 * burst of late frames or a Wi-Fi stall does not look like a quiet break. "The agent is audible" is judged by the
 * caller of this module from downlink audio still queued or in flight; the kit acknowledges audio when it enters its
 * play buffer (up to about 2 s), so the count can start up to that much before playback ends.
 *
 * `QUIET_PEAK` is an absolute peak of 16-bit little-endian PCM as the kit sends it, after its gain: a quiet handset
 * sits around 15 to 900, and speech or a nearby podcast at 2,000 and up. Firmware that turns background down will move
 * levels across it; revisit it with that firmware.
 */

/** Sound with no quiet break for this long, after the agent was last audible, ends the caller's turn. */
export const LONG_TURN_MS = 12_000;
/** The most silence sent in place of the caller when no reply comes. */
export const SILENCE_MAX_MS = 5_000;
/** Silence kept after the agent's reply starts arriving, while the kit starts playing it. */
export const REPLY_TAIL_MS = 500;
/** A frame whose peak is under this is quiet. Above a quiet handset's hiss, below speech at the handset. */
export const QUIET_PEAK = 1_000;
/** Quiet for this long resets the count. */
export const QUIET_RESET_MS = 700;

/** 16 kHz, 16-bit mono. */
const BYTES_PER_MS = 32;

export interface CallerTurnGuard {
  /** Audio time (ms) at the end of the last caller frame. */
  t: number;
  /** When the current count started (audio ms). */
  since: number;
  /** When the current run of quiet frames started, or -1 when the last frame was not quiet. */
  quietFrom: number;
  /** Until when the model is sent silence in place of the caller (audio ms). */
  silenceUntil: number;
}

export type CallerFrameAction = "pass" | "silence" | "close";

export function newCallerTurnGuard(): CallerTurnGuard {
  return { t: 0, since: 0, quietFrom: -1, silenceUntil: 0 };
}

/** The agent's reply audio arrived: the silence in place of the caller ends shortly after. */
export function agentHeard(guard: CallerTurnGuard): void {
  if (guard.silenceUntil > guard.t) guard.silenceUntil = Math.min(guard.silenceUntil, guard.t + REPLY_TAIL_MS);
  guard.since = guard.t;
  guard.quietFrom = -1;
}

/**
 * One caller frame. "pass": send it as it is. "silence": send silence of the same length. "close": the turn has
 * just been ended; send silence, and this is the first frame of it.
 */
export function callerFrame(guard: CallerTurnGuard, pcm: Uint8Array, agentAudible: boolean): CallerFrameAction {
  const start = guard.t;
  guard.t += pcm.byteLength / BYTES_PER_MS;
  if (start < guard.silenceUntil) return "silence";
  if (agentAudible) {
    guard.since = guard.t;
    guard.quietFrom = -1;
    return "pass";
  }
  if (pcmPeak(pcm) < QUIET_PEAK) {
    if (guard.quietFrom < 0) guard.quietFrom = start;
    if (guard.t - guard.quietFrom >= QUIET_RESET_MS) guard.since = guard.t;
  } else {
    guard.quietFrom = -1;
  }
  if (guard.t - guard.since >= LONG_TURN_MS) {
    guard.silenceUntil = start + SILENCE_MAX_MS;
    guard.since = guard.silenceUntil;
    guard.quietFrom = -1;
    return "close";
  }
  return "pass";
}

/** Largest absolute sample of 16-bit little-endian PCM. A trailing odd byte is ignored. */
export function pcmPeak(pcm: Uint8Array): number {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    let sample = pcm[i]! | (pcm[i + 1]! << 8);
    if (sample >= 0x8000) sample -= 0x10000;
    const level = sample < 0 ? -sample : sample;
    if (level > peak) peak = level;
  }
  return peak;
}
