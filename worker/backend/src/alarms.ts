import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../shared/contracts/version";
import { householdTimeZone, nextOccurrence, saveHouseholdTimeZone, validTimeZone } from "./local-time";
import { recordOperational } from "./retention";

/**
 * Alarms: a phone rings at a local time, and picking it up runs the flow chosen for that alarm (or the phone's own
 * flow). The ring is an ordinary ring offered to that one phone; nothing about it reaches the kit except `ring`.
 *
 * - `GET /v0/alarms`: every alarm, and the household time zone.
 * - `POST /v0/alarms` `{ kitId, label, time: "HH:MM", days: [0..6], flowId|null, enabled }`: add one. `days` empty
 *   means once, at the next time it comes round.
 * - `POST /v0/alarms/:id` (same body, without `kitId`): change one.
 * - `POST /v0/alarms/:id/delete`: remove one.
 * - `POST /v0/household/time-zone` `{ timeZone }`: set the household time zone; every alarm is moved to match.
 *
 * The per-minute cron calls `fireDueAlarms`. An alarm more than `LATE_LIMIT_MS` overdue (the Worker was not running)
 * is not rung late; it is marked missed and moved on.
 */

/** The per-minute cron in wrangler.jsonc that rings alarms. */
export const ALARM_CRON = "* * * * *";
export const ALARM_LIMIT = 40;
export const ALARM_RING_MS = 60_000;
const LATE_LIMIT_MS = 10 * 60_000;
/** The cron runs about on the minute; an alarm due within this much of now rings on this run. */
const EARLY_MS = 20_000;
const LABEL_MAX = 40;
const ALARM_ID = /^alm_[0-9a-f]{12}$/;
const FLOW_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface AlarmView {
  alarmId: string;
  kitId: string;
  label: string;
  /** "HH:MM", 24-hour, household time. */
  time: string;
  /** 0 is Sunday. Empty: once. */
  days: number[];
  flowId: string | null;
  enabled: boolean;
  nextRingAt: string | null;
  lastRangAt: string | null;
  lastOutcome: "rang" | "busy" | "offline" | "missed" | null;
}

interface AlarmRow {
  alarm_id: string;
  kit_id: string;
  label: string;
  minute_of_day: number;
  days: number;
  flow_id: string | null;
  enabled: number;
  next_fire_at: number | null;
  last_fired_at: number | null;
  last_outcome: AlarmView["lastOutcome"];
}

interface AlarmDeps {
  operatorSession(request: Request, env: Env): Promise<{ operatorId: string } | null>;
  mutationAllowed(request: Request, env: Env): boolean;
  readBody(request: Request, max?: number): Promise<unknown>;
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  note(env: Env, name: string): Promise<void>;
}

/** Rings one phone for an alarm. Returns how the offer went. Kept behind an interface so tests and the cron share it. */
export type AlarmRinger = (env: Env, kitId: string, alarm: { alarmId: string; label: string }, deadline: number) => Promise<"rang" | "busy" | "offline">;

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  return { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...body };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function daysOf(mask: number): number[] {
  return [0, 1, 2, 3, 4, 5, 6].filter((day) => (mask & (1 << day)) !== 0);
}

function viewOf(row: AlarmRow): AlarmView {
  return {
    alarmId: row.alarm_id,
    kitId: row.kit_id,
    label: row.label,
    time: `${pad(Math.floor(row.minute_of_day / 60))}:${pad(row.minute_of_day % 60)}`,
    days: daysOf(row.days),
    flowId: row.flow_id,
    enabled: row.enabled === 1,
    nextRingAt: row.next_fire_at === null ? null : new Date(row.next_fire_at).toISOString(),
    lastRangAt: row.last_fired_at === null ? null : new Date(row.last_fired_at).toISOString(),
    lastOutcome: row.last_outcome,
  };
}

type Parsed = { label: string; minuteOfDay: number; days: number; flowId: string | null; enabled: boolean };

