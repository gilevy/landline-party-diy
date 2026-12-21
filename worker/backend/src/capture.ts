import { linearToMulaw, mulawToLinear } from "./mulaw";
import { recordOperational } from "./retention";
import { contentFreeEvent } from "./security/redact";
import { TRANSCRIPT_OBJECT_NAME } from "./transcript";
import { crc32 } from "./zip";

export { linearToMulaw, mulawToLinear };
export { crc32 };

/**
 * Call recording.
 *
 * A call is recorded only when the phone's recording switch was on when the call started. The switch is read once,
 * at the start, and that answer holds for the whole call. It works the same on every phone.
 *
 * Audio goes to the owner's own R2 bucket (binding CALL_CAPTURE) and nowhere else. While the call is up, ten-second
 * segments of the mixed audio are written as it is relayed. When the call ends they become one mono 16 kHz μ-law WAV
 * and the segments are removed. A recording session also asks the provider for `inputAudioTranscription` and
 * `outputAudioTranscription` and stores `transcript.json` beside the WAV. If an audio write fails, everything for
 * that call is removed; a failed sidecar write keeps the audio. A failed `transcript.json` write logs
 * `capture_transcript_not_saved`. After the call is saved, backend/src/post-call-transcript.ts may replace
 * `transcript.json` with a whole-call transcript in the step's language.
 *
 * Nothing here logs audio, text, sizes or call ids. The only log lines are the event names `capture_saved`,
 * `capture_not_saved`, `capture_deleted`, `capture_sweep_failed` and `capture_transcript_not_saved`. A saved call, a
 * call that was not saved, a transcript that was not saved, and a delete of one call carry that kit id. A delete of
 * one phone's calls carries it too. The daily sweep's `capture_deleted` and `capture_sweep_failed` do not.
 */

/**
 * Mixed capture rate. The handset is already 16 kHz. The other side is resampled to this rate in `CallRecorder.to16k`.
 * μ-law compands each sample and does not change the rate, so a recording stays 16 kHz.
 */
export const CAPTURE_RATE_HZ = 16_000;
/** Ten seconds of mono audio per segment. A lost write can cost the open segment and the one still inside the flush margin, about two segments. */
export const CAPTURE_SEGMENT_SAMPLES = CAPTURE_RATE_HZ * 10;
/** Bytes before the data of a μ-law WAV: RIFF, a WAVEFORMATEX `fmt ` (cbSize 0), a `fact` chunk, and the `data` header. */
export const CAPTURE_WAV_HEADER_BYTES = 58;
/** Older recordings are 16-bit PCM with a 44-byte header. The sweep and the duration read still accept them. */
const PCM_WAV_HEADER_BYTES = 44;
export const CAPTURE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** A row still `recording` this long after it started belongs to a call whose object was lost; the cron closes it. */
export const CAPTURE_STALE_MS = 60 * 60 * 1000;
/**
 * How long an unreadable stale WAV may stay `recording` after it is already stale. Each daily sweep retries the
 * header. Past this the row is `not_saved`, so it cannot hold a `STALE_BATCH` slot. A full-length header that is not
 * a valid WAVE is removed then. A get that returns null, throws, or returns fewer bytes than asked leaves the
 * objects until they expire.
 */
export const CAPTURE_HEADER_RETRY_MS = 3 * 24 * 60 * 60 * 1000;
/** Longest recording kept for one call. Audio after this is not recorded; the call itself is not affected. */
const MAX_SAMPLES = CAPTURE_RATE_HZ * 60 * 15;
/** Audio arriving this much later than the last piece from the same side starts after a silence instead of joined on. */
const JOIN_SAMPLES = CAPTURE_RATE_HZ / 5;
/** A segment is written this long after its end, so late audio from either side still lands in it. */
const FLUSH_MARGIN_SAMPLES = CAPTURE_RATE_HZ;
/** If this many bytes of non-silent μ-law are waiting on R2, the store is not keeping up and the recording is abandoned. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** Largest JSON body `keep` will hold beside the audio. */
const MAX_SIDECAR_BYTES = 256 * 1024;
/** How many files `keep` will hold for one call. Replacing a name does not count as another file. */
const MAX_SIDECARS = 4;
/**
 * One shared buffer for a silent segment, so a long pause does not allocate a new one each time. Never written.
 * μ-law silence is 0xFF (G.711's code for linear 0). A zero byte is a loud negative sample.
 */
const SILENT_SEGMENT = new Uint8Array(CAPTURE_SEGMENT_SAMPLES).fill(0xff);
/**
 * Subrequest budget for the daily cron. A Free-plan invocation allows 50. Retention and speech expiry are other
 * `waitUntil`s of that invocation. This sweep and the call-log sweep share one `SweepBudget`: the capture sweep
 * runs first, then the call log, so the log sees a recording this sweep just closed. The shares are:
 *   retention = 4 deletes + the `retention_deleted` insert = 5
 *   speech = up to 10 list pages and a delete of each page that has expired objects = 20
 *   notes = `capture_deleted` and `capture_sweep_failed` = 2
 *   callLog = 3, taken afterwards by `takeCallLog` from this same budget (inside the reserve)
 *   reserved = 30
 *
 * This sweep may spend at most `50 - reserved` = 20, and only by `takeSubrequest`. Expiry, the stale closes, the
 * `calls/` list, and the orphan lookup each check what is left before every R2 or D1 call and stop when nothing is
 * left. Because nothing in this sweep is issued unless `used < 20`, `used + reserved <= 50` on every pass, including
 * a `calls/` list of many pages and a second R2 delete past 1,000 keys. The call log's 3 are not part of that 20.
 *
 * Expiry runs before the list, and deletes only the known keys (`audio.wav` and `transcript.json`). A full batch is
 * 1 select + 1 R2 delete (400 keys) + 4 D1 deletes = 6. A stale close is 1 select + one list per call (another page
 * per 1,000 objects under that prefix) + one ranged header read per kept WAV + one R2 delete per 1,000 keys + one D1
 * update per saved WAV and one shared update for the `not_saved` rows. Keeping all `STALE_BATCH` of 4 is
 * 1 + 4 lists + 4 reads + 1 delete + 4 updates = 14. An unreadable header leaves that row `recording` and does not
 * spend the update, until it has been stale for `CAPTURE_HEADER_RETRY_MS`. A full-length header that is not a valid
 * WAVE is then deleted with the row marked `not_saved`. A get that returns null, throws, or returns fewer bytes than
 * asked marks the row `not_saved` and leaves the objects. The `calls/` list then uses only what is left.
 * The orphan `SELECT call_id` runs only when at least 2 subrequests remain. A full expiry and a full stale close
 * of four kept WAVs spend exactly 20, so that pass does not list `calls/` or delete orphans.
 *
 * Stale closes do not write a per-call audit row. Those two notes are already in the reserve.
 */
const SWEEP_BATCH = 200;
const STALE_BATCH = 4;
/** Free-plan subrequests in one cron invocation. Other phases of that invocation can draw from the same limit. */
export const CRON_SUBREQUEST_LIMIT = 50;
/**
 * Subrequests this sweep does not spend: retention, speech expiry, the two sweep log writes, and 3 for the call-log
 * sweep. The call log takes those 3 with `takeCallLog` on the same budget this sweep fills.
 */
export const CRON_RESERVED = 30;
/** Statements the call-log sweep may take from the reserve above. Not part of this sweep's 20. */
export const CALL_LOG_SWEEP_COST = 3;
const DELETE_ID_BATCH = 50;
const DELETE_KEY_BATCH = 1000;

/**
 * Running count for one cron invocation's two sweeps. `used` is what this capture sweep has issued and never
 * passes `CRON_SUBREQUEST_LIMIT - CRON_RESERVED` (20). `callLog` is how many of the 3 reserved call-log statements
 * have been taken. Those 3 sit inside `CRON_RESERVED`, so they are not part of `used`.
 */
export interface SweepBudget {
  used: number;
  callLog: number;
}

export function emptySweepBudget(): SweepBudget {
  return { used: 0, callLog: 0 };
}

export function sweepSubrequestsLeft(budget: SweepBudget): number {
  return Math.max(0, CRON_SUBREQUEST_LIMIT - CRON_RESERVED - budget.used);
}

/** Reserves `count` subrequests, or reports that they do not fit. The call they pay for must come next. */
export function takeSubrequest(budget: SweepBudget, count = 1): boolean {
  if (count < 1) return true;
  if (sweepSubrequestsLeft(budget) < count) return false;
  budget.used += count;
  return true;
}

/**
 * Takes one of the 3 call-log statements reserved inside `CRON_RESERVED`. This sweep stops at 20, so those
 * 3 always fit afterwards. The counter is the whole check: a fourth statement is refused, and `used` is left
 * as this sweep's own count.
 */
export function takeCallLog(budget: SweepBudget): boolean {
  if (budget.callLog >= CALL_LOG_SWEEP_COST) return false;
  budget.callLog += 1;
  return true;
}
const CALL_ID = /^call_[0-9a-f]{32}$/;
/** Other files kept beside a call's audio, such as `transcript.json`. */
const SIDECAR_NAME = /^[a-z][a-z0-9-]{0,31}\.json$/;
const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;

export interface CaptureRow {
  call_id: string;
  kit_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  status: "recording" | "saved" | "not_saved";
  audio_bytes: number | null;
  expires_at: number;
}

