import type { FlowRevision } from "../../../shared/contracts/flow";
import { speechText } from "../../../shared/schema/flow";
import { sha256Hex } from "../../../shared/contracts/auth";

/**
 * Typed Play/Gather speech (R7). Synthesized with Workers AI on the owner's own account (binding AI) and cached in
 * the owner's own R2 bucket (binding TTS_CACHE). Output is raw pcm_s16le at 24000 Hz, the kit downlink format
 * (`audio_out` `pcm_s16le_24000`), so a cached object can be framed to a kit without transcoding.
 *
 * Only OWNER-AUTHORED flow text is synthesized and cached. The one other text is a Read my calendar step's words, made
 * from the household's own calendar as a call is answered: it is synthesized with `{ cache: false }`, so neither it nor
 * its audio is stored. Kid speech, transcripts, and recordings never reach this module and are never stored. The text itself is never logged; the cache key is a SHA-256 of model, voice, format, and text.
 */
export const TTS_MODEL = "@cf/deepgram/aura-1" as const;
export const TTS_SPEAKER = "asteria" as const;
export const TTS_FORMAT = { encoding: "linear16", container: "none", sampleRateHz: 24000, wire: "pcm_s16le_24000" } as const;
export const TTS_CACHE_PREFIX = "tts/v1/" as const;
/** A 500-character prompt is well under a minute of speech; 24 kHz s16 mono is 48 000 bytes per second. */
export const TTS_MAX_BYTES = 120 * 48_000;

export type SpeechSource = { kind: "play_text" | "gather_prompt"; stepId: string; text: string };

export type SynthesisResult =
  | { ok: true; audio: ArrayBuffer; cached: boolean; key: string; format: typeof TTS_FORMAT.wire }
  | { ok: false; error: "tts_unconfigured" | "tts_failed" | "invalid_speech_text" };

interface SpeechEnv {
  AI?: unknown;
  TTS_CACHE?: unknown;
}

function aiBinding(env: SpeechEnv): { run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown> } | null {
  const ai = env.AI as { run?: unknown } | undefined;
  return ai && typeof ai.run === "function" ? (ai as never) : null;
}

function cacheBinding(env: SpeechEnv): R2Bucket | null {
  const bucket = env.TTS_CACHE as { get?: unknown; put?: unknown } | undefined;
  return bucket && typeof bucket.get === "function" && typeof bucket.put === "function" ? (bucket as R2Bucket) : null;
}

export function ttsConfigured(env: SpeechEnv): boolean {
  return aiBinding(env) !== null && cacheBinding(env) !== null;
}

export async function speechCacheKey(text: string): Promise<string> {
  const digest = await sha256Hex(`${TTS_MODEL}\n${TTS_SPEAKER}\n${TTS_FORMAT.encoding}/${TTS_FORMAT.container}/${TTS_FORMAT.sampleRateHz}\n${text}`);
  return `${TTS_CACHE_PREFIX}${digest}.pcm`;
}

/** Reads every shape the AI binding may return for a TTS model into bytes, bounded by TTS_MAX_BYTES. */
async function audioBytes(output: unknown): Promise<ArrayBuffer | null> {
  let stream: ReadableStream<Uint8Array> | null = null;
  if (output instanceof ArrayBuffer) return output.byteLength <= TTS_MAX_BYTES ? output : null;
  if (output instanceof Uint8Array) return output.byteLength <= TTS_MAX_BYTES ? output.slice().buffer : null;
  if (output instanceof Response) stream = output.body;
  else if (output instanceof ReadableStream) stream = output as ReadableStream<Uint8Array>;
  else if (typeof output === "object" && output !== null && typeof (output as { audio?: unknown }).audio === "string") {
    try {
      const binary = atob((output as { audio: string }).audio);
      if (binary.length > TTS_MAX_BYTES) return null;
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes.buffer;
    } catch {
      return null;
    }
  }
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > TTS_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Returns 24 kHz s16le PCM for `text`: from the owner's R2 cache when present, otherwise synthesized with Workers AI
 * and written to the cache. Unconfigured bindings fail closed with `tts_unconfigured`; nothing else is contacted.
 */
export async function synthesizeSpeech(env: SpeechEnv, rawText: string, options: { cache?: boolean } = {}): Promise<SynthesisResult> {
  const useCache = options.cache !== false;
  const text = speechText(rawText);
  if (text === undefined) return { ok: false, error: "invalid_speech_text" };
  const ai = aiBinding(env);
  const cache = cacheBinding(env);
  if (!ai || !cache) return { ok: false, error: "tts_unconfigured" };
  const key = await speechCacheKey(text);
  try {
    const hit = useCache ? await cache.get(key) : null;
    if (hit) {
      const audio = await hit.arrayBuffer();
      if (audio.byteLength >= 2 && audio.byteLength % 2 === 0) return { ok: true, audio, cached: true, key, format: TTS_FORMAT.wire };
    }
  } catch {
    // A cache read failure falls through to synthesis.
  }
  let audio: ArrayBuffer | null;
  try {
    const output = await ai.run(TTS_MODEL, {
      text,
      speaker: TTS_SPEAKER,
      encoding: TTS_FORMAT.encoding,
      container: TTS_FORMAT.container,
      sample_rate: TTS_FORMAT.sampleRateHz,
    });
    audio = await audioBytes(output);
  } catch {
    return { ok: false, error: "tts_failed" };
  }
  if (!audio || audio.byteLength < 2 || audio.byteLength % 2 !== 0) return { ok: false, error: "tts_failed" };
  if (!useCache) return { ok: true, audio, cached: false, key, format: TTS_FORMAT.wire };
  try {
    await cache.put(key, audio, {
      httpMetadata: { contentType: "audio/pcm;rate=24000" },
      customMetadata: { model: TTS_MODEL, speaker: TTS_SPEAKER, format: TTS_FORMAT.wire },
    });
  } catch {
    // Audio is still returned; the next call synthesizes again.
  }
  return { ok: true, audio, cached: false, key, format: TTS_FORMAT.wire };
}

/** The speakable text of one step of an APPLIED revision, or null. Callers must pass only an applied revision. */
export function speechSourceOf(flow: FlowRevision, stepId: string): SpeechSource | null {
  const step = flow.steps.find((candidate) => candidate.id === stepId);
  if (!step) return null;
  if (step.type === "play" && typeof step.text === "string") return { kind: "play_text", stepId, text: step.text };
  if (step.type === "gather" && typeof step.promptText === "string") return { kind: "gather_prompt", stepId, text: step.promptText };
  return null;
}

/** Deletes cached speech older than the retention cutoff. Bounded per run. */
export async function deleteExpiredSpeech(env: SpeechEnv, cutoffMs: number, maxPages = 10): Promise<number> {
  const cache = cacheBinding(env);
  if (!cache) return 0;
  let deleted = 0;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const listed = await cache.list({ prefix: TTS_CACHE_PREFIX, cursor, limit: 1000 });
    const expired = listed.objects.filter((object) => object.uploaded.getTime() <= cutoffMs).map((object) => object.key);
    if (expired.length > 0) {
      await cache.delete(expired);
      deleted += expired.length;
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return deleted;
}
