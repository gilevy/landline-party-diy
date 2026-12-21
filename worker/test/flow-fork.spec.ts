import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ws } from "msw";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import worker from "../backend/src/index";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { AGENT_PROMPT_LIMITS } from "../shared/contracts/agent-prompt";
import { FLOW_BODY_MAX, FLOW_DEFINITION_MAX } from "../backend/src/http/body-limits";
import { CONTRACT_REVISION } from "../shared/contracts/version";
import { validateFlow } from "../shared/schema/flow";
import { network } from "./network";
import { standingInstructions } from "../backend/src/provider/gemini-live";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const DESK = "kit_desk_handset";
const HALL = "kit_142ff4b2494553cd";
const KITCHEN = "kit_kitchen_probe01";
/** Ten agent prompts this long, plus one up to `maxChars`, bracket `FLOW_DEFINITION_MAX` for the size searches below. */
const PAD_PROMPT_CHARS = Math.floor(FLOW_DEFINITION_MAX / 11);
const SHARED = "flow_agent_first_desk";
const GROUP = "group_front_room";
const SEEDED =
  '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}';

let cookie = "";

function workerFetch(path: string, init?: RequestInit, useEnv: unknown = env): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`https://operators.invalid${path}`, init), useEnv as typeof env, ctx).then(async (response) => {
    await waitOnExecutionContext(ctx);
    return response;
  });
}

function post(
  path: string,
  body: unknown,
  init: { cookie?: string; origin?: string; csrf?: boolean; headers?: Record<string, string>; env?: unknown } = {},
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (init.origin !== "") headers.set("origin", init.origin ?? ORIGIN);
  if (init.csrf !== false) headers.set(CSRF_HEADER, "1");
  const session = init.cookie === undefined ? cookie : init.cookie;
  if (session) headers.set("cookie", session);
  for (const [key, value] of Object.entries(init.headers ?? {})) headers.set(key, value);
  return workerFetch(path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }, init.env ?? env);
}

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const statement of text.split(";")) {
    const trimmed = statement.trim();
    if (!trimmed) continue;
    await env.CONFIG_DB.prepare(trimmed).run();
  }
}

function agentFlow(name: string, prompt?: string, label?: string): Record<string, unknown> {
  return {
    schemaVersion: "v0",
    flowId: SHARED,
    name,
    revision: 1,
    entryStepId: "agent_entry",
    steps: [
      {
        id: "agent_entry",
        type: "agent",
        promptId: "prompt_adult_desk",
        maxDurationMs: 300000,
        nextStepId: null,
        ...(label !== undefined ? { label } : {}),
        ...(prompt !== undefined ? { promptText: prompt } : {}),
      },
    ],
  };
}

async function addKit(kitId: string, name: string, flowId: string): Promise<void> {
  await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, ?, ?, 0, 'unknown')")
    .bind(kitId, name, GROUP)
    .run();
  await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES (?, ?)").bind(kitId, flowId).run();
}

async function insertRevision(flowId: string, revision: number, definition: unknown, applied: 0 | 1): Promise<void> {
  await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, ?, ?, ?, ?)")
    .bind(
      flowId,
      revision,
      JSON.stringify({ ...(definition as Record<string, unknown>), flowId, revision }),
      new Date().toISOString(),
      applied,
    )
    .run();
}

async function auditEvents(): Promise<string[]> {
  const recorded = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record ORDER BY created_at, rowid").all<{
    event_name: string;
  }>();
  return recorded.results.map((row) => row.event_name);
}

/** An env with some vars overridden and, optionally, CONFIG_DB.batch wrapped. Every other binding is the real one. */
function envWith(
  vars: Record<string, unknown>,
  wrap?: (real: D1Database, statements: D1PreparedStatement[]) => Promise<D1Result[]>,
): unknown {
  const real = env.CONFIG_DB;
  const db = wrap
    ? new Proxy(real, {
        get(target, prop) {
          if (prop === "batch") return (statements: D1PreparedStatement[]) => wrap(target, statements);
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      })
    : real;
  return new Proxy(env, {
    get(target, prop) {
      if (prop === "CONFIG_DB") return db;
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(vars, prop)) return vars[prop];
      return Reflect.get(target, prop) as unknown;
    },
  });
}

function canonicalJson(text: string): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sort(record[key])]));
    }
    return value;
  };
  return JSON.stringify(sort(JSON.parse(text)));
}

const definitionBytes = (text: string) => new TextEncoder().encode(text).byteLength;

async function sourceDefinition(): Promise<string> {
  const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision")
    .bind(SHARED)
    .all<{ definition_json: string }>();
  return row.results.map((item) => item.definition_json).join("\n");
}

async function assignment(kitId: string): Promise<string | null> {
  const row = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = ?").bind(kitId).first<{ flow_id: string }>();
  return row?.flow_id ?? null;
}

async function flowRows(flowId: string): Promise<{ revision: number; applied: number; definition_json: string }[]> {
  const rows = await env.CONFIG_DB.prepare(
    "SELECT revision, applied, definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision",
  )
    .bind(flowId)
    .all<{ revision: number; applied: number; definition_json: string }>();
  return rows.results;
}

async function definitionsContain(text: string): Promise<boolean> {
  const rows = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision").all<{ definition_json: string }>();
  return rows.results.some((row) => row.definition_json.includes(text));
}

async function shareHallway(): Promise<void> {
  await env.CONFIG_DB.prepare(
    "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, 'Hallway', ?, 0, 'unknown')",
  )
    .bind(HALL, GROUP)
    .run();
  await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES (?, ?)").bind(HALL, SHARED).run();
}

beforeAll(async () => {
  await applySql(migration1);
  await applySql(migration2);
  await applySql(migration3);
  await applySql(migration4);
  await applySql(migration5);
  await applySql(migration6);
  await applySql(migration7);
  await applySql(migration8);
  await applySql(migration9);
  await applySql(migration10);
  await applySql(migration11);
  const triggerAt = migration12.indexOf("CREATE TRIGGER");
  await applySql(migration12.slice(0, triggerAt));
  await env.CONFIG_DB.prepare(migration12.slice(triggerAt).trim()).run();
  const created = await workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(created.status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, { cookie: "" });
  expect(logged.status).toBe(200);
  cookie = logged.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.CONFIG_DB.prepare(
    "INSERT INTO flow_assignment (kit_id, flow_id) VALUES (?, ?) ON CONFLICT(kit_id) DO UPDATE SET flow_id = excluded.flow_id",
  )
    .bind(DESK, SHARED)
    .run();
  await env.CONFIG_DB.prepare("DELETE FROM flow_assignment WHERE kit_id != ?").bind(DESK).run();
  await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id != ?").bind(DESK).run();
  await env.CONFIG_DB.prepare(
    `DELETE FROM flow_revision WHERE flow_id != ?
       AND NOT EXISTS (SELECT 1 FROM flow_assignment a WHERE a.flow_id = flow_revision.flow_id)`,
  )
    .bind(SHARED)
    .run();
  await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = ? AND revision > 1").bind(SHARED).run();
  await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ?, applied = 1 WHERE flow_id = ? AND revision = 1")
    .bind(SEEDED, SHARED)
    .run();
  await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
});