/** The capture bucket, or null on a Worker deployed without one. Without it nothing is ever recorded. */
export function captureBucket(env: unknown): R2Bucket | null {
  const bucket = (env as { CALL_CAPTURE?: unknown } | null)?.CALL_CAPTURE as Partial<R2Bucket> | undefined;
  if (!bucket) return null;
  const usable = [bucket.put, bucket.get, bucket.head, bucket.list, bucket.delete].every((method) => typeof method === "function");
  return usable ? (bucket as R2Bucket) : null;
}

/** True when this Worker can record a call: it has the bucket and the table from migration 0011. */
export async function captureStoresCalls(env: Env): Promise<boolean> {
  if (!captureBucket(env)) return false;
  try {
    await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture LIMIT 1").first();
    return true;
  } catch (error) {
    // Only a missing table means this Worker cannot record. Any other database failure is a real error.
    if (isMissingCallCaptureTable(error)) return false;
    throw error;
  }
}

/** Missing `call_capture` (migration 0011), or a `capture_` column (migration 0009) the download queries read. */
export function isMissingCallCaptureTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /no such table:\s*call_capture|no such column:\s*capture_/i.test(message);
}

export function isCallId(value: string): boolean {
  return CALL_ID.test(value);
}

function newCallId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `call_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function callPrefix(kitId: string, callId: string): string {
  return `calls/${kitId}/${callId}/`;
}

export function captureAudioKey(kitId: string, callId: string): string {
  return `${callPrefix(kitId, callId)}audio.wav`;
}

function segmentPrefix(kitId: string, callId: string): string {
  return `${callPrefix(kitId, callId)}seg/`;
}

function segmentKey(kitId: string, callId: string, index: number): string {
  // The suffix is only the key. The bytes are one μ-law sample each, written by `writeBefore`.
  return `${segmentPrefix(kitId, callId)}${String(index).padStart(6, "0")}.pcm`;
}

async function note(
  env: Env,
  name: "capture_saved" | "capture_not_saved" | "capture_deleted" | "capture_sweep_failed" | "capture_transcript_not_saved",
  kitId?: string,
): Promise<void> {
  contentFreeEvent(name, kitId ? { kitId } : undefined);
  await recordOperational(env.CONFIG_DB, name).catch(() => undefined);
}

/**
 * One call's audio, mixed to mono 16 kHz as it is relayed, then stored as G.711 μ-law. Each side's audio is placed by when it passed through the
 * Worker: the caller's as it arrived, the other side's as it was handed to the phone (not as the provider sent it,
 * which is faster than it is spoken). Whole segments go to R2 as the call moves past them.
 */
export class CallRecorder {
  private state: "waiting" | "on" | "off" | "failed" = "waiting";
  private readonly open = new Map<number, Int16Array>();
  private readonly cursor = { up: 0, down: 0 };
  private end = 0;
  private heard = false;
  private nextSegment = 0;
  private waitingBytes = 0;
  private chain: Promise<void>;
  private finished = false;
  /** CRC-32 of every audio byte queued so far, in file order. The WAV's own CRC is made from it at the end. */
  private dataCrc = 0;
  private readonly sidecars = new Map<string, string>();
  private readonly switchOn: Promise<boolean>;
  /** 24 kHz to 16 kHz: the position of the next output sample, in half input samples from this chunk's start. */
  private downPhase = 0;
  private downLast = 0;
  /** The two raw 24 kHz samples before the current one, for the 3-tap low-pass. */
  private lp0 = 0;
  private lp1 = 0;
  /**
   * Recording gain for the handset mic, applied in `gainUplink` before `mix`. One call keeps one follower. It is not
   * reset when the next chunk arrives. The phone and the provider never see this audio.
   *
   * A one-pole high-pass (about 13 Hz) removes DC before the level and the gain, so an offset is not turned up into
   * a thump. The first sample seeds the filter, and a gap that drains the hang seeds it again with the output memory
   * cleared, so a DC step does not look like a block of audio. The gate is 10 dB above the quietest block of the
   * last 2 s, ignoring anything under -85 dBFS, and is clamped to [-66, -50]. A block has to clear that gate by 1 dB.
   * Agent-on does not enter that window: those blocks are skipped and the previous floor stays. Gain aims at
   * -20 dBFS. The cap is min(30 dB, -45 dBFS minus the floor), so hiss left at the speech gain stays under about
   * -45 dBFS. The envelope rises in about 30 ms and falls in about 400 ms. Below the gate the gain holds for 300 ms,
   * then the extra gain decays with a 200 ms time constant. A gap drains the hang only when it is longer than twice
   * the last chunk, so jitter does not eat it. The applied gain slews over about 8 ms.
   *
   * Agent-on is the downlink that was just placed, plus 900 ms. The kit buffers up to about 400 ms, and this leaves
   * margin for the capture chunk. The window is 0.9 s after the agent audio: past it an echo is ordinary uplink and
   * can be raised. The 300 ms hold below only keeps a block that matches a learned return. Audible speech above the
   * gate is not learned, except through a 150 ms loud run. Silence frames do not extend the window.
   * The caller is back on the floor cap as soon as it closes. A quiet caller who talks over the agent is held to the
   * same ceiling as the default return, which for a normal agent is unity. Normal speech, alone or after the agent,
   * is what this gain is for.
   *
   * The reference level is the peak of the phrase, so a fade at the end does not look like a quiet agent. Echo is a
   * coupling, uplink dB minus that peak. Nothing is learned until a floor is known. A block that clears the gate is
   * the caller and is not stored. A louder level replaces that estimate only after 15 blocks in a row (about 150 ms);
   * that path skips the gate check, and until then the ceiling stays the default one, so the echo is not raised.
   * The 300 ms hold and the 3 s forget bound a replacement. The forget runs when the next phrase starts, so a silent
   * uplink does not keep the old estimate into the next turn.
   *
   * While the window is open, a block at or under the predicted echo plus 6 dB is steered toward unity. The time
   * constant is about 10 ms, so a deep cut takes longer than that to finish. The ceiling never exceeds what the
   * default return would allow, so a coupling learned from the quiet dips of a syllable cannot lift the loud part.
   * That default ceiling is unity while the phrase peak is above about -29 dBFS. A peak of -45 dBFS still allows
   * 16 dB, and a peak near -59 dBFS reaches the 30 dB cap, before the floor-tied cap.
   * For 300 ms after the window, a block within 3 dB of a learned echo is held the same way. While boosting, a sample
   * is held to a knee at 30000. At unity the high-passed sample is rounded.
   */
  /** -20 dBFS. 32768 * 10^(-20/20). */
  private static readonly agcTargetRms = 32768 * 10 ** (-20 / 20);
  /** 30 dB. 10^(30/20). */
  private static readonly agcMaxGain = 10 ** (30 / 20);
  /** Per 10 ms block. 1 - exp(-10/30). */
  private static readonly agcAttack = 1 - Math.exp(-10 / 30);
  /** Per 10 ms block. 1 - exp(-10/400). */
  private static readonly agcRelease = 1 - Math.exp(-10 / 400);
  /** Per quiet block, after the hang. 1 - exp(-10/200). */
  private static readonly agcDecay = 1 - Math.exp(-10 / 200);
  /** Per sample. 1 - exp(-1/128), about 8 ms at 16 kHz. */
  private static readonly agcSlew = 1 - Math.exp(-1 / 128);
  /** Per sample, about 15 ms, for the agent-on gain cap. 1 - exp(-1/240). */
  private static readonly agcCapSlew = 1 - Math.exp(-1 / 240);
  /** Per sample. Time constant about 10 ms when echo-like audio is brought back to unity. 1 - exp(-1/160). */
  private static readonly agcUnitySlew = 1 - Math.exp(-1 / 160);
  /** One-pole high-pass, R = 0.995, about 13 Hz at 16 kHz. */
  private static readonly agcDcR = 0.995;
  /** Quiet blocks that keep the current gain. 30 * 10 ms. */
  private static readonly agcHangBlocks = 30;
  private static readonly agcBlockSamples = 160;
  /** 2 s of 10 ms blocks. The floor is the minimum valid level in this window. */
  private static readonly agcFloorWindow = 200;
  /** 900 ms of 10 ms blocks. The kit buffers up to about 400 ms; this is the lag plus margin. */
  private static readonly agcLagBlocks = 90;
  /** How long after the window a learned echo is still left at unity. 300 ms. */
  private static readonly agcEchoTailMs = 300;
  /** No agent audio for this long and the coupling falls back to the default, when the next phrase starts. */
  private static readonly agcCouplingForgetMs = 3_000;
  /** Coupling observations. The estimate is a high percentile of this window, so one barge block does not set it. */
  private static readonly agcCouplingWindow = 80;
  /** Blocks of echo before the coupling leaves its default. 4 * 10 ms. */
  private static readonly agcCouplingMin = 4;
  /** Assumed return until a real one is heard: echo 12 dB below the agent. A loud speakerphone is not boosted. */
  private static readonly agcCouplingDefault = -12;
  /** A block this far above the learned return is not stored as the same echo. A run of them can replace it. */
  private static readonly agcEchoMargin = 6;
  /** Louder blocks in a row before a new return replaces a quieter one. This path skips the gate check. 15 * 10 ms, and the run resets if one is skipped. */
  private static readonly agcLoudRun = 15;
  /** While boosting, a sample is not taken past this. Unity gain does not use it. */
  private static readonly agcKnee = 30_000;
  private agcGain = 1;
  private agcTarget = 1;
  /** Speech RMS being tracked. Stays 0 until the first block above the gate, so the next phrase can acquire at once. */
  private agcEnv = 0;
  /** Quietest valid block in the floor window, once one has been stored. Unused until `agcFloorKnown`. */
  private agcFloorDb = Number.NaN;
  private agcFloorKnown = false;
  private readonly agcFloorRing = new Float64Array(CallRecorder.agcFloorWindow);
  private agcFloorPos = 0;
  /** Sum of squares and count for the open block. A chunk may end in the middle of one. */
  private agcSum = 0;
  private agcCount = 0;
  /** Recording-timeline index of the open block's first sample. */
  private agcBlockAt = 0;
  private agcHang = 0;
  /** End time of the last uplink sample. A gap drains the hang only when it exceeds twice the last chunk. */
  private agcHasTime = false;
  private agcUntil = 0;
  private agcChunkMs = 0;
  /** Sample index where agent-on ends: the last loud downlink block, plus the lag. */
  private agentOnUntil = 0;
  /** Sample index of the last loud downlink block. The coupling is forgotten 3 s after this. */
  private lastAudioSample = -1;
  /** Peak downlink level of the phrase that is in the lag window. A fade does not replace it. */
  private phrasePeakDb = Number.NaN;
  private downSum = 0;
  private downCount = 0;
  private downBlock = -1;
  /** Learned echo return in dB (uplink minus downlink). NaN until `agcCouplingMin` blocks have been stored. */
  private couplingDb = Number.NaN;
  private readonly couplingRing = new Float64Array(CallRecorder.agcCouplingWindow);
  private readonly couplingScratch = new Float64Array(CallRecorder.agcCouplingWindow);
  private couplingCount = 0;
  private couplingPos = 0;
  /** Consecutive blocks louder than the learned return. Any block that is not stored resets it. */
  private loudRun = 0;
  /** Echo-like audio is steered toward unity for this block, so a high cap cannot lift it while the slew catches up. */
  private capForceUnity = false;
  private capGain = 10 ** (30 / 20);
  private capTarget = 10 ** (30 / 20);
  /** High-pass memory. `dcX` is the previous input, `dcY` the previous output. Seeded from the first sample. */
  private dcX = 0;
  private dcY = 0;
  private dcReady = false;

  constructor(
    private readonly bucket: R2Bucket,
    readonly kitId: string,
    readonly callId: string,
    readonly startedAt: number,
    armed: Promise<boolean>,
  ) {
    this.agcFloorRing.fill(Number.NaN);
    this.switchOn = armed.then(
      (on) => on,
      () => false,
    );
    this.chain = armed.then(
      (on) => {
        if (this.state !== "waiting") return;
        this.state = on ? "on" : "off";
        if (!on) {
          this.open.clear();
          this.sidecars.clear();
        }
      },
      () => {
        this.state = "off";
        this.open.clear();
        this.sidecars.clear();
      },
    );
  }

  /** Whether this call is being recorded: the phone's switch as it was when the call started. Never rejects. */
  isRecording(): Promise<boolean> {
    return this.switchOn;
  }

  /** True once a write has failed. The call will not be saved, so a transcript that cannot be kept is not a separate event. */
  failed(): boolean {
    return this.state === "failed";
  }

  /**
   * Keeps a small JSON file beside this call's audio, written when the call is saved (for example `transcript.json`).
   * Accepted while the switch read is still pending, and dropped if that read comes back off. Returns false when the
   * call is already known to be off, the name is not allowed, the body is over 256 KB, or the call already has four
   * of these files. It is stored only when the audio is saved. Calling it again with the same name replaces the body.
   */
  keep(name: string, body: string): boolean {
    if (this.finished || this.state === "off" || this.state === "failed" || !SIDECAR_NAME.test(name)) return false;
    if (new TextEncoder().encode(body).byteLength > MAX_SIDECAR_BYTES) return false;
    if (!this.sidecars.has(name) && this.sidecars.size >= MAX_SIDECARS) return false;
    this.sidecars.set(name, body);
    return true;
  }

  /** The files given to `keep`, once the recording has finished. */
  kept(): [string, string][] {
    return [...this.sidecars];
  }

  /** Caller audio from the phone: pcm_s16le at 16 kHz. Copied, then gained for the recording. The caller's buffer is not written. */
  addUplink(bytes: Uint8Array, now: number): void {
    if (!this.accepting()) return;
    const samples = readSamples(bytes);
    this.gainUplink(samples, now);
    this.mix(samples, "up", now);
  }

  /**
   * Brings a quiet handset up toward -20 dBFS. Works in place on the copy `readSamples` made. One high-pass, one
   * multiply and two one-pole slews per sample. The level, the floor and the echo cap update once per 10 ms block.
   */
  private gainUplink(samples: Int16Array, now: number): void {
    const chunkMs = (samples.length * 1_000) / CAPTURE_RATE_HZ;
    if (this.agcHasTime && now > this.agcUntil && now - this.agcUntil > 2 * this.agcChunkMs) this.drainUplink(now - this.agcUntil);
    const block = CallRecorder.agcBlockSamples;
    const slew = CallRecorder.agcSlew;
    const capSlew = CallRecorder.agcCapSlew;
    const origin = this.timelineStart("up", now);
    let gain = this.agcGain;
    let target = this.agcTarget;
    let cap = this.capGain;
    let sum = this.agcSum;
    let count = this.agcCount;
    let blockAt = this.agcBlockAt;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i] ?? 0;
      // The first sample is the filter's resting input, so a DC offset does not fill the opening block.
      if (!this.dcReady) {
        this.dcX = sample;
        this.dcY = 0;
        this.dcReady = true;
      }
      const y = sample - this.dcX + CallRecorder.agcDcR * this.dcY;
      this.dcX = sample;
      this.dcY = y;
      if (count === 0) blockAt = origin + i;
      sum += y * y;
      count += 1;
      if (count >= block) {
        target = this.agcBlock(Math.sqrt(sum / block), blockAt, target);
        sum = 0;
        count = 0;
      }
      gain += (target - gain) * slew;
      if (Math.abs(target - gain) < 1e-3) gain = target;
      if (this.capForceUnity) {
        this.capTarget = 1;
        cap += (1 - cap) * CallRecorder.agcUnitySlew;
        if (cap < 1.02) cap = 1;
      } else {
        cap += (this.capTarget - cap) * capSlew;
        if (Math.abs(this.capTarget - cap) < 1e-3) cap = this.capTarget;
      }
      samples[i] = this.shapeUplink(y, Math.min(gain, cap));
    }
    this.agcGain = gain;
    this.agcTarget = target;
    this.capGain = cap;
    this.agcSum = sum;
    this.agcCount = count;
    this.agcBlockAt = blockAt;
    this.agcUntil = now + chunkMs;
    this.agcChunkMs = chunkMs;
    this.agcHasTime = true;
  }

  /** A pause with no samples: the same hang and decay a run of quiet blocks would have applied, then the slew catches up. */
  private drainUplink(gapMs: number): void {
    let blocks = Math.floor(gapMs / 10);
    if (blocks <= 0) return;
    if (blocks > 10_000) blocks = 10_000;
    if (this.agcHang > 0) {
      const used = Math.min(this.agcHang, blocks);
      this.agcHang -= used;
      blocks -= used;
    }
    if (blocks > 0) {
      const keep = Math.exp((-blocks * 10) / 200);
      this.agcTarget = 1 + (this.agcTarget - 1) * keep;
      if (this.agcTarget < 1.02) {
        this.agcTarget = 1;
        this.agcEnv = 0;
      }
    }
    const steps = Math.min(gapMs * (CAPTURE_RATE_HZ / 1_000), 100_000);
    const slewKeep = Math.exp(-steps / 128);
    this.agcGain = this.agcTarget + (this.agcGain - this.agcTarget) * slewKeep;
    if (this.agcGain < 1.02 && this.agcTarget === 1) this.agcGain = 1;
    // Twice the last chunk is a pause, not jitter. The next chunk seeds the high-pass, including its output memory.
    this.dcReady = false;
  }

  /**
   * One finished block of high-passed audio at `blockAt` on the recording timeline. Returns the gain the slew should
   * move toward. The caller stores it.
   */
  private agcBlock(rms: number, blockAt: number, current: number): number {
    const db = rms <= 1 ? -90 : 20 * Math.log10(rms / 32768);
    const agent = blockAt < this.agentOnUntil;
    const lagSamples = CallRecorder.agcLagBlocks * CallRecorder.agcBlockSamples;
    // Learning stops when the downlink audio ends. The lag after that is only the cap, so a reply is not stored as echo.
    const duringAudio = blockAt < this.agentOnUntil - lagSamples;
    const peak = this.phrasePeakDb;
    if (duringAudio && Number.isFinite(peak)) this.learnCoupling(db, peak);
    else this.loudRun = 0;
    const coupling = this.couplingInUse();
    const predicted = Number.isFinite(peak) ? peak + coupling : Number.NaN;
    const learned = this.couplingCount >= CallRecorder.agcCouplingMin && Number.isFinite(this.couplingDb);
    // During the window, a block at or under the predicted echo plus 6 dB is not raised. For 300 ms afterwards, only
    // a block within 3 dB of a learned echo is still held there.
    const underEcho = Number.isFinite(predicted) && db <= predicted + CallRecorder.agcEchoMargin;
    const echoTail = this.agentOnUntil + Math.round((CallRecorder.agcEchoTailMs * CAPTURE_RATE_HZ) / 1_000);
    const onEcho = !agent && blockAt < echoTail && learned && Number.isFinite(predicted) && Math.abs(db - predicted) <= 3;
    const echoLike = (agent && underEcho) || onEcho;
    const gateDb = this.gateDb();
    const above = db > gateDb + 1 && rms > 0;
    // The floor skips agent-on and anything under -85 dBFS. The window is only the lag, so a reply is recorded again at once.
    if (!agent && db >= -85) this.noteFloor(db);
    this.capForceUnity = echoLike;
    if (echoLike) {
      // Toward unity, on the 10 ms time constant. The speech target is left where it was, so the caller is loud
      // again as soon as the window closes. The ceiling below cannot lift this block while the slew catches up.
      this.capTarget = 1;
      return current;
    }
    this.capTarget = agent && Number.isFinite(peak) ? Math.min(this.tiedMaxGain(), this.echoCapGain(peak, coupling)) : this.tiedMaxGain();
    if (above) return this.trackSpeech(rms);
    return this.decayTarget(current);
  }

  /** 10 dB above the floor, clamped to [-66, -50]. Until a floor sample exists, the gate stays at -50. */
  private gateDb(): number {
    if (!this.agcFloorKnown) return -50;
    const raw = this.agcFloorDb + 10;
    if (raw < -66) return -66;
    if (raw > -50) return -50;
    return raw;
  }

  /** The quiet-block path: hold the gain, then ease the extra gain off. */
  private decayTarget(current: number): number {
    if (this.agcHang > 0) {
      this.agcHang -= 1;
      return current;
    }
    const eased = current + (1 - current) * CallRecorder.agcDecay;
    this.agcEnv = 0;
    return eased < 1.02 ? 1 : eased;
  }

  /** Aims at -20 dBFS and stops at the floor-tied cap. Resets the quiet hang. */
  private trackSpeech(rms: number): number {
    if (this.agcEnv <= 0) this.agcEnv = rms;
    else this.agcEnv += (rms - this.agcEnv) * (rms > this.agcEnv ? CallRecorder.agcAttack : CallRecorder.agcRelease);
    const desired = CallRecorder.agcTargetRms / this.agcEnv;
    const cap = this.tiedMaxGain();
    this.agcHang = CallRecorder.agcHangBlocks;
    return desired > cap ? cap : desired < 1 ? 1 : desired;
  }

  /** min(30 dB, -45 dBFS minus the floor). Until a floor sample exists, the cap stays at 30 dB. */
  private tiedMaxGain(): number {
    if (!this.agcFloorKnown) return CallRecorder.agcMaxGain;
    const db = Math.min(30, -45 - this.agcFloorDb);
    if (db <= 0) return 1;
    return Math.min(CallRecorder.agcMaxGain, 10 ** (db / 20));
  }

  /** One real floor sample. Agent-on and anything under -85 dBFS never call this, so they do not age the window. */
  private noteFloor(db: number): void {
    this.agcFloorRing[this.agcFloorPos] = db;
    this.agcFloorPos = (this.agcFloorPos + 1) % CallRecorder.agcFloorWindow;
    let min = Number.POSITIVE_INFINITY;
    for (let i = 0; i < CallRecorder.agcFloorWindow; i += 1) {
      const level = this.agcFloorRing[i] ?? Number.NaN;
      if (level < min) min = level;
    }
    if (min < Number.POSITIVE_INFINITY) {
      this.agcFloorDb = min;
      this.agcFloorKnown = true;
    }
  }

  /**
   * Remember this block's return (uplink dB minus the phrase peak). Nothing is stored until a floor exists, and a
   * block less than 6 dB above the floor is hiss. A block that clears the gate is the caller, so it is not stored.
   * A block well above the predicted echo is not a new return unless that louder level lasts 15 blocks in a row,
   * and that run skips the gate check. Any block that is not stored resets the run, including one the floor guard rejects.
   */
  private learnCoupling(upDb: number, downDb: number): void {
    if (!this.agcFloorKnown) {
      this.loudRun = 0;
      return;
    }
    if (!(upDb > -85) || upDb < this.agcFloorDb + 6) {
      this.loudRun = 0;
      return;
    }
    const obs = upDb - downDb;
    if (!(obs > -60) || !(obs <= 0)) {
      this.loudRun = 0;
      return;
    }
    const learned = this.couplingCount >= CallRecorder.agcCouplingMin && Number.isFinite(this.couplingDb);
    const speechLike = upDb > this.gateDb() + 1;
    if (learned && upDb > downDb + this.couplingDb + CallRecorder.agcEchoMargin) {
      this.loudRun += 1;
      if (this.loudRun < CallRecorder.agcLoudRun) return;
      this.loudRun = 0;
      for (let i = 0; i < CallRecorder.agcCouplingMin; i += 1) this.couplingRing[i] = obs;
      this.couplingCount = CallRecorder.agcCouplingMin;
      this.couplingPos = CallRecorder.agcCouplingMin;
      this.couplingDb = obs;
      return;
    }
    if (speechLike) {
      this.loudRun = 0;
      return;
    }
    this.loudRun = 0;
    this.couplingRing[this.couplingPos] = obs;
    this.couplingPos = (this.couplingPos + 1) % CallRecorder.agcCouplingWindow;
    if (this.couplingCount < CallRecorder.agcCouplingWindow) this.couplingCount += 1;
    if (this.couplingCount < CallRecorder.agcCouplingMin) return;
    const n = this.couplingCount;
    for (let i = 0; i < n; i += 1) {
      const slot = (this.couplingPos - n + i + CallRecorder.agcCouplingWindow) % CallRecorder.agcCouplingWindow;
      this.couplingScratch[i] = this.couplingRing[slot] ?? obs;
    }
    for (let i = 1; i < n; i += 1) {
      const value = this.couplingScratch[i] ?? obs;
      let j = i - 1;
      while (j >= 0 && (this.couplingScratch[j] ?? obs) > value) {
        this.couplingScratch[j + 1] = this.couplingScratch[j] ?? obs;
        j -= 1;
      }
      this.couplingScratch[j + 1] = value;
    }
    const rank = Math.min(n - 1, Math.ceil(0.75 * n) - 1);
    this.couplingDb = this.couplingScratch[rank] ?? obs;
  }

  /** The learned return, or the conservative default until enough echo blocks have been stored. */
  private couplingInUse(): number {
    return this.couplingCount >= CallRecorder.agcCouplingMin && Number.isFinite(this.couplingDb) ? this.couplingDb : CallRecorder.agcCouplingDefault;
  }

  /**
   * Ceiling for a caller who is above the predicted echo plus 6 dB. Echo-like blocks are steered toward unity instead.
   * A coupling learned from the quiet dips of a syllable is not allowed to open a higher ceiling than the default
   * return, so those dips cannot lift the loud part of the echo. The default itself is unity for a phrase peak above
   * about -29 dBFS. A peak of -45 dBFS still allows 16 dB, and a peak near -59 dBFS reaches the 30 dB cap, before the
   * floor-tied cap.
   */
  private echoCapGain(downDb: number, couplingDb: number): number {
    const used = couplingDb < CallRecorder.agcCouplingDefault ? CallRecorder.agcCouplingDefault : couplingDb;
    let capDb = -41 - downDb - used;
    if (capDb < 0) capDb = 0;
    if (capDb > 30) capDb = 30;
    return 10 ** (capDb / 20);
  }

  /** Drop a coupling that has had no agent audio for 3 s. `lastAudioSample` is the previous phrase until the caller updates it. */
  private forgetStaleCoupling(at: number): void {
    const limit = (CallRecorder.agcCouplingForgetMs * CAPTURE_RATE_HZ) / 1_000;
    if (this.lastAudioSample < 0 || at - this.lastAudioSample <= limit) return;
    this.couplingCount = 0;
    this.couplingDb = Number.NaN;
    this.loudRun = 0;
  }

  private levelDb(sum: number, count: number): number {
    if (count <= 0 || sum <= 0) return -90;
    return 20 * Math.log10(Math.sqrt(sum / count) / 32768);
  }

  /**
   * One downlink block above about -60 dBFS. The phrase peak only rises while this phrase's lag window is still open,
   * so a fade cannot replace the loud part. The window itself runs the lag past the block. This is the only place
   * that extends it.
   */
  private storeDownBlock(block: number, sum: number, count: number): void {
    const db = this.levelDb(sum, count);
    if (!(db > -60)) return;
    const start = block * CallRecorder.agcBlockSamples;
    const end = (block + 1) * CallRecorder.agcBlockSamples;
    if (!Number.isFinite(this.phrasePeakDb) || start >= this.agentOnUntil) {
      // Before lastAudioSample moves, so a gap with no uplink still clears the previous phrase.
      this.forgetStaleCoupling(start);
      this.phrasePeakDb = db;
    } else if (db > this.phrasePeakDb) this.phrasePeakDb = db;
    this.lastAudioSample = end;
    const hold = end + CallRecorder.agcLagBlocks * CallRecorder.agcBlockSamples;
    if (hold > this.agentOnUntil) this.agentOnUntil = hold;
  }

  /** Split placed downlink into 10 ms levels. A block that runs into the next frame stays open until it fills. */
  private noteDownlink(samples: Int16Array, origin: number): void {
    const size = CallRecorder.agcBlockSamples;
    for (let i = 0; i < samples.length; i += 1) {
      const block = Math.floor((origin + i) / size);
      if (this.downBlock !== block) {
        if (this.downCount > 0) this.storeDownBlock(this.downBlock, this.downSum, this.downCount);
        this.downBlock = block;
        this.downSum = 0;
        this.downCount = 0;
      }
      const sample = samples[i] ?? 0;
      this.downSum += sample * sample;
      this.downCount += 1;
      if (this.downCount >= size) {
        this.storeDownBlock(block, this.downSum, this.downCount);
        this.downSum = 0;
        this.downCount = 0;
      }
    }
    if (this.downCount > 0) {
      this.storeDownBlock(this.downBlock, this.downSum, this.downCount);
      this.downSum = 0;
      this.downCount = 0;
    }
  }

  /**
   * Unity gain rounds the high-passed sample, so a hot peak the mic already captured is not softened. While boosting,
   * the gain on this sample is held so the result stays at the knee instead of running up to the rail.
   */
  private shapeUplink(sample: number, gain: number): number {
    let value: number;
    if (!(gain > 1)) value = Math.round(sample * gain);
    else {
      const ax = sample < 0 ? -sample : sample;
      const limited = ax > 0 && gain * ax > CallRecorder.agcKnee ? CallRecorder.agcKnee / ax : gain;
      value = Math.round(sample < 0 ? -ax * limited : ax * limited);
      if (value > CallRecorder.agcKnee) value = CallRecorder.agcKnee;
      if (value < -CallRecorder.agcKnee) value = -CallRecorder.agcKnee;
    }
    // The high-pass can step past the int16 rails on a full-scale jump. The knee guard does not cover unity gain.
    return value > 32767 ? 32767 : value < -32768 ? -32768 : value;
  }

  /** Audio handed to the phone: pcm_s16le at 24 kHz, resampled here. The bytes mixed are a fresh copy. */
  addDownlink(bytes: Uint8Array, now: number): void {
    if (!this.accepting()) return;
    const samples = this.to16k(readSamples(bytes));
    const origin = this.timelineStart("down", now);
    const before = this.cursor.down;
    this.mix(samples, "down", now);
    const after = this.cursor.down;
    if (after <= before || samples.length === 0) return;
    this.noteDownlink(samples, origin);
  }

  /** Where `mix` will place the next samples of this side. The same rule, so the echo hold and the file agree. */
  private timelineStart(side: "up" | "down", now: number): number {
    const nowSample = Math.max(0, Math.floor(((now - this.startedAt) * CAPTURE_RATE_HZ) / 1000));
    const last = this.cursor[side];
    const joined = nowSample - last > JOIN_SAMPLES ? nowSample : last;
    return Math.max(joined, this.nextSegment * CAPTURE_SEGMENT_SAMPLES);
  }

  private accepting(): boolean {
    return !this.finished && (this.state === "waiting" || this.state === "on");
  }

  private to16k(input: Int16Array): Int16Array {
    const count = input.length;
    if (count === 0) return input;
    const filtered = new Int16Array(count);
    let older = this.lp0;
    let recent = this.lp1;
    for (let i = 0; i < count; i += 1) {
      const sample = input[i] ?? 0;
      // A 3-tap moving average. It is not a sharp cutoff: at 24 kHz the first null is at 8 kHz, and below that it only softens the signal before the step to 16 kHz.
      filtered[i] = Math.round((older + recent + sample) / 3);
      older = recent;
      recent = sample;
    }
    this.lp0 = older;
    this.lp1 = recent;
    const out = new Int16Array(Math.ceil((2 * count - this.downPhase) / 3) + 1);
    let written = 0;
    let phase = this.downPhase;
    // `phase` is in half samples, so 24 kHz to 16 kHz is a step of three. Index -1 is the previous chunk's last sample.
    while (phase < 2 * (count - 1)) {
      const index = Math.floor(phase / 2);
      const a = index < 0 ? this.downLast : (filtered[index] ?? 0);
      const b = filtered[index + 1] ?? a;
      out[written] = phase - 2 * index === 0 ? a : (a + b) >> 1;
      written += 1;
      phase += 3;
    }
    this.downPhase = phase - 2 * count;
    this.downLast = filtered[count - 1] ?? 0;
    return out.subarray(0, written);
  }

  private mix(samples: Int16Array, side: "up" | "down", now: number): void {
    if (samples.length === 0) return;
    const nowSample = Math.max(0, Math.floor(((now - this.startedAt) * CAPTURE_RATE_HZ) / 1000));
    const position = this.timelineStart(side, now);
    if (position + samples.length > MAX_SAMPLES) return;
    let offset = 0;
    while (offset < samples.length) {
      const at = position + offset;
      const index = Math.floor(at / CAPTURE_SEGMENT_SAMPLES);
      let segment = this.open.get(index);
      if (!segment) {
        segment = new Int16Array(CAPTURE_SEGMENT_SAMPLES);
        this.open.set(index, segment);
      }
      const start = at - index * CAPTURE_SEGMENT_SAMPLES;
      const take = Math.min(samples.length - offset, CAPTURE_SEGMENT_SAMPLES - start);
      for (let i = 0; i < take; i += 1) {
        const sum = (segment[start + i] ?? 0) + (samples[offset + i] ?? 0);
        segment[start + i] = sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum;
      }
      offset += take;
    }
    this.cursor[side] = position + samples.length;
    this.end = Math.max(this.end, this.cursor[side]);
    this.heard = true;
    this.writeBefore(Math.floor((nowSample - FLUSH_MARGIN_SAMPLES) / CAPTURE_SEGMENT_SAMPLES), CAPTURE_SEGMENT_SAMPLES);
  }

  /** Queues every segment below `index` for writing, in order. Silence between them is written too. */
  private writeBefore(index: number, lastLength: number): void {
    while (this.nextSegment < index) {
      if (this.state === "failed") return;
      const number = this.nextSegment;
      this.nextSegment += 1;
      const samples = this.open.get(number);
      this.open.delete(number);
      const length = number === index - 1 ? lastLength : CAPTURE_SEGMENT_SAMPLES;
      // Mix stays linear so the two sides add. The stored segment is μ-law, one byte per sample.
      let body: Uint8Array;
      let silent: boolean;
      if (samples === undefined || pcmSilence(samples, length)) {
        body = SILENT_SEGMENT.subarray(0, length);
        silent = true;
      } else {
        body = encodeSegment(samples, length);
        silent = false;
      }
      // Silence is still written, so a pause stays in the file, but it does not count toward the backlog.
      // Otherwise a long pause (about 16 KB/s of μ-law) would abandon a recording the store could have kept.
      this.dataCrc = crc32(body, this.dataCrc);
      if (!silent) {
        this.waitingBytes += body.byteLength;
        if (this.waitingBytes > MAX_WAITING_BYTES) this.fail();
      }
      this.chain = this.chain.then(async () => {
        if (this.state !== "on") return;
        try {
          await this.bucket.put(segmentKey(this.kitId, this.callId, number), body);
          if (!silent) this.waitingBytes -= body.byteLength;
        } catch {
          this.fail();
        }
      });
    }
  }

  private fail(): void {
    if (this.state === "off") return;
    this.state = "failed";
    this.open.clear();
  }

  /**
   * Ends the recording and waits for every segment write. `off`: the switch was off, nothing was written. `empty`:
   * the switch was on but no audio passed. `failed`: a write failed. Otherwise the number of samples written.
   */
  async finish(now: number): Promise<"off" | "empty" | "failed" | { samples: number; dataCrc: number }> {
    this.finished = true;
    await this.chain;
    if (this.state === "off" || this.state === "waiting") return "off";
    if (this.state === "failed") return "failed";
    if (!this.heard) return "empty";
    const nowSample = Math.max(0, Math.floor(((now - this.startedAt) * CAPTURE_RATE_HZ) / 1000));
    // One silent sample when the count is odd, so the μ-law data chunk is even and needs no RIFF pad byte.
    const raw = Math.min(MAX_SAMPLES, Math.max(this.end, nowSample, this.nextSegment * CAPTURE_SEGMENT_SAMPLES));
    const total = raw + (raw & 1);
    const segments = Math.ceil(total / CAPTURE_SEGMENT_SAMPLES);
    this.writeBefore(segments, total - (segments - 1) * CAPTURE_SEGMENT_SAMPLES);
    await this.chain;
    return this.state === "on" ? { samples: total, dataCrc: this.dataCrc } : "failed";
  }
}

function gf2Times(matrix: Uint32Array, vector: number): number {
  let sum = 0;
  for (let i = 0; vector !== 0; i += 1, vector >>>= 1) if (vector & 1) sum ^= matrix[i] ?? 0;
  return sum >>> 0;
}

function gf2Square(square: Uint32Array, matrix: Uint32Array): void {
  for (let n = 0; n < 32; n += 1) square[n] = gf2Times(matrix, matrix[n] ?? 0);
}

/** The CRC-32 of A followed by B, from A's CRC, B's CRC and B's length (zlib's crc32_combine). */
export function crc32Combine(crcA: number, crcB: number, lengthB: number): number {
  if (lengthB <= 0) return crcA >>> 0;
  const even = new Uint32Array(32);
  const odd = new Uint32Array(32);
  odd[0] = 0xedb88320;
  for (let n = 1; n < 32; n += 1) odd[n] = 2 ** (n - 1);
  gf2Square(even, odd);
  gf2Square(odd, even);
  let crc = crcA >>> 0;
  let length = lengthB;
  for (;;) {
    gf2Square(even, odd);
    if (length & 1) crc = gf2Times(even, crc);
    length = Math.floor(length / 2);
    if (length === 0) break;
    gf2Square(odd, even);
    if (length & 1) crc = gf2Times(odd, crc);
    length = Math.floor(length / 2);
    if (length === 0) break;
  }
  return (crc ^ crcB) >>> 0;
}

function readSamples(bytes: Uint8Array): Int16Array {
  const count = bytes.byteLength >> 1;
  const out = new Int16Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true);
  return out;
}

/**
 * Starts a recorder for a call that has just begun, or returns null on a Worker with no capture bucket. The phone's
 * switch is read now, once. Audio is held in memory until that read answers, and dropped if the answer is off, so
 * the call itself never waits on this.
 */
export function startCapture(env: Env, kitId: string, now: number): CallRecorder | null {
  const bucket = captureBucket(env);
  if (!bucket || !KIT_ID.test(kitId)) return null;
  const callId = newCallId();
  return new CallRecorder(bucket, kitId, callId, now, openRow(env, kitId, callId, now));
}

async function openRow(env: Env, kitId: string, callId: string, now: number): Promise<boolean> {
  try {
    const kit = await env.CONFIG_DB.prepare("SELECT capture_opt_in FROM kit WHERE kit_id = ?").bind(kitId).first<{ capture_opt_in: number }>();
    if (kit?.capture_opt_in !== 1) return false;
  } catch {
    // A database without the switch (migration 0009) has it off for every phone.
    return false;
  }
  try {
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, kitId, now, now + CAPTURE_RETENTION_MS)
      .run();
    return true;
  } catch {
    // The INSERT did not land, so there is no row (not a `not_saved` row). The switch was on but the call cannot
    // be recorded: no table from migration 0011, or the write failed.
    await note(env, "capture_not_saved", kitId);
    return false;
  }
}

/**
 * Ends a call's recording: one WAV and a `saved` row, or nothing stored and a `not_saved` row. Never throws.
 * Resolves true only when the audio was saved and its row is `saved`.
 */
export async function finishCapture(env: Env, recorder: CallRecorder, now: number): Promise<boolean> {
  const bucket = captureBucket(env);
  const { kitId, callId, startedAt } = recorder;
  try {
    const result = await recorder.finish(now);
    if (result === "off") return false;
    if (!bucket) return false;
    if (result === "empty") {
      // The call ended before any audio passed. There is nothing to keep, so there is no row either.
      await purge(bucket, kitId, callId);
      await env.CONFIG_DB.prepare("DELETE FROM call_capture WHERE call_id = ? AND status = 'recording'").bind(callId).run();
      return false;
    }
    let audioBytes: number | null = null;
    if (result !== "failed") {
      try {
        audioBytes = await assemble(bucket, kitId, callId, { bytes: result.samples, crc: result.dataCrc });
      } catch {
        audioBytes = null;
      }
      // A file beside the audio must not throw away a WAV that was just saved. A failed one is skipped, and any
      // partial object of that file is removed.
      if (audioBytes !== null) {
        for (const [name, body] of recorder.kept()) {
          const key = `${callPrefix(kitId, callId)}${name}`;
          try {
            await bucket.put(key, body, { httpMetadata: { contentType: "application/json" } });
          } catch {
            await bucket.delete(key).catch(() => undefined);
            if (name === TRANSCRIPT_OBJECT_NAME) await note(env, "capture_transcript_not_saved", kitId);
          }
        }
      }
    }
    return await closeRow(env, bucket, { kitId, callId, endedAt: now, audioBytes, unsavedDurationMs: Math.max(0, now - startedAt) });
  } catch {
    // The call has ended either way. A row left as `recording` is closed by the daily sweep.
    return false;
  }
}

async function closeRow(
  env: Env,
  bucket: R2Bucket,
  call: { kitId: string; callId: string; endedAt: number; audioBytes: number | null; unsavedDurationMs: number | null },
): Promise<boolean> {
  const saved = call.audioBytes !== null;
  // Nothing partial is kept: a call that was not saved has no object at all.
  if (!saved) await purge(bucket, call.kitId, call.callId);
  const durationMs = saved ? Math.round((((call.audioBytes ?? CAPTURE_WAV_HEADER_BYTES) - CAPTURE_WAV_HEADER_BYTES) / CAPTURE_RATE_HZ) * 1000) : call.unsavedDurationMs;
  const updated = await env.CONFIG_DB.prepare(
    "UPDATE call_capture SET status = ?, ended_at = ?, duration_ms = ?, audio_bytes = ?, expires_at = ? WHERE call_id = ? AND status = 'recording'",
  )
    .bind(saved ? "saved" : "not_saved", call.endedAt, durationMs, call.audioBytes, call.endedAt + CAPTURE_RETENTION_MS, call.callId)
    .run();
  if ((updated.meta.changes ?? 0) === 0) {
    // The owner deleted this call while it was still up. Its audio goes too.
    await purge(bucket, call.kitId, call.callId);
    return false;
  }
  await note(env, saved ? "capture_saved" : "capture_not_saved", call.kitId);
  return saved;
}

async function listKeys(bucket: R2Bucket, prefix: string): Promise<{ key: string; size: number }[]> {
  const found: { key: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const object of page.objects) found.push({ key: object.key, size: object.size });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return found;
}

/** Removes every object of one call: the WAV, the transcript, and any segments. */
async function purge(bucket: R2Bucket, kitId: string, callId: string): Promise<void> {
  await deleteKeys(bucket, (await listKeys(bucket, callPrefix(kitId, callId))).map((object) => object.key));
}

async function deleteKeys(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_KEY_BATCH) await bucket.delete(keys.slice(i, i + DELETE_KEY_BATCH));
}

function encodeSegment(samples: Int16Array, length: number): Uint8Array {
  const body = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) body[i] = linearToMulaw(samples[i] ?? 0);
  return body;
}

function pcmSilence(samples: Int16Array, length: number): boolean {
  for (let i = 0; i < length; i += 1) if (samples[i] !== 0) return false;
  return true;
}

/**
 * Header for `dataBytes` of mono μ-law at `CAPTURE_RATE_HZ`. WAVE_FORMAT_MULAW is 7. The `fmt ` chunk is a
 * WAVEFORMATEX with cbSize 0, and a `fact` chunk carries the sample count, which the non-PCM WAVE form requires.
 * Every size field is final here: the byte count is known before the object is opened, so nothing is patched later.
 */
export function captureWavHeader(dataBytes: number): Uint8Array {
  const header = new Uint8Array(CAPTURE_WAV_HEADER_BYTES);
  const view = new DataView(header.buffer);
  const text = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) header[offset + i] = value.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, CAPTURE_WAV_HEADER_BYTES - 8 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 18, true);
  view.setUint16(20, 7, true); // WAVE_FORMAT_MULAW
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, CAPTURE_RATE_HZ, true);
  view.setUint32(28, CAPTURE_RATE_HZ, true); // one byte per sample
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  view.setUint16(36, 0, true); // cbSize
  text(38, "fact");
  view.setUint32(42, 4, true);
  view.setUint32(46, dataBytes, true);
  text(50, "data");
  view.setUint32(54, dataBytes, true);
  return header;
}

/**
 * Joins a call's segments into `audio.wav` and removes the segments. It works from what is in the bucket, so it
 * also closes a call whose Durable Object went away mid-call. Returns the WAV's size; throws if there is no audio
 * or a read or write fails.
 */
async function assemble(bucket: R2Bucket, kitId: string, callId: string, data?: { bytes: number; crc: number }): Promise<number> {
  const segments = (await listKeys(bucket, segmentPrefix(kitId, callId))).sort((a, b) => (a.key < b.key ? -1 : 1));
  const dataBytes = segments.reduce((sum, segment) => sum + segment.size, 0);
  if (dataBytes === 0) throw new Error("no_audio");
  const total = CAPTURE_WAV_HEADER_BYTES + dataBytes;
  const { readable, writable } = new FixedLengthStream(total);
  const writer = writable.getWriter();
  let failure: unknown = null;
  // If the store refuses the object, the stream is aborted so the copy below stops instead of waiting on it.
  // The whole file's CRC-32, so a zip can be built from stored bodies without reading them. It is known only when
  // the recorder that wrote these segments is still here, and only if the bucket holds exactly what it wrote.
  const header = captureWavHeader(dataBytes);
  const crc = data && data.bytes === dataBytes ? crc32Combine(crc32(header), data.crc, dataBytes) : null;
  const stored = bucket
    .put(captureAudioKey(kitId, callId), readable, {
      httpMetadata: { contentType: "audio/wav" },
      ...(crc === null ? {} : { customMetadata: { crc32: crc.toString(16).padStart(8, "0") } }),
    })
    .then(
    () => undefined,
    (error: unknown) => {
      failure = error ?? new Error("put_failed");
      void writer.abort(failure).catch(() => undefined);
    },
  );
  try {
    await writer.write(header);
    for (const segment of segments) {
      const object = await bucket.get(segment.key);
      if (!object) throw new Error("segment_missing");
      await writer.write(new Uint8Array(await object.arrayBuffer()));
    }
    await writer.close();
  } catch (error) {
    failure ??= error ?? new Error("copy_failed");
    await writer.abort(failure).catch(() => undefined);
  }
  await stored;
  if (failure) throw failure;
  await deleteKeys(bucket, segments.map((segment) => segment.key));
  return total;
}

/**
 * One saved recording that has not expired, or null. Step 6, requires operatorOk: the caller has already checked
 * the operator session. A Worker has one owner, so there is no per-kit ownership to check.
 */
export async function readCapture(env: Env, callId: string, now: number): Promise<CaptureRow | null> {
  if (!isCallId(callId)) return null;
  try {
    return await env.CONFIG_DB.prepare("SELECT * FROM call_capture WHERE call_id = ? AND status = 'saved' AND expires_at > ?")
      .bind(callId, now)
      .first<CaptureRow>();
  } catch {
    // A database without migration 0011 has no recordings.
    return null;
  }
}

/**
 * Deletes one recording: its objects first, then its row, so a failure part way leaves a row that can be deleted
 * again. A call still in progress stops being kept: its audio is removed when it ends. With a row present and no
 * bucket, the row is kept and the answer is `unavailable` (the route turns that into 503 `capture_unavailable`).
 */
export async function deleteCapture(env: Env, callId: string): Promise<"deleted" | "not_found" | "unavailable"> {
  if (!isCallId(callId)) return "not_found";
  const row = await env.CONFIG_DB.prepare("SELECT call_id, kit_id FROM call_capture WHERE call_id = ?").bind(callId).first<{ call_id: string; kit_id: string }>();
  if (!row) return "not_found";
  const bucket = captureBucket(env);
  if (!bucket) return "unavailable";
  await purge(bucket, row.kit_id, row.call_id);
  await env.CONFIG_DB.prepare("DELETE FROM call_capture WHERE call_id = ?").bind(callId).run();
  await note(env, "capture_deleted", row.kit_id);
  return "deleted";
}

/**
 * Deletes every recording of one phone. Returns how many calls were deleted. With rows present and no bucket,
 * nothing is deleted and the answer is `unavailable`.
 */
export async function deleteKitCaptures(env: Env, kitId: string): Promise<number | "unavailable"> {
  const rows = await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture WHERE kit_id = ?").bind(kitId).all<{ call_id: string }>();
  const bucket = captureBucket(env);
  if (rows.results.length > 0 && !bucket) return "unavailable";
  if (bucket) {
    // By prefix, so an object whose row is already gone is removed as well.
    await deleteKeys(bucket, (await listKeys(bucket, `calls/${kitId}/`)).map((object) => object.key));
  }
  await env.CONFIG_DB.prepare("DELETE FROM call_capture WHERE kit_id = ?").bind(kitId).run();
  if (rows.results.length > 0) await note(env, "capture_deleted", kitId);
  return rows.results.length;
}

/**
 * The daily sweep. Expired recordings go first: their known keys (`audio.wav`, `transcript.json`), then the rows,
 * before `calls/` is listed, so a long list cannot starve expiry. A call left `recording` for an hour is closed
 * next. A whole `audio.wav` already stored, μ-law or an older 16-bit PCM file, is kept after one ranged read of its
 * header and the row is marked saved; only its `seg/` keys are deleted, so `transcript.json` stays. A full-length
 * header that is not a valid WAVE leaves the row `recording` for three days after it is stale, then the row is
 * `not_saved` and its objects are removed. A get that returns null, throws, or returns fewer bytes than asked is
 * marked `not_saved` after that same wait, and the WAV, transcript and `seg/` stay. Anything else is marked
 * `not_saved` and removed. The cron does not assemble a lost call. `calls/` is listed after that, for as many pages
 * as the subrequest budget has left. Hour-old folders with no row are last. Every R2 and D1 call checks the budget
 * first and stops when it is spent. A failure is logged as `capture_sweep_failed` and does not stop the rest.
 */
export async function sweepCaptures(
  env: Env,
  now: number,
  budget: SweepBudget = emptySweepBudget(),
): Promise<{ expired: number; closed: number }> {
  const bucket = captureBucket(env);
  if (!bucket) return { expired: 0, closed: 0 };
  let expired = 0;
  let closed = 0;
  let failed = false;
  const expiredIds = new Set<string>();
  try {
    const removed = await expireDueCalls(env, bucket, now, budget, expiredIds);
    expired += removed.expired;
    if (removed.failed) failed = true;
  } catch (error) {
    // No table: this Worker is not recording, so there is nothing to sweep.
    if (isMissingCallCaptureTable(error)) return { expired: 0, closed: 0 };
    failed = true;
  }
  try {
    const abandoned = await closeStaleCalls(env, bucket, now, budget);
    closed += abandoned.closed;
    if (abandoned.failed) failed = true;
  } catch (error) {
    if (!isMissingCallCaptureTable(error)) failed = true;
  }
  let listed: { key: string; uploaded: number }[] = [];
  let listComplete = false;
  try {
    const page = await listObjects(bucket, "calls/", now, budget);
    listed = page.objects;
    listComplete = page.complete;
    if (!listComplete) failed = true;
  } catch {
    // A failed list must not look like an empty bucket. Expiry already dropped the known keys. Orphan cleanup waits
    // for a list that actually finished.
    failed = true;
  }
  if (listComplete) {
    try {
      if (await deleteOrphanCallFolders(env, bucket, now, listed, expiredIds, budget)) failed = true;
    } catch {
      failed = true;
    }
  }
  if (expired > 0) await note(env, "capture_deleted");
  if (failed) await note(env, "capture_sweep_failed");
  return { expired, closed };
}

async function expireDueCalls(
  env: Env,
  bucket: R2Bucket,
  now: number,
  budget: SweepBudget,
  expiredIds: Set<string>,
): Promise<{ expired: number; failed: boolean }> {
  if (!takeSubrequest(budget)) return { expired: 0, failed: true };
  const due = await env.CONFIG_DB.prepare(
    "SELECT call_id, kit_id FROM call_capture WHERE status <> 'recording' AND expires_at <= ? ORDER BY expires_at, call_id LIMIT ?",
  )
    .bind(now, SWEEP_BATCH)
    .all<{ call_id: string; kit_id: string }>();
  if (due.results.length === 0) return { expired: 0, failed: false };
  // Known keys only. A segment or other sidecar left beside them has no row after this and is an orphan once it is
  // an hour old; the list that finds it runs after this, when the budget still has room.
  const keys = keysForCalls(due.results, []);
  if (!(await deleteKeysCounted(bucket, keys, budget))) return { expired: 0, failed: true };
  let expired = 0;
  for (let i = 0; i < due.results.length; i += DELETE_ID_BATCH) {
    const ids = due.results.slice(i, i + DELETE_ID_BATCH).map((row) => row.call_id);
    if (!takeSubrequest(budget)) return { expired, failed: true };
    await env.CONFIG_DB.prepare(`DELETE FROM call_capture WHERE call_id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .run();
    for (const id of ids) expiredIds.add(id);
    expired += ids.length;
  }
  return { expired, failed: false };
}

