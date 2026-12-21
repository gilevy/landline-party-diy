/**
 * Downloads of stored calls, and the one list read they need.
 *
 * Every route here is the signed-in operator's only: the same session check as every other operator route, and the
 * POST also passes the browser origin and CSRF check. No device or agent credential can reach them.
 *
 * A call is downloadable only while all of these hold: its row says `saved`, it has not expired, and its phone has
 * recording switched on. Kept recordings of a phone whose recording was switched off stay stored until they expire,
 * but nothing of them is listed or downloadable (proposal section 4: "A phone with recording off shows no list").
 *
 * Nothing about a call reaches the logs: one content-free `capture_read` event per download, with the kit id at most.
 */
import { EXPORT_LIMITS } from "../../shared/contracts/capture";
import { captureAudioKey, captureBucket, isCallId, isMissingCallCaptureTable } from "./capture";
import { TRANSCRIPT_OBJECT_NAME } from "./transcript";
import { crc32 as zipCrc32, zipStream, type ZipEntry, type ZipEntryBody } from "./zip";

export interface ExportDeps {
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  operatorOk(request: Request, env: Env): Promise<boolean>;
  mutationAllowed(request: Request, env: Env): boolean;
  readBody(request: Request): Promise<unknown>;
  note(env: Env, name: string, fields?: { kitId?: string }): Promise<void>;
}

const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;
/** The most rows the list returns. One more is read so the answer can say an older call was left out. */
const LIST_MAX = 500;

export interface CallRow {
  call_id: string;
  kit_id: string;
  started_at: number;
  duration_ms: number | null;
  expires_at: number;
  display_name: string;
}

function audioKey(row: { kit_id: string; call_id: string }): string {
  return captureAudioKey(row.kit_id, row.call_id);
}

/** Where step 5 keeps a call's transcript: next to its audio. */
export function transcriptKey(row: { kit_id: string; call_id: string }): string {
  return audioKey(row).replace(/audio\.wav$/, TRANSCRIPT_OBJECT_NAME);
}

/** A Worker without the CALL_CAPTURE bucket stores nothing, so it has nothing to download. */
function unavailable(deps: ExportDeps): Response {
  return deps.json({ error: "capture_unavailable" }, 503);
}

const DOWNLOADABLE = `c.status = 'saved' AND c.expires_at > ? AND k.capture_opt_in = 1`;

/**
 * `GET /v0/kits/:kitId/calls`: the downloadable calls of one phone, newest first. The minimum the download tick boxes
 * need; step 6 adds the first caller line, `not_saved` rows, and the player. A phone with recording off lists none.
 */
export async function listCalls(request: Request, env: Env, kitId: string, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!KIT_ID.test(kitId)) return deps.json({ error: "invalid_message" }, 400);
  if (!captureBucket(env)) return unavailable(deps);
  let kit: { capture_opt_in: number } | null;
  let rows: CallRow[] = [];
  try {
    kit = await env.CONFIG_DB.prepare("SELECT capture_opt_in FROM kit WHERE kit_id = ?").bind(kitId).first<{ capture_opt_in: number }>();
    if (!kit) return deps.json({ error: "not_found" }, 404);
    if (kit.capture_opt_in === 1) {
      const result = await env.CONFIG_DB.prepare(
        `SELECT c.call_id, c.kit_id, c.started_at, c.duration_ms, c.expires_at, k.display_name
         FROM call_capture c JOIN kit k ON k.kit_id = c.kit_id
         WHERE c.kit_id = ? AND ${DOWNLOADABLE}
         ORDER BY c.started_at DESC LIMIT ${LIST_MAX + 1}`,
      )
        .bind(kitId, Date.now())
        .all<CallRow>();
      rows = result.results;
    }
  } catch (error) {
    if (isMissingCallCaptureTable(error)) return unavailable(deps);
    throw error;
  }
  const truncated = rows.length > LIST_MAX;
  const shown = truncated ? rows.slice(0, LIST_MAX) : rows;
  return deps.json(
    {
      kitId,
      recording: kit.capture_opt_in === 1,
      truncated,
      calls: shown.map((row) => ({
        callId: row.call_id,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        expiresAt: row.expires_at,
      })),
    },
    200,
  );
}