describe("POST /v0/kits/:kitId/flow/fork", () => {
  it("refuses a caller who is not the signed-in operator and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const body = { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("Forked", "SECRET-PROMPT") };
    for (const response of [
      await post(`/v0/kits/${HALL}/flow/fork`, body, { cookie: "" }),
      await post(`/v0/kits/${HALL}/flow/fork`, body, { origin: "https://evil.example" }),
      await post(`/v0/kits/${HALL}/flow/fork`, body, { csrf: false }),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    expect(await definitionsContain("SECRET-PROMPT")).toBe(false);
  });

  it("rejects a bad body, an emergency dial target, and a prompt past the 12,000-character cap, and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const emergency = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: {
        schemaVersion: "v0",
        flowId: SHARED,
        name: "Emergency",
        revision: 1,
        entryStepId: "out",
        steps: [{ id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }],
      },
    });
    expect(emergency.status).toBe(400);
    expect(await emergency.json()).toMatchObject({ error: "invalid_message", flowErrors: ["emergency_not_configurable_in_flow"] });
    const invalid = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: { schemaVersion: "nope" },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_message", flowErrors: expect.arrayContaining(["invalid_flow"]) });
    const tooLong = "y".repeat(AGENT_PROMPT_LIMITS.maxChars + 1);
    const capped = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Too long", tooLong),
    });
    const cappedBody = await capped.json();
    expect(capped.status).toBe(400);
    expect(cappedBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });
    expect(JSON.stringify(cappedBody)).not.toContain(tooLong);
    const malformed = await post(`/v0/kits/${HALL}/flow/fork`, { sourceFlowId: SHARED, baseRevision: 1.5, definition: agentFlow("Bad") });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "invalid_message" });
    const extra = await post(`/v0/kits/${HALL}/flow/fork`, { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("Extra"), also: true });
    expect(extra.status).toBe(400);
    const huge = await workerFetch(`/v0/kits/${HALL}/flow/fork`, {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie },
      body: `{"sourceFlowId":"${SHARED}","baseRevision":1,"definition":"${"x".repeat(70_000)}"}`,
    });
    expect(huge.status).toBe(400);
    expect(await huge.json()).toMatchObject({ error: "invalid_message" });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    expect(await definitionsContain("emergency_line")).toBe(false);
    expect(await definitionsContain(tooLong)).toBe(false);
  });

  it("accepts a prompt of exactly 12,000 characters and stores it only on the new flow", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const text = "y".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Full prompt", text),
    });
    const body = (await response.json()) as { flowId?: string; revision?: number; kitId?: string };
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ revision: 1, kitId: HALL, sharedDraftDiscarded: false });
    expect(await auditEvents()).not.toContain("flow_fork_draft_reset");
    expect(body.flowId).toMatch(/^flow_[0-9a-f]{16}$/);
    expect(JSON.stringify(body)).not.toContain(text);
    const stored = await flowRows(body.flowId ?? "");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ revision: 1, applied: 1 });
    const parsed = JSON.parse(stored[0]?.definition_json ?? "{}") as { steps?: { promptText?: string }[] };
    expect(parsed.steps?.[0]?.promptText).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    expect(await assignment(HALL)).toBe(body.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    expect((await sourceDefinition()).includes(text)).toBe(false);
  });

  it("returns 409 when the base revision is stale or the phone is not on that flow, and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const stale = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      definition: agentFlow("Stale", "STALE-BASE-TEXT"),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "fork_conflict", currentFlowId: SHARED, currentRevision: 1, currentDraftRevision: 1 });
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_other_flow', 1, ?, ?, 1)",
    )
      .bind(JSON.stringify(agentFlow("Other")), new Date().toISOString())
      .run();
    const elsewhere = await post(`/v0/kits/${DESK}/flow/fork`, {
      sourceFlowId: "flow_other_flow",
      baseRevision: 1,
      definition: agentFlow("Not ours", "NOT-ON-SOURCE"),
    });
    expect(elsewhere.status).toBe(409);
    expect(await elsewhere.json()).toMatchObject({ error: "fork_conflict", currentFlowId: SHARED, currentRevision: 1, currentDraftRevision: 1 });
    const missing = await post("/v0/kits/kit_missing_phone/flow/fork", {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Missing", "MISSING-KIT-TEXT"),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "not_found" });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    expect(await definitionsContain("STALE-BASE-TEXT")).toBe(false);
    expect(await definitionsContain("NOT-ON-SOURCE")).toBe(false);
    expect(await definitionsContain("MISSING-KIT-TEXT")).toBe(false);
    const other = await flowRows("flow_other_flow");
    expect(other).toHaveLength(1);
  });

  it("forks only the phone that asked and deletes the shared draft", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const draft = JSON.stringify({ ...agentFlow("Draft", "DRAFT-IS-DELETED"), revision: 2 });
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(SHARED, draft, new Date().toISOString())
      .run();
    const refused = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Hallway only", "HALLWAY-FORK-TEXT"),
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: "fork_conflict",
      currentFlowId: SHARED,
      currentRevision: 1,
      currentDraftRevision: 2,
    });
    expect(await assignment(HALL)).toBe(SHARED);
    expect((await flowRows(SHARED))[1]?.definition_json).toContain("DRAFT-IS-DELETED");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Hallway only", "HALLWAY-FORK-TEXT"),
    });
    const body = (await response.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(response.status).toBe(201);
    expect(body.sharedDraftDiscarded).toBe(true);
    expect(body.flowId).not.toBe(SHARED);
    expect(await assignment(HALL)).toBe(body.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    const source = await flowRows(SHARED);
    expect(source.map((row) => ({ revision: row.revision, applied: row.applied }))).toEqual([
      { revision: 1, applied: 1 },
      { revision: 3, applied: 0 },
    ]);
    expect(source[0]?.definition_json).toBe(before);
    expect(source[0]?.definition_json).not.toContain("DRAFT-IS-DELETED");
    expect(source[0]?.definition_json).not.toContain("HALLWAY-FORK-TEXT");
    expect(source[1]?.definition_json).not.toContain("HALLWAY-FORK-TEXT");
    expect(source[1]?.definition_json).not.toContain("DRAFT-IS-DELETED");
    const applied = await post(`/v0/flows/${SHARED}/apply`, { revision: 2 });
    expect(applied.status).toBe(404);
    expect(source[0]?.definition_json).toBe(before);
    const copy = await flowRows(body.flowId);
    expect(copy).toHaveLength(1);
    expect(copy[0]).toMatchObject({ revision: 1, applied: 1 });
    const stamp = await env.CONFIG_DB.prepare("SELECT created_at FROM flow_revision WHERE flow_id = ?").bind(body.flowId).first<{ created_at: string }>();
    expect(stamp?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(JSON.parse(copy[0]?.definition_json ?? "{}")).toMatchObject({
      flowId: body.flowId,
      revision: 1,
      name: "Hallway only",
      steps: [{ promptText: "HALLWAY-FORK-TEXT" }],
    });
    const parsedLines = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const logged = parsedLines.filter((line) => line.event === "flow_forked");
    const reset = parsedLines.filter((line) => line.event === "flow_fork_draft_reset");
    expect(logged).toEqual([expect.objectContaining({ event: "flow_forked", kitId: HALL })]);
    expect(reset).toEqual([expect.objectContaining({ event: "flow_fork_draft_reset", kitId: HALL })]);
    expect(Object.keys(logged[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(Object.keys(reset[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(lines.join("\n")).not.toContain("HALLWAY-FORK-TEXT");
    const audit = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record").all<{ event_name: string }>();
    expect(audit.results.map((row) => row.event_name)).toEqual(expect.arrayContaining(["flow_forked", "flow_fork_draft_reset"]));
    expect(JSON.stringify(audit.results)).not.toContain("HALLWAY-FORK-TEXT");
  });

  it("replaces the shared draft with the applied revision and never reuses the deleted revision number", async () => {
    await shareHallway();
    const base = JSON.parse(SEEDED) as { steps: { label?: string; promptText?: string }[] };
    const draft = structuredClone(base) as typeof base & { revision: number };
    draft.revision = 2;
    draft.steps[0]!.label = "Front desk v2";
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(SHARED, JSON.stringify(draft), new Date().toISOString())
      .run();
    const stale = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      sourceDraftRevision: 9,
      definition: agentFlow("Hallway", "ONLY-THIS-PHONE"),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "fork_conflict", currentDraftRevision: 2 });
    expect((await flowRows(SHARED)).map((row) => row.revision)).toEqual([1, 2]);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Hallway", "ONLY-THIS-PHONE"),
    });
    expect(response.status).toBe(201);
    const forked = (await response.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(forked.sharedDraftDiscarded).toBe(true);
    const source = await flowRows(SHARED);
    expect(source.map((row) => ({ revision: row.revision, applied: row.applied }))).toEqual([
      { revision: 1, applied: 1 },
      { revision: 3, applied: 0 },
    ]);
    const placeholder = JSON.parse(source[1]?.definition_json ?? "{}") as { name?: string; steps?: { label?: string; promptText?: string }[] };
    expect(placeholder.name).toBe("Agent first desk");
    expect(placeholder.steps?.[0]?.label).toBeUndefined();
    expect(placeholder.steps?.[0]?.promptText).toBeUndefined();
    expect(source[1]?.definition_json).not.toContain("Front desk v2");
    expect(JSON.parse((await flowRows(forked.flowId))[0]?.definition_json ?? "{}")).toMatchObject({
      steps: [{ promptText: "ONLY-THIS-PHONE" }],
    });
    const reused = await post(`/v0/flows/${SHARED}/steps/agent_entry/prompt`, { text: "LATER-DRAFT-Y", baseRevision: 2 });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: "revision_conflict", currentRevision: 3 });
    const saved = await post("/v0/flows", { ...base, flowId: SHARED, baseRevision: 3, name: "Later edit" });
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ flowId: SHARED, revision: 4, applied: false });
    expect((await post(`/v0/flows/${SHARED}/apply`, { revision: 2 })).status).toBe(404);
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("a draft today's rules reject does not refuse the fork, and a lone phone is not_shared", async () => {
    await shareHallway();
    const bad = {
      schemaVersion: "v0",
      flowId: SHARED,
      name: "Bad draft",
      revision: 2,
      entryStepId: "out",
      steps: [{ id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }],
    };
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(SHARED, JSON.stringify(bad), new Date().toISOString())
      .run();
    const alone = await post("/v0/kits", { displayName: "Alone phone", groupId: GROUP, flowId: SHARED });
    expect(alone.status).toBe(201);
    const aloneKit = ((await alone.json()) as { kit: { kitId: string; flowId: string } }).kit;
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(aloneKit.flowId, JSON.stringify({ ...bad, flowId: aloneKit.flowId }), new Date().toISOString())
      .run();
    const aloneFork = await post(`/v0/kits/${aloneKit.kitId}/flow/fork`, {
      sourceFlowId: aloneKit.flowId,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Nope", "SHOULD-NOT-APPLY"),
    });
    expect(aloneFork.status).toBe(409);
    expect(await aloneFork.json()).toMatchObject({ error: "not_shared" });
    expect(await assignment(aloneKit.kitId)).toBe(aloneKit.flowId);
    expect((await flowRows(aloneKit.flowId)).some((row) => row.definition_json.includes("emergency_line"))).toBe(true);

    const sharedFork = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Hallway", "KEPT-ON-THE-PHONE"),
    });
    expect(sharedFork.status).toBe(201);
    const sharedBody = (await sharedFork.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(sharedBody.sharedDraftDiscarded).toBe(true);
    expect(await auditEvents()).toContain("flow_fork_draft_reset");
    const after = await flowRows(SHARED);
    expect(after.map((row) => row.revision)).toEqual([1, 3]);
    expect(after[1]?.definition_json).not.toContain("emergency_line");
    expect(after[1]?.definition_json).toContain("Agent first desk");
    expect(JSON.parse((await flowRows(sharedBody.flowId))[0]?.definition_json ?? "{}")).toMatchObject({
      steps: [{ promptText: "KEPT-ON-THE-PHONE" }],
    });
  });

  it("a failed first attempt does not remove the shared draft or another flow's revision", async () => {
    await shareHallway();
    const draft = JSON.parse(SEEDED) as { steps: { label?: string }[] };
    draft.steps[0]!.label = "Still here";
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(SHARED, JSON.stringify({ ...draft, revision: 2 }), "2020-01-01T00:00:00.000Z")
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_bystander', 3, ?, ?, 0)",
    )
      .bind(JSON.stringify({ ...agentFlow("Bystander"), flowId: "flow_bystander", revision: 3 }), "2019-01-01T00:00:00.000Z")
      .run();
    const response = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, sourceDraftRevision: 2, definition: agentFlow("Hallway", "AFTER-FAULT") },
      { headers: { "x-yy-test-fault": "skip-fork-move" } },
    );
    expect(response.status).toBe(201);
    const flowId = ((await response.json()) as { flowId: string }).flowId;
    const source = await flowRows(SHARED);
    expect(source.map((row) => row.revision)).toEqual([1, 3]);
    expect(source[1]?.definition_json).not.toContain("Still here");
    expect(source[1]?.definition_json).toContain("Agent first desk");
    expect(source[1]?.definition_json).not.toContain("AFTER-FAULT");
    const forkStamp = await env.CONFIG_DB.prepare("SELECT created_at FROM flow_revision WHERE flow_id = ?").bind(flowId).first<{ created_at: string }>();
    const placeholderStamp = await env.CONFIG_DB.prepare("SELECT created_at FROM flow_revision WHERE flow_id = ? AND revision = 3")
      .bind(SHARED)
      .first<{ created_at: string }>();
    expect(placeholderStamp?.created_at).toBe(forkStamp?.created_at);
    expect(placeholderStamp?.created_at).not.toBe("2020-01-01T00:00:00.000Z");
    const bystander = await flowRows("flow_bystander");
    expect(bystander).toHaveLength(1);
    expect(bystander[0]?.definition_json).toContain("Bystander");
    const orphans = await env.CONFIG_DB.prepare(
      `SELECT flow_id FROM flow_revision WHERE flow_id NOT IN (?, 'flow_bystander')
         AND NOT EXISTS (SELECT 1 FROM flow_assignment a WHERE a.flow_id = flow_revision.flow_id)`,
    )
      .bind(SHARED)
      .all<{ flow_id: string }>();
    expect(orphans.results).toEqual([]);
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("refuses a fork whose stored definition would not fit a later whole-flow save", async () => {
    await shareHallway();
    const step = (id: string, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: null,
      promptText,
    });
    let requestBody = "";
    for (let length = PAD_PROMPT_CHARS - 200; length <= PAD_PROMPT_CHARS + 200 && requestBody === ""; length += 10) {
      const definition = {
        schemaVersion: "v0",
        flowId: SHARED,
        name: "Pad",
        revision: 1,
        entryStepId: "s0",
        steps: Array.from({ length: 11 }, (_, index) => step(`s${index}`, "p".repeat(length))),
      };
      const body = JSON.stringify({ sourceFlowId: SHARED, baseRevision: 1, definition });
      const stored = JSON.stringify({ ...definition, flowId: `flow_${"a".repeat(16)}` });
      if (new TextEncoder().encode(body).byteLength <= FLOW_BODY_MAX && new TextEncoder().encode(stored).byteLength > FLOW_DEFINITION_MAX) {
        requestBody = body;
      }
    }
    expect(requestBody.length).toBeGreaterThan(0);
    expect(requestBody.length).toBeLessThanOrEqual(FLOW_BODY_MAX);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, requestBody);
    expect(response.status).toBe(400);
    const tooLarge = (await response.json()) as { error?: string; part?: string };
    expect(tooLarge.error).toBe("flow_too_large");
    expect(tooLarge.part).toBeUndefined();
    expect(await auditEvents()).toEqual([]);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await flowRows(SHARED)).toHaveLength(1);
  });

  it("rejects a sourceDraftRevision that is not an integer at or above the applied revision", async () => {
    await shareHallway();
    for (const sourceDraftRevision of [0, 1.5, "2", null]) {
      const response = await post(`/v0/kits/${HALL}/flow/fork`, {
        sourceFlowId: SHARED,
        baseRevision: 1,
        sourceDraftRevision,
        definition: agentFlow("Bad lock"),
      });
      expect(response.status, JSON.stringify(sourceDraftRevision)).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_message" });
    }
    expect(await flowRows(SHARED)).toHaveLength(1);
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("refuses to assign a flow that has only a draft", async () => {
    await shareHallway();
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_draft_only', 1, ?, ?, 0)",
    )
      .bind(JSON.stringify({ ...agentFlow("Draft only"), flowId: "flow_draft_only" }), new Date().toISOString())
      .run();
    const response = await post(`/v0/kits/${HALL}/flow`, { flowId: "flow_draft_only" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("lets the first of two forks win and leaves the second with nothing written", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const path = `/v0/kits/${HALL}/flow/fork`;
    const [first, second] = await Promise.all([
      post(path, { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("Race A", "RACE-TEXT-ALPHA") }),
      post(path, { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("Race B", "RACE-TEXT-BETA") }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);
    const winner = first.status === 201 ? first : second;
    const loser = first.status === 201 ? second : first;
    const lost = (await loser.json()) as { error?: string; currentFlowId?: string };
    const won = (await winner.json()) as { flowId: string; revision: number; kitId: string };
    expect(lost).toMatchObject({ error: "fork_conflict", currentFlowId: won.flowId, currentDraftRevision: 1 });
    expect(won).toMatchObject({ revision: 1, kitId: HALL });
    expect(await assignment(HALL)).toBe(won.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    expect((await flowRows(SHARED)).map((row) => row.definition_json).join("\n")).toBe(before);
    const copies = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE flow_id != ?").bind(SHARED).all<{ flow_id: string }>();
    expect(copies.results.map((row) => row.flow_id)).toEqual([won.flowId]);
    const stored = JSON.parse((await flowRows(won.flowId))[0]?.definition_json ?? "{}") as { steps?: { promptText?: string }[] };
    const kept = stored.steps?.[0]?.promptText;
    expect(kept === "RACE-TEXT-ALPHA" || kept === "RACE-TEXT-BETA").toBe(true);
    const dropped = kept === "RACE-TEXT-ALPHA" ? "RACE-TEXT-BETA" : "RACE-TEXT-ALPHA";
    expect(await definitionsContain(dropped)).toBe(false);
    const sharing = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_assignment WHERE flow_id = ?")
      .bind(won.flowId)
      .first<{ count: number }>();
    expect(sharing?.count).toBe(1);
  });

  it("Q3: the new flow stores only the posted definition, and the shared draft is deleted", async () => {
    await addKit(HALL, "Hallway", SHARED);
    await addKit(KITCHEN, "Kitchen", SHARED);
    const base = {
      schemaVersion: "v0",
      name: "Agent first desk",
      entryStepId: "agent_entry",
      steps: [
        { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "bye" },
        { id: "bye", type: "play", text: "Goodbye", nextStepId: null },
      ],
    };
    await insertRevision(SHARED, 2, base, 1);
    const saved = await post("/v0/flows", {
      schemaVersion: "v0",
      flowId: SHARED,
      name: "Shared rename",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [
        {
          id: "agent_entry",
          type: "agent",
          promptId: "prompt_adult_desk",
          maxDurationMs: 300000,
          nextStepId: null,
          label: "Draft label",
        },
      ],
    });
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ revision: 3 });
    const forked = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: {
        schemaVersion: "v0",
        flowId: SHARED,
        name: "Agent first desk (Hallway)",
        revision: 1,
        entryStepId: "agent_entry",
        steps: [
          {
            id: "agent_entry",
            type: "agent",
            promptId: "prompt_adult_desk",
            maxDurationMs: 300000,
            nextStepId: null,
            promptText: "HALL-ONLY",
          },
        ],
      },
    });
    expect(forked.status).toBe(201);
    const body = (await forked.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(body.sharedDraftDiscarded).toBe(true);
    const after = await flowRows(SHARED);
    expect(after.map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 1],
      [4, 0],
    ]);
    const placeholder = JSON.parse(after[2]?.definition_json ?? "{}") as {
      name?: string;
      entryStepId?: string;
      steps?: { id?: string; nextStepId?: string | null; text?: string }[];
    };
    expect(placeholder.name).toBe("Agent first desk");
    expect(placeholder.entryStepId).toBe("agent_entry");
    expect(placeholder.steps?.map((step) => step.id)).toEqual(["agent_entry", "bye"]);
    expect(placeholder.steps?.[0]?.nextStepId).toBe("bye");
    expect(placeholder.steps?.[1]?.text).toBe("Goodbye");
    expect(after[2]?.definition_json).not.toContain("Shared rename");
    expect(after[2]?.definition_json).not.toContain("Draft label");
    expect(after[2]?.definition_json).not.toContain("HALL-ONLY");
    const mine = JSON.parse((await flowRows(body.flowId))[0]?.definition_json ?? "{}") as {
      name?: string;
      steps?: { promptText?: string; nextStepId?: string | null }[];
    };
    expect(mine.name).toBe("Agent first desk (Hallway)");
    expect(mine.steps?.[0]?.promptText).toBe("HALL-ONLY");
    expect(mine.steps?.[0]?.nextStepId).toBeNull();
    const later = await post("/v0/flows", { ...base, flowId: SHARED, revision: 1, baseRevision: 4, name: "Later edit" });
    expect(later.status).toBe(201);
    expect(await later.json()).toMatchObject({ revision: 5, applied: false });
    expect(await auditEvents()).toContain("flow_fork_draft_reset");
    expect(await assignment(KITCHEN)).toBe(SHARED);
  });

  it("the shared copy is the applied revision, not a merge of the draft", async () => {
    await addKit(HALL, "Hallway", SHARED);
    await addKit(KITCHEN, "Kitchen", SHARED);
    const emoji = "\u{1F600}".repeat(12_000);
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const flow = (name: string, prompts: string[]) => ({
      schemaVersion: "v0",
      flowId: SHARED,
      name,
      revision: 1,
      entryStepId: "s0",
      steps: prompts.map((text, index) => step(`s${index}`, index < prompts.length - 1 ? `s${index + 1}` : null, text)),
    });
    await insertRevision(SHARED, 2, flow("Agent first desk", [emoji, emoji, "short", "short"]), 1);
    await insertRevision(SHARED, 3, flow("Agent first desk", ["short", "short", emoji, emoji]), 0);
    const stored = await flowRows(SHARED);
    expect(definitionBytes(stored[1]!.definition_json)).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
    expect(definitionBytes(stored[2]!.definition_json)).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
    const forked = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: flow("Agent first desk (Hallway)", ["HALL-0", "HALL-1", "short", "short"]),
    });
    expect(forked.status).toBe(201);
    const forkedBody = (await forked.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(forkedBody.sharedDraftDiscarded).toBe(true);
    const placeholder = (await flowRows(SHARED)).at(-1)!;
    expect(placeholder.revision).toBe(4);
    expect(definitionBytes(placeholder.definition_json)).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
    expect(placeholder.definition_json).not.toContain("HALL-0");
    const steps = (JSON.parse(placeholder.definition_json) as { steps: { promptText?: string }[] }).steps;
    expect(steps[0]?.promptText).toBe(emoji);
    expect(steps[1]?.promptText).toBe(emoji);
    expect(steps[2]?.promptText).toBe("short");
    expect(steps[3]?.promptText).toBe("short");
    expect((await flowRows(forkedBody.flowId))[0]?.definition_json).toContain("HALL-0");
    const applied = await post(`/v0/flows/${SHARED}/apply`, { revision: 4 });
    expect(applied.status).toBe(200);
    const appliedBytes = (await flowRows(SHARED)).filter((row) => row.applied === 1).map((row) => definitionBytes(row.definition_json));
    expect(Math.max(...appliedBytes)).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
    expect(await auditEvents()).toContain("flow_fork_draft_reset");
    expect(await assignment(KITCHEN)).toBe(SHARED);
  });

  it("an applied revision past the limit is flow_too_large with part shared, and writes nothing", async () => {
    await addKit(HALL, "Hallway", SHARED);
    const emoji = "\u{1F600}".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const prompts = [emoji, emoji, emoji];
    const definition = {
      schemaVersion: "v0",
      name: "Agent first desk",
      entryStepId: "s0",
      steps: prompts.map((text, index) => step(`s${index}`, index < prompts.length - 1 ? `s${index + 1}` : null, text)),
    };
    await insertRevision(SHARED, 2, definition, 1);
    await insertRevision(SHARED, 3, definition, 0);
    expect(definitionBytes((await flowRows(SHARED))[1]!.definition_json)).toBeGreaterThan(FLOW_DEFINITION_MAX);
    const forked = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: {
        ...definition,
        flowId: SHARED,
        name: "Hallway",
        revision: 1,
        steps: definition.steps.map((item) => ({ ...item, promptText: "short" })),
      },
    });
    expect(forked.status).toBe(400);
    expect(await forked.json()).toMatchObject({ error: "flow_too_large", part: "shared" });
    expect((await flowRows(SHARED)).map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 1],
      [3, 0],
    ]);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    const copies = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id != ?")
      .bind(SHARED)
      .first<{ count: number }>();
    expect(copies?.count).toBe(0);
    expect(await auditEvents()).not.toContain("flow_fork_draft_reset");
  });

  it("Q5a: a concurrent save between the batch and the undo survives, and the retry is fork_conflict", async () => {
    await addKit(HALL, "Hallway", SHARED);
    await insertRevision(SHARED, 2, agentFlow("Agent first desk", undefined, "Shared label"), 0);
    let injected = false;
    const wrapped = envWith({}, async (real, statements) => {
      const result = await real.batch(statements);
      if (statements.length === 4 && !injected) {
        injected = true;
        await real
          .prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 3, ?, ?, 0)")
          .bind(SHARED, JSON.stringify({ ...agentFlow("Agent first desk", "CONCURRENT-SAVE"), revision: 3 }), "2030-01-01T00:00:00.000Z")
          .run();
      }
      return result;
    });
    const forked = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, sourceDraftRevision: 2, definition: agentFlow("Hallway", "HALL-UNDO") },
      { headers: { "x-yy-test-fault": "skip-fork-move" }, env: wrapped },
    );
    expect(injected).toBe(true);
    expect(forked.status).toBe(409);
    expect(await forked.json()).toMatchObject({ error: "fork_conflict", currentDraftRevision: 3 });
    const after = await flowRows(SHARED);
    expect(after.map((row) => [row.revision, row.applied, row.definition_json.includes("CONCURRENT-SAVE")])).toEqual([
      [1, 1, false],
      [2, 0, false],
      [3, 0, true],
    ]);
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("Q6: a scripted id that is the phone's own flow writes nothing to either flow", async () => {
    const mine = "flow_hallprivate01";
    await insertRevision(mine, 1, agentFlow("Hallway private"), 1);
    await addKit(HALL, "Hallway", mine);
    await addKit(KITCHEN, "Kitchen", SHARED);
    await insertRevision(SHARED, 2, agentFlow("Agent first desk", "SHARED-DRAFT-TEXT"), 0);
    const forked = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, sourceDraftRevision: 2, definition: agentFlow("Hallway", "HALL-P7") },
      { headers: { "x-yy-test-flow-id": mine } },
    );
    expect(forked.status).toBe(409);
    expect(await forked.json()).toMatchObject({ error: "fork_conflict", currentFlowId: mine });
    expect(await assignment(HALL)).toBe(mine);
    expect((await flowRows(mine)).length).toBe(1);
    expect((await flowRows(SHARED)).map((row) => [row.revision, row.applied, row.definition_json.includes("SHARED-DRAFT-TEXT")])).toEqual([
      [1, 1, false],
      [2, 0, true],
    ]);
  });

  it("Q7: when the draft delete changes nothing, the undo puts the phone back and nothing is kept", async () => {
    await addKit(HALL, "Hallway", SHARED);
    await insertRevision(SHARED, 2, agentFlow("Agent first desk", undefined, "Shared label"), 0);
    let swallowed = 0;
    const wrapped = envWith({}, async (real, statements) => {
      if (statements.length === 4) {
        swallowed += 1;
        return real.batch([statements[0]!, statements[1]!, real.prepare("SELECT 1 AS noop WHERE 0"), statements[3]!]);
      }
      return real.batch(statements);
    });
    const forked = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, sourceDraftRevision: 2, definition: agentFlow("Hallway", "HALL-R6") },
      { env: wrapped },
    );
    expect(swallowed).toBe(4);
    expect(forked.status).toBe(409);
    expect(await assignment(HALL)).toBe(SHARED);
    expect((await flowRows(SHARED)).map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    const others = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id != ?")
      .bind(SHARED)
      .first<{ count: number }>();
    expect(others?.count).toBe(0);
  });

  it("Q9: an applied revision that also fails today's rules is stored raw, and Apply still refuses it", async () => {
    await addKit(HALL, "Hallway", SHARED);
    await addKit(KITCHEN, "Kitchen", SHARED);
    const legacy = {
      schemaVersion: "v0",
      name: "Agent first desk",
      entryStepId: "agent_entry",
      steps: [
        { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "out" },
        { id: "out", type: "dial", targetId: "line_5551234", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null },
      ],
    };
    await insertRevision(SHARED, 2, legacy, 1);
    await insertRevision(SHARED, 3, { ...legacy, name: "Legacy draft rename" }, 0);
    const ruleChanged = envWith({ EMERGENCY_EXTRA_NUMBERS: "5551234" });
    const forked = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 2, sourceDraftRevision: 3, definition: agentFlow("Agent first desk (Hallway)", "HALL-ONLY") },
      { env: ruleChanged },
    );
    expect(forked.status).toBe(201);
    expect(await forked.json()).toMatchObject({ sharedDraftDiscarded: true });
    const after = await flowRows(SHARED);
    expect(after.map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 1],
      [4, 0],
    ]);
    expect(canonicalJson(after[2]!.definition_json)).toBe(canonicalJson(JSON.stringify({ ...legacy, flowId: SHARED, revision: 4 })));
    const apply = await post(`/v0/flows/${SHARED}/apply`, { revision: 4 }, { env: ruleChanged });
    expect(apply.status).toBe(400);
    expect(await apply.json()).toMatchObject({ flowErrors: ["emergency_not_configurable_in_flow"] });
    expect((await flowRows(SHARED)).filter((row) => row.applied === 1).map((row) => row.revision)).toEqual([1, 2]);
    expect(await assignment(KITCHEN)).toBe(SHARED);
  });

  it("R3: a save accepted at the limit does not block a fork when the stored revision gains a digit", async () => {
    await shareHallway();
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const document = (revision: number, fill: string) => ({
      schemaVersion: "v0",
      flowId: SHARED,
      name: "Limit",
      revision,
      entryStepId: "s0",
      steps: [
        ...Array.from({ length: 10 }, (_, index) => step(`s${index}`, `s${index + 1}`, "p".repeat(PAD_PROMPT_CHARS))),
        step("s10", null, fill),
      ],
    });
    let fill = "";
    let low = 1;
    let high = AGENT_PROMPT_LIMITS.maxChars;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const size = new TextEncoder().encode(JSON.stringify(document(1, "p".repeat(mid)))).byteLength;
      if (size === FLOW_DEFINITION_MAX) {
        fill = "p".repeat(mid);
        break;
      }
      if (size < FLOW_DEFINITION_MAX) low = mid + 1;
      else high = mid - 1;
    }
    expect(fill.length).toBeGreaterThan(0);
    const atOne = JSON.stringify(document(1, fill));
    expect(new TextEncoder().encode(atOne).byteLength).toBe(FLOW_DEFINITION_MAX);
    const stored = atOne.replace('"revision":1', '"revision":10');
    expect(new TextEncoder().encode(stored).byteLength).toBe(FLOW_DEFINITION_MAX + 1);
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 10, ?, ?, 1)",
    )
      .bind(SHARED, stored, new Date().toISOString())
      .run();
    await insertRevision(SHARED, 11, agentFlow("Small draft"), 0);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 10,
      sourceDraftRevision: 11,
      definition: agentFlow("Hallway", "SMALL-FORK"),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ sharedDraftDiscarded: true, kitId: HALL });
  });

  it("R4: an oversize shared copy still yields not_shared, not_found, and a stale lock", async () => {
    const emoji = "\u{1F600}".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const huge = {
      schemaVersion: "v0",
      name: "Huge",
      entryStepId: "s0",
      steps: [0, 1, 2].map((index) => step(`s${index}`, index < 2 ? `s${index + 1}` : null, emoji)),
    };
    const created = await post("/v0/kits", { displayName: "Huge alone", groupId: GROUP, flowId: SHARED });
    expect(created.status).toBe(201);
    const alone = ((await created.json()) as { kit: { kitId: string; flowId: string } }).kit;
    await insertRevision(alone.flowId, 2, huge, 1);
    await insertRevision(alone.flowId, 3, agentFlow("Small"), 0);
    const lone = await post(`/v0/kits/${alone.kitId}/flow/fork`, {
      sourceFlowId: alone.flowId,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: agentFlow("Nope", "SHOULD-NOT-FORK"),
    });
    expect(lone.status).toBe(409);
    expect(await lone.json()).toMatchObject({ error: "not_shared" });
    const missing = await post("/v0/kits/kit_missing_phone/flow/fork", {
      sourceFlowId: alone.flowId,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: agentFlow("Missing"),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "not_found" });

    await shareHallway();
    await insertRevision(SHARED, 2, huge, 1);
    await insertRevision(SHARED, 3, agentFlow("Small"), 0);
    const stale = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 99,
      definition: agentFlow("Stale"),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "fork_conflict", currentDraftRevision: 3 });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await definitionsContain("SHOULD-NOT-FORK")).toBe(false);
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    const again = await post(`/v0/kits/${alone.kitId}/flow/fork`, {
      sourceFlowId: alone.flowId,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: agentFlow("Nope"),
    });
    expect(again.status).toBe(409);
    expect(await auditEvents()).toEqual(["flow_conflict"]);
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    const wouldRun = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: agentFlow("Hallway", "short"),
    });
    expect(wouldRun.status).toBe(400);
    expect(await wouldRun.json()).toMatchObject({ error: "flow_too_large", part: "shared" });
    expect(await auditEvents()).toEqual([]);
  });

  it("S2: a stale applied revision is fork_conflict, not flow_too_large, when the copy is over the limit", async () => {
    await shareHallway();
    const emoji = "\u{1F600}".repeat(12_000);
    const step = (id: string, next: string | null) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText: emoji,
    });
    await insertRevision(SHARED, 2, { schemaVersion: "v0", name: "Huge", entryStepId: "s0", steps: [step("s0", "s1"), step("s1", "s2"), step("s2", null)] }, 1);
    await insertRevision(SHARED, 3, agentFlow("Newer applied"), 1);
    await insertRevision(SHARED, 4, agentFlow("Draft"), 0);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 4,
      definition: agentFlow("Stale base"),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "fork_conflict", currentRevision: 3, currentDraftRevision: 4 });
  });

  it("S3: a phone on another flow gets fork_conflict, not flow_too_large, when that flow's copy is over the limit", async () => {
    await shareHallway();
    const hugeId = "flow_huge_other01";
    const emoji = "\u{1F600}".repeat(12_000);
    const step = (id: string, next: string | null) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText: emoji,
    });
    await insertRevision(hugeId, 1, { schemaVersion: "v0", name: "Huge", entryStepId: "s0", steps: [step("s0", "s1"), step("s1", "s2"), step("s2", null)] }, 1);
    await insertRevision(hugeId, 2, agentFlow("Small"), 0);
    await addKit(KITCHEN, "Kitchen", hugeId);
    await addKit("kit_huge_extra01", "Extra", hugeId);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: hugeId,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Elsewhere"),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "fork_conflict", currentFlowId: SHARED });
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("R7: the applied copy is inserted only when the draft delete removed a row", async () => {
    await shareHallway();
    await insertRevision(SHARED, 2, agentFlow("Agent first desk", undefined, "Shared label"), 0);
    const copyChanges: number[] = [];
    const wrapped = envWith({}, async (real, statements) => {
      if (statements.length === 4) {
        const result = await real.batch([statements[0]!, statements[1]!, real.prepare("SELECT 1 AS noop WHERE 0"), statements[3]!]);
        copyChanges.push(result[3]?.meta?.changes ?? 0);
        return result;
      }
      return real.batch(statements);
    });
    const forked = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, sourceDraftRevision: 2, definition: agentFlow("Hallway", "HALL-R7") },
      { env: wrapped },
    );
    expect(copyChanges.length).toBeGreaterThan(0);
    expect(copyChanges.every((changes) => changes === 0)).toBe(true);
    expect(forked.status).toBe(409);
    expect((await flowRows(SHARED)).map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("R9: a draft field left out of definition is deleted, not copied onto the new flow", async () => {
    await shareHallway();
    const draft = agentFlow("Shared rename", "DRAFT-PROMPT-R9", "Draft label");
    await insertRevision(SHARED, 2, draft, 0);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      sourceDraftRevision: 2,
      definition: agentFlow("Hallway only", "POSTED-DEFINITION"),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string; sharedDraftDiscarded?: boolean };
    expect(body.sharedDraftDiscarded).toBe(true);
    expect(await definitionsContain("Shared rename")).toBe(false);
    expect(await definitionsContain("DRAFT-PROMPT-R9")).toBe(false);
    expect(await definitionsContain("Draft label")).toBe(false);
    const mine = JSON.parse((await flowRows(body.flowId))[0]?.definition_json ?? "{}") as { name?: string; steps?: { promptText?: string }[] };
    expect(mine.name).toBe("Hallway only");
    expect(mine.steps?.[0]?.promptText).toBe("POSTED-DEFINITION");
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("restates the applied copy under today's rules instead of storing the raw row", async () => {
    await shareHallway();
    const raw = JSON.stringify({
      steps: [
        {
          promptText: "APPLIED-PROMPT",
          nextStepId: null,
          maxDurationMs: 300000,
          promptId: "prompt_adult_desk",
          type: "agent",
          label: "  Raw label  ",
          id: "agent_entry",
        },
      ],
      entryStepId: "agent_entry",
      revision: 2,
      name: "Agent first desk",
      flowId: SHARED,
      schemaVersion: "v0",
    });
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 1)",
    )
      .bind(SHARED, raw, new Date().toISOString())
      .run();
    await insertRevision(SHARED, 3, agentFlow("Draft"), 0);
    const response = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 2,
      sourceDraftRevision: 3,
      definition: agentFlow("Hallway", "POSTED-ONLY"),
    });
    expect(response.status).toBe(201);
    const placeholder = (await flowRows(SHARED)).find((row) => row.revision === 4);
    expect(placeholder?.definition_json.startsWith('{"schemaVersion":')).toBe(true);
    expect(placeholder?.definition_json).toContain('"label":"Raw label"');
    expect(placeholder?.definition_json).not.toContain("  Raw label  ");
    expect(placeholder?.definition_json).not.toBe(raw);
  });
});

