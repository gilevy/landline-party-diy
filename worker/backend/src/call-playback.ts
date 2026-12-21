/**
 * Playing stored calls in the dashboard.
 *
 * `GET /v0/calls/:callId/audio` streams one call's audio for the dashboard's one `<audio>` player, with `Range`
 * support and `Cache-Control: no-store`. `GET /v0/calls/:callId` answers the call's times and its speaker-labeled
 * transcript, when it has one. `GET /v0/calls/:callId/waveform` answers `WAVEFORM_BARS` loudness levels (0 to 100)
 * across the call, which the player draws as its bars. Levels only: no samples, nothing that can be played back.
 *
 * Both are the signed-in operator's only, the same session check as the download routes. No device or agent
 * credential reaches them. A call plays only while it is downloadable: its row says `saved`, it has not expired, and
 * its phone has recording switched on (`downloadableRows`).
 *
 * The answer is always 16-bit PCM WAV. Calls are stored as μ-law WAV (format 7) since PR #42, and older ones as PCM.
 * Chrome and Firefox play μ-law WAV, but nothing confirms that Safari on macOS or iOS does, while every browser plays
 * PCM WAV. So a μ-law file is expanded to PCM as it streams: a fresh 44-byte PCM header, then two bytes out for each
 * byte in. The output's length is known from the stored header, so a `Range` is mapped onto the stored bytes and only
 * that part is read from R2. A PCM file is passed through behind the same fresh header.
 *
 * Nothing about a call reaches the logs: one content-free `capture_read` event when a play starts (a read from the
 * first byte), with the kit id at most. Never audio, text, or the call id.
 */
import { downloadableRows, fetchSiteRefused, transcriptKey, type CallRow, type ExportDeps } from "./call-export";
import { captureAudioKey, captureBucket, isCallId, isMissingCallCaptureTable } from "./capture";
import { mulawToLinear } from "./mulaw";
import type { TranscriptSource, TranscriptSpeaker } from "./transcript";

/** Bytes before the samples in the PCM WAV this route answers. */
export const PLAYBACK_HEADER_BYTES = 44;
/** How much of a stored file is read to find its `fmt ` and `data` chunks. Ours have them in the first 58 bytes. */
const HEADER_PROBE_BYTES = 512;

/** What the stored file holds, from its header. */
export interface StoredAudio {
  encoding: "mulaw" | "pcm16";
  channels: number;
  rateHz: number;
  /** Where the samples start in the stored object. */
  dataOffset: number;
  /** Sample bytes present in the stored object (the `data` size, cut to what the object holds, whole frames only). */
  dataBytes: number;
}

/** Reads a stored WAV's header. Null when it is not a WAVE this route can play (μ-law 8-bit or PCM 16-bit). */
export function parseStoredWav(prefix: Uint8Array, objectSize: number): StoredAudio | null {
  if (prefix.byteLength < 12 || ascii(prefix, 0) !== "RIFF" || ascii(prefix, 8) !== "WAVE") return null;
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  let offset = 12;
  let format: { tag: number; channels: number; rateHz: number; bits: number } | null = null;
  while (offset + 8 <= prefix.byteLength) {
    const id = ascii(prefix, offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      if (size < 16 || offset + 8 + 16 > prefix.byteLength) return null;
      format = {
        tag: view.getUint16(offset + 8, true),
        channels: view.getUint16(offset + 10, true),
        rateHz: view.getUint32(offset + 12, true),
        bits: view.getUint16(offset + 22, true),
      };
    } else if (id === "data") {
      if (!format || format.channels < 1 || format.rateHz < 1) return null;
      const encoding = format.tag === 7 && format.bits === 8 ? "mulaw" : format.tag === 1 && format.bits === 16 ? "pcm16" : null;
      if (!encoding) return null;
      const dataOffset = offset + 8;
      const frame = format.channels * (encoding === "mulaw" ? 1 : 2);
      const present = Math.max(0, Math.min(size, objectSize - dataOffset));
      return { encoding, channels: format.channels, rateHz: format.rateHz, dataOffset, dataBytes: present - (present % frame) };
    }
    offset += 8 + size + (size & 1);
  }
  return null;
}

