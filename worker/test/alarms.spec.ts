import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";
import migration6 from "../backend/migrations/0006_flow_publication.sql?raw";
import migration7 from "../backend/migrations/0007_r7_login_and_flow_storage.sql?raw";
import migration8 from "../backend/migrations/0008_group_settings.sql?raw";
import migration9 from "../backend/migrations/0009_capture_switch.sql?raw";
import migration10 from "../backend/migrations/0010_ai_opt_in_needs_provider_terms.sql?raw";
import migration11 from "../backend/migrations/0011_call_capture.sql?raw";
import migration12 from "../backend/migrations/0012_call_log.sql?raw";
import migration13 from "../backend/migrations/0013_integration_keys.sql?raw";
import migration14 from "../backend/migrations/0014_integration_settings.sql?raw";
import migration15 from "../backend/migrations/0015_saved_numbers_and_texts.sql?raw";
import migration17 from "../backend/migrations/0017_alarms.sql?raw";
import worker from "../backend/src/index";
import { ALARM_LIMIT, fireDueAlarms, type AlarmRinger } from "../backend/src/alarms";
import { localTimeInstruction, nextOccurrence, validTimeZone } from "../backend/src/local-time";
import { CSRF_HEADER } from "../shared/contracts/auth";

/* Alarms: the household time zone, the alarm routes, and the per-minute run that rings due alarms. */

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
let cookie = "";

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements: string[] = [];
  let current = "";
  let trigger = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!current && !trimmed) continue;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) trigger = true;
    current = current ? `${current}\n${line}` : line;
    if (trigger) {
      if (/^END\s*;?$/i.test(trimmed)) {
        statements.push(current.trim().replace(/;\s*$/, ""));
        current = "";
        trigger = false;
      }
      continue;
    }
    if (trimmed.endsWith(";")) {
      statements.push(current.trim().replace(/;\s*$/, ""));
      current = "";
    }
  }
  if (current.trim()) statements.push(current.trim().replace(/;\s*$/, ""));
  for (const statement of statements) if (statement.trim()) await env.CONFIG_DB.prepare(statement).run();
}