describe("POST /v0/kits starter copy", () => {
  it("refuses a starter whose stored copy would exceed FLOW_DEFINITION_MAX", async () => {
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const document = (fill: string) => ({
      schemaVersion: "v0",
      flowId: "fs",
      name: "Starter",
      revision: 1,
      entryStepId: "s0",
      steps: [
        ...Array.from({ length: 10 }, (_, index) => step(`s${index}`, `s${index + 1}`, "p".repeat(PAD_PROMPT_CHARS))),
        step("s10", null, fill),
      ],
    });
    const measured = (fill: string) =>
      new TextEncoder().encode(JSON.stringify({ ...document(fill), flowId: `flow_${"0".repeat(16)}` })).byteLength;
    let fill = "";
    let low = 1;
    let high = AGENT_PROMPT_LIMITS.maxChars;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const size = measured("p".repeat(mid));
      if (size > FLOW_DEFINITION_MAX) {
        fill = "p".repeat(mid);
        high = mid - 1;
      } else low = mid + 1;
    }
    expect(measured(fill)).toBeGreaterThan(FLOW_DEFINITION_MAX);
    const stored = JSON.stringify(document(fill));
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('fs', 1, ?, ?, 1)",
    )
      .bind(stored, new Date().toISOString())
      .run();
    const before = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    const response = await post("/v0/kits", { displayName: "Oversize starter", groupId: GROUP, flowId: "fs" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "flow_too_large" });
    const after = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
  });

  it("S6: a starter at revision 12 whose copy is exactly the limit is kept, and one byte more is refused", async () => {
    const step = (id: string, next: string | null, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
      promptText,
    });
    const longId = `flow_${"0".repeat(16)}`;
    const document = (fill: string, revision: number, flowId: string) => ({
      schemaVersion: "v0",
      flowId,
      name: "Starter",
      revision,
      entryStepId: "s0",
      steps: [
        ...Array.from({ length: 10 }, (_, index) => step(`s${index}`, `s${index + 1}`, "p".repeat(PAD_PROMPT_CHARS))),
        step("s10", null, fill),
      ],
    });
    const measured = (fill: string) => definitionBytes(JSON.stringify(document(fill, 1, longId)));
    let low = 1;
    let high = AGENT_PROMPT_LIMITS.maxChars;
    let fill = "";
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const size = measured("p".repeat(mid));
      if (size === FLOW_DEFINITION_MAX) {
        fill = "p".repeat(mid);
        break;
      }
      if (size < FLOW_DEFINITION_MAX) low = mid + 1;
      else high = mid - 1;
    }
    expect(fill.length).toBeGreaterThan(0);
    expect(measured(fill)).toBe(FLOW_DEFINITION_MAX);
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('fs12', 12, ?, ?, 1)",
    )
      .bind(JSON.stringify(document(fill, 12, "fs12")), new Date().toISOString())
      .run();
    const kept = await post("/v0/kits", { displayName: "Exact starter", groupId: GROUP, flowId: "fs12" });
    expect(kept.status).toBe(201);
    const kit = ((await kept.json()) as { kit: { flowId: string } }).kit;
    const stored = (await flowRows(kit.flowId))[0]?.definition_json ?? "";
    expect(definitionBytes(stored)).toBe(FLOW_DEFINITION_MAX);
    expect((await post("/v0/flows", { ...(JSON.parse(stored) as Record<string, unknown>), baseRevision: 1 })).status).toBe(201);
    const before = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('fs12b', 12, ?, ?, 1)",
    )
      .bind(JSON.stringify(document(`${fill}p`, 12, "fs12b")), new Date().toISOString())
      .run();
    const beforeRevisions = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision").first<{ count: number }>();
    const over = await post("/v0/kits", { displayName: "Over exact starter", groupId: GROUP, flowId: "fs12b" });
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ error: "flow_too_large" });
    const after = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
    const revisions = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision").first<{ count: number }>();
    expect(revisions?.count).toBe(beforeRevisions?.count);
  });

  it("gives each new phone its own copy and leaves Desk and Hallway sharing the starter", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const [left, right] = await Promise.all([
      post("/v0/kits", { displayName: "Kitchen phone", groupId: GROUP, flowId: SHARED }),
      post("/v0/kits", { displayName: "Porch phone", groupId: GROUP, flowId: SHARED }),
    ]);
    expect(left.status).toBe(201);
    expect(right.status).toBe(201);
    const a = ((await left.json()) as { kit: { kitId: string; flowId: string } }).kit;
    const b = ((await right.json()) as { kit: { kitId: string; flowId: string } }).kit;
    expect(a.flowId).toMatch(/^flow_[0-9a-f]{16}$/);
    expect(b.flowId).toMatch(/^flow_[0-9a-f]{16}$/);
    expect(new Set([a.flowId, b.flowId, SHARED]).size).toBe(3);
    for (const flowId of [a.flowId, b.flowId]) {
      const rows = await flowRows(flowId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ revision: 1, applied: 1 });
      expect(JSON.parse(rows[0]?.definition_json ?? "{}")).toMatchObject({
        flowId,
        revision: 1,
        name: "Agent first desk",
        entryStepId: "agent_entry",
      });
      const users = await env.CONFIG_DB.prepare("SELECT kit_id FROM flow_assignment WHERE flow_id = ?").bind(flowId).all<{ kit_id: string }>();
      expect(users.results).toHaveLength(1);
    }
    expect(await assignment(a.kitId)).toBe(a.flowId);
    expect(await assignment(b.kitId)).toBe(b.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    const dashboard = (await (await workerFetch("/v0/dashboard", { headers: { cookie } })).json()) as { flowFork?: boolean };
    expect(dashboard.flowFork).toBe(true);
  });
});

