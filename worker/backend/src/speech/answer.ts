/**
 * Hearing the answer to an Ask a question step, from the caller's audio the Worker already receives (16 kHz, 16-bit
 * little-endian mono, after the phone's echo canceller, gate and gain). Keypad keys are found with a Goertzel filter
 * on the eight DTMF frequencies; a spoken answer is kept in memory until the caller stops talking, then transcribed
 * with Workers AI. Nothing here is stored or logged: the audio is dropped once the answer is known.
 *
 * Not yet checked on a real phone: whether the phone's echo canceller, talk-over gate and background noise filter
 * pass key tones cleanly, and where a real handset's voice and room levels sit against `VOICE_RMS`.
 */

export const ANSWER_SAMPLE_RATE = 16_000;

/** DTMF analysis block: 410 samples (25.6 ms at 16 kHz), the 8 kHz standard's 205 doubled. About 39 Hz per bin. */
const DTMF_BLOCK = 410;
const ROWS = [697, 770, 852, 941] as const;
const COLS = [1209, 1336, 1477, 1633] as const;
const KEYS = ["123A", "456B", "789C", "*0#D"] as const;
/** A key is heard when two blocks in a row (about 51 ms) agree; real presses last 70 ms or more. */
const DTMF_HOLD_BLOCKS = 2;
/** Blocks with no key that end a press (about 51 ms), so one dropout mid-press does not count the key twice. */
const DTMF_RELEASE_BLOCKS = 2;
/** Quieter than this (RMS of 16-bit samples) is not a key, whatever its shape. */
const DTMF_MIN_RMS = 120;

function goertzelPower(samples: Float64Array, frequency: number): number {
  const coeff = 2 * Math.cos((2 * Math.PI * frequency) / ANSWER_SAMPLE_RATE);
  let s1 = 0;
  let s2 = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const s0 = samples[index]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/** The key one block holds, or null. Pure; exported for tests. */
export function dtmfKeyOf(block: Float64Array, minRms = DTMF_MIN_RMS): string | null {
  let energy = 0;
  for (const value of block) energy += value * value;
  if (energy === 0 || Math.sqrt(energy / block.length) < minRms) return null;
  // A pure tone's Goertzel power is about (A·N/2)², and its energy A²·N/2, so this share is about 1 for all of it.
  const share = (frequency: number) => (2 * goertzelPower(block, frequency)) / (block.length * energy);
  const rows = ROWS.map(share);
  const cols = COLS.map(share);
  const best = (values: number[]) => {
    const order = values.map((value, index) => ({ value, index })).sort((a, b) => b.value - a.value);
    return { top: order[0]!, next: order[1]! };
  };
  const row = best(rows);
  const col = best(cols);
  // Most of the sound is the two tones, each clearly ahead of its neighbours, and neither drowns the other (±8 dB).
  if (row.top.value + col.top.value < 0.6) return null;
  if (row.top.value < 4 * row.next.value || col.top.value < 4 * col.next.value) return null;
  const twist = row.top.value / col.top.value;
  if (twist < 0.16 || twist > 6.3) return null;
  return KEYS[row.top.index]![col.top.index]!;
}

/** Turns audio frames of any length into keys pressed, each press counted once. */
export class DtmfListener {
  private carry = new Float64Array(DTMF_BLOCK);
  private filled = 0;
  private candidate: string | null = null;
  private run = 0;
  private held: string | null = null;
  private gap = 0;
  private crossing = false;

  /** A key already underway when input opens must be released before it can count. */
  beginEntry() {
    if (this.candidate) this.held = this.candidate;
    // A partial block of silence must not swallow a fresh press after the tone.
    this.crossing = this.carry.subarray(0, this.filled).some(sample => Math.abs(sample) >= DTMF_MIN_RMS);
  }

  released(): boolean { return this.held === null && this.candidate === null && this.gap >= 3; }

  /** Keys that started in these bytes, in order. */
  push(bytes: Uint8Array): string[] {
    const keys: string[] = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
      this.carry[this.filled] = view.getInt16(offset, true);
      this.filled += 1;
      if (this.filled < DTMF_BLOCK) continue;
      this.filled = 0;
      const key = dtmfKeyOf(this.carry);
      if (this.crossing && key) this.held = key;
      this.crossing = false;
      if (key !== null && key === this.candidate) this.run += 1;
      else {
        this.candidate = key;
        this.run = key === null ? 0 : 1;
      }
      if (key === null) {
        // One missed block in the middle of a press is not a release: two in a row are.
        this.gap += 1;
        if (this.gap >= DTMF_RELEASE_BLOCKS) this.held = null;
        continue;
      }
      this.gap = 0;
      if (this.run >= DTMF_HOLD_BLOCKS && this.held !== key) {
        this.held = key;
        keys.push(key);
      }
    }
    return keys;
  }
}