/** `GET /v0/calls/:callId/export`: one call as a zip holding a folder with its WAV, and its transcript when it has one. */
export async function exportOneCall(request: Request, env: Env, callId: string, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!isCallId(callId)) return deps.json({ error: "not_found" }, 404);
  const bucket = captureBucket(env);
  if (!bucket) return unavailable(deps);
  const refused = fetchSiteRefused(request, deps);
  if (refused) return refused;
  let rows: CallRow[];
  try {
    rows = await downloadableRows(env, [callId]);
  } catch (error) {
    if (isMissingCallCaptureTable(error)) return unavailable(deps);
    throw error;
  }
  const row = rows[0];
  if (!row) return deps.json({ error: "not_found" }, 404);
  // Read the audio before answering, so a call whose audio is gone is a 404 and not an empty zip.
  const audio = await bucket.get(audioKey(row));
  if (!audio) return deps.json({ error: "not_found" }, 404);
  const folder = folderName(row, new Set());
  const entries: ZipEntry[] = [
    { name: `${folder}/audio.wav`, modified: new Date(row.started_at), open: async () => bodyOf(audio) },
    transcriptEntry(bucket, row, folder),
  ];
  try {
    await deps.note(env, "capture_read", { kitId: row.kit_id });
  } catch (error) {
    await releaseAudioBody(audio);
    throw error;
  }
  return zipResponse(cancelUnreadAudio(zipStream(entries), audio), `${folder}.zip`);
}

/**
 * `POST /v0/calls/export` `{ callIds }`: the selected calls as one streamed zip, a folder per call. At most
 * `EXPORT_LIMITS.maxCallsPerZip` ids; more is refused. A requested call that is unknown, expired, deleted, not saved,
 * on a phone with recording off, or whose audio is gone by the time the zip reaches it, is left out and named in a
 * `skipped.txt` at the end of the zip. If none of them can be downloaded the answer is 404 and no zip.
 */
export async function exportCalls(request: Request, env: Env, deps: ExportDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env)) || !deps.mutationAllowed(request, env)) return deps.unauthorized();
  const body = await deps.readBody(request);
  const ids = parseCallIds(body);
  if (!ids) return deps.json({ error: "invalid_message" }, 400);
  const found = captureBucket(env);
  if (!found) return unavailable(deps);
  const refused = fetchSiteRefused(request, deps);
  if (refused) return refused;
  const bucket: R2Bucket = found;
  let rows: CallRow[];
  try {
    rows = await downloadableRows(env, ids);
  } catch (error) {
    if (isMissingCallCaptureTable(error)) return unavailable(deps);
    throw error;
  }
  if (rows.length === 0) return deps.json({ error: "not_found" }, 404);
  const byId = new Map(rows.map((row) => [row.call_id, row]));
  const skipped = ids.filter((id) => !byId.has(id));
  const taken = new Set<string>();
  // Folders in the order the ids were sent, so the zip matches what the owner ticked.
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ row, folder: folderName(row, taken) }] : [];
  });
  function* entries(): Generator<ZipEntry> {
    for (const { row, folder } of ordered) {
      let audioMissing = false;
      yield {
        name: `${folder}/audio.wav`,
        modified: new Date(row.started_at),
        open: async () => {
          const audio = await bucket.get(audioKey(row));
          return audio ? bodyOf(audio) : null;
        },
        onSkipped: () => {
          audioMissing = true;
          skipped.push(row.call_id);
        },
      };
      // A call whose audio vanished (deleted while the zip was being made) gets no transcript either.
      if (!audioMissing) yield transcriptEntry(bucket, row, folder);
    }
    if (skipped.length > 0) {
      const text = new TextEncoder().encode(skippedText(skipped));
      yield { name: "skipped.txt", modified: new Date(), open: async () => bytesBody(text) };
    }
  }
  await deps.note(env, "capture_read");
  return zipResponse(zipStream(entries()), `recordings-${isoDate(Date.now())}.zip`);
}

/** The ids as sent, de-duplicated, or null when the body is not `{ callIds: [1..cap ids] }`. */
function parseCallIds(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const raw = (body as { callIds?: unknown }).callIds;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string" || !isCallId(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.length <= EXPORT_LIMITS.maxCallsPerZip ? ids : null;
}

export async function downloadableRows(env: Env, ids: string[]): Promise<CallRow[]> {
  const result = await env.CONFIG_DB.prepare(
    `SELECT c.call_id, c.kit_id, c.started_at, c.duration_ms, c.expires_at, k.display_name
     FROM call_capture c JOIN kit k ON k.kit_id = c.kit_id
     WHERE c.call_id IN (${ids.map(() => "?").join(", ")}) AND ${DOWNLOADABLE}`,
  )
    .bind(...ids, Date.now())
    .all<CallRow>();
  return result.results;
}