async function closeStaleCalls(
  env: Env,
  bucket: R2Bucket,
  now: number,
  budget: SweepBudget,
): Promise<{ closed: number; failed: boolean }> {
  if (!takeSubrequest(budget)) return { closed: 0, failed: true };
  const stale = await env.CONFIG_DB.prepare(
    "SELECT call_id, kit_id, started_at FROM call_capture WHERE status = 'recording' AND started_at <= ? ORDER BY started_at, call_id LIMIT ?",
  )
    .bind(now - CAPTURE_STALE_MS, STALE_BATCH)
    .all<{ call_id: string; kit_id: string; started_at: number }>();
  return abandonStaleCalls(env, bucket, stale.results, now, budget);
}

async function deleteKeysCounted(bucket: R2Bucket, keys: string[], budget: SweepBudget): Promise<boolean> {
  for (let i = 0; i < keys.length; i += DELETE_KEY_BATCH) {
    if (!takeSubrequest(budget)) return false;
    await bucket.delete(keys.slice(i, i + DELETE_KEY_BATCH));
  }
  return true;
}

/**
 * Whether to spend a header read on a listed `audio.wav`. An R2 put is all-or-nothing, so the object is a finished
 * file, not a torn write. The size only decides that the read is worth making: a μ-law file is any size from the
 * 58-byte header up, and an older PCM file is a 44-byte header plus a whole number of 16-bit samples. The header
 * read is what decides the format and the duration. A size that fails this check is not kept.
 */