function parseAlarm(raw: unknown): Parsed | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if ([...label].length > LABEL_MAX || /[\u0000-\u001f\u007f-\u009f]/.test(label)) return null;
  const time = typeof body.time === "string" ? /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(body.time) : null;
  if (!time) return null;
  if (!Array.isArray(body.days) || body.days.length > 7) return null;
  let days = 0;
  for (const day of body.days) {
    if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) return null;
    days |= 1 << day;
  }
  const flowId = body.flowId === null || body.flowId === undefined ? null : body.flowId;
  if (flowId !== null && (typeof flowId !== "string" || !FLOW_ID.test(flowId))) return null;
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return null;
  return { label, minuteOfDay: Number(time[1]) * 60 + Number(time[2]), days, flowId, enabled: body.enabled !== false };
}

async function readAlarm(env: Env, alarmId: string): Promise<AlarmRow | null> {
  return env.CONFIG_DB.prepare("SELECT * FROM alarm WHERE alarm_id = ?").bind(alarmId).first<AlarmRow>();
}

async function listAlarms(env: Env): Promise<AlarmView[]> {
  const rows = await env.CONFIG_DB.prepare("SELECT * FROM alarm ORDER BY kit_id, minute_of_day, alarm_id").all<AlarmRow>();
  return rows.results.map(viewOf);
}