/** The 44-byte header of 16-bit PCM for `dataBytes` of samples. */
export function pcmWavHeader(dataBytes: number, channels: number, rateHz: number): Uint8Array {
  const header = new Uint8Array(PLAYBACK_HEADER_BYTES);
  const view = new DataView(header.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) header[at + i] = value.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rateHz, true);
  view.setUint32(28, rateHz * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataBytes, true);
  return header;
}

/**
 * One `Range: bytes=` request against a body of `total` bytes, as inclusive bounds. `null` means answer the whole
 * body (no header, a form this route does not serve such as several ranges, or a malformed one: RFC 9110 lets a
 * server ignore it). `"unsatisfiable"` is a well-formed range that starts at or past the end.
 */
export function parseRange(header: string | null, total: number): { start: number; end: number } | "unsatisfiable" | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || total === 0) return "unsatisfiable";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= total) return "unsatisfiable";
  return { start, end: last === "" ? total - 1 : Math.min(Number(last), total - 1) };
}

/** μ-law byte to the little-endian 16-bit sample it stands for, as one table lookup per byte. */
const MULAW_TO_PCM = (() => {
  const table = new Int16Array(256);
  for (let code = 0; code < 256; code += 1) table[code] = mulawToLinear(code);
  return table;
})();

export function expandMulaw(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength * 2);
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const sample = MULAW_TO_PCM[bytes[i]!]!;
    out[i * 2] = sample & 0xff;
    out[i * 2 + 1] = (sample >> 8) & 0xff;
  }
  return out;
}

/** `GET /v0/calls/:callId/audio`. 200 or 206 audio/wav (16-bit PCM), 416 past the end, 404 when nothing can play. */
export async function streamCallAudio(request: Request, env: Env, callId: string, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!isCallId(callId)) return deps.json({ error: "not_found" }, 404);
  const bucket = captureBucket(env);
  if (!bucket) return deps.json({ error: "capture_unavailable" }, 503);
  const refused = fetchSiteRefused(request, deps);
  if (refused) return refused;
  const row = await playableRow(env, callId);
  if (row === "unavailable") return deps.json({ error: "capture_unavailable" }, 503);
  if (!row) return deps.json({ error: "not_found" }, 404);

  const key = captureAudioKey(row.kit_id, row.call_id);
  const probe = await bucket.get(key, { range: { offset: 0, length: HEADER_PROBE_BYTES } });
  if (!probe) return deps.json({ error: "not_found" }, 404);
  const stored = parseStoredWav(new Uint8Array(await probe.arrayBuffer()), probe.size);
  if (!stored) return deps.json({ error: "not_found" }, 404);

  const widen = stored.encoding === "mulaw" ? 2 : 1;
  const outData = stored.dataBytes * widen;
  const total = PLAYBACK_HEADER_BYTES + outData;
  const range = parseRange(request.headers.get("range"), total);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: audioHeaders({ "content-range": `bytes */${total}` }) });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? total - 1;
  const length = end - start + 1;

  // The header part of the answer, if the range reaches into the first 44 bytes.
  const header = pcmWavHeader(outData, stored.channels, stored.rateHz);
  const headPart = start < PLAYBACK_HEADER_BYTES ? header.subarray(start, Math.min(end + 1, PLAYBACK_HEADER_BYTES)) : new Uint8Array(0);

  // The sample part, as bounds in the output's sample bytes, then in the stored bytes.
  let samples: ReadableStream<Uint8Array> | null = null;
  let skip = 0;
  let wanted = 0;
  if (end >= PLAYBACK_HEADER_BYTES && outData > 0) {
    const outStart = Math.max(start, PLAYBACK_HEADER_BYTES) - PLAYBACK_HEADER_BYTES;
    const outEnd = end - PLAYBACK_HEADER_BYTES;
    const storedStart = Math.floor(outStart / widen);
    const storedEnd = Math.floor(outEnd / widen);
    skip = outStart - storedStart * widen;
    wanted = outEnd - outStart + 1;
    const body = await bucket.get(key, { range: { offset: stored.dataOffset + storedStart, length: storedEnd - storedStart + 1 } });
    if (!body) return deps.json({ error: "not_found" }, 404);
    samples = body.body;
  }

  if (start === 0) {
    try {
      await deps.note(env, "capture_read", { kitId: row.kit_id });
    } catch (error) {
      await samples?.cancel().catch(() => undefined);
      throw error;
    }
  }

  const { readable, writable } = new FixedLengthStream(length);
  void pump(writable, headPart, samples, stored.encoding === "mulaw", skip, wanted);
  const status = range ? 206 : 200;
  return new Response(readable, {
    status,
    headers: audioHeaders({
      "content-length": String(length),
      ...(range ? { "content-range": `bytes ${start}-${end}/${total}` } : {}),
    }),
  });
}