async function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://operators.invalid${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function post(path: string, body: unknown, headers: Record<string, string | null> = {}): Promise<Response> {
  const sent: Record<string, string> = { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie };
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) delete sent[name];
    else sent[name] = value;
  }
  return workerFetch(path, { method: "POST", headers: sent, body: JSON.stringify(body) });
}

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration11, migration12, migration13, migration14, migration15, migration17]) {
    await applySql(sql);
  }
  const setup = await workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(setup.status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
  expect(logged.status).toBe(200);
  cookie = (logged.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

beforeEach(async () => {
  await env.CONFIG_DB.prepare("DELETE FROM alarm").run();
  await env.CONFIG_DB.prepare("DELETE FROM household_setting").run();
  await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_alarm', 'Alarm room', 'all_idle_kits')").run();
  await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit (kit_id, display_name, group_id) VALUES ('kit_bedside', 'Bedside', 'group_alarm')").run();
});

type Alarm = { alarmId: string; kitId: string; label: string; time: string; days: number[]; flowId: string | null; enabled: boolean; nextRingAt: string | null; lastOutcome: string | null };

async function addAlarm(body: Record<string, unknown>): Promise<Response> {
  return post("/v0/alarms", { kitId: "kit_bedside", label: "Wake up", time: "07:00", days: [1, 2, 3, 4, 5], flowId: null, enabled: true, ...body });
}

async function alarms(): Promise<{ alarms: Alarm[]; timeZone: string }> {
  return (await (await workerFetch("/v0/alarms", { headers: { cookie } })).json()) as { alarms: Alarm[]; timeZone: string };
}

describe("local time", () => {
  it("knows real time zones and refuses anything else", () => {
    expect(validTimeZone("America/New_York")).toBe(true);
    expect(validTimeZone("Europe/London")).toBe(true);
    expect(validTimeZone("UTC")).toBe(true);
    for (const bad of ["Mars/Olympus", "", "America/New York", "../etc", 5, null]) expect(validTimeZone(bad), String(bad)).toBe(false);
  });

  it("finds the next ring on the chosen weekdays, in the household's zone", () => {
    // Tuesday Nov 24 2026, 12:00 UTC is 07:00 in New York (EST, UTC-5).
    const tuesdayNoonUtc = Date.UTC(2026, 10, 24, 12, 0);
    const weekdays = 0b0111110;
    expect(new Date(nextOccurrence(tuesdayNoonUtc - 60_000, 7 * 60, weekdays, "America/New_York")!).toISOString()).toBe("2026-11-24T12:00:00.000Z");
    // Exactly at the time is not "after" it: the next is Wednesday.
    expect(new Date(nextOccurrence(tuesdayNoonUtc, 7 * 60, weekdays, "America/New_York")!).toISOString()).toBe("2026-11-25T12:00:00.000Z");
    // Friday 08:00 to Monday, skipping the weekend.
    expect(new Date(nextOccurrence(Date.UTC(2026, 10, 27, 13, 0), 7 * 60, weekdays, "America/New_York")!).toISOString()).toBe("2026-11-30T12:00:00.000Z");
    // Once (no days): the next time it comes round.
    expect(new Date(nextOccurrence(tuesdayNoonUtc, 6 * 60 + 30, 0, "UTC")!).toISOString()).toBe("2026-11-25T06:30:00.000Z");
  });

  it("follows daylight saving changes", () => {
    // New York moved to EDT (UTC-4) on Mar 8 2026, so 07:00 local is 11:00 UTC from then.
    expect(new Date(nextOccurrence(Date.UTC(2026, 2, 6, 13, 0), 7 * 60, 0b1111111, "America/New_York")!).toISOString()).toBe("2026-03-07T12:00:00.000Z");
    expect(new Date(nextOccurrence(Date.UTC(2026, 2, 7, 13, 0), 7 * 60, 0b1111111, "America/New_York")!).toISOString()).toBe("2026-03-08T11:00:00.000Z");
    // 02:30 does not happen on Mar 8 in New York; it rings an hour later, at 03:30 EDT.
    expect(new Date(nextOccurrence(Date.UTC(2026, 2, 8, 0, 0), 2 * 60 + 30, 0, "America/New_York")!).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    // A time that happens twice rings at the first, west and east of UTC.
    expect(new Date(nextOccurrence(Date.UTC(2026, 10, 1, 0, 0), 90, 0, "America/New_York")!).toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(new Date(nextOccurrence(Date.UTC(2026, 9, 24, 23, 0), 150, 0, "Europe/Berlin")!).toISOString()).toBe("2026-10-25T00:30:00.000Z");
    // Skipped in Berlin on Mar 29: 03:30 CEST.
    expect(new Date(nextOccurrence(Date.UTC(2026, 2, 28, 23, 0), 150, 0, "Europe/Berlin")!).toISOString()).toBe("2026-03-29T01:30:00.000Z");
  });

  it("tells the AI the date and time, and about the alarm that rang", () => {
    const at = Date.UTC(2026, 10, 24, 12, 0);
    expect(localTimeInstruction(at, "America/New_York")).toBe("When this call started it was Tuesday, November 24, 2026 at 7:00 AM (America/New York time) where the caller is.");
    expect(localTimeInstruction(at, "UTC", "School")).toContain('an alarm the household set, named "School"');
  });
});

describe("alarm routes", () => {
  it("adds, lists, changes and removes an alarm, with its next ring in the household zone", async () => {
    const saved = await post("/v0/household/time-zone", { timeZone: "America/New_York" });
    expect(saved.status).toBe(200);
    const added = await addAlarm({});
    expect(added.status).toBe(201);
    const alarm = ((await added.json()) as { alarm: Alarm }).alarm;
    expect(alarm).toMatchObject({ kitId: "kit_bedside", label: "Wake up", time: "07:00", days: [1, 2, 3, 4, 5], flowId: null, enabled: true });
    expect(alarm.alarmId).toMatch(/^alm_[0-9a-f]{12}$/);
    // 07:00 in New York is 11:00 or 12:00 UTC, depending on the season.
    expect(new Date(alarm.nextRingAt ?? "").getUTCHours()).toBeOneOf([11, 12]);
    const listed = await alarms();
    expect(listed.timeZone).toBe("America/New_York");
    expect(listed.alarms).toHaveLength(1);
    const off = await post(`/v0/alarms/${alarm.alarmId}`, { label: "Weekend", time: "09:15", days: [0, 6], flowId: null, enabled: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { alarm: Alarm }).alarm).toMatchObject({ label: "Weekend", time: "09:15", days: [0, 6], enabled: false, nextRingAt: null });
    expect((await post(`/v0/alarms/${alarm.alarmId}/delete`, {})).status).toBe(200);
    expect((await post(`/v0/alarms/${alarm.alarmId}/delete`, {})).status).toBe(404);
    expect((await alarms()).alarms).toEqual([]);
  });

  it("moves every alarm when the time zone changes", async () => {
    const alarm = ((await (await addAlarm({ days: [0, 1, 2, 3, 4, 5, 6] })).json()) as { alarm: Alarm }).alarm;
    expect(new Date(alarm.nextRingAt ?? "").getUTCHours()).toBe(7);
    await post("/v0/household/time-zone", { timeZone: "Asia/Tokyo" });
    const moved = (await alarms()).alarms[0];
    // 07:00 in Tokyo is 22:00 UTC the day before.
    expect(new Date(moved?.nextRingAt ?? "").getUTCHours()).toBe(22);
  });

  it("refuses bad alarms, unknown phones and flows, bad zones, and callers without the dashboard's headers", async () => {
    for (const change of [{ time: "7:00" }, { time: "24:00" }, { days: [7] }, { days: "weekdays" }, { label: "x".repeat(41) }, { label: "two\nlines" }, { enabled: "yes" }, { flowId: "has space" }]) {
      expect((await addAlarm(change)).status, JSON.stringify(change)).toBe(400);
    }
    expect((await addAlarm({ kitId: "kit_nobody" })).status).toBe(404);
    expect((await addAlarm({ flowId: "flow_nowhere" })).status).toBe(404);
    expect((await post("/v0/household/time-zone", { timeZone: "Mars/Olympus" })).status).toBe(400);
    expect((await addAlarm({}, )).status).toBe(201);
    expect((await post("/v0/alarms", { kitId: "kit_bedside", label: "x", time: "07:00", days: [], flowId: null }, { [CSRF_HEADER]: null })).status).toBe(401);
    expect((await workerFetch("/v0/alarms")).status).toBe(401);
  });

  it("lets an alarm whose flow was deleted be switched off", async () => {
    const added = (await (await addAlarm({})).json()) as { alarm: Alarm };
    // Written straight to the table: the flow it names has since been deleted.
    await env.CONFIG_DB.prepare("UPDATE alarm SET flow_id = 'flow_deleted' WHERE alarm_id = ?").bind(added.alarm.alarmId).run();
    const off = await post(`/v0/alarms/${added.alarm.alarmId}`, { label: "Wake up", time: "07:00", days: [1, 2, 3, 4, 5], flowId: "flow_deleted", enabled: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { alarm: Alarm }).alarm).toMatchObject({ enabled: false, nextRingAt: null });
    // A newly chosen flow must still exist.
    expect((await post(`/v0/alarms/${added.alarm.alarmId}`, { label: "Wake up", time: "07:00", days: [1], flowId: "flow_other_gone", enabled: true })).status).toBe(404);
  });

  it("moves an alarm from its new settings when it was changed while the time zone moved", async () => {
    const added = (await (await addAlarm({})).json()) as { alarm: Alarm };
    // As if an edit landed between the zone change's read and its write: the stale write must not apply.
    await env.CONFIG_DB.prepare("UPDATE alarm SET minute_of_day = 540, next_fire_at = 1 WHERE alarm_id = ?").bind(added.alarm.alarmId).run();
    expect((await post("/v0/household/time-zone", { timeZone: "Europe/Berlin" })).status).toBe(200);
    const row = await env.CONFIG_DB.prepare("SELECT minute_of_day, next_fire_at FROM alarm WHERE alarm_id = ?").bind(added.alarm.alarmId).first<{ minute_of_day: number; next_fire_at: number }>();
    expect(row?.minute_of_day).toBe(540);
    const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(row?.next_fire_at ?? 0));
    expect(local).toBe("09:00");
  });

  it("stops at the limit", async () => {
    for (let i = 0; i < ALARM_LIMIT; i += 1) {
      await env.CONFIG_DB.prepare("INSERT INTO alarm (alarm_id, kit_id, label, minute_of_day, days, enabled, created_at, created_by) VALUES (?, 'kit_bedside', 'x', 0, 0, 0, 'x', 't')")
        .bind(`alm_${String(i).padStart(12, "0")}`)
        .run();
    }
    const full = await addAlarm({});
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: "limit_reached", max: ALARM_LIMIT });
  });
});

describe("ringing due alarms", () => {
  const rings: { kitId: string; alarmId: string; label: string }[] = [];
  const ringer =
    (outcome: "rang" | "busy" | "offline"): AlarmRinger =>
    async (_env, kitId, alarm) => {
      rings.push({ kitId, ...alarm });
      return outcome;
    };

  beforeEach(() => {
    rings.length = 0;
  });

  async function due(id: string, at: number, days: number): Promise<void> {
    await env.CONFIG_DB.prepare(
      "INSERT INTO alarm (alarm_id, kit_id, label, minute_of_day, days, enabled, next_fire_at, created_at, created_by) VALUES (?, 'kit_bedside', 'Wake up', 420, ?, 1, ?, 'x', 't')",
    )
      .bind(id, days, at)
      .run();
  }

  async function row(id: string) {
    return env.CONFIG_DB.prepare("SELECT enabled, next_fire_at, last_outcome FROM alarm WHERE alarm_id = ?").bind(id).first<{ enabled: number; next_fire_at: number | null; last_outcome: string | null }>();
  }

  it("rings a due alarm once, and moves it to its next day", async () => {
    const at = Date.UTC(2026, 10, 24, 7, 0);
    await due("alm_aaaaaaaaaaaa", at, 0b1111111);
    expect(await Promise.all([fireDueAlarms(env, at + 1000, ringer("rang")), fireDueAlarms(env, at + 1000, ringer("rang"))])).toEqual(expect.arrayContaining([1, 0]));
    expect(rings).toEqual([{ kitId: "kit_bedside", alarmId: "alm_aaaaaaaaaaaa", label: "Wake up" }]);
    expect(await row("alm_aaaaaaaaaaaa")).toEqual({ enabled: 1, next_fire_at: at + 86_400_000, last_outcome: "rang" });
    // Not due again until tomorrow.
    expect(await fireDueAlarms(env, at + 60_000, ringer("rang"))).toBe(0);
  });

  it("switches a one-time alarm off once it rings, and notes a phone that could not ring", async () => {
    const at = Date.UTC(2026, 10, 24, 7, 0);
    await due("alm_bbbbbbbbbbbb", at, 0);
    await fireDueAlarms(env, at, ringer("busy"));
    expect(await row("alm_bbbbbbbbbbbb")).toEqual({ enabled: 0, next_fire_at: null, last_outcome: "busy" });
  });

  it("does not ring an alarm the Worker missed by more than a few minutes", async () => {
    const at = Date.UTC(2026, 10, 24, 7, 0);
    await due("alm_cccccccccccc", at, 0b1111111);
    await fireDueAlarms(env, at + 3 * 60 * 60_000, ringer("rang"));
    expect(rings).toEqual([]);
    expect(await row("alm_cccccccccccc")).toMatchObject({ enabled: 1, next_fire_at: at + 86_400_000, last_outcome: "missed" });
  });

  it("rings through the phone's own object, which reports an offline phone", async () => {
    const at = Date.now() - 1000;
    await due("alm_dddddddddddd", at, 0);
    expect(await fireDueAlarms(env, Date.now())).toBe(0);
    expect(await row("alm_dddddddddddd")).toMatchObject({ enabled: 0, last_outcome: "offline" });
  });
});