describe("POST /v0/flows/:flowId/delete", () => {
  it("refuses to delete a flow any phone is assigned to, and reports how many", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(SHARED, JSON.stringify(agentFlow("Draft")), new Date().toISOString())
      .run();
    const anonymous = await post(`/v0/flows/${SHARED}/delete`, {}, { cookie: "" });
    expect(anonymous.status).toBe(401);
    const response = await post(`/v0/flows/${SHARED}/delete`, {});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "flow_in_use", phoneCount: 2 });
    expect(await flowRows(SHARED)).toHaveLength(2);
    expect((await flowRows(SHARED))[0]?.definition_json).toBe(before);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await assignment(HALL)).toBe(SHARED);
    const missing = await post("/v0/flows/flow_not_a_flow/delete", {});
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "not_found" });
  });

  it("deletes a flow no phone uses, and does not delete the shared one", async () => {
    await shareHallway();
    const flowId = "flow_unused_flow";
    const created = await post("/v0/flows", { ...agentFlow("Unused"), flowId });
    expect(created.status).toBe(201);
    expect(await flowRows(flowId)).toHaveLength(1);
    const removed = await post(`/v0/flows/${flowId}/delete`, {});
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ flowId, deleted: true });
    expect(await flowRows(flowId)).toHaveLength(0);
    expect(await flowRows(SHARED)).toHaveLength(1);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await assignment(HALL)).toBe(SHARED);
    const gone = await workerFetch(`/v0/flows/${flowId}`, { headers: { cookie } });
    expect(gone.status).toBe(404);
  });

  it("leaves prompt rows and call log rows when a flow is deleted", async () => {
    await shareHallway();
    await env.CONFIG_DB.prepare("INSERT INTO prompt (prompt_id, body) VALUES ('prompt_keep_me', 'Keep this prompt.')").run();
    await env.CONFIG_DB.prepare(
      `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
       VALUES ('call_keep_desk_log_row_00000001', ?, 1, 2, 1, 'out', 'ai', 'AI', 'answered', 3)`,
    )
      .bind(DESK)
      .run();
    const flowId = "flow_unused_logged";
    expect((await post("/v0/flows", { ...agentFlow("Logged"), flowId })).status).toBe(201);
    expect((await post(`/v0/flows/${flowId}/delete`, {})).status).toBe(200);
    const prompt = await env.CONFIG_DB.prepare("SELECT body FROM prompt WHERE prompt_id = 'prompt_keep_me'").first<{ body: string }>();
    expect(prompt?.body).toBe("Keep this prompt.");
    const log = await env.CONFIG_DB.prepare("SELECT kit_id FROM call_log WHERE call_id = 'call_keep_desk_log_row_00000001'").first<{ kit_id: string }>();
    expect(log?.kit_id).toBe(DESK);
    expect(await flowRows(SHARED)).toHaveLength(1);
    await env.CONFIG_DB.prepare("DELETE FROM prompt WHERE prompt_id = 'prompt_keep_me'").run();
    await env.CONFIG_DB.prepare("DELETE FROM call_log WHERE call_id = 'call_keep_desk_log_row_00000001'").run();
  });
});