/** Writes the header part, then the samples (expanded when μ-law), trimmed to exactly the bytes promised. */
async function pump(
  writable: WritableStream<Uint8Array>,
  headPart: Uint8Array,
  samples: ReadableStream<Uint8Array> | null,
  mulaw: boolean,
  skip: number,
  wanted: number,
): Promise<void> {
  const writer = writable.getWriter();
  const reader = samples?.getReader();
  try {
    if (headPart.byteLength > 0) await writer.write(headPart);
    let left = wanted;
    while (reader && left > 0) {
      const next = await reader.read();
      if (next.done) throw new Error("audio_short");
      let chunk = mulaw ? expandMulaw(next.value) : next.value;
      if (skip > 0) {
        const dropped = Math.min(skip, chunk.byteLength);
        chunk = chunk.subarray(dropped);
        skip -= dropped;
      }
      if (chunk.byteLength > left) chunk = chunk.subarray(0, left);
      if (chunk.byteLength === 0) continue;
      left -= chunk.byteLength;
      await writer.write(chunk);
    }
    await reader?.cancel().catch(() => undefined);
    await writer.close();
  } catch (error) {
    // The listener stopped, or the stored object changed under the read. Either way stop both sides.
    await reader?.cancel(error).catch(() => undefined);
    await writer.abort(error).catch(() => undefined);
  }
}

function audioHeaders(extra: Record<string, string>): Headers {
  return new Headers({
    "content-type": "audio/wav",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    ...extra,
  });
}

/**
 * One transcript turn as the dashboard shows it, in ms from the start of the call. In a live transcript `startMs` is
 * when the turn's first text reached this Worker: usually within a second or two of when it was said. In a
 * `post_call` one it is the model's estimate of where the turn starts in the audio. Neither is an exact place.
 */
interface TurnView {
  speaker: TranscriptSpeaker;
  text: string;
  startMs: number | null;
}

/**
 * `GET /v0/calls/:callId`: one playable call's times and, when it has one, its transcript as speaker-labeled turns.
 * `transcript` is null when the call has none or the stored file is not a version-1 transcript. Its `source` is
 * `"post_call"` when the transcript was made after the call from the whole recording, and `"live"` otherwise (a stored
 * file with no `source`).
 */
export async function readCallDetail(request: Request, env: Env, callId: string, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!isCallId(callId)) return deps.json({ error: "not_found" }, 404);
  const bucket = captureBucket(env);
  if (!bucket) return deps.json({ error: "capture_unavailable" }, 503);
  const refused = fetchSiteRefused(request, deps);
  if (refused) return refused;
  const row = await playableRow(env, callId);
  if (row === "unavailable") return deps.json({ error: "capture_unavailable" }, 503);
  if (!row) return deps.json({ error: "not_found" }, 404);
  // A row whose audio is gone has nothing to play, so it is gone here too.
  if (!(await bucket.head(captureAudioKey(row.kit_id, row.call_id)))) return deps.json({ error: "not_found" }, 404);
  const stored = await bucket.get(transcriptKey(row));
  const transcript = stored ? transcriptView(await stored.text()) : null;
  await deps.note(env, "capture_read", { kitId: row.kit_id });
  return deps.json(
    {
      callId: row.call_id,
      kitId: row.kit_id,
      startedAt: row.started_at,
      durationMs: row.duration_ms,
      expiresAt: row.expires_at,
      transcript,
    },
    200,
  );
}

function transcriptView(text: string): { turns: TurnView[]; truncated: boolean; source: TranscriptSource } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const document = parsed as { v?: unknown; turns?: unknown; truncated?: unknown; source?: unknown };
  if (document.v !== 1 || !Array.isArray(document.turns)) return null;
  const turns: TurnView[] = [];
  for (const turn of document.turns as unknown[]) {
    if (typeof turn !== "object" || turn === null) continue;
    const { speaker, text: words, startMs } = turn as { speaker?: unknown; text?: unknown; startMs?: unknown };
    const at = typeof startMs === "number" && Number.isFinite(startMs) && startMs >= 0 ? Math.round(startMs) : null;
    if ((speaker === "caller" || speaker === "agent") && typeof words === "string" && words.length > 0) turns.push({ speaker, text: words, startMs: at });
  }
  return { turns, truncated: document.truncated === true, source: document.source === "post_call" ? "post_call" : "live" };
}

