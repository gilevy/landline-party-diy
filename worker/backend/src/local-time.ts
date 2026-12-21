/**
 * Local time for the household. The Worker runs on UTC; the owner sets one IANA time zone (such as
 * "America/New_York") on the dashboard, and alarms and the AI's sense of "now" use it. Until one is set, UTC is used.
 */

export const DEFAULT_TIME_ZONE = "UTC";
const TIME_ZONE_SETTING = "time_zone";
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** True when the runtime knows this IANA time zone name. */
export function validTimeZone(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(raw)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** The household time zone, or UTC when none is saved, the table is not migrated, or the saved one is unknown. */
export async function householdTimeZone(env: Env): Promise<string> {
  try {
    const row = await env.CONFIG_DB.prepare("SELECT value FROM household_setting WHERE name = ?").bind(TIME_ZONE_SETTING).first<{ value: string }>();
    return row && validTimeZone(row.value) ? row.value : DEFAULT_TIME_ZONE;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export async function saveHouseholdTimeZone(env: Env, timeZone: string, operatorId: string): Promise<void> {
  await env.CONFIG_DB.prepare(
    `INSERT INTO household_setting (name, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (name) DO UPDATE SET value = ?2, updated_at = ?3, updated_by = ?4`,
  )
    .bind(TIME_ZONE_SETTING, timeZone, new Date().toISOString(), operatorId)
    .run();
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 is Sunday. */
  weekday: number;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function localParts(at: number, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  }).formatToParts(at);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(value("year")),
    month: Number(value("month")),
    day: Number(value("day")),
    hour: Number(value("hour")) % 24,
    minute: Number(value("minute")),
    weekday: Math.max(0, WEEKDAYS.indexOf(value("weekday"))),
  };
}

/** How far the zone is ahead of UTC at this instant, in milliseconds, to the minute. */
function offsetAt(at: number, timeZone: string): number {
  const local = localParts(at, timeZone);
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
  return asUtc - Math.floor(at / MINUTE_MS) * MINUTE_MS;
}

/**
 * The instant a local wall-clock time happens in the zone. A time skipped by a daylight-saving change comes out an
 * hour later (02:30 on a spring-forward night rings at 03:30); a time that happens twice uses the first.
 */
export function instantOf(year: number, month: number, day: number, minuteOfDay: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  // The zone's offset a day either side: no zone changes twice in two days, so these are the offsets around any change.
  const before = wall - offsetAt(wall - 86_400_000, timeZone);
  const after = wall - offsetAt(wall + 86_400_000, timeZone);
  const reads = (at: number) => {
    const local = localParts(at, timeZone);
    return local.hour * 60 + local.minute === minuteOfDay;
  };
  const fits = [before, after].filter(reads);
  if (fits.length > 0) return Math.min(...fits);
  // Skipped by a spring-forward change: the old offset puts it that much later on the new clock.
  return before;
}

/**
 * The next time strictly after `after` that the alarm rings. `days` is a bitmask with bit 0 for Sunday; 0 means once,
 * at the next occurrence of the time on any day. Null only when no day is chosen in a way that can ring.
 */
export function nextOccurrence(after: number, minuteOfDay: number, days: number, timeZone: string): number | null {
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay >= 1440) return null;
  if (!Number.isInteger(days) || days < 0 || days > 127) return null;
  const today = localParts(after, timeZone);
  const base = Date.UTC(today.year, today.month - 1, today.day);
  for (let ahead = 0; ahead <= 8; ahead += 1) {
    const weekday = (today.weekday + ahead) % 7;
    if (days !== 0 && (days & (1 << weekday)) === 0) continue;
    const date = new Date(base + ahead * DAY_MS);
    const at = instantOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), minuteOfDay, timeZone);
    if (at > after) return at;
  }
  return null;
}

/** "Tuesday, November 25, 2026, 7:00 AM" in the zone, for the AI's instructions. */
export function spokenNow(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
}

/** The line added to Talk to AI's instructions so the AI knows the local date and time when the call starts. */
export function localTimeInstruction(at: number, timeZone: string, alarmLabel?: string | null): string {
  const zone = timeZone === DEFAULT_TIME_ZONE ? "UTC" : timeZone.replace(/_/g, " ");
  const now = `When this call started it was ${spokenNow(at, timeZone)} (${zone} time) where the caller is.`;
  if (alarmLabel === undefined || alarmLabel === null) return now;
  return `${now} The phone rang because of an alarm the household set${alarmLabel ? `, named "${alarmLabel}"` : ""}, and this person picked it up.`;
}