describe("fork and create edge cases", () => {
  it("refuses to fork a flow this phone already owns alone", async () => {
    const created = await post("/v0/kits", { displayName: "Solo phone", groupId: GROUP, flowId: SHARED });
    expect(created.status).toBe(201);
    const kit = ((await created.json()) as { kit: { kitId: string; flowId: string } }).kit;
    const before = await flowRows(kit.flowId);
    const response = await post(`/v0/kits/${kit.kitId}/flow/fork`, {
      sourceFlowId: kit.flowId,
      baseRevision: 1,
      definition: agentFlow("Solo edit", "SOLO-SHOULD-NOT-FORK"),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "not_shared" });
    expect(await assignment(kit.kitId)).toBe(kit.flowId);
    expect(await flowRows(kit.flowId)).toEqual(before);
    expect(await definitionsContain("SOLO-SHOULD-NOT-FORK")).toBe(false);
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("accepts an unchanged legacy prompt and rejects one that was edited", async () => {
    await shareHallway();
    const legacy = `Answer the desk.\u3164`;
    const stored = JSON.parse(SEEDED) as { steps: { promptText?: string }[] };
    stored.steps[0]!.promptText = legacy;
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ? AND revision = 1")
      .bind(JSON.stringify(stored), SHARED)
      .run();
    const changed = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Changed", `${legacy} more`),
    });
    expect(changed.status).toBe(400);
    expect(await changed.json()).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });
    expect(await assignment(HALL)).toBe(SHARED);
    const kept = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Renamed", legacy),
    });
    expect(kept.status).toBe(201);
    const flowId = ((await kept.json()) as { flowId: string }).flowId;
    const copy = JSON.parse((await flowRows(flowId))[0]?.definition_json ?? "{}") as { name?: string; steps?: { promptText?: string }[] };
    expect(copy.name).toBe("Renamed");
    expect(copy.steps?.[0]?.promptText).toBe(legacy);
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("retries a taken flow id, and drops a partial fork or a partial phone before trying again", async () => {
    await shareHallway();
    const taken = "flow_takenonce0001";
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1)",
    )
      .bind(taken, JSON.stringify({ ...agentFlow("Taken"), flowId: taken }), new Date().toISOString())
      .run();
    const collided = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("After collide", "COLLIDE-FORK-TEXT") },
      { headers: { "x-yy-test-flow-id": taken } },
    );
    expect(collided.status).toBe(201);
    const forkId = ((await collided.json()) as { flowId: string }).flowId;
    expect(forkId).not.toBe(taken);
    expect(await flowRows(taken)).toHaveLength(1);
    expect(await assignment(HALL)).toBe(forkId);
    expect((await flowRows(SHARED)).map((row) => row.definition_json).join("\n")).toBe(SEEDED);
    await env.CONFIG_DB.prepare("DELETE FROM flow_assignment WHERE kit_id = ?").bind(HALL).run();
    await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES (?, ?)").bind(HALL, SHARED).run();
    await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = ?").bind(forkId).run();

    const partial = await post(
      `/v0/kits/${HALL}/flow/fork`,
      { sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("After undo", "UNDO-FORK-TEXT") },
      { headers: { "x-yy-test-fault": "skip-fork-move" } },
    );
    expect(partial.status).toBe(201);
    const undone = ((await partial.json()) as { flowId: string }).flowId;
    const privateFlows = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE flow_id NOT IN (?, ?)")
      .bind(SHARED, taken)
      .all<{ flow_id: string }>();
    expect(privateFlows.results.map((row) => row.flow_id)).toEqual([undone]);
    expect(await assignment(HALL)).toBe(undone);
    expect(await assignment(DESK)).toBe(SHARED);

    const added = await post(
      "/v0/kits",
      { displayName: "Retried phone", groupId: GROUP, flowId: SHARED },
      { headers: { "x-yy-test-fault": "skip-kit-insert" } },
    );
    expect(added.status).toBe(201);
    const kit = ((await added.json()) as { kit: { kitId: string; flowId: string } }).kit;
    const copies = await env.CONFIG_DB.prepare(
      "SELECT flow_id FROM flow_revision WHERE flow_id NOT IN (?, ?, ?) ORDER BY flow_id",
    )
      .bind(SHARED, taken, undone)
      .all<{ flow_id: string }>();
    expect(copies.results.map((row) => row.flow_id)).toEqual([kit.flowId]);
    expect(await assignment(kit.kitId)).toBe(kit.flowId);
    const stamp = await env.CONFIG_DB.prepare("SELECT created_at FROM flow_revision WHERE flow_id = ?").bind(kit.flowId).first<{ created_at: string }>();
    expect(stamp?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.[0-9a-f]{8}$/);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await assignment(HALL)).toBe(undone);
  });

  it("refuses a starter today's rules reject, and copies the newest applied revision rather than a newer draft", async () => {
    const badId = "flow_bad_starter";
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1)",
    )
      .bind(
        badId,
        JSON.stringify({
          schemaVersion: "v0",
          flowId: badId,
          name: "Bad starter",
          revision: 1,
          entryStepId: "out",
          steps: [{ id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }],
        }),
        new Date().toISOString(),
      )
      .run();
    const refused = await post("/v0/kits", { displayName: "Refused phone", groupId: GROUP, flowId: badId });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_message", flowErrors: ["emergency_not_configurable_in_flow"] });
    expect(await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>()).toMatchObject({ count: 1 });

    const starter = "flow_applied_over_draft";
    const applied = { ...agentFlow("Applied name"), flowId: starter };
    const draft = { ...agentFlow("Draft name", "DRAFT-NOT-COPIED"), flowId: starter, revision: 2 };
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1), (?, 2, ?, ?, 0)",
    )
      .bind(starter, JSON.stringify(applied), new Date().toISOString(), starter, JSON.stringify(draft), new Date().toISOString())
      .run();
    const created = await post("/v0/kits", { displayName: "Copied phone", groupId: GROUP, flowId: starter });
    expect(created.status).toBe(201);
    const kit = ((await created.json()) as { kit: { flowId: string } }).kit;
    expect(JSON.parse((await flowRows(kit.flowId))[0]?.definition_json ?? "{}")).toMatchObject({ name: "Applied name", revision: 1 });
    expect((await flowRows(kit.flowId))[0]?.definition_json).not.toContain("DRAFT-NOT-COPIED");
    expect((await flowRows(starter)).map((row) => row.revision)).toEqual([1, 2]);
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("does not point a phone at a flow that delete removes, including when the two race", async () => {
    await shareHallway();
    const gone = "flow_deleted_first";
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1)",
    )
      .bind(gone, JSON.stringify({ ...agentFlow("Gone"), flowId: gone }), new Date().toISOString())
      .run();
    expect((await post(`/v0/flows/${gone}/delete`, {})).status).toBe(200);
    const late = await post(`/v0/kits/${HALL}/flow`, { flowId: gone });
    expect(late.status).toBe(404);
    expect(await late.json()).toMatchObject({ error: "not_found" });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await flowRows(gone)).toHaveLength(0);

    for (let index = 0; index < 8; index += 1) {
      const id = `flow_race_${index}`;
      await env.CONFIG_DB.prepare(
        "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1)",
      )
        .bind(id, JSON.stringify({ ...agentFlow("Race"), flowId: id }), new Date().toISOString())
        .run();
      const [removed, assigned] = await Promise.all([
        post(`/v0/flows/${id}/delete`, {}),
        post(`/v0/kits/${DESK}/flow`, { flowId: id }),
      ]);
      const rows = await flowRows(id);
      const where = await assignment(DESK);
      if (where === id) {
        expect(rows.length).toBeGreaterThan(0);
        expect(assigned.status).toBe(200);
        expect(removed.status).toBe(409);
        expect((await post(`/v0/kits/${DESK}/flow`, { flowId: SHARED })).status).toBe(200);
      } else {
        expect(where).toBe(SHARED);
        expect(rows).toHaveLength(0);
        expect(assigned.status).toBe(404);
      }
      expect(await assignment(HALL)).toBe(SHARED);
    }
    expect(await assignment(DESK)).toBe(SHARED);
  });

  it("reads a fork body at FLOW_BODY_MAX and refuses one more byte before writing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const sized = (length: number) => {
      const marker = "PROMPT_PAD";
      const skeleton = JSON.stringify({ sourceFlowId: SHARED, baseRevision: 1, definition: agentFlow("Pad", marker) });
      return skeleton.replace(marker, "p".repeat(length - (skeleton.length - marker.length)));
    };
    const atCap = await post(`/v0/kits/${HALL}/flow/fork`, sized(FLOW_BODY_MAX));
    expect(atCap.status).toBe(400);
    expect(await atCap.json()).toMatchObject({ error: "invalid_message", flowErrors: expect.arrayContaining(["invalid_prompt_text"]) });
    const over = await post(`/v0/kits/${HALL}/flow/fork`, sized(FLOW_BODY_MAX + 1));
    expect(over.status).toBe(400);
    const overBody = (await over.json()) as { error?: string; flowErrors?: unknown };
    expect(overBody.error).toBe("invalid_message");
    expect(overBody.flowErrors).toBeUndefined();
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
  });
});