/** Bars in a call's waveform. */
export const WAVEFORM_BARS = 100;

/**
 * Loudness of each of `bars` equal slices of the samples, as RMS scaled so the loudest slice is 100. A silent call
 * is all zeros. `samples` yields the stored sample bytes in order; a μ-law byte is one sample, PCM is two.
 */
export async function waveformLevels(stored: StoredAudio, samples: ReadableStream<Uint8Array>, bars = WAVEFORM_BARS): Promise<number[]> {
  const width = stored.encoding === "mulaw" ? 1 : 2;
  const count = stored.dataBytes / width;
  const sums = new Float64Array(bars);
  const counts = new Uint32Array(bars);
  if (count === 0) return Array.from(sums);
  let index = 0;
  let carry: number | null = null;
  const add = (value: number) => {
    const bar = Math.min(bars - 1, Math.floor((index * bars) / count));
    sums[bar] = sums[bar]! + value * value;
    counts[bar] = counts[bar]! + 1;
    index += 1;
  };
  const reader = samples.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const bytes = next.value;
      if (width === 1) {
        for (let i = 0; i < bytes.byteLength && index < count; i += 1) add(MULAW_TO_PCM[bytes[i]!]!);
        continue;
      }
      let i = 0;
      if (carry !== null && bytes.byteLength > 0) {
        add(((bytes[0]! << 8) | carry) << 16 >> 16);
        carry = null;
        i = 1;
      }
      for (; i + 1 < bytes.byteLength && index < count; i += 2) add(((bytes[i + 1]! << 8) | bytes[i]!) << 16 >> 16);
      if (i < bytes.byteLength) carry = bytes[i]!;
    }
  } finally {
    reader.releaseLock();
  }
  const rms = Array.from(sums, (sum, bar) => (counts[bar]! > 0 ? Math.sqrt(sum / counts[bar]!) : 0));
  const loudest = Math.max(...rms);
  return rms.map((level) => (loudest > 0 ? Math.round((100 * level) / loudest) : 0));
}

/** `GET /v0/calls/:callId/waveform`: `{ bars: number[] }`, `WAVEFORM_BARS` levels from 0 to 100. */
export async function callWaveform(request: Request, env: Env, callId: string, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!isCallId(callId)) return deps.json({ error: "not_found" }, 404);
  const bucket = captureBucket(env);
  if (!bucket) return deps.json({ error: "capture_unavailable" }, 503);
  const refused = fetchSiteRefused(request, deps);
  if (refused) return refused;
  const row = await playableRow(env, callId);
  if (row === "unavailable") return deps.json({ error: "capture_unavailable" }, 503);
  if (!row) return deps.json({ error: "not_found" }, 404);
  const key = captureAudioKey(row.kit_id, row.call_id);
  const probe = await bucket.get(key, { range: { offset: 0, length: HEADER_PROBE_BYTES } });
  if (!probe) return deps.json({ error: "not_found" }, 404);
  const stored = parseStoredWav(new Uint8Array(await probe.arrayBuffer()), probe.size);
  if (!stored) return deps.json({ error: "not_found" }, 404);
  let bars: number[];
  if (stored.dataBytes === 0) bars = new Array<number>(WAVEFORM_BARS).fill(0);
  else {
    const body = await bucket.get(key, { range: { offset: stored.dataOffset, length: stored.dataBytes } });
    if (!body) return deps.json({ error: "not_found" }, 404);
    bars = await waveformLevels(stored, body.body);
  }
  return deps.json({ callId: row.call_id, bars }, 200);
}

async function playableRow(env: Env, callId: string): Promise<CallRow | null | "unavailable"> {
  try {
    return (await downloadableRows(env, [callId]))[0] ?? null;
  } catch (error) {
    if (isMissingCallCaptureTable(error)) return "unavailable";
    throw error;
  }
}

function ascii(bytes: Uint8Array, at: number): string {
  if (at + 4 > bytes.byteLength) return "";
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
}