function newAlarmId(): string {
  return `alm_${[...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** A flow an alarm may run: one with an applied revision. */
async function flowExists(env: Env, flowId: string): Promise<boolean> {
  const row = await env.CONFIG_DB.prepare("SELECT 1 AS found FROM flow_revision WHERE flow_id = ? AND applied = 1 LIMIT 1").bind(flowId).first<{ found: number }>();
  return row !== null;
}

function missingTable(error: unknown): boolean {
  return String(error).includes("no such table") || String(error).includes("no such column");
}

export async function alarmsRoute(request: Request, env: Env, pathname: string, deps: AlarmDeps): Promise<Response> {
  const caller = await deps.operatorSession(request, env);
  if (!caller) return deps.unauthorized();
  try {
    return await alarmsRouteBody(request, env, pathname, deps, caller.operatorId);
  } catch (error) {
    if (missingTable(error)) return deps.json(envelope({ error: "not_migrated" }), 503);
    throw error;
  }
}

async function alarmsRouteBody(request: Request, env: Env, pathname: string, deps: AlarmDeps, operatorId: string): Promise<Response> {
  if (pathname === "/v0/alarms" && request.method === "GET") {
    return deps.json(envelope({ alarms: await listAlarms(env), timeZone: await householdTimeZone(env) }), 200);
  }
  if (request.method !== "POST") return deps.json(envelope({ error: "not_found" }), 404);
  if (!deps.mutationAllowed(request, env)) return deps.unauthorized();

  if (pathname === "/v0/household/time-zone") {
    const body = await deps.readBody(request, 512);
    const timeZone = typeof body === "object" && body !== null ? (body as { timeZone?: unknown }).timeZone : undefined;
    if (!validTimeZone(timeZone)) return deps.json(envelope({ error: "invalid_time_zone" }), 400);
    await saveHouseholdTimeZone(env, timeZone, operatorId);
    await rescheduleAll(env, timeZone, Date.now());
    await deps.note(env, "time_zone_saved");
    return deps.json(envelope({ timeZone, alarms: await listAlarms(env) }), 200);
  }

  const zone = await householdTimeZone(env);
  if (pathname === "/v0/alarms") {
    const body = await deps.readBody(request, 1024);
    const parsed = parseAlarm(body);
    const kitId = typeof body === "object" && body !== null ? (body as { kitId?: unknown }).kitId : undefined;
    if (!parsed || typeof kitId !== "string" || !FLOW_ID.test(kitId)) return deps.json(envelope({ error: "invalid_alarm" }), 400);
    const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first();
    if (!kit) return deps.json(envelope({ error: "not_found", missing: "kit" }), 404);
    if (parsed.flowId && !(await flowExists(env, parsed.flowId))) return deps.json(envelope({ error: "not_found", missing: "flow" }), 404);
    const alarmId = newAlarmId();
    const next = parsed.enabled ? nextOccurrence(Date.now(), parsed.minuteOfDay, parsed.days, zone) : null;
    // One statement checks the limit and inserts, so two adds at once cannot both take the last place.
    const inserted = await env.CONFIG_DB.prepare(
      `INSERT INTO alarm (alarm_id, kit_id, label, minute_of_day, days, flow_id, enabled, next_fire_at, created_at, created_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM alarm) < ?`,
    )
      .bind(alarmId, kitId, parsed.label, parsed.minuteOfDay, parsed.days, parsed.flowId, parsed.enabled ? 1 : 0, next, new Date().toISOString(), operatorId, ALARM_LIMIT)
      .run();
    if ((inserted.meta.changes ?? 0) !== 1) return deps.json(envelope({ error: "limit_reached", max: ALARM_LIMIT }), 409);
    await deps.note(env, "alarm_saved");
    const row = await readAlarm(env, alarmId);
    return deps.json(envelope({ alarm: row ? viewOf(row) : null }), 201);
  }

  const remove = pathname.match(/^\/v0\/alarms\/(alm_[0-9a-f]{12})\/delete$/);
  if (remove) {
    const result = await env.CONFIG_DB.prepare("DELETE FROM alarm WHERE alarm_id = ?").bind(remove[1] ?? "").run();
    if ((result.meta.changes ?? 0) === 0) return deps.json(envelope({ error: "not_found" }), 404);
    await deps.note(env, "alarm_removed");
    return deps.json(envelope({ removed: remove[1] }), 200);
  }

  const change = pathname.match(/^\/v0\/alarms\/(alm_[0-9a-f]{12})$/);
  if (change) {
    const alarmId = change[1] ?? "";
    const parsed = parseAlarm(await deps.readBody(request, 1024));
    if (!parsed) return deps.json(envelope({ error: "invalid_alarm" }), 400);
    // A flow deleted since the alarm chose it still lets the alarm be switched off or changed otherwise: picking
    // it up then runs the phone's own flow. Only a newly chosen flow must exist.
    const stored = await env.CONFIG_DB.prepare("SELECT flow_id FROM alarm WHERE alarm_id = ?").bind(alarmId).first<{ flow_id: string | null }>();
    if (!stored) return deps.json(envelope({ error: "not_found" }), 404);
    if (parsed.flowId && parsed.flowId !== stored.flow_id && !(await flowExists(env, parsed.flowId))) {
      return deps.json(envelope({ error: "not_found", missing: "flow" }), 404);
    }
    const next = parsed.enabled ? nextOccurrence(Date.now(), parsed.minuteOfDay, parsed.days, zone) : null;
    const result = await env.CONFIG_DB.prepare(
      "UPDATE alarm SET label = ?, minute_of_day = ?, days = ?, flow_id = ?, enabled = ?, next_fire_at = ? WHERE alarm_id = ?",
    )
      .bind(parsed.label, parsed.minuteOfDay, parsed.days, parsed.flowId, parsed.enabled ? 1 : 0, next, alarmId)
      .run();
    if ((result.meta.changes ?? 0) === 0) return deps.json(envelope({ error: "not_found" }), 404);
    await deps.note(env, "alarm_saved");
    const row = await readAlarm(env, alarmId);
    return deps.json(envelope({ alarm: row ? viewOf(row) : null }), 200);
  }
  return deps.json(envelope({ error: "not_found" }), 404);
}

/**
 * Moves every switched-on alarm to its next time in the zone, after the time zone changes. Each move applies only if
 * the alarm is still as it was read (its time, days, switch and next ring), so an edit or a cron claim made meanwhile
 * is never overwritten with the old settings; a changed alarm is read again and moved from what it is now.
 */
async function rescheduleAll(env: Env, timeZone: string, now: number): Promise<void> {
  let ids: string[] | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows: AlarmRow[] =
      ids === null
        ? (await env.CONFIG_DB.prepare("SELECT * FROM alarm WHERE enabled = 1").all<AlarmRow>()).results
        : (
            await env.CONFIG_DB.prepare(`SELECT * FROM alarm WHERE enabled = 1 AND alarm_id IN (${ids.map(() => "?").join(", ")})`)
              .bind(...ids)
              .all<AlarmRow>()
          ).results;
    if (rows.length === 0) return;
    const results = await env.CONFIG_DB.batch(
      rows.map((row) =>
        env.CONFIG_DB.prepare(
          "UPDATE alarm SET next_fire_at = ? WHERE alarm_id = ? AND enabled = 1 AND minute_of_day = ? AND days = ? AND next_fire_at IS ?",
        ).bind(nextOccurrence(now, row.minute_of_day, row.days, timeZone), row.alarm_id, row.minute_of_day, row.days, row.next_fire_at),
      ),
    );
    ids = rows.filter((_, index) => (results[index]?.meta.changes ?? 0) === 0).map((row) => row.alarm_id);
    if (ids.length === 0) return;
  }
}

/** The cron's ring: offered to that one phone, with no peers, for `ALARM_RING_MS`. */
export const ringForAlarm: AlarmRinger = async (env, kitId, alarm, deadline) => {
  const ringId = `ring_${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  try {
    const offered = await env.KIT_PRESENCE.getByName(kitId).operatorOfferRing(kitId, ringId, deadline, [], undefined, alarm);
    if (offered.ok) return "rang";
    return offered.error === "busy" ? "busy" : "offline";
  } catch {
    return "offline";
  }
};

/**
 * Rings every alarm that is due. Each one is claimed first: its next time is moved on (or, for a one-time alarm, it is
 * switched off) in a statement that only changes it while it still holds the time this run read, so two runs at once
 * ring it once. A phone that is in a call or offline is not rung; the alarm records why.
 */
export async function fireDueAlarms(env: Env, now: number = Date.now(), ring: AlarmRinger = ringForAlarm): Promise<number> {
  let due: AlarmRow[];
  try {
    const rows = await env.CONFIG_DB.prepare("SELECT * FROM alarm WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ? ORDER BY next_fire_at LIMIT 50")
      .bind(now + EARLY_MS)
      .all<AlarmRow>();
    due = rows.results;
  } catch (error) {
    if (missingTable(error)) return 0;
    throw error;
  }
  if (due.length === 0) return 0;
  const zone = await householdTimeZone(env);
  let rang = 0;
  for (const alarm of due) {
    const firedAt = alarm.next_fire_at ?? now;
    const once = alarm.days === 0;
    // From the later of now and the time it was due, so a run a few seconds early does not pick the same time again.
    const next = once ? null : nextOccurrence(Math.max(now, firedAt), alarm.minute_of_day, alarm.days, zone);
    const late = now - firedAt > LATE_LIMIT_MS;
    const claimed = await env.CONFIG_DB.prepare(
      "UPDATE alarm SET next_fire_at = ?, enabled = ?, last_fired_at = ?, last_outcome = ? WHERE alarm_id = ? AND next_fire_at = ? AND enabled = 1",
    )
      .bind(next, once ? 0 : 1, now, late ? "missed" : null, alarm.alarm_id, firedAt)
      .run();
    if ((claimed.meta.changes ?? 0) !== 1 || late) continue;
    const outcome = await ring(env, alarm.kit_id, { alarmId: alarm.alarm_id, label: alarm.label }, Date.now() + ALARM_RING_MS);
    if (outcome === "rang") rang += 1;
    await env.CONFIG_DB.prepare("UPDATE alarm SET last_outcome = ? WHERE alarm_id = ? AND last_fired_at = ?").bind(outcome, alarm.alarm_id, now).run();
    await recordOperational(env.CONFIG_DB, outcome === "rang" ? "alarm_rang" : "alarm_not_rung").catch(() => undefined);
  }
  return rang;
}

/**
 * What an answered alarm runs: its label, and its flow when it has one, for the device link to load instead of
 * the phone's own. Null when the alarm is gone, which runs the phone's own flow.
 */
export async function answeredAlarm(env: Env, alarmId: string, kitId: string): Promise<{ label: string; flowId: string | null } | null> {
  if (!ALARM_ID.test(alarmId)) return null;
  try {
    const row = await env.CONFIG_DB.prepare("SELECT label, flow_id FROM alarm WHERE alarm_id = ? AND kit_id = ?").bind(alarmId, kitId).first<{ label: string; flow_id: string | null }>();
    return row ? { label: row.label, flowId: row.flow_id } : null;
  } catch {
    return null;
  }
}