function transcriptEntry(bucket: R2Bucket, row: CallRow, folder: string): ZipEntry {
  return {
    name: `${folder}/transcript.json`,
    modified: new Date(row.started_at),
    // Copied byte for byte when it exists. A call without one (no transcript source, or none yet) just has no file.
    open: async () => {
      const transcript = await bucket.get(transcriptKey(row));
      return transcript ? bodyOf(transcript) : null;
    },
  };
}

/**
 * The stored CRC-32 (customMetadata `crc32`, 8 hex digits) when the writer kept one. `assemble` stores it, including
 * on a WAV the daily sweep later keeps. It is missing only when the stored segments differ from what the recorder
 * wrote (`assemble`, `data.bytes !== dataBytes`). A WAV without one, a transcript, or anything else without one is
 * buffered and its CRC is computed here. The stored value is trusted as written. The zip uses the known-size path either way.
 */
async function bodyOf(object: R2ObjectBody): Promise<ZipEntryBody> {
  const stored = object.customMetadata?.crc32;
  const crc32 = typeof stored === "string" && /^[0-9a-f]{8}$/i.test(stored) ? Number.parseInt(stored, 16) : undefined;
  if (crc32 !== undefined) return { body: object.body, size: object.size, crc32 };
  return bytesBody(new Uint8Array(await object.arrayBuffer()));
}

function bytesBody(bytes: Uint8Array): ZipEntryBody {
  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    size: bytes.byteLength,
    crc32: zipCrc32(bytes),
  };
}

/** Browsers send Sec-Fetch-Site. Anything other than same-origin or none is refused. A missing header is allowed. */
export function fetchSiteRefused(request: Request, deps: ExportDeps): Response | null {
  const site = request.headers.get("sec-fetch-site");
  if (site === null || site === "same-origin" || site === "none") return null;
  return deps.json({ error: "forbidden" }, 403);
}

function skippedText(ids: string[]): string {
  return [
    "These calls were not included. Each one no longer exists, has expired or been deleted,",
    "was not saved, or is on a phone whose recording is now off.",
    "",
    ...ids,
    "",
  ].join("\n");
}

/** `2026-11-17 16-12 UTC Kitchen Phone`, with ` (2)` and on for two calls in the same minute. */
function folderName(row: CallRow, taken: Set<string>): string {
  const at = new Date(row.started_at).toISOString();
  const stamp = `${at.slice(0, 10)} ${at.slice(11, 13)}-${at.slice(14, 16)} UTC`;
  const phone = safeName(row.display_name);
  const base = phone ? `${stamp} ${phone}` : stamp;
  let name = base;
  // Compared case-insensitively, so "Phone" and "phone" in the same minute do not share a folder.
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})`;
  taken.add(name.toLowerCase());
  return name;
}

/** A phone name as a folder name: no path separators, reserved characters, control characters, or a split code point. */
function safeName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return [...cleaned].slice(0, 64).join("").replace(/^\s+/, "").replace(/[\s.]+$/, "");
}

/**
 * Drops a fetched audio body. The runtime does not run a body's cancel until the body has been read, so this reads
 * once and then cancels. A rejection here must not replace the error the caller is already handling.
 */
async function releaseAudioBody(audio: R2ObjectBody): Promise<void> {
  try {
    const bodyReader = audio.body.getReader();
    try {
      await bodyReader.read();
    } catch {
      // The read was cancelled with the response, or the body was already closed.
    }
    await bodyReader.cancel().catch(() => undefined);
  } catch {
    await audio.body.cancel().catch(() => undefined);
  }
}

/**
 * Cancels the audio fetched before the response when the client stops. That includes a cancel before the first
 * entry is opened, when the zip stream has not taken the body yet.
 */
function cancelUnreadAudio(stream: ReadableStream<Uint8Array>, audio: R2ObjectBody): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel(reason) {
        await releaseAudioBody(audio);
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function zipResponse(body: ReadableStream<Uint8Array>, filename: string): Response {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  // encodeURIComponent leaves ' ( ) alone; filename* percent-encodes them too.
  const star = encodeURIComponent(filename).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${star}`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