function isWholeWav(size: number): boolean {
  const pcm = size >= PCM_WAV_HEADER_BYTES && (size - PCM_WAV_HEADER_BYTES) % 2 === 0;
  const mulaw = size >= CAPTURE_WAV_HEADER_BYTES;
  return pcm || mulaw;
}

/**
 * Closes long-stale calls without assembling them. One list per call, and only while the budget has a page for it.
 * A listed `audio.wav` that is a whole μ-law or PCM file is kept after one ranged read of its header; only its
 * `seg/` keys are deleted, so `transcript.json` stays. The 30 days run from when that WAV was uploaded. If the
 * header cannot be read, the row stays `recording` until it has been stale for `CAPTURE_HEADER_RETRY_MS`. A
 * full-length header that is not a valid WAVE is then `not_saved` and its objects are removed. A get that returns
 * null, throws, or returns fewer bytes than asked marks the row `not_saved` and leaves the WAV, transcript and
 * `seg/`. Anything else is removed and the row is marked `not_saved`.
 * A list that throws still closes the row, so it does not keep a `STALE_BATCH` slot. A list or a header read the
 * budget cannot finish does not close the row.
 */
async function abandonStaleCalls(
  env: Env,
  bucket: R2Bucket,
  rows: { call_id: string; kit_id: string; started_at: number }[],
  now: number,
  budget: SweepBudget,
): Promise<{ closed: number; failed: boolean }> {
  const ready: { call_id: string; savedBytes: number | null; samples: number | null; endedAt: number; deleteKeys: string[] }[] = [];
  let failed = false;
  for (const row of rows) {
    try {
      const listed = await listObjects(bucket, callPrefix(row.kit_id, row.call_id), now, budget);
      if (!listed.complete) {
        failed = true;
        break;
      }
      const audioKey = captureAudioKey(row.kit_id, row.call_id);
      const wav = listed.objects.find((object) => object.key === audioKey);
      if (wav && isWholeWav(wav.size)) {
        if (!takeSubrequest(budget)) {
          failed = true;
          break;
        }
        const read = await samplesOfStoredWav(bucket, audioKey, wav.size);
        if ("failure" in read) {
          failed = true;
          // Still inside the retry: leave the row `recording` and keep its objects for the next sweep.
          if (now - row.started_at < CAPTURE_STALE_MS + CAPTURE_HEADER_RETRY_MS) continue;
          // A full-length header that is not a WAVE is removed. A missed or short read is not: the files stay.
          const deleteKeys = read.failure === "invalid" ? listed.objects.map((object) => object.key) : [];
          ready.push({ call_id: row.call_id, savedBytes: null, samples: null, endedAt: now, deleteKeys });
          continue;
        }
        const segments = segmentPrefix(row.kit_id, row.call_id);
        ready.push({
          call_id: row.call_id,
          savedBytes: wav.size,
          samples: read.samples,
          endedAt: wav.uploaded,
          deleteKeys: listed.objects.filter((object) => object.key.startsWith(segments)).map((object) => object.key),
        });
      } else {
        ready.push({ call_id: row.call_id, savedBytes: null, samples: null, endedAt: now, deleteKeys: listed.objects.map((object) => object.key) });
      }
    } catch {
      failed = true;
      ready.push({ call_id: row.call_id, savedBytes: null, samples: null, endedAt: now, deleteKeys: [] });
    }
  }
  if (ready.length === 0) return { closed: 0, failed };
  try {
    if (!(await deleteKeysCounted(bucket, ready.flatMap((row) => row.deleteKeys), budget))) return { closed: 0, failed: true };
    for (const row of ready) {
      if (row.savedBytes === null || row.samples === null) continue;
      if (!takeSubrequest(budget)) return { closed: 0, failed: true };
      const durationMs = Math.round((row.samples / CAPTURE_RATE_HZ) * 1000);
      await env.CONFIG_DB.prepare(
        "UPDATE call_capture SET status = 'saved', ended_at = ?, duration_ms = ?, audio_bytes = ?, expires_at = ? WHERE status = 'recording' AND call_id = ?",
      )
        .bind(row.endedAt, durationMs, row.savedBytes, row.endedAt + CAPTURE_RETENTION_MS, row.call_id)
        .run();
    }
    const unsaved = ready.filter((row) => row.savedBytes === null);
    for (let i = 0; i < unsaved.length; i += DELETE_ID_BATCH) {
      const ids = unsaved.slice(i, i + DELETE_ID_BATCH).map((row) => row.call_id);
      if (!takeSubrequest(budget)) return { closed: 0, failed: true };
      await env.CONFIG_DB.prepare(
        `UPDATE call_capture SET status = 'not_saved', ended_at = ?, duration_ms = NULL, audio_bytes = NULL, expires_at = ? WHERE status = 'recording' AND call_id IN (${ids.map(() => "?").join(", ")})`,
      )
        .bind(now, now + CAPTURE_RETENTION_MS, ...ids)
        .run();
    }
  } catch {
    return { closed: 0, failed: true };
  }
  return { closed: ready.length, failed };
}

