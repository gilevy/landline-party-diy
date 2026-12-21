import { type SweepBudget, emptySweepBudget, isCallId, takeCallLog } from "./capture";
import { contentFreeEvent } from "./security/redact";
import { EMERGENCY_NUMBERS, EMERGENCY_WORDS } from "../../shared/schema/flow";
import { notifyCallEnded } from "./integrations/webhook";
import { recordOperational } from "./retention";

/**
 * One row per call, recorded or not. `call_capture` still holds only recorded calls; a recording is
 * linked by the same `call_id` and is not copied here. No audio and no transcript text.
 *
 * A phone number is never stored. `other_party` is a contact name, the last 4 digits, or null.
 * An emergency row stores null, whatever the dial target was.
 *
 * Writes are for the caller to run after the call has moved on, inside `waitUntil` or their own
 * catch. Every function here catches its own failures and resolves. A missing table (migration
 * 0012 not applied) is one of those failures: the call is unchanged and nothing is listed.
 *
 * The daily sweep spends 3 statements from the capture sweep's budget (`takeCallLog`): first the
 * delete of rows past 30 days, then the close of open rows, then a catch-up row for a recording that
 * started within 2 days, still has its phone, and never got a log row. A sweep that stayed within
 * its 20 leaves room for all 3. They sit inside `CRON_RESERVED` (30), so the invocation stays within 50.
 */

export const CALL_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** An open row older than this belongs to a call whose end was lost. The sweep closes it as failed. */
export const CALL_LOG_STALE_MS = 60 * 60 * 1000;
/**
 * Catch-up only rebuilds a recording that started inside this window. A row retention just deleted
 * belongs to a call that ended about 30 days ago, so it is not written back.
 */
export const CALL_LOG_CATCHUP_MS = 2 * 24 * 60 * 60 * 1000;
export const CALL_LOG_PAGE_DEFAULT = 50;
export const CALL_LOG_PAGE_MAX = 100;

export type CallDirection = "in" | "out";
export type CallKind = "phone" | "ai" | "in_network" | "emergency";
export type CallOutcome = "answered" | "missed" | "rejected" | "failed";

export interface CallLogEntry {
  callId: string;
  kitId: string;
  startedAt: number;
  endedAt: number;
  direction: CallDirection;
  kind: CallKind;
  /** Already masked. Null when the other party is unknown, or was an emergency number too short to keep 4 digits. */
  otherParty: string | null;
  outcome: CallOutcome;
}

const KINDS = new Set<CallKind>(["phone", "ai", "in_network", "emergency"]);
const OUTCOMES = new Set<CallOutcome>(["answered", "missed", "rejected", "failed"]);
const DIRECTIONS = new Set<CallDirection>(["in", "out"]);
const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;
const NAME_MAX = 40;
const EMERGENCY_DIGIT_LIST = EMERGENCY_NUMBERS as readonly string[];

export interface CallLogDeps {
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  operatorOk(request: Request, env: Env): Promise<boolean>;
}

interface LogRow {
  call_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  direction: string;
  kind: string;
  other_party: string | null;
  outcome: string | null;
  recording: number;
  /** 1 when a recording was started for this call and nothing was stored (`call_capture.status = 'not_saved'`). */
  not_saved: number;
}