/** Samples between looks for a key while scrubbing: half a DTMF block, so about every 12.8 ms. */
const SCRUB_HOP = DTMF_BLOCK / 2;
/** How long after a key's last sound the caller's audio stays blanked (its fade and echo): 100 ms. */
const SCRUB_TAIL_SAMPLES = 1_600;

// A full block plus a hop covers any onset alignment. Keep another hop as margin.
const SCRUB_HISTORY = DTMF_BLOCK + 2 * SCRUB_HOP;

/** Delay whole frames until every sample has enough lookahead. Never modify the input buffer. */
export class TouchToneScrubber {
  private ring = new Float64Array(DTMF_BLOCK);
  private block = new Float64Array(DTMF_BLOCK);
  private at = 0;
  private filled = 0;
  private sinceLook = 0;
  private held: { bytes: Uint8Array; blank: boolean }[] = [];
  private buffered = 0;
  private tail = 0;

  push(bytes: Uint8Array): Uint8Array[] {
    const tone = this.look(bytes);
    // Inspect before releasing anything, even when a large frame contains several detection hops.
    if (tone) for (const frame of this.held) frame.blank = true;
    this.held.push({ bytes, blank: tone || this.tail > 0 });
    const samples = bytes.byteLength / 2;
    this.tail = tone ? SCRUB_TAIL_SAMPLES : Math.max(0, this.tail - samples);
    this.buffered += samples;
    const out: Uint8Array[] = [];
    while (this.held.length && this.buffered - this.held[0]!.bytes.byteLength / 2 >= SCRUB_HISTORY) {
      const frame = this.held.shift()!;
      this.buffered -= frame.bytes.byteLength / 2;
      out.push(frame.blank ? new Uint8Array(frame.bytes.byteLength) : frame.bytes);
    }
    return out;
  }

  /** Discard unsent audio while muted, retaining detection history across the boundary. */
  skip(bytes: Uint8Array): void {
    this.held = [];
    this.buffered = 0;
    this.tail = this.look(bytes) ? SCRUB_TAIL_SAMPLES : Math.max(0, this.tail - bytes.byteLength / 2);
  }

  private look(bytes: Uint8Array): boolean {
    let found = false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
      this.ring[this.at] = view.getInt16(offset, true);
      this.at = (this.at + 1) % DTMF_BLOCK;
      if (this.filled < DTMF_BLOCK) this.filled += 1;
      this.sinceLook += 1;
      if (this.sinceLook < SCRUB_HOP || this.filled < DTMF_BLOCK) continue;
      this.sinceLook = 0;
      // The last DTMF_BLOCK samples, oldest first.
      this.block.set(this.ring.subarray(this.at), 0);
      this.block.set(this.ring.subarray(0, this.at), DTMF_BLOCK - this.at);
      // Even quiet pairs should be redacted. Keep the stricter level threshold for digit entry.
      if (dtmfKeyOf(this.block, 0) !== null) found = true;
    }
    return found;
  }
}

/** Louder than this RMS (16-bit samples, over 20 ms) counts as the caller talking. Needs a bench check. */
export const VOICE_RMS = 500;
/** The answer is over once the caller has talked for this long in total and then stays quiet for `QUIET_END_MS`. */
const VOICE_MIN_MS = 300;
const QUIET_END_MS = 1_500;
const VOICE_BLOCK = 320;

/**
 * Keeps a spoken answer, from the first sound of a voice until the caller stops talking. Bounded by `maxMs` of audio.
 */