/**
 * Sample count of a WAV already in the bucket. `transient` is a get that returned null, threw (including
 * `arrayBuffer`), or returned fewer bytes than asked. Inside `CAPTURE_HEADER_RETRY_MS` the row stays `recording`;
 * after that it is `not_saved` and its objects are kept. `invalid` is a full-length read that is not a valid WAVE:
 * after the same wait the objects are deleted. Guessing the duration from the size would treat a μ-law file as PCM.
 */
async function samplesOfStoredWav(bucket: R2Bucket, key: string, size: number): Promise<{ samples: number } | { failure: "transient" | "invalid" }> {
  try {
    const asked = Math.min(size, 64);
    const object = await bucket.get(key, { range: { offset: 0, length: asked } });
    if (!object) return { failure: "transient" };
    const prefix = new Uint8Array(await object.arrayBuffer());
    if (prefix.byteLength < asked) return { failure: "transient" };
    const samples = wavSampleCount(prefix, size);
    if (samples === null) return { failure: "invalid" };
    return { samples };
  } catch {
    return { failure: "transient" };
  }
}

/** Sample count from a WAV prefix: the `data` chunk size divided by `fmt ` blockAlign. Null when it is not a WAVE. */
function wavSampleCount(prefix: Uint8Array, objectSize: number): number | null {
  if (prefix.byteLength < PCM_WAV_HEADER_BYTES || !readAscii(prefix, 0, "RIFF") || !readAscii(prefix, 8, "WAVE")) return null;
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  let offset = 12;
  let blockAlign = 0;
  let dataBytes: number | null = null;
  while (offset + 8 <= prefix.byteLength) {
    const size = view.getUint32(offset + 4, true);
    if (readAscii(prefix, offset, "fmt ")) {
      if (size < 16 || offset + 8 + 16 > prefix.byteLength) return null;
      blockAlign = view.getUint16(offset + 8 + 12, true);
    } else if (readAscii(prefix, offset, "data")) {
      const dataStart = offset + 8;
      const available = objectSize > dataStart ? objectSize - dataStart : 0;
      dataBytes = Math.min(size, available);
      break;
    }
    offset += 8 + size + (size & 1);
  }
  if (dataBytes === null || blockAlign < 1) return null;
  return Math.floor(dataBytes / blockAlign);
}

function readAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.byteLength) return false;
  for (let i = 0; i < text.length; i += 1) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
}

async function listObjects(
  bucket: R2Bucket,
  prefix: string,
  now: number,
  budget: SweepBudget,
): Promise<{ objects: { key: string; size: number; uploaded: number }[]; complete: boolean }> {
  const found: { key: string; size: number; uploaded: number }[] = [];
  let cursor: string | undefined;
  let complete = true;
  do {
    if (!takeSubrequest(budget)) {
      complete = false;
      break;
    }
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const object of page.objects) {
      // No timestamp: treat it as just written, so a folder is not deleted until a later sweep can see its age.
      const uploaded = object.uploaded instanceof Date ? object.uploaded.getTime() : now;
      found.push({ key: object.key, size: object.size, uploaded });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { objects: found, complete };
}

/**
 * `audio.wav`, `transcript.json`, and whatever else the shared `calls/` list showed for these calls, so one
 * `delete` can drop many recordings. A missing sidecar is included too: deleting a key that is not there removes
 * nothing. The list itself is the sweep's; a failure there is recorded by the caller rather than hidden here.
 */
function keysForCalls(rows: { call_id: string; kit_id: string }[], objects: { key: string }[]): string[] {
  const wanted = new Set(rows.map((row) => row.call_id));
  const keys = new Set<string>();
  for (const row of rows) {
    keys.add(captureAudioKey(row.kit_id, row.call_id));
    keys.add(`${callPrefix(row.kit_id, row.call_id)}${TRANSCRIPT_OBJECT_NAME}`);
  }
  for (const object of objects) {
    const match = /^calls\/[a-z][a-z0-9_]{1,63}\/(call_[0-9a-f]{32})\//.exec(object.key);
    if (match?.[1] && wanted.has(match[1])) keys.add(object.key);
  }
  return [...keys];
}

/**
 * Deletes `calls/<kitId>/<callId>/` folders that have no row and whose newest object is at least an hour old.
 * One `SELECT call_id` covers every folder the list showed; the ids are compared in memory. It is skipped when
 * fewer than 2 subrequests remain, so a sweep that already spent its budget does not load every call id. Calls this
 * sweep already expired are treated as known so a key deleted before the list is not charged again. Only as many
 * folders as the remaining deletes are attempted. Returns true when a folder delete failed; the others still run.
 */
async function deleteOrphanCallFolders(
  env: Env,
  bucket: R2Bucket,
  now: number,
  objects: { key: string; uploaded: number }[],
  expiredIds: Set<string>,
  budget: SweepBudget,
): Promise<boolean> {
  const folders = new Map<string, { callId: string; keys: string[]; newest: number }>();
  for (const object of objects) {
    const match = /^calls\/[a-z][a-z0-9_]{1,63}\/(call_[0-9a-f]{32})\//.exec(object.key);
    if (!match?.[1]) continue;
    const callId = match[1];
    const folder = folders.get(callId) ?? { callId, keys: [], newest: 0 };
    folder.keys.push(object.key);
    folder.newest = Math.max(folder.newest, object.uploaded);
    folders.set(callId, folder);
  }
  const candidates = [...folders.values()].filter((folder) => folder.newest <= now - CAPTURE_STALE_MS);
  if (candidates.length === 0) return false;
  // One for the select, one for a delete. With less than that the select would spend the last subrequest and
  // still return every call id.
  if (sweepSubrequestsLeft(budget) < 2 || !takeSubrequest(budget)) return false;
  const found = await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture").all<{ call_id: string }>();
  const known = new Set<string>(found.results.map((row) => row.call_id));
  for (const id of expiredIds) known.add(id);
  let failed = false;
  let attempted = 0;
  const deleteRoom = sweepSubrequestsLeft(budget);
  for (const folder of candidates) {
    if (known.has(folder.callId)) continue;
    if (attempted >= deleteRoom) break;
    const batches: string[][] = [];
    for (let i = 0; i < folder.keys.length; i += DELETE_KEY_BATCH) batches.push(folder.keys.slice(i, i + DELETE_KEY_BATCH));
    if (batches.length === 0 || batches.length > sweepSubrequestsLeft(budget)) continue;
    attempted += 1;
    try {
      for (const batch of batches) {
        if (!takeSubrequest(budget)) break;
        await bucket.delete(batch);
      }
    } catch {
      failed = true;
    }
  }
  return failed;
}