describe("forked prompt on a call", () => {
  const GEMINI_WSS =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
  const TABLE = "Synthetic adult desk assistant for an offline contract test. Stay on ordinary front-desk questions.";

  function installProvider(): { received: string[] }[] {
    network.resetHandlers();
    const clients: { received: string[] }[] = [];
    const connect = (url: string) =>
      ws.link(url).addEventListener("connection", ({ client }) => {
        const received: string[] = [];
        clients.push({ received });
        client.addEventListener("message", (event) => {
          const text = String(event.data);
          received.push(text);
          if (text.includes("setup")) client.send(JSON.stringify({ setupComplete: {} }));
        });
        client.send("{\"ignored\":true}");
      });
    network.use(
      connect(GEMINI_WSS),
      connect("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"),
    );
    return clients;
  }

  function instruction(clients: { received: string[] }[]): string {
    const raw = clients.at(-1)?.received.find((line) => line.includes("systemInstruction")) ?? "";
    const parsed = JSON.parse(raw) as { setup?: { systemInstruction?: { parts?: { text?: string }[] } } };
    const text = parsed.setup?.systemInstruction?.parts?.[0]?.text ?? "";
    // These flows set no language, so the Worker adds the English line after the owner's prompt. Strip it here.
    const suffix = `\n\n${standingInstructions("en-US")}`;
    expect(text.endsWith(suffix)).toBe(true);
    // Before it, the Worker tells the AI the local date and time when the call started. Strip that line too.
    const withoutLanguage = text.slice(0, -suffix.length);
    const timeLine = /\n\nWhen this call started it was [^\n]+ where the caller is\.$/;
    expect(withoutLanguage).toMatch(timeLine);
    return withoutLanguage.replace(timeLine, "");
  }

  async function place(kitId: string, token: string, generation: number, intentId: string): Promise<{ socket: WebSocket; clients: { received: string[] }[] }> {
    const clients = installProvider();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://operators.invalid/v0/device/socket", { headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` } }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    if (!response.webSocket) throw new Error(`socket status ${response.status}`);
    const socket = response.webSocket;
    socket.accept();
    const seen: string[] = [];
    const waiters: ((value: string) => void)[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const waiter = waiters.shift();
      if (waiter) waiter(event.data);
      else seen.push(event.data);
    });
    const until = async (needle: string) => {
      const started = Date.now();
      while (Date.now() - started < 8_000) {
        const queued = seen.shift();
        const message = queued ?? await new Promise<string>((resolve) => waiters.push(resolve));
        if (message.includes(needle)) return;
      }
      throw new Error(`timed out waiting for ${needle}`);
    };
    socket.send(JSON.stringify({ v: 0, type: "hello", credentialGeneration: generation, contractRevision: CONTRACT_REVISION }));
    await until("socket_ready");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId }));
    const stub = env.KIT_PRESENCE.getByName(kitId);
    const started = Date.now();
    let recorded = false;
    while (Date.now() - started < 15_000) {
      recorded = await runInDurableObject(stub, (instance, state) => {
        const link = (instance as unknown as { link: { pendingBind: { intentId: string } | null; boundIntentId: string | null } }).link;
        if (link.pendingBind?.intentId === intentId || link.boundIntentId === intentId) return true;
        const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
        const parsed = (rows[0] ? JSON.parse(String(rows[0].state_json)) : {}) as { pendingAttempt?: { intentId?: string } | null };
        return parsed.pendingAttempt?.intentId === intentId;
      });
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!recorded) throw new Error(`offhook ${intentId} was not recorded`);
    await runDurableObjectAlarm(stub);
    await until("\"agentReady\":true");
    return { socket, clients };
  }

  it("sends the forked prompt to that phone and the shared prompt to the phone still on the source", async () => {
    await shareHallway();
    const forked = await post(`/v0/kits/${HALL}/flow/fork`, {
      sourceFlowId: SHARED,
      baseRevision: 1,
      definition: agentFlow("Hallway call", "HALLWAY-CALL-PROMPT"),
    });
    expect(forked.status).toBe(201);
    expect((await post(`/v0/kits/${HALL}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    expect((await post(`/v0/kits/${DESK}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const hallMint = (await (await post(`/v0/kits/${HALL}/device-credential`, {})).json()) as { token: string; generation: number };
    const deskMint = (await (await post(`/v0/kits/${DESK}/device-credential`, {})).json()) as { token: string; generation: number };
    const hallCall = await place(HALL, hallMint.token, hallMint.generation, "intent_hall_fork");
    expect(instruction(hallCall.clients)).toBe("HALLWAY-CALL-PROMPT");
    hallCall.socket.close(1000, "done");
    const deskCall = await place(DESK, deskMint.token, deskMint.generation, "intent_desk_shared");
    expect(instruction(deskCall.clients)).toBe(TABLE);
    expect(deskCall.clients.at(-1)?.received.join("\n")).not.toContain("HALLWAY-CALL-PROMPT");
    deskCall.socket.close(1000, "done");
    expect(await assignment(HALL)).not.toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
  });
});

describe("POST /v0/kits/:kitId/flow/new", () => {
  it("mints a flow for one phone that shares, and leaves the shared flow and its other phone", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const response = await post(`/v0/kits/${HALL}/flow/new`, {
      expectedFlowId: SHARED,
      definition: agentFlow("Hallway copy", "NEW-ON-HALLWAY"),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string; revision: number; kitId: string };
    expect(body).toMatchObject({ revision: 1, kitId: HALL });
    expect(body.flowId).toMatch(/^flow_[0-9a-f]{16}$/);
    expect(body.flowId).not.toBe(SHARED);
    expect(await assignment(HALL)).toBe(body.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    const copy = await flowRows(body.flowId);
    expect(copy).toEqual([expect.objectContaining({ revision: 1, applied: 1 })]);
    expect(JSON.parse(copy[0]?.definition_json ?? "{}")).toMatchObject({
      flowId: body.flowId,
      revision: 1,
      name: "Hallway copy",
      steps: [{ promptText: "NEW-ON-HALLWAY" }],
    });
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "flow_created_for_kit");
    expect(logged).toEqual([expect.objectContaining({ event: "flow_created_for_kit", kitId: HALL })]);
    expect(Object.keys(logged[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(lines.join("\n")).not.toContain("NEW-ON-HALLWAY");
    expect(await auditEvents()).toContain("flow_created_for_kit");
  });

  it("mints a flow for a phone that is already alone, and leaves that flow with no phones", async () => {
    const created = await post("/v0/kits", { displayName: "Porch alone", groupId: GROUP, flowId: SHARED });
    expect(created.status).toBe(201);
    const kit = ((await created.json()) as { kit: { kitId: string; flowId: string } }).kit;
    const before = await flowRows(kit.flowId);
    const response = await post(`/v0/kits/${kit.kitId}/flow/new`, {
      expectedFlowId: kit.flowId,
      definition: agentFlow("Porch next", "ALONE-NEW"),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string };
    expect(body.flowId).not.toBe(kit.flowId);
    expect(await assignment(kit.kitId)).toBe(body.flowId);
    expect(await flowRows(kit.flowId)).toEqual(before);
    const still = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_assignment WHERE flow_id = ?")
      .bind(kit.flowId)
      .first<{ count: number }>();
    expect(still?.count).toBe(0);
    expect((await flowRows(body.flowId))[0]?.definition_json).toContain("ALONE-NEW");
  });

  it("leaves a pending draft on the flow a lone phone leaves", async () => {
    const created = await post("/v0/kits", { displayName: "Draft porch", groupId: GROUP, flowId: SHARED });
    expect(created.status).toBe(201);
    const kit = ((await created.json()) as { kit: { kitId: string; flowId: string } }).kit;
    await insertRevision(kit.flowId, 2, agentFlow("Pending", "DRAFT-STAYS-BEHIND"), 0);
    const response = await post(`/v0/kits/${kit.kitId}/flow/new`, {
      expectedFlowId: kit.flowId,
      definition: agentFlow("Moved on", "ON-THE-NEW-FLOW"),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string };
    const left = await flowRows(kit.flowId);
    expect(left.map((row) => [row.revision, row.applied])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    expect(left[1]?.definition_json).toContain("DRAFT-STAYS-BEHIND");
    expect(left[0]?.definition_json).not.toContain("ON-THE-NEW-FLOW");
    expect((await flowRows(body.flowId))[0]?.definition_json).toContain("ON-THE-NEW-FLOW");
    expect((await flowRows(body.flowId))[0]?.definition_json).not.toContain("DRAFT-STAYS-BEHIND");
    expect(await assignment(kit.kitId)).toBe(body.flowId);
  });

  it("refuses when the phone is no longer on expectedFlowId, and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const response = await post(`/v0/kits/${HALL}/flow/new`, {
      expectedFlowId: "flow_other_flow",
      definition: agentFlow("Wrong phone", "SHOULD-NOT-LAND"),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "fork_conflict", currentFlowId: SHARED });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    expect(await definitionsContain("SHOULD-NOT-LAND")).toBe(false);
  });

  it("lets the first of two new flows win and leaves the second with nothing of its own", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const path = `/v0/kits/${HALL}/flow/new`;
    const [first, second] = await Promise.all([
      post(path, { expectedFlowId: SHARED, definition: agentFlow("Race A", "NEW-RACE-ALPHA") }),
      post(path, { expectedFlowId: SHARED, definition: agentFlow("Race B", "NEW-RACE-BETA") }),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const winner = first.status === 201 ? first : second;
    const loser = first.status === 201 ? second : first;
    const won = (await winner.json()) as { flowId: string };
    expect(won).toMatchObject({ revision: 1, kitId: HALL });
    expect(await loser.json()).toMatchObject({ error: "fork_conflict", currentFlowId: won.flowId });
    expect(await assignment(HALL)).toBe(won.flowId);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    const copies = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE flow_id != ?").bind(SHARED).all<{ flow_id: string }>();
    expect(copies.results.map((row) => row.flow_id)).toEqual([won.flowId]);
    const kept = (JSON.parse((await flowRows(won.flowId))[0]?.definition_json ?? "{}") as { steps?: { promptText?: string }[] }).steps?.[0]?.promptText;
    expect(kept === "NEW-RACE-ALPHA" || kept === "NEW-RACE-BETA").toBe(true);
    const dropped = kept === "NEW-RACE-ALPHA" ? "NEW-RACE-BETA" : "NEW-RACE-ALPHA";
    expect(await definitionsContain(dropped)).toBe(false);
  });

  it("refuses an oversize body and an oversize stored definition, and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const step = (id: string, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: null,
      promptText,
    });
    let requestBody = "";
    for (let length = PAD_PROMPT_CHARS - 200; length <= PAD_PROMPT_CHARS + 200 && requestBody === ""; length += 10) {
      const definition = {
        schemaVersion: "v0",
        flowId: SHARED,
        name: "Pad",
        revision: 1,
        entryStepId: "s0",
        steps: Array.from({ length: 11 }, (_, index) => step(`s${index}`, "p".repeat(length))),
      };
      const body = JSON.stringify({ expectedFlowId: SHARED, definition });
      const stored = JSON.stringify({ ...definition, flowId: `flow_${"a".repeat(16)}` });
      if (new TextEncoder().encode(body).byteLength <= FLOW_BODY_MAX && new TextEncoder().encode(stored).byteLength > FLOW_DEFINITION_MAX) {
        requestBody = body;
      }
    }
    expect(requestBody.length).toBeGreaterThan(0);
    const stored = await post(`/v0/kits/${HALL}/flow/new`, requestBody);
    expect(stored.status).toBe(400);
    expect(await stored.json()).toMatchObject({ error: "flow_too_large" });
    const skeleton = JSON.stringify({ expectedFlowId: SHARED, definition: agentFlow("Pad", "PROMPT_PAD") });
    const over = skeleton.replace("PROMPT_PAD", "p".repeat(FLOW_BODY_MAX + 1 - (skeleton.length - "PROMPT_PAD".length)));
    const unread = await post(`/v0/kits/${HALL}/flow/new`, over);
    expect(unread.status).toBe(400);
    const unreadBody = (await unread.json()) as { error?: string; flowErrors?: unknown };
    expect(unreadBody.error).toBe("invalid_message");
    expect(unreadBody.flowErrors).toBeUndefined();
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
    const copies = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id != ?")
      .bind(SHARED)
      .first<{ count: number }>();
    expect(copies?.count).toBe(0);
  });

  it("rejects a definition the flow rules reject, and writes nothing", async () => {
    await shareHallway();
    const before = await sourceDefinition();
    const response = await post(`/v0/kits/${HALL}/flow/new`, {
      expectedFlowId: SHARED,
      definition: {
        schemaVersion: "v0",
        flowId: SHARED,
        name: "Emergency",
        revision: 1,
        entryStepId: "out",
        steps: [{ id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }],
      },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_message", flowErrors: ["emergency_not_configurable_in_flow"] });
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await sourceDefinition()).toBe(before);
  });

  it("reports an unknown phone as not_found and writes nothing", async () => {
    const before = await sourceDefinition();
    const response = await post("/v0/kits/kit_missing_phone/flow/new", {
      expectedFlowId: SHARED,
      definition: agentFlow("Missing", "MISSING-NEW"),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
    expect(await sourceDefinition()).toBe(before);
    expect(await definitionsContain("MISSING-NEW")).toBe(false);
  });

  it("refuses a caller who is not the signed-in operator and writes nothing", async () => {
    await shareHallway();
    const body = { expectedFlowId: SHARED, definition: agentFlow("Nope", "NO-SESSION") };
    for (const response of [
      await post(`/v0/kits/${HALL}/flow/new`, body, { cookie: "" }),
      await post(`/v0/kits/${HALL}/flow/new`, body, { origin: "https://evil.example" }),
      await post(`/v0/kits/${HALL}/flow/new`, body, { csrf: false }),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await definitionsContain("NO-SESSION")).toBe(false);
  });

  it("P1: copying onto a shared phone leaves the other phone's pending draft, and Apply still publishes it", async () => {
    await shareHallway();
    const porchFlow = "flow_porch_flow";
    const porchKit = "kit_porch_phone01";
    await insertRevision(porchFlow, 1, agentFlow("Porch", "PORCH-APPLIED-PROMPT"), 1);
    await addKit(porchKit, "Porch", porchFlow);
    await insertRevision(SHARED, 2, agentFlow("Agent first desk", "DESK-PENDING-PROMPT", "DESK-PENDING-LABEL"), 0);
    const shared = await flowRows(SHARED);
    const porch = await flowRows(porchFlow);
    const copied = JSON.parse(porch[0]?.definition_json ?? "{}") as Record<string, unknown>;
    const response = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: copied });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string };
    expect(Object.keys(body).sort()).toEqual(["contractRevision", "contractVersion", "flowId", "kitId", "revision"]);
    expect(await flowRows(SHARED)).toEqual(shared);
    expect(await flowRows(porchFlow)).toEqual(porch);
    expect(await assignment(DESK)).toBe(SHARED);
    expect(await assignment(porchKit)).toBe(porchFlow);
    expect(await assignment(HALL)).toBe(body.flowId);
    const dashboard = await workerFetch("/v0/dashboard", { headers: { cookie, origin: ORIGIN } });
    expect(dashboard.status).toBe(200);
    const flows = ((await dashboard.json()) as { flows: { flowId: string; draft: { revision?: number } | null }[] }).flows;
    const sharedView = flows.find((flow) => flow.flowId === SHARED);
    expect(sharedView?.draft?.revision).toBe(2);
    expect(JSON.stringify(sharedView?.draft)).toContain("DESK-PENDING-LABEL");
    expect(JSON.parse((await flowRows(body.flowId))[0]?.definition_json ?? "{}")).toMatchObject({
      flowId: body.flowId,
      revision: 1,
      name: "Porch",
    });
    expect(await definitionsContain("DESK-PENDING-PROMPT")).toBe(true);
    expect((await post(`/v0/flows/${SHARED}/apply`, { revision: 2 })).status).toBe(200);
  });

  it("P3: a stored definition at FLOW_DEFINITION_MAX is kept, and one byte more is refused", async () => {
    await shareHallway();
    const step = (id: string, promptText: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: null,
      promptText,
    });
    const make = (tail: number) => ({
      schemaVersion: "v0",
      flowId: SHARED,
      name: "Sized",
      revision: 1,
      entryStepId: "s0",
      steps: [...Array.from({ length: 10 }, (_, index) => step(`s${index}`, "p".repeat(PAD_PROMPT_CHARS))), step("s10", "q".repeat(tail))],
    });
    const storedSize = (definition: Record<string, unknown>) => {
      const id = `flow_${"0".repeat(16)}`;
      const validated = validateFlow({ ...definition, flowId: id, revision: 1 });
      if (!validated.ok) throw new Error("sized definition did not validate");
      return definitionBytes(JSON.stringify({ ...validated.flow, flowId: id, revision: 1 }));
    };
    const sized = (target: number) => {
      const base = storedSize(make(1));
      const tail = 1 + (target - base);
      expect(tail).toBeGreaterThan(0);
      expect(tail).toBeLessThanOrEqual(AGENT_PROMPT_LIMITS.maxChars);
      const definition = make(tail);
      expect(storedSize(definition)).toBe(target);
      return definition;
    };
    const kept = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: sized(FLOW_DEFINITION_MAX) });
    expect(kept.status).toBe(201);
    const keptBody = (await kept.json()) as { flowId: string };
    const stored = (await flowRows(keptBody.flowId))[0]?.definition_json ?? "";
    expect(definitionBytes(stored)).toBe(FLOW_DEFINITION_MAX);
    const postBack = await post("/v0/flows", { ...(JSON.parse(stored) as Record<string, unknown>), baseRevision: 1 });
    expect(postBack.status).toBe(201);
    await env.CONFIG_DB.prepare("UPDATE flow_assignment SET flow_id = ? WHERE kit_id = ?").bind(SHARED, HALL).run();
    const over = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: sized(FLOW_DEFINITION_MAX + 1) });
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ error: "flow_too_large" });
    expect(await assignment(HALL)).toBe(SHARED);
    const extras = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE flow_id NOT IN (?, ?)").bind(SHARED, keptBody.flowId).all();
    expect(extras.results).toEqual([]);
  });

  it("P4: a taken id is retried, including the phone's own flow and an id held only by an assignment", async () => {
    await shareHallway();
    const taken = "flow_takennew00001";
    await insertRevision(taken, 1, agentFlow("Taken"), 1);
    const takenRows = await flowRows(taken);
    const first = await post(
      `/v0/kits/${HALL}/flow/new`,
      { expectedFlowId: SHARED, definition: agentFlow("After collide", "COLLIDE-NEW") },
      { headers: { "x-yy-test-flow-id": taken } },
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { flowId: string };
    expect(firstBody.flowId).not.toBe(taken);
    expect(await flowRows(taken)).toEqual(takenRows);
    // Each attempt's row carries its own stamp, so the retry's cleanup can never match the taken row, even when both
    // were stored in the same millisecond.
    const newStamp = await env.CONFIG_DB.prepare("SELECT created_at FROM flow_revision WHERE flow_id = ?").bind(firstBody.flowId).first<{ created_at: string }>();
    expect(newStamp?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.[0-9a-f]{8}$/);
    expect(await assignment(HALL)).toBe(firstBody.flowId);
    const shared = await flowRows(SHARED);
    const own = await post(
      `/v0/kits/${DESK}/flow/new`,
      { expectedFlowId: SHARED, definition: agentFlow("Own id", "OWN-ID") },
      { headers: { "x-yy-test-flow-id": SHARED } },
    );
    expect(own.status).toBe(201);
    const ownBody = (await own.json()) as { flowId: string };
    expect(ownBody.flowId).not.toBe(SHARED);
    expect(await flowRows(SHARED)).toEqual(shared);
    const assignOnly = "flow_assignonly0001";
    await addKit("kit_assign_only01", "Assign only", assignOnly);
    await addKit("kit_assign_mover1", "Mover", SHARED);
    const third = await post(
      "/v0/kits/kit_assign_mover1/flow/new",
      { expectedFlowId: SHARED, definition: agentFlow("Third", "THIRD") },
      { headers: { "x-yy-test-flow-id": assignOnly } },
    );
    expect(third.status).toBe(201);
    const thirdBody = (await third.json()) as { flowId: string };
    expect(thirdBody.flowId).not.toBe(assignOnly);
    expect(await flowRows(assignOnly)).toEqual([]);
  });

  it("P5: a split batch is cleaned up and the next id is used", async () => {
    await shareHallway();
    let calls = 0;
    const wrapped = envWith({}, async (real, statements) => {
      calls += 1;
      if (calls === 1 && statements.length === 2) {
        return real.batch([statements[0]!, real.prepare("SELECT 1 WHERE 0")]);
      }
      return real.batch(statements);
    });
    const response = await post(
      `/v0/kits/${HALL}/flow/new`,
      { expectedFlowId: SHARED, definition: agentFlow("Split", "SPLIT-ONCE") },
      { env: wrapped },
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { flowId: string };
    const ids = await env.CONFIG_DB.prepare("SELECT DISTINCT flow_id FROM flow_revision WHERE flow_id != ?").bind(SHARED).all<{ flow_id: string }>();
    expect(ids.results.map((row) => row.flow_id)).toEqual([body.flowId]);
    expect(await assignment(HALL)).toBe(body.flowId);
    expect(calls).toBe(2);
  });

  it("P6: a bad body or a bad definition is 400 and writes nothing, even for an unknown phone", async () => {
    await shareHallway();
    const shared = await flowRows(SHARED);
    const definition = agentFlow("Bad body", "BAD-BODY-MARKER");
    const cases: [unknown, string?][] = [
      [{ expectedFlowId: SHARED, definition, sourceFlowId: SHARED }],
      [{ definition }],
      [{ expectedFlowId: 42, definition }],
      [{ expectedFlowId: "Flow-Bad", definition }],
      [[]],
      ["not json"],
      [{ expectedFlowId: SHARED }],
      [{ expectedFlowId: SHARED, definition: { schemaVersion: "nope" } }, "kit_missing_phone"],
      [{ expectedFlowId: "flow_other_flow", definition: { schemaVersion: "nope" } }],
    ];
    for (const [body, kitId] of cases) {
      const response = await post(`/v0/kits/${kitId ?? HALL}/flow/new`, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_message" });
    }
    expect(await flowRows(SHARED)).toEqual(shared);
    const extras = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE flow_id != ?").bind(SHARED).all();
    expect(extras.results).toEqual([]);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await auditEvents()).toEqual([]);
  });

  it("P7: a phone with no assignment is fork_conflict with currentFlowId null", async () => {
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, 'Bare', ?, 0, 'unknown')",
    )
      .bind("kit_unassigned01", GROUP)
      .run();
    const response = await post("/v0/kits/kit_unassigned01/flow/new", {
      expectedFlowId: SHARED,
      definition: agentFlow("Bare", "BARE-NEW"),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "fork_conflict", currentFlowId: null });
    expect(await definitionsContain("BARE-NEW")).toBe(false);
  });

  it("P8: success records flow_created_for_kit, and a 409 records flow_conflict", async () => {
    await shareHallway();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const ok = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: agentFlow("Logged", "LOGGED-PROMPT") });
    expect(ok.status).toBe(201);
    expect(await auditEvents()).toEqual(["flow_created_for_kit"]);
    const conflict = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: agentFlow("Logged", "CONFLICT-PROMPT") });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as Record<string, unknown>;
    expect(Object.keys(conflictBody).sort()).toEqual(["contractRevision", "contractVersion", "currentFlowId", "error"]);
    expect(conflictBody.error).toBe("fork_conflict");
    expect(await auditEvents()).toEqual(["flow_created_for_kit", "flow_conflict"]);
    const missing = await post("/v0/kits/kit_missing_phone/flow/new", {
      expectedFlowId: SHARED,
      definition: agentFlow("Logged", "MISSING-PROMPT"),
    });
    expect(missing.status).toBe(404);
    expect(await auditEvents()).toEqual(["flow_created_for_kit", "flow_conflict"]);
    expect(lines.join("\n")).not.toMatch(/LOGGED-PROMPT|CONFLICT-PROMPT|MISSING-PROMPT/);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const created = parsed.find((line) => line.event === "flow_created_for_kit");
    const refused = parsed.find((line) => line.event === "flow_conflict");
    expect(Object.keys(created ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(Object.keys(refused ?? {}).sort()).toEqual(["at", "event"]);
  });

  it("P12: a phone not on expectedFlowId makes the batch write nothing, in one batch call", async () => {
    await shareHallway();
    let calls = 0;
    const changes: (number | undefined)[][] = [];
    const wrapped = envWith({}, async (real, statements) => {
      calls += 1;
      const results = await real.batch(statements);
      changes.push(results.map((result) => result.meta?.changes));
      return results;
    });
    const response = await post(
      `/v0/kits/${HALL}/flow/new`,
      { expectedFlowId: "flow_other_flow", definition: agentFlow("Not here", "NOT-HERE") },
      { env: wrapped },
    );
    expect(response.status).toBe(409);
    expect(calls).toBe(1);
    expect(changes).toEqual([[0, 0]]);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await definitionsContain("NOT-HERE")).toBe(false);
  });

  it("P13: an assignment whose phone is gone is not_found and writes nothing", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES (?, ?)").bind("kit_ghost_phone01", SHARED).run();
    const response = await post("/v0/kits/kit_ghost_phone01/flow/new", {
      expectedFlowId: SHARED,
      definition: agentFlow("Ghost", "GHOST-NEW"),
    });
    expect(response.status).toBe(404);
    expect(await assignment("kit_ghost_phone01")).toBe(SHARED);
    expect(await definitionsContain("GHOST-NEW")).toBe(false);
  });

  it("refuses a since-banned prompt character on Copy from… and on a starter copy, and names only that step", async () => {
    await shareHallway();
    const legacy = agentFlow("Legacy");
    legacy.steps = [
      {
        id: "agent_entry",
        type: "agent",
        promptId: "prompt_adult_desk",
        maxDurationMs: 300000,
        nextStepId: "agent_ok",
        promptText: `Keep this\u3164prompt`,
      },
      {
        id: "agent_ok",
        type: "agent",
        promptId: "prompt_adult_desk",
        maxDurationMs: 300000,
        nextStepId: null,
        promptText: "A clean prompt",
      },
    ];
    await insertRevision("flow_legacy_prompt", 1, legacy, 1);
    const definition = JSON.parse((await flowRows("flow_legacy_prompt"))[0]?.definition_json ?? "{}") as Record<string, unknown>;
    const promptKeys = ["contractRevision", "contractVersion", "error", "flowErrors", "stepIds"];
    const copied = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition });
    expect(copied.status).toBe(400);
    const copiedBody = (await copied.json()) as Record<string, unknown>;
    expect(Object.keys(copiedBody).sort()).toEqual(promptKeys);
    expect(copiedBody).toMatchObject({
      error: "invalid_message",
      flowErrors: ["invalid_prompt_text"],
      stepIds: ["agent_entry"],
    });
    expect(JSON.stringify(copiedBody)).not.toContain("A clean prompt");
    expect(JSON.stringify(copiedBody)).not.toContain("\u3164");
    expect(await assignment(HALL)).toBe(SHARED);
    const before = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    const starter = await post("/v0/kits", { displayName: "Legacy starter", groupId: GROUP, flowId: "flow_legacy_prompt" });
    expect(starter.status).toBe(400);
    const starterBody = (await starter.json()) as Record<string, unknown>;
    expect(Object.keys(starterBody).sort()).toEqual(promptKeys);
    expect(starterBody).toMatchObject({
      error: "invalid_message",
      flowErrors: ["invalid_prompt_text"],
      stepIds: ["agent_entry"],
    });
    expect(JSON.stringify(starterBody)).not.toContain("A clean prompt");
    const after = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
    const kept = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_revision WHERE definition_json LIKE '%' || ? || '%'")
      .bind("\u3164")
      .all<{ flow_id: string }>();
    expect(kept.results.map((row) => row.flow_id)).toEqual(["flow_legacy_prompt"]);

    const labeled = agentFlow("Labeled", `Keep this\u3164prompt`, "");
    await insertRevision("flow_legacy_label", 1, labeled, 1);
    const labelKeys = ["contractRevision", "contractVersion", "error", "flowErrors"];
    const labelDefinition = JSON.parse((await flowRows("flow_legacy_label"))[0]?.definition_json ?? "{}") as Record<string, unknown>;
    const labelNew = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: labelDefinition });
    expect(labelNew.status).toBe(400);
    const labelNewBody = (await labelNew.json()) as Record<string, unknown>;
    expect(Object.keys(labelNewBody).sort()).toEqual(labelKeys);
    expect(labelNewBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_label"] });
    const labelStarter = await post("/v0/kits", { displayName: "Labeled starter", groupId: GROUP, flowId: "flow_legacy_label" });
    expect(labelStarter.status).toBe(400);
    const labelStarterBody = (await labelStarter.json()) as Record<string, unknown>;
    expect(Object.keys(labelStarterBody).sort()).toEqual(labelKeys);
    expect(labelStarterBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_label"] });
    expect(await assignment(HALL)).toBe(SHARED);
  });

  it("T3: when every attempt splits, the 409 names the same flow, and one retry then succeeds", async () => {
    await shareHallway();
    let calls = 0;
    const wrapped = envWith({}, async (real, statements) => {
      calls += 1;
      if (statements.length === 2) return real.batch([statements[0]!, real.prepare("SELECT 1 WHERE 0")]);
      return real.batch(statements);
    });
    const response = await post(
      `/v0/kits/${HALL}/flow/new`,
      { expectedFlowId: SHARED, definition: agentFlow("Retry", "RETRY-ONCE") },
      { env: wrapped },
    );
    expect(response.status).toBe(409);
    const refused = (await response.json()) as Record<string, unknown>;
    expect(refused).toMatchObject({ error: "fork_conflict", currentFlowId: SHARED });
    expect(Object.keys(refused).sort()).toEqual(["contractRevision", "contractVersion", "currentFlowId", "error"]);
    expect(calls).toBe(4);
    const stray = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id != ?")
      .bind(SHARED)
      .first<{ count: number }>();
    expect(stray?.count).toBe(0);
    expect(await assignment(HALL)).toBe(SHARED);
    expect(await auditEvents()).toEqual(["flow_conflict"]);
    const retry = await post(`/v0/kits/${HALL}/flow/new`, { expectedFlowId: SHARED, definition: agentFlow("Retry", "RETRY-ONCE") });
    expect(retry.status).toBe(201);
    expect(await assignment(HALL)).not.toBe(SHARED);
  });
});