export class VoiceListener {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private voicedMs = 0;
  private quietMs = 0;
  private started = false;
  private block = new Int16Array(VOICE_BLOCK);
  private filled = 0;
  private readonly maxBytes: number;
  private silentMs = 0;
  private readonly quietEndMs: number;
  private readonly startMs: number;

  /**
   * `quietEndMs` is the pause that ends it, longer for a message than for an answer. With `startMs`, it also ends when
   * nobody has begun to talk by then.
   */
  constructor(maxMs: number, quietEndMs = QUIET_END_MS, startMs = Infinity) {
    this.quietEndMs = quietEndMs;
    this.startMs = startMs;
    this.maxBytes = Math.floor((maxMs / 1000) * ANSWER_SAMPLE_RATE) * 2;
  }

  /** True once the caller has said something and then gone quiet, or the most audio has been kept. */
  push(bytes: Uint8Array): boolean {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
      this.block[this.filled] = view.getInt16(offset, true);
      this.filled += 1;
      if (this.filled < VOICE_BLOCK) continue;
      this.filled = 0;
      let sum = 0;
      for (const value of this.block) sum += value * value;
      const loud = Math.sqrt(sum / VOICE_BLOCK) >= VOICE_RMS;
      const blockMs = (VOICE_BLOCK / ANSWER_SAMPLE_RATE) * 1000;
      if (loud) {
        this.started = true;
        this.voicedMs += blockMs;
        this.quietMs = 0;
      } else if (this.started) this.quietMs += blockMs;
      else this.silentMs += blockMs;
    }
    if (this.started && this.bytes < this.maxBytes) {
      const room = this.maxBytes - this.bytes;
      const kept = bytes.byteLength <= room ? bytes.slice() : bytes.slice(0, room - (room % 2));
      this.chunks.push(kept);
      this.bytes += kept.byteLength;
    }
    return this.finished();
  }

  finished(): boolean {
    if (this.bytes >= this.maxBytes || this.silentMs >= this.startMs) return true;
    return this.voicedMs >= VOICE_MIN_MS && this.quietMs >= this.quietEndMs;
  }

  /** Whether anything like a voice was heard. */
  heard(): boolean {
    return this.voicedMs >= VOICE_MIN_MS;
  }

  /** The kept audio as one PCM buffer. */
  audio(): Uint8Array {
    const out = new Uint8Array(this.bytes);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }
}

/** A 16 kHz mono 16-bit WAV of `pcm`. */
export function wav16k(pcm: Uint8Array): Uint8Array {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const ascii = (at: number, text: string) => [...text].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, ANSWER_SAMPLE_RATE, true);
  view.setUint32(28, ANSWER_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return out;
}

/** Workers AI speech to text, on the owner's own account (the same `AI` binding Say a message uses). */
export const TRANSCRIBE_MODEL = "@cf/openai/whisper-large-v3-turbo" as const;
const TRANSCRIBE_TIMEOUT_MS = 15_000;
/** The most of a transcript a webhook carries. */
export const ANSWER_TEXT_MAX = 1_000;

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** One line of plain text: control and layout characters become spaces, runs of space one, at most `ANSWER_TEXT_MAX`. */
export function tidyTranscript(raw: string): string | null {
  const text = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return [...text].slice(0, ANSWER_TEXT_MAX).join("");
}

/**
 * The words in a spoken answer, or null when there are none or the model fails or is slow. Never throws. The audio
 * and the words are not logged.
 */
export async function transcribeAnswer(env: { AI?: unknown }, pcm: Uint8Array): Promise<string | null> {
  const ai = env.AI as { run?: (model: string, input: Record<string, unknown>) => Promise<unknown> } | undefined;
  if (!ai || typeof ai.run !== "function" || pcm.byteLength === 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), TRANSCRIBE_TIMEOUT_MS);
    });
    const output = await Promise.race([ai.run(TRANSCRIBE_MODEL, { audio: base64(wav16k(pcm)), vad_filter: true }), late]);
    const text = typeof output === "object" && output !== null ? (output as { text?: unknown }).text : undefined;
    return typeof text === "string" ? tidyTranscript(text) : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