/** A new unguessable call id, the same shape `call_capture` uses, so the two tables can share one. */
export function newCallLogId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `call_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * An emergency code, or that code with a short prefix such as the "1" in "+1 911".
 * Codes that are also ordinary suffixes (000, 100, 101, 110) match only on their own, so "Apt 1000" stays a name.
 */
const PREFIX_EXCLUDED = new Set(["000", "100", "101", "110"]);

function isEmergencyDigits(digits: string): boolean {
  if (digits.length === 0) return false;
  if (EMERGENCY_DIGIT_LIST.includes(digits)) return true;
  if (digits.length > 6) return false;
  return EMERGENCY_DIGIT_LIST.some(
    (code) =>
      !PREFIX_EXCLUDED.has(code) &&
      digits.endsWith(code) &&
      digits.length - code.length <= 3 &&
      digits.length > code.length,
  );
}

/** Decimal digits, including Arabic-Indic and Devanagari, as ASCII. Other characters are left in place. */
function asciiDigits(value: string): string {
  let out = "";
  for (const char of value.normalize("NFKC")) {
    if (char >= "0" && char <= "9") {
      out += char;
      continue;
    }
    const code = char.codePointAt(0);
    if (code === undefined || !/\p{Nd}/u.test(char)) {
      out += char;
      continue;
    }
    let start = code;
    while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    const digit = code - start;
    out += digit >= 0 && digit <= 9 ? String(digit) : "";
  }
  return out;
}

/** An emergency word as its own token. "police" and "emergency_line" match; "Rossos" does not. */
function isEmergencyName(value: string): boolean {
  const tokens = value.toLowerCase().split(/[^a-z]+/).filter((token) => token.length > 0);
  return EMERGENCY_WORDS.some((word) => word.split("_").every((part) => tokens.includes(part)));
}

/**
 * A contact name, the last 4 digits of a phone number, or null. A full number is never returned.
 * An emergency number is null, including one written with a short prefix ("+1 911"). Digits in
 * other scripts, including Arabic-Indic and Devanagari, are mapped to ASCII first and never stored
 * as themselves. A name that contains 5 or more digits is stored as those last 4. A SIP or tel URI
 * with no digits, and a bare email address, are dropped. An emergency word matches as its own token.
 */
export function maskOtherParty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const stripped = asciiDigits(value.replace(/\p{Cf}/gu, "").replace(/[\u0000-\u001f\u007f]/g, "")).trim();
  if (!stripped) return null;
  const digits = stripped.replace(/\D/g, "");
  if (isEmergencyDigits(digits)) return null;
  const uri = /^(?:sip|sips|tel):/i.test(stripped);
  if (uri && digits.length === 0) return null;
  const phonePunctuation = /[+\-().]/.test(stripped);
  const onlyPhoneChars = /^[+\d\s().\-]+$/.test(stripped);
  const looksLikeNumber = uri || onlyPhoneChars || (phonePunctuation && digits.length >= 4) || /^[+\d]/.test(stripped);
  if (looksLikeNumber && digits.length > 0 && digits.length < 4) return null;
  if (digits.length >= 5 || (looksLikeNumber && digits.length >= 4)) return digits.slice(-4);
  if (stripped.includes("@")) return null;
  if (isEmergencyName(stripped)) return null;
  const name = [...stripped].slice(0, NAME_MAX).join("").trim();
  return name.length > 0 ? name : null;
}

/** One stable id for a ring, so a timeout and a close of the same ring update one row. */
async function stableCallId(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return `call_${hex}`;
}

function missingLogTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /no such table:\s*call_log/i.test(message);
}

async function partyOf(env: Env, entry: { kitId: string; kind: CallKind; otherParty?: string | null }): Promise<string | null> {
  // An emergency target is never stored, even when the masker would keep its last 4 digits.
  if (entry.kind === "emergency") return null;
  const masked = maskOtherParty(entry.otherParty);
  if (masked !== null || entry.kind !== "in_network") return masked;
  try {
    const row = await env.CONFIG_DB.prepare(
      "SELECT g.display_name AS name FROM kit k JOIN kit_group g ON g.group_id = k.group_id WHERE k.kit_id = ?",
    )
      .bind(entry.kitId)
      .first<{ name: string }>();
    return maskOtherParty(row?.name ?? null);
  } catch {
    return null;
  }
}

/**
 * Writes the finished row. With `callId`, inserts or updates that row. With `stableKey`, the id is
 * a hash of the key so a second write of the same ring lands on the same row. Never throws.
 */
export async function recordCallLog(
  env: Env,
  entry: {
    callId?: string;
    stableKey?: string;
    kitId: string;
    startedAt: number;
    endedAt: number;
    direction: CallDirection;
    kind: CallKind;
    otherParty?: string | null;
    outcome: CallOutcome;
  },
): Promise<void> {
  try {
    if (!KIT_ID.test(entry.kitId)) return;
    if (!DIRECTIONS.has(entry.direction) || !KINDS.has(entry.kind) || !OUTCOMES.has(entry.outcome)) return;
    const callId = entry.callId && isCallId(entry.callId) ? entry.callId : entry.stableKey ? await stableCallId(entry.stableKey) : newCallLogId();
    const startedAt = Math.min(entry.startedAt, entry.endedAt);
    const endedAt = entry.endedAt;
    const party = await partyOf(env, entry);
    await env.CONFIG_DB.prepare(
      `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(call_id) DO UPDATE SET
         ended_at = excluded.ended_at,
         duration_ms = excluded.duration_ms,
         direction = excluded.direction,
         kind = excluded.kind,
         other_party = excluded.other_party,
         outcome = excluded.outcome,
         expires_at = excluded.expires_at`,
    )
      .bind(
        callId,
        entry.kitId,
        startedAt,
        endedAt,
        Math.max(0, endedAt - startedAt),
        entry.direction,
        entry.kind,
        party,
        entry.outcome,
        endedAt + CALL_LOG_RETENTION_MS,
      )
      .run();
    // A webhook set up on the Integrations page hears that the call ended. Same `waitUntil`, after the row is written.
    await notifyCallEnded(
      env,
      { callId, kitId: entry.kitId, startedAt, endedAt, direction: entry.direction, kind: entry.kind, outcome: entry.outcome },
      () => recordOperational(env.CONFIG_DB, "webhook_delivery_failed").catch(() => undefined),
    );
  } catch {
    // The call has already moved on. A missing table or a failed write leaves no row.
  }
}

/**
 * A row written when a call starts, so a crash still has something for the sweep to close.
 * Does nothing if the finished row is already there. Never throws.
 */
export async function openCallLog(
  env: Env,
  entry: {
    callId: string;
    kitId: string;
    startedAt: number;
    direction: CallDirection;
    kind: CallKind;
    otherParty?: string | null;
  },
): Promise<void> {
  try {
    if (!isCallId(entry.callId) || !KIT_ID.test(entry.kitId)) return;
    if (!DIRECTIONS.has(entry.direction) || !KINDS.has(entry.kind)) return;
    const party = await partyOf(env, entry);
    await env.CONFIG_DB.prepare(
      `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?)
       ON CONFLICT(call_id) DO NOTHING`,
    )
      .bind(entry.callId, entry.kitId, entry.startedAt, entry.direction, entry.kind, party, entry.startedAt + CALL_LOG_RETENTION_MS)
      .run();
  } catch {
    // The call does not wait on this, and does not fail with it.
  }
}

/**
 * Closes whatever open row a kit still has, when the in-memory draft was lost (the object woke
 * with an empty memory). The kind and direction already on the row are kept. Never throws.
 */
export async function closeOpenCallLog(env: Env, kitId: string, endedAt: number, outcome: CallOutcome): Promise<void> {
  try {
    if (!KIT_ID.test(kitId) || !OUTCOMES.has(outcome)) return;
    await env.CONFIG_DB.prepare(
      `UPDATE call_log
       SET ended_at = ?1, duration_ms = MAX(0, ?1 - started_at), outcome = ?2, expires_at = ?3
       WHERE kit_id = ?4 AND ended_at IS NULL`,
    )
      .bind(endedAt, outcome, endedAt + CALL_LOG_RETENTION_MS, kitId)
      .run();
  } catch {
    // Same rule: the call has ended either way.
  }
}

/**
 * The daily sweep. Three statements from the shared budget, and none of them throw out of here.
 * Order is the retention delete, then the close of open rows, then the catch-up insert. A sweep that
 * stayed within its 20 leaves room for all 3. It runs after the capture sweep, so a recording that sweep
 * just closed is already `saved` or `not_saved`. A closed recording that started within the last 2 days,
 * has not expired, still belongs to a phone, and has no log row gets one catch-up row. Outcome follows
 * that status (`saved` is answered, anything else is failed). The original kind and direction were never
 * written, so the row says `ai` / `out` and no name. That includes an inbound recorded call: the backfill
 * does not recover `in_network`. A capture older than 2 days, or one whose phone is gone, is left alone.
 * The `NOT EXISTS` on `call_id` leaves out a call that is already stored, so the rest of the batch is written.
 */
export async function sweepCallLogs(env: Env, now: number, budget: SweepBudget = emptySweepBudget()): Promise<{ expired: number; closed: number }> {
  let expired = 0;
  let closed = 0;
  let noted = false;
  const noteFailure = (error: unknown) => {
    if (missingLogTable(error) || noted) return;
    noted = true;
    // One line for the sweep. No kit id, name, or number.
    contentFreeEvent("call_log_sweep_failed");
  };
  const staleBefore = now - CALL_LOG_STALE_MS;
  if (takeCallLog(budget)) {
    try {
      const deleted = await env.CONFIG_DB.prepare("DELETE FROM call_log WHERE ended_at IS NOT NULL AND expires_at <= ?")
        .bind(now)
        .run();
      expired += deleted.meta.changes ?? 0;
    } catch (error) {
      if (missingLogTable(error)) return { expired, closed };
      noteFailure(error);
    }
  }
  if (!takeCallLog(budget)) return { expired, closed };
  try {
    const updated = await env.CONFIG_DB.prepare(
      `UPDATE call_log
       SET ended_at = ?1, duration_ms = MAX(0, ?1 - started_at), outcome = 'failed', expires_at = ?2
       WHERE ended_at IS NULL AND started_at <= ?3`,
    )
      .bind(now, now + CALL_LOG_RETENTION_MS, staleBefore)
      .run();
    closed += updated.meta.changes ?? 0;
  } catch (error) {
    if (missingLogTable(error)) return { expired, closed };
    noteFailure(error);
  }
  if (!takeCallLog(budget)) return { expired, closed };
  try {
    const safe = await env.CONFIG_DB.prepare(
      `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
       SELECT c.call_id, c.kit_id, c.started_at, COALESCE(c.ended_at, ?1),
              COALESCE(c.duration_ms, MAX(0, COALESCE(c.ended_at, ?1) - c.started_at)),
              'out', 'ai', NULL,
              CASE WHEN c.status = 'saved' THEN 'answered' ELSE 'failed' END,
              COALESCE(c.ended_at, ?1) + ?2
       FROM call_capture c
       WHERE c.status <> 'recording' AND c.started_at <= ?3 AND c.started_at > ?1 - ?4 AND c.expires_at > ?1
         AND EXISTS (SELECT 1 FROM kit k WHERE k.kit_id = c.kit_id)
         AND NOT EXISTS (SELECT 1 FROM call_log l WHERE l.call_id = c.call_id)
       ORDER BY c.started_at
       LIMIT 4`,
    )
      .bind(now, CALL_LOG_RETENTION_MS, staleBefore, CALL_LOG_CATCHUP_MS)
      .run();
    closed += safe.meta.changes ?? 0;
  } catch (error) {
    // A missing call_log usually returned from the delete or the close. The check here is defensive.
    // A missing call_capture still logs, once for the sweep.
    noteFailure(error);
  }
  return { expired, closed };
}

function parseCursor(value: string | null): { startedAt: number; callId: string } | null | "bad" {
  if (value === null || value === "") return null;
  const split = value.split("|");
  if (split.length !== 2) return "bad";
  const startedAt = Number(split[0]);
  const callId = split[1] ?? "";
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !isCallId(callId)) return "bad";
  return { startedAt, callId };
}

function parseLimit(value: string | null): number | "bad" {
  if (value === null) return CALL_LOG_PAGE_DEFAULT;
  if (!/^[1-9]\d*$/.test(value)) return "bad";
  const limit = Number(value);
  if (limit > CALL_LOG_PAGE_MAX) return "bad";
  return limit;
}

function viewOf(row: LogRow): Record<string, unknown> | null {
  if (!isCallId(row.call_id)) return null;
  if (row.direction !== "in" && row.direction !== "out") return null;
  if (!KINDS.has(row.kind as CallKind)) return null;
  if (!OUTCOMES.has(row.outcome as CallOutcome)) return null;
  if (typeof row.started_at !== "number" || typeof row.ended_at !== "number") return null;
  return {
    callId: row.call_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
    direction: row.direction,
    kind: row.kind,
    otherParty: row.kind === "emergency" ? null : maskOtherParty(row.other_party),
    outcome: row.outcome,
    recording: row.recording === 1,
    notSaved: row.not_saved === 1,
  };
}

const LIST_COLUMNS = `l.call_id, l.started_at, l.ended_at, l.duration_ms, l.direction, l.kind, l.other_party, l.outcome`;

/**
 * `GET /v0/kits/:kitId/call-log` (operator session). Newest finished call first, cursor on
 * `started_at|call_id`. `limit` defaults to 50 and is at most 100. `recording` is true when a
 * saved, unexpired `call_capture` row shares this call id. `notSaved` is true when a recording was started
 * for this call and nothing was stored, so the dashboard can tell that apart from a call with recording off.
 * An open row is not listed.
 */
export async function listCallLog(request: Request, env: Env, kitId: string, deps: CallLogDeps): Promise<Response> {
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (!KIT_ID.test(kitId)) return deps.json({ error: "invalid_message" }, 400);
  const url = new URL(request.url);
  const cursor = parseCursor(url.searchParams.get("cursor"));
  if (cursor === "bad") return deps.json({ error: "invalid_message" }, 400);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === "bad") return deps.json({ error: "invalid_message" }, 400);
  let kit: { kit_id: string } | null;
  try {
    kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first<{ kit_id: string }>();
  } catch {
    return deps.json({ error: "unsupported" }, 500);
  }
  if (!kit) return deps.json({ error: "not_found" }, 404);
  const startedAt = cursor?.startedAt ?? Number.MAX_SAFE_INTEGER;
  const callId = cursor?.callId ?? "call_ffffffffffffffffffffffffffffffff";
  const where = `l.kit_id = ? AND l.ended_at IS NOT NULL AND (l.started_at < ? OR (l.started_at = ? AND l.call_id < ?))`;
  const order = `ORDER BY l.started_at DESC, l.call_id DESC LIMIT ${limit + 1}`;
  const now = Date.now();
  let rows: LogRow[];
  try {
    const result = await env.CONFIG_DB.prepare(
      `SELECT ${LIST_COLUMNS},
              CASE WHEN c.status = 'saved' AND c.expires_at > ? THEN 1 ELSE 0 END AS recording,
              CASE WHEN c.status = 'not_saved' THEN 1 ELSE 0 END AS not_saved
       FROM call_log l
       LEFT JOIN call_capture c ON c.call_id = l.call_id AND c.kit_id = l.kit_id
       WHERE ${where}
       ${order}`,
    )
      .bind(now, kitId, startedAt, startedAt, callId)
      .all<LogRow>();
    rows = result.results;
  } catch (error) {
    if (missingLogTable(error)) return deps.json({ error: "call_log_unavailable" }, 503);
    if (!/no such table:\s*call_capture/i.test(error instanceof Error ? error.message : "")) throw error;
    const result = await env.CONFIG_DB.prepare(
      `SELECT ${LIST_COLUMNS}, 0 AS recording, 0 AS not_saved FROM call_log l WHERE ${where} ${order}`,
    )
      .bind(kitId, startedAt, startedAt, callId)
      .all<LogRow>();
    rows = result.results;
  }
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? `${last.started_at}|${last.call_id}` : null;
  return deps.json(
    {
      kitId,
      calls: page.flatMap((row) => {
        const view = viewOf(row);
        return view ? [view] : [];
      }),
      nextCursor,
    },
    200,
  );
}
