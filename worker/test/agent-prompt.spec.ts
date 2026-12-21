import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ws } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import worker from "../backend/src/index";
import { definitionWithAgentPrompt } from "../backend/src/http/agent-prompt";
import { FLOW_BODY_MAX, FLOW_DEFINITION_MAX, FLOW_DEFINITION_REVISION, PROMPT_BODY_MAX, flowDefinitionJson } from "../backend/src/http/body-limits";
import { CSRF_HEADER } from "../shared/contracts/auth";
import {
  AGENT_PROMPT_LIMITS,
  agentPromptText,
  promptBodyForCall,
  resavedAgentPromptText,
  storedAgentPromptText,
} from "../shared/contracts/agent-prompt";
import { CONTRACT_REVISION } from "../shared/contracts/version";
import { validateFlow } from "../shared/schema/flow";
import { network } from "./network";
import { BACKGROUND_AUDIO_INSTRUCTION, standingInstructions } from "../backend/src/provider/gemini-live";

/** The prompt without the background-audio line that ends every setup's system instruction. */
const withoutBackgroundLine = (text: string) => text.slice(0, text.length - BACKGROUND_AUDIO_INSTRUCTION.length - 2);

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const FLOW_ID = "flow_agent_first_desk";
const STEP_ID = "agent_entry";
const PUBLISHED =
  "Synthetic adult desk assistant for an offline contract test. Stay on ordinary front-desk questions.";
const EDITED = "Answer ordinary front-desk questions in one or two sentences.";
const SEEDED = `{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}`;
/** The highest `maxChars` that has shipped. Raise it when the cap ships higher; never lower it. */
const HIGHEST_SHIPPED_MAX_CHARS = 30_000;
const GEMINI_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

let cookie = "";

function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`https://operators.invalid${path}`, init), env, ctx).then(async (response) => {
    await waitOnExecutionContext(ctx);
    return response;
  });
}

function post(path: string, body: unknown, init: { cookie?: string; origin?: string; csrf?: boolean } = {}): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (init.origin !== "") headers.set("origin", init.origin ?? ORIGIN);
  if (init.csrf !== false) headers.set(CSRF_HEADER, "1");
  const session = init.cookie === undefined ? cookie : init.cookie;
  if (session) headers.set("cookie", session);
  return workerFetch(path, { method: "POST", headers, body: JSON.stringify(body) });
}

/** Posts `raw` exactly as given, so a test controls every byte of the body. */
function postRaw(path: string, raw: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: "1", cookie });
  return workerFetch(path, { method: "POST", headers, body: raw });
}

function authed(path: string): Promise<Response> {
  return workerFetch(path, { headers: { cookie } });
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function latestDefinition(flowId: string): Promise<string> {
  const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision DESC LIMIT 1")
    .bind(flowId)
    .first<{ definition_json: string }>();
  return row?.definition_json ?? "";
}

async function revisionCount(flowId: string): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id = ?").bind(flowId).first<{ count: number }>();
  return row?.count ?? 0;
}

/** Stores `flow` as revision 1, applied, without the size cap of `POST /v0/flows`. */
async function seedApplied(flow: { flowId: string }): Promise<void> {
  await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1)")
    .bind(flow.flowId, JSON.stringify(flow), new Date().toISOString())
    .run();
}

/** `count` play steps after `first`, each with a full 500-emoji line and a full 40-emoji label. */
function emojiPlaySteps(count: number, first = 0): Record<string, unknown>[] {
  const id = (index: number) => `play_${String(index).padStart(2, "0")}`;
  return Array.from({ length: count }, (_, offset) => ({
    id: id(first + offset),
    type: "play",
    label: "🙂".repeat(40),
    text: "😀".repeat(500),
    nextStepId: offset === count - 1 ? null : id(first + offset + 1),
  }));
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

async function appliedDefinition(flowId = FLOW_ID): Promise<string> {
  const row = await env.CONFIG_DB.prepare(
    "SELECT definition_json FROM flow_revision WHERE flow_id = ? AND applied = 1 ORDER BY revision DESC LIMIT 1",
  )
    .bind(flowId)
    .first<{ definition_json: string }>();
  return row?.definition_json ?? "";
}

async function promptBody(): Promise<string> {
  const row = await env.CONFIG_DB.prepare("SELECT body FROM prompt WHERE prompt_id = ?")
    .bind("prompt_adult_desk")
    .first<{ body: string }>();
  return row?.body ?? "";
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
  const created = await workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(created.status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, { cookie: "" });
  expect(logged.status).toBe(200);
  cookie = logged.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toContain("=");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id != ? OR revision > 1").bind(FLOW_ID).run();
  await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ?, applied = 1 WHERE flow_id = ? AND revision = 1")
    .bind(SEEDED, FLOW_ID)
    .run();
  await env.CONFIG_DB.prepare("UPDATE prompt SET body = ? WHERE prompt_id = ?").bind(PUBLISHED, "prompt_adult_desk").run();
  await env.CONFIG_DB.prepare("DELETE FROM prompt WHERE prompt_id = 'prompt_other_desk'").run();
  await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
  await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0 WHERE kit_id = ?").bind("kit_desk_handset").run();
});

describe("agent prompt text", () => {
  it("accepts trimmed multiline text and rejects anything that is not that text", () => {
    expect(agentPromptText(`  ${EDITED}\r\nSecond line.  `)).toBe(`${EDITED}\nSecond line.`);
    expect(agentPromptText("a\tb")).toBe("a\tb");
    expect(agentPromptText("a\tb\u200fc")).toBe("a\tb\u200fc");
    expect(agentPromptText("a\u200db\u200ec")).toBe("a\u200db\u200ec");
    expect(agentPromptText("❤️")).toBe("❤️");
    expect(agentPromptText("👩‍💻")).toBe("👩‍💻");
    expect([...agentPromptText("🙂🙂")!]).toHaveLength(2);
    expect(agentPromptText("y".repeat(AGENT_PROMPT_LIMITS.maxChars))).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    for (const value of [
      "",
      "   ",
      "y".repeat(AGENT_PROMPT_LIMITS.maxChars + 1),
      "bell\u0007",
      "\u202ehidden",
      "a\u200bb",
      "a\u{E0001}b",
      "a\u180eb",
      "a\u115fb",
      "a\u1160b",
      "a\u3164b",
      "a\uffa0b",
      "a\ufff9b",
      "a\ufffab",
      "a\ufffbb",
      "a\u{1BCA0}b",
      "a\u{1BCA3}b",
      "a\u{1D173}b",
      "a\u{1D17A}b",
      `a${String.fromCharCode(0xd800)}b`,
      12,
      null,
      { text: EDITED },
    ]) {
      expect(agentPromptText(value), JSON.stringify(value)).toBeUndefined();
    }
    expect(promptBodyForCall({ type: "agent", promptText: EDITED }, PUBLISHED)).toBe(EDITED);
    expect(promptBodyForCall({ type: "agent" }, PUBLISHED)).toBe(PUBLISHED);
    expect(promptBodyForCall({ type: "play", promptText: EDITED }, PUBLISHED)).toBe(PUBLISHED);
    const legacy = `${EDITED}\u180e\u115f\u{1BCA0}`;
    expect(agentPromptText(legacy)).toBeUndefined();
    expect(storedAgentPromptText(legacy)).toBe(legacy);
    expect(storedAgentPromptText(`a\u0007\u180e`)).toBeUndefined();
    const holding = {
      schemaVersion: "v0",
      flowId: FLOW_ID,
      name: "Agent first desk",
      revision: 1,
      entryStepId: STEP_ID,
      steps: [{ id: STEP_ID, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, promptText: legacy }],
    };
    expect(validateFlow(holding).ok).toBe(false);
    const kept = validateFlow(holding, { storedPrompt: true });
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.flow.steps[0]).toMatchObject({ promptText: legacy });
  });

  it("holds saved text to storedMaxChars, which is never below a cap that has shipped", () => {
    expect(AGENT_PROMPT_LIMITS.storedMaxChars).toBeGreaterThanOrEqual(AGENT_PROMPT_LIMITS.maxChars);
    expect(AGENT_PROMPT_LIMITS.storedMaxChars).toBeGreaterThanOrEqual(HIGHEST_SHIPPED_MAX_CHARS);
    const longest = "s".repeat(AGENT_PROMPT_LIMITS.storedMaxChars);
    expect(storedAgentPromptText(longest)).toBe(longest);
    expect(storedAgentPromptText(`${longest}s`)).toBeUndefined();
  });

  it("accepts text posted back unchanged up to storedMaxChars, with the character rules for new text", () => {
    const saved = "s".repeat(AGENT_PROMPT_LIMITS.storedMaxChars);
    expect(resavedAgentPromptText(` ${saved}\r\n`, saved)).toBe(saved);
    expect(resavedAgentPromptText(`${saved}s`, `${saved}s`)).toBeUndefined();
    expect(resavedAgentPromptText(EDITED, saved)).toBeUndefined();
    const legacy = `${EDITED}\u180e`;
    expect(storedAgentPromptText(legacy)).toBe(legacy);
    expect(resavedAgentPromptText(legacy, legacy)).toBeUndefined();
  });

  it("stores promptText on an agent step and rejects a bad one", () => {
    const flow = {
      schemaVersion: "v0",
      flowId: FLOW_ID,
      name: "Agent first desk",
      revision: 1,
      entryStepId: STEP_ID,
      steps: [{ id: STEP_ID, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, promptText: ` ${EDITED} ` }],
    };
    const validated = validateFlow(flow);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.flow.steps[0]).toMatchObject({ type: "agent", promptText: EDITED });
    const broken = structuredClone(flow);
    (broken.steps[0] as { promptText: string }).promptText = "";
    const rejected = validateFlow(broken);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.errors.map((error) => error.code)).toContain("invalid_prompt_text");
  });
});

describe("POST /v0/flows/:flowId/steps/:stepId/prompt", () => {
  it("refuses a caller who is not the signed-in operator", async () => {
    for (const response of [
      await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED }, { cookie: "" }),
      await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED }, { origin: "https://evil.example" }),
      await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED }, { csrf: false }),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(await appliedDefinition()).toBe(SEEDED);
    const audits = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record").all<{ event_name: string }>();
    expect(audits.results.map((row) => row.event_name)).not.toContain("prompt_draft_saved");
  });

  it("rejects text that is empty, too long, or not text, and unknown steps or flows", async () => {
    const cases: [unknown, number, string][] = [
      [{ text: "   " }, 400, "invalid_prompt_text"],
      [{ text: "y".repeat(AGENT_PROMPT_LIMITS.maxChars + 1) }, 400, "invalid_prompt_text"],
      [{ text: "bell\u0007" }, 400, "invalid_prompt_text"],
      [{ text: 12 }, 400, "invalid_prompt_text"],
      [{}, 400, "invalid_message"],
      [{ text: EDITED, model: "other" }, 400, "invalid_message"],
    ];
    for (const [body, status, error] of cases) {
      const response = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, body);
      expect(response.status, error).toBe(status);
      expect(await response.json()).toMatchObject({ error });
    }
    expect((await post("/v0/flows/flow_missing/steps/agent_entry/prompt", { text: EDITED })).status).toBe(404);
    expect((await post(`/v0/flows/${FLOW_ID}/steps/step_missing/prompt`, { text: EDITED })).status).toBe(404);
    expect(await appliedDefinition()).toBe(SEEDED);
    expect(await promptBody()).toBe(PUBLISHED);
  });

  it("refuses a non-agent step", async () => {
    const play = {
      schemaVersion: "v0",
      flowId: "flow_prompt_play",
      name: "Play",
      revision: 1,
      entryStepId: "greet",
      steps: [{ id: "greet", type: "play", text: "Hello from the front room.", nextStepId: null }],
    };
    expect((await post("/v0/flows", play)).status).toBe(201);
    expect((await post("/v0/flows/flow_prompt_play/apply", { revision: 1 })).status).toBe(200);
    const before = await appliedDefinition("flow_prompt_play");
    const response = await post("/v0/flows/flow_prompt_play/steps/greet/prompt", { text: EDITED });
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body).toMatchObject({ error: "not_agent_step" });
    expect(await appliedDefinition("flow_prompt_play")).toBe(before);
    expect(JSON.stringify(body)).not.toContain(EDITED);
  });

  it("keeps the published flow and the prompt table unchanged until Apply, and does not log the text", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const saved = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: `  ${EDITED}  `, baseRevision: 1 });
    const savedBody = await saved.json();
    expect(saved.status).toBe(201);
    expect(savedBody).toMatchObject({ flowId: FLOW_ID, stepId: STEP_ID, revision: 2, applied: false });
    expect(JSON.stringify(savedBody)).not.toContain(EDITED);
    expect(await appliedDefinition()).toBe(SEEDED);
    expect(await promptBody()).toBe(PUBLISHED);
    expect((await authed(`/v0/flows/${FLOW_ID}`)).status).toBe(200);
    const served = JSON.stringify(await (await authed(`/v0/flows/${FLOW_ID}`)).json());
    expect(served).not.toContain(EDITED);
    const draft = await env.CONFIG_DB.prepare("SELECT definition_json, applied FROM flow_revision WHERE flow_id = ? AND revision = 2")
      .bind(FLOW_ID)
      .first<{ definition_json: string; applied: number }>();
    expect(draft?.applied).toBe(0);
    expect(JSON.parse(draft?.definition_json ?? "{}")).toMatchObject({
      steps: [{ id: STEP_ID, type: "agent", promptText: EDITED }],
    });
    const audits = await env.CONFIG_DB.prepare("SELECT event_name, record_class FROM operational_record").all<{ event_name: string; record_class: string }>();
    expect(audits.results).toContainEqual({ event_name: "prompt_draft_saved", record_class: "audit" });

    const same = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED, baseRevision: 1 });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ unchanged: true, revision: 2, applied: false });

    const stale = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: `${EDITED} more`, baseRevision: 1 });
    expect(stale.status).toBe(409);
    expect(await appliedDefinition()).toBe(SEEDED);

    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);
    const published = JSON.stringify(await (await authed(`/v0/flows/${FLOW_ID}`)).json());
    expect(published).toContain(EDITED);
    expect(await promptBody()).toBe(PUBLISHED);
    expect(promptBodyForCall({ type: "agent", promptText: EDITED }, await promptBody())).toBe(EDITED);
    const dashboard = await (await authed("/v0/dashboard")).json();
    expect(dashboard).toMatchObject({ promptEditing: true });
    expect(JSON.stringify(dashboard).includes(EDITED)).toBe(true);
    expect(logs.join("\n")).not.toContain(EDITED);
    expect(logs.some((line) => line.includes("prompt_draft_saved"))).toBe(true);
    const auditsAfter = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record").all<{ event_name: string }>();
    expect(JSON.stringify(auditsAfter.results)).not.toContain(EDITED);
  });

  it("drops promptText when the text matches the applied prompt, and rejects a bad base before that", async () => {
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED, baseRevision: 1 })).status).toBe(201);
    const badBase = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED, baseRevision: "nope" });
    expect(badBase.status).toBe(400);
    expect(await badBase.json()).toMatchObject({ error: "invalid_message" });
    const revert = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: PUBLISHED, baseRevision: 2 });
    expect(revert.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 3")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    const stored = JSON.parse(row?.definition_json ?? "{}") as { steps: Record<string, unknown>[] };
    expect(stored.steps[0]).not.toHaveProperty("promptText");
    expect(await appliedDefinition()).toBe(SEEDED);
  });

  it("keeps an applied override when a later draft is reverted to that text", async () => {
    const appliedText = "Applied desk override A.";
    const draftText = "Draft desk override B.";
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: appliedText, baseRevision: 1 })).status).toBe(201);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: draftText, baseRevision: 2 })).status).toBe(201);
    const staleApplied = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: appliedText, baseRevision: 2 });
    expect(staleApplied.status).toBe(409);
    expect(await staleApplied.json()).toMatchObject({ error: "revision_conflict", currentRevision: 3 });
    const revisions = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision WHERE flow_id = ?")
      .bind(FLOW_ID)
      .first<{ count: number }>();
    expect(revisions?.count).toBe(3);
    const revert = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: appliedText, baseRevision: 3 });
    expect(revert.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json, applied FROM flow_revision WHERE flow_id = ? AND revision = 4")
      .bind(FLOW_ID)
      .first<{ definition_json: string; applied: number }>();
    expect(row?.applied).toBe(0);
    const draft = JSON.parse(row?.definition_json ?? "{}") as { steps: { promptText?: string }[] };
    expect(draft.steps[0]?.promptText).toBe(appliedText);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 4 })).status).toBe(200);
    const published = JSON.parse(await appliedDefinition()) as { steps: { promptText?: string }[] };
    expect(published.steps[0]?.promptText).toBe(appliedText);
    expect(promptBodyForCall({ type: "agent", promptText: published.steps[0]?.promptText }, PUBLISHED)).toBe(appliedText);
  });

  it("writes the applied override onto a draft step that has no override and a different prompt id", async () => {
    const appliedText = "Applied desk override A.";
    await env.CONFIG_DB.prepare("INSERT INTO prompt (prompt_id, body) VALUES ('prompt_other_desk', 'Other table body.')").run();
    const appliedFlow = {
      schemaVersion: "v0",
      flowId: "flow_prompt_other",
      name: "Other",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [{ id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", promptText: appliedText, maxDurationMs: 300000, nextStepId: null }],
    };
    const draftFlow = {
      ...appliedFlow,
      revision: 2,
      steps: [{ id: "agent_entry", type: "agent", promptId: "prompt_other_desk", maxDurationMs: 300000, nextStepId: null }],
    };
    expect(validateFlow(appliedFlow).ok).toBe(true);
    expect(validateFlow(draftFlow).ok).toBe(true);
    const now = new Date().toISOString();
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 1), (?, 2, ?, ?, 0)",
    )
      .bind("flow_prompt_other", JSON.stringify(appliedFlow), now, "flow_prompt_other", JSON.stringify(draftFlow), now)
      .run();
    const saved = await post("/v0/flows/flow_prompt_other/steps/agent_entry/prompt", { text: appliedText, baseRevision: 2 });
    expect(saved.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 3")
      .bind("flow_prompt_other")
      .first<{ definition_json: string }>();
    const stored = JSON.parse(row?.definition_json ?? "{}") as { steps: { promptId?: string; promptText?: string }[] };
    expect(stored.steps[0]).toMatchObject({ promptId: "prompt_other_desk", promptText: appliedText });
  });

  it("rejects an oversize body and a definition that would no longer fit a later flow save", async () => {
    const oversize = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: "x".repeat(PROMPT_BODY_MAX) });
    expect(oversize.status).toBe(400);
    expect(await oversize.json()).toMatchObject({ error: "invalid_message" });
    const long = "😀".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const agent = (id: string, nextStepId: string | null, promptText?: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId,
      ...(promptText === undefined ? {} : { promptText }),
    });
    // Two full emoji prompts on later agent steps and 29 full emoji play steps: a short prompt no longer fits.
    const bulky = {
      schemaVersion: "v0",
      flowId: "flow_prompt_bulk",
      name: "Bulk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agent("agent_entry", "agent_two"), agent("agent_two", "agent_three", long), agent("agent_three", "play_00", long), ...emojiPlaySteps(29)],
    };
    const validated = validateFlow(bulky);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const withShortPrompt = {
      ...validated.flow,
      steps: validated.flow.steps.map((step) => (step.id === "agent_entry" ? { ...step, promptText: EDITED } : step)),
    };
    expect(utf8Bytes(JSON.stringify(withShortPrompt))).toBeGreaterThan(FLOW_DEFINITION_MAX);
    await seedApplied(validated.flow);
    const refused = await post("/v0/flows/flow_prompt_bulk/steps/agent_entry/prompt", { text: EDITED, baseRevision: 1 });
    const refusedBody = await refused.json();
    expect(refused.status).toBe(400);
    expect(refusedBody).toMatchObject({ error: "flow_too_large" });
    expect(JSON.stringify(refusedBody)).not.toContain(EDITED);
    expect(await revisionCount("flow_prompt_bulk")).toBe(1);

    // Three full emoji prompts are over the cap; two full CJK prompts fit.
    const triple = {
      schemaVersion: "v0",
      flowId: "flow_prompt_triple",
      name: "Triple",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agent("agent_entry", "agent_two"), agent("agent_two", "agent_three", long), agent("agent_three", null, long)],
    };
    const tripleValidated = validateFlow(triple);
    expect(tripleValidated.ok).toBe(true);
    if (!tripleValidated.ok) return;
    await seedApplied(tripleValidated.flow);
    const tripleReply = await post("/v0/flows/flow_prompt_triple/steps/agent_entry/prompt", { text: long, baseRevision: 1 });
    expect(tripleReply.status).toBe(400);
    expect(await tripleReply.json()).toMatchObject({ error: "flow_too_large" });
    expect(await revisionCount("flow_prompt_triple")).toBe(1);

    const cjk = "字".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const pair = {
      schemaVersion: "v0",
      flowId: "flow_prompt_cjk",
      name: "CJK",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agent("agent_entry", "agent_two"), agent("agent_two", null, cjk)],
    };
    const pairValidated = validateFlow(pair);
    expect(pairValidated.ok).toBe(true);
    if (!pairValidated.ok) return;
    await seedApplied(pairValidated.flow);
    const cjkReply = await post("/v0/flows/flow_prompt_cjk/steps/agent_entry/prompt", { text: cjk, baseRevision: 1 });
    expect(cjkReply.status).toBe(201);
    const pairBytes = utf8Bytes(await latestDefinition("flow_prompt_cjk"));
    expect(pairBytes).toBeGreaterThan(72_000);
    expect(pairBytes).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
  });

  it("accepts a prompt body of exactly PROMPT_BODY_MAX bytes and refuses one byte more", async () => {
    // The widest way to send 12,000 code points: each one an astral character as two \uXXXX escapes.
    const escapes = "\\uD83D\\uDE00".repeat(AGENT_PROMPT_LIMITS.maxChars);
    expect(utf8Bytes(`{"text":"${escapes}","baseRevision":4294967295}`)).toBeLessThanOrEqual(PROMPT_BODY_MAX);
    const head = `{"text":"${escapes}","baseRevision":1`;
    const sized = (total: number) => `${head}${" ".repeat(total - utf8Bytes(head) - 1)}}`;
    expect(utf8Bytes(sized(PROMPT_BODY_MAX))).toBe(PROMPT_BODY_MAX);
    const route = `/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`;
    const over = await postRaw(route, sized(PROMPT_BODY_MAX + 1));
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ error: "invalid_message" });
    expect(await revisionCount(FLOW_ID)).toBe(1);
    const exact = await postRaw(route, sized(PROMPT_BODY_MAX));
    expect(exact.status).toBe(201);
    const stored = JSON.parse(await latestDefinition(FLOW_ID)) as { steps: { promptText?: string }[] };
    expect([...(stored.steps[0]?.promptText ?? "")]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
  });

  it("posts a stored definition over 64 KiB back through POST /v0/flows, and refuses a body over FLOW_BODY_MAX", async () => {
    // A full emoji prompt beside 31 full emoji play steps: the label-edit path after a long non-ASCII prompt.
    const flow = {
      schemaVersion: "v0",
      flowId: "flow_prompt_round",
      name: "Round trip",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [
        { id: "agent_entry", type: "agent", label: "🙂".repeat(40), promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "play_00" },
        ...emojiPlaySteps(31),
      ],
    };
    const firstBody = JSON.stringify(flow);
    expect(utf8Bytes(firstBody)).toBeGreaterThan(65_536);
    expect((await postRaw("/v0/flows", firstBody)).status).toBe(201);
    expect((await post("/v0/flows/flow_prompt_round/apply", { revision: 1 })).status).toBe(200);
    const long = "😀".repeat(AGENT_PROMPT_LIMITS.maxChars);
    expect((await post("/v0/flows/flow_prompt_round/steps/agent_entry/prompt", { text: long, baseRevision: 1 })).status).toBe(201);
    const stored = await latestDefinition("flow_prompt_round");
    expect(utf8Bytes(stored)).toBeGreaterThan(110_000);
    expect(utf8Bytes(stored)).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);

    // What the dashboard posts for a label edit: the stored definition, the new label, and baseRevision.
    const edited = JSON.parse(stored) as { steps: { label?: string }[] };
    edited.steps[1]!.label = "Front desk";
    const relabel = JSON.stringify({ ...edited, baseRevision: 2 });
    expect(utf8Bytes(relabel)).toBeGreaterThan(110_000);
    expect(utf8Bytes(relabel)).toBeLessThanOrEqual(FLOW_BODY_MAX);
    const relabeled = await postRaw("/v0/flows", relabel);
    expect(relabeled.status).toBe(201);
    expect(await relabeled.json()).toMatchObject({ revision: 3, applied: false });
    expect((await post("/v0/flows/flow_prompt_round/apply", { revision: 3 })).status).toBe(200);
    const applied = JSON.parse(await appliedDefinition("flow_prompt_round")) as { steps: { label?: string; promptText?: string }[] };
    expect(applied.steps[0]?.promptText).toBe(long);
    expect(applied.steps[1]?.label).toBe("Front desk");

    const padded = (total: number) => `${firstBody.slice(0, -1)}${" ".repeat(total - utf8Bytes(firstBody))}}`;
    expect(utf8Bytes(padded(FLOW_BODY_MAX))).toBe(FLOW_BODY_MAX);
    const over = await postRaw("/v0/flows", padded(FLOW_BODY_MAX + 1));
    expect(over.status).toBe(400);
    expect(await revisionCount("flow_prompt_round")).toBe(3);
    expect((await postRaw("/v0/flows", padded(FLOW_BODY_MAX))).status).toBe(201);
  });

  it("accepts a 12000-character prompt and refuses one more character", async () => {
    const ascii = "a".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const saved = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: ascii, baseRevision: 1 });
    expect(saved.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision DESC LIMIT 1")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    expect(JSON.parse(row?.definition_json ?? "{}")).toMatchObject({ steps: [{ promptText: ascii }] });

    const tooLong = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: `${ascii}b` });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({ error: "invalid_prompt_text" });
  });

  it("accepts 12000 emoji sent as surrogate escapes and a 12000-character CJK prompt", async () => {
    const escapes = "\\uD83D\\uDE00".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const raw = `{"text":"${escapes}","baseRevision":1}`;
    expect(utf8Bytes(raw)).toBeGreaterThan(140_000);
    expect(utf8Bytes(raw)).toBeLessThan(PROMPT_BODY_MAX);
    const headers = new Headers({ "content-type": "application/json", origin: ORIGIN, [CSRF_HEADER]: "1", cookie });
    const emoji = await workerFetch(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { method: "POST", headers, body: raw });
    const emojiBody = await emoji.json();
    expect(emojiBody).not.toMatchObject({ error: "invalid_message" });
    expect(emoji.status).toBe(201);
    const emojiRow = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision DESC LIMIT 1")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    const emojiBytes = new TextEncoder().encode(emojiRow?.definition_json ?? "").byteLength;
    expect(emojiBytes).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
    expect(emojiBytes).toBeGreaterThan(48_000);

    const cjk = "字".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const cjkSaved = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: cjk });
    expect(cjkSaved.status).toBe(201);
    const cjkRow = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? ORDER BY revision DESC LIMIT 1")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    const cjkBytes = new TextEncoder().encode(cjkRow?.definition_json ?? "").byteLength;
    expect(cjkBytes).toBeGreaterThan(36_000);
    expect(cjkBytes).toBeLessThanOrEqual(FLOW_DEFINITION_MAX);
  });

  it("stores CRLF as a newline, counts an emoji as one character, and refuses bidi", async () => {
    const lines = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: "Line\r\nTwo\t🙂", baseRevision: 1 });
    expect(lines.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 2")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    const stored = JSON.parse(row?.definition_json ?? "{}") as { steps: { promptText?: string }[] };
    expect(stored.steps[0]?.promptText).toBe("Line\nTwo\t🙂");
    expect([..."🙂"]).toHaveLength(1);
    const bidi = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: "go\u202eback", baseRevision: 2 });
    expect(bidi.status).toBe(400);
    expect(await bidi.json()).toMatchObject({ error: "invalid_prompt_text" });
    const logged = await post("/v0/flows", {
      schemaVersion: "v0",
      flowId: "flow_prompt_generic",
      name: "Generic",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [{ id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, promptText: "Generic prompt." }],
    });
    expect(logged.status).toBe(201);
    const events = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record ORDER BY created_at").all<{ event_name: string }>();
    expect(events.results.map((row) => row.event_name)).toContain("flow_edited");
  });
});

describe("POST /v0/flows with agent prompts", () => {
  it("holds a prompt posted back unchanged to storedMaxChars, and changed text to maxChars", async () => {
    const long = `${"Desk 字🙂\n".repeat(AGENT_PROMPT_LIMITS.maxChars / 8).slice(0, -1)}.`;
    expect([...long]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: long, baseRevision: 1 })).status).toBe(201);
    const stored = JSON.parse(await latestDefinition(FLOW_ID)) as { steps: Record<string, unknown>[] };
    const relabeled = { ...stored, steps: [{ ...stored.steps[0], label: "Front desk" }] };
    const withText = (text: string, id = STEP_ID) => ({ ...relabeled, entryStepId: id, steps: [{ ...relabeled.steps[0], id, promptText: text }] });

    // A later release lowers the cap on new text. A label edit still posts the saved prompt back.
    const limits = AGENT_PROMPT_LIMITS as { maxChars: number };
    const shipped = limits.maxChars;
    limits.maxChars = 4_000;
    try {
      const saved = await post("/v0/flows", { ...relabeled, baseRevision: 2 });
      expect(saved.status).toBe(201);
      expect(await saved.json()).toMatchObject({ revision: 3, applied: false });
      const kept = JSON.parse(await latestDefinition(FLOW_ID)) as { steps: { label?: string; promptText?: string }[] };
      expect(kept.steps[0]).toMatchObject({ label: "Front desk", promptText: long });
      expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 3 })).status).toBe(200);
      // Without a base, the text is compared with the latest revision.
      expect((await post("/v0/flows", relabeled)).status).toBe(201);
      expect(await revisionCount(FLOW_ID)).toBe(4);

      // Anything else is new text: one character more, one character changed, or the same text on another step.
      for (const body of [
        { ...withText(`${long}!`), baseRevision: 4 },
        { ...withText(`X${long.slice(1)}`), baseRevision: 4 },
        { ...withText(long, "agent_other"), baseRevision: 4 },
      ]) {
        const refused = await post("/v0/flows", body);
        expect(refused.status).toBe(400);
        const refusedBody = await refused.json();
        expect(refusedBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });
        expect(JSON.stringify(refusedBody)).not.toContain("Desk");
      }
      // baseRevision 1 never held the prompt; validation accepts the applied text, then the write is a conflict.
      const stale = await post("/v0/flows", { ...relabeled, baseRevision: 1 });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: "revision_conflict" });
      expect(await revisionCount(FLOW_ID)).toBe(4);
      expect((await post("/v0/flows", { ...withText([...long].slice(0, 4_000).join("")), baseRevision: 4 })).status).toBe(201);
    } finally {
      limits.maxChars = shipped;
    }
    expect((await post("/v0/flows", { ...withText(`X${long.slice(1)}`), baseRevision: 5 })).status).toBe(201);
  });

  it("refuses POST /v0/flows over FLOW_DEFINITION_MAX and posts one at the cap back", async () => {
    const long = "😀".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const agent = (id: string, nextStepId: string) => ({ id, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId, promptText: long });
    const flowWith = (filler: number) => ({
      schemaVersion: "v0",
      flowId: "flow_post_big",
      name: "Too big",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [
        agent("agent_entry", "agent_two"),
        agent("agent_two", "play_pad"),
        { id: "play_pad", type: "play", text: "p".repeat(500), nextStepId: "play_pad_two" },
        { id: "play_pad_two", type: "play", text: "p".repeat(500), nextStepId: "play_fill" },
        { id: "play_fill", type: "play", text: "f".repeat(filler), nextStepId: "play_00" },
        ...emojiPlaySteps(9),
      ],
    });
    const definitionBytes = (filler: number) => {
      const validated = validateFlow(flowWith(filler));
      if (!validated.ok) throw new Error("the fixture flow does not validate");
      return utf8Bytes(flowDefinitionJson(validated.flow));
    };
    const filler = FLOW_DEFINITION_MAX - definitionBytes(1) + 1;
    expect(filler).toBeGreaterThan(1);
    expect(filler).toBeLessThan(500);
    expect(definitionBytes(filler)).toBe(FLOW_DEFINITION_MAX);
    expect(FLOW_DEFINITION_REVISION).toBe(0);

    // Measuring with revision 0 is the same width as the client's revision:1, so filler+1 is one byte over the
    // definition cap and still under FLOW_BODY_MAX.
    const over = JSON.stringify(flowWith(filler + 1));
    expect(utf8Bytes(over)).toBe(FLOW_DEFINITION_MAX + 1);
    expect(utf8Bytes(over)).toBeLessThanOrEqual(FLOW_BODY_MAX);
    const refused = await postRaw("/v0/flows", over);
    expect(refused.status).toBe(400);
    const refusedBody = await refused.json();
    expect(refusedBody).toMatchObject({ contractRevision: CONTRACT_REVISION, error: "flow_too_large" });
    expect(Object.keys(refusedBody as object).sort()).toEqual(["contractRevision", "contractVersion", "error"]);
    expect(await revisionCount("flow_post_big")).toBe(0);

    expect((await postRaw("/v0/flows", JSON.stringify(flowWith(filler)))).status).toBe(201);
    const stored = await latestDefinition("flow_post_big");
    expect(utf8Bytes(stored)).toBe(FLOW_DEFINITION_MAX);
    expect(utf8Bytes(flowDefinitionJson(JSON.parse(stored) as object))).toBe(FLOW_DEFINITION_MAX);
    const resaved = await postRaw("/v0/flows", JSON.stringify({ ...JSON.parse(stored), baseRevision: 1 }));
    expect(resaved.status).toBe(201);
    expect(await revisionCount("flow_post_big")).toBe(2);
  });

  it("posts a stored-at-cap definition back instead of measuring with MAX_SAFE_INTEGER", async () => {
    const long = "😀".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const agent = (id: string, nextStepId: string) => ({ id, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId, promptText: long });
    const flowWith = (filler: number) => ({
      schemaVersion: "v0",
      flowId: "flow_rev0_cap",
      name: "Cap revision",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [
        agent("agent_entry", "agent_two"),
        agent("agent_two", "play_pad"),
        { id: "play_pad", type: "play", text: "p".repeat(500), nextStepId: "play_pad_two" },
        { id: "play_pad_two", type: "play", text: "p".repeat(500), nextStepId: "play_fill" },
        { id: "play_fill", type: "play", text: "f".repeat(filler), nextStepId: "play_00" },
        ...emojiPlaySteps(9),
      ],
    });
    const definitionBytes = (filler: number) => {
      const validated = validateFlow(flowWith(filler));
      if (!validated.ok) throw new Error("the fixture flow does not validate");
      return utf8Bytes(flowDefinitionJson(validated.flow));
    };
    const filler = FLOW_DEFINITION_MAX - definitionBytes(1) + 1;
    const atCap = flowWith(filler);
    expect(utf8Bytes(JSON.stringify(atCap))).toBe(FLOW_DEFINITION_MAX);
    expect(utf8Bytes(JSON.stringify({ ...atCap, revision: Number.MAX_SAFE_INTEGER }))).toBeGreaterThan(FLOW_DEFINITION_MAX);
    await seedApplied(atCap);
    const posted = await post("/v0/flows", { ...atCap, baseRevision: 1 });
    expect(posted.status).toBe(201);
    expect(await revisionCount("flow_rev0_cap")).toBe(2);
  });

  it("measures flow_too_large with revision 0 on the prompt route too", async () => {
    const long = "😀".repeat(AGENT_PROMPT_LIMITS.maxChars);
    const agent = (id: string, nextStepId: string) => ({
      id,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId,
      promptText: long,
    });
    const flowWith = (filler: number) => ({
      schemaVersion: "v0",
      flowId: "flow_prompt_rev",
      name: "Prompt revision",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [
        agent("agent_entry", "agent_two"),
        agent("agent_two", "play_pad"),
        { id: "play_pad", type: "play", text: "p".repeat(500), nextStepId: "play_pad_two" },
        { id: "play_pad_two", type: "play", text: "p".repeat(500), nextStepId: "play_fill" },
        { id: "play_fill", type: "play", text: "f".repeat(filler), nextStepId: "play_00" },
        ...emojiPlaySteps(9),
      ],
    });
    const measured = (filler: number) => {
      const validated = validateFlow(flowWith(filler));
      if (!validated.ok) throw new Error("the fixture flow does not validate");
      return utf8Bytes(flowDefinitionJson(validated.flow));
    };
    const filler = FLOW_DEFINITION_MAX - measured(1) + 1;
    expect(measured(filler + 1)).toBe(FLOW_DEFINITION_MAX + 1);
    expect(utf8Bytes(JSON.stringify(flowWith(filler + 1)))).toBe(FLOW_DEFINITION_MAX + 1);

    const over = flowWith(filler + 1);
    await seedApplied(over);
    // Same UTF-8 width as the last emoji, so this is a write that does not shrink the definition. Measured with
    // revision 0 it is still one byte over.
    const edited = `${[...long].slice(0, -1).join("")}😁`;
    expect(utf8Bytes(edited)).toBe(utf8Bytes(long));
    const refused = await post("/v0/flows/flow_prompt_rev/steps/agent_entry/prompt", {
      text: edited,
      baseRevision: 1,
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "flow_too_large" });
    expect(await revisionCount("flow_prompt_rev")).toBe(1);

    await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = ?").bind("flow_prompt_rev").run();
    await seedApplied(flowWith(filler));
    expect((await post("/v0/flows/flow_prompt_rev/steps/agent_entry/prompt", { text: edited, baseRevision: 1 })).status).toBe(201);
  });

  it("posts an applied prompt back over a lowered maxChars when the draft cannot be read", async () => {
    const long = `${"Desk 字🙂\n".repeat(AGENT_PROMPT_LIMITS.maxChars / 8).slice(0, -1)}.`;
    expect([...long]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: long, baseRevision: 1 })).status).toBe(201);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 3, ?, ?, 0)",
    )
      .bind(FLOW_ID, "{not-json", new Date().toISOString())
      .run();

    const applied = JSON.parse(await appliedDefinition(FLOW_ID)) as { steps: Record<string, unknown>[] };
    const relabeled = { ...applied, steps: [{ ...applied.steps[0], label: "Front desk" }] };
    const changed = `X${long.slice(1)}`;
    expect([...changed]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    const limits = AGENT_PROMPT_LIMITS as { maxChars: number };
    const shipped = limits.maxChars;
    limits.maxChars = 4_000;
    try {
      const refused = await post("/v0/flows", {
        ...relabeled,
        steps: [{ ...relabeled.steps[0], promptText: changed }],
        baseRevision: 3,
      });
      expect(refused.status).toBe(400);
      const refusedBody = await refused.json();
      expect(refusedBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });
      expect(JSON.stringify(refusedBody)).not.toContain("Desk");
      expect(await revisionCount(FLOW_ID)).toBe(3);

      const saved = await post("/v0/flows", { ...relabeled, baseRevision: 3 });
      expect(saved.status).toBe(201);
      expect(await saved.json()).toMatchObject({ revision: 4, applied: false });
      const kept = JSON.parse(await latestDefinition(FLOW_ID)) as { steps: { label?: string; promptText?: string }[] };
      expect(kept.steps[0]).toMatchObject({ label: "Front desk", promptText: long });
      expect(await revisionCount(FLOW_ID)).toBe(4);
    } finally {
      limits.maxChars = shipped;
    }
  });

  it("posts an applied prompt back when the edited draft's prompt entry is missing or differs", async () => {
    const long = `${"Desk 字🙂\n".repeat(AGENT_PROMPT_LIMITS.maxChars / 8).slice(0, -1)}.`;
    expect([...long]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    const changed = `X${long.slice(1)}`;
    expect([...changed]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    const flowId = "flow_applied_fallback";
    const play = { id: "play_notice", type: "play", text: "Hello there.", nextStepId: null };
    const agent = (promptText?: string) => ({
      id: STEP_ID,
      type: "agent",
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: "play_notice",
      ...(promptText === undefined ? {} : { promptText }),
    });
    const applied = {
      schemaVersion: "v0",
      flowId,
      name: "Agent first desk",
      revision: 1,
      entryStepId: STEP_ID,
      steps: [agent(long), play],
    };
    // Same name and step ids as applied, except where the case is that difference. The dashboard treats play text,
    // entry, order, and type as unreadable; a name/id-only gate would skip the applied fallback on those.
    const drafts: Record<string, unknown>[] = [
      { ...applied, revision: 2, name: "Renamed draft", steps: [agent(), play] },
      { ...applied, revision: 2, steps: [agent(), play, { id: "bye", type: "hangup", reason: "completed" }] },
      { ...applied, revision: 2, steps: [agent(), { ...play, text: "Changed play." }] },
      { ...applied, revision: 2, entryStepId: "play_notice", steps: [agent(), play] },
      { ...applied, revision: 2, steps: [play, agent()] },
      { ...applied, revision: 2, steps: [agent(), { id: "play_notice", type: "hangup", reason: "completed" }] },
      { ...applied, revision: 2, steps: [agent("Draft prompt."), play] },
    ];
    const posted = {
      ...applied,
      steps: [{ ...applied.steps[0], label: "Front desk" }, applied.steps[1]],
    };
    const limits = AGENT_PROMPT_LIMITS as { maxChars: number };
    const shipped = limits.maxChars;
    limits.maxChars = 4_000;
    try {
      for (const draft of drafts) {
        await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = ?").bind(flowId).run();
        await seedApplied(applied);
        await env.CONFIG_DB.prepare(
          "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
        )
          .bind(flowId, JSON.stringify(draft), new Date().toISOString())
          .run();

        const refused = await post("/v0/flows", {
          ...posted,
          steps: [{ ...posted.steps[0], promptText: changed }, posted.steps[1]],
          baseRevision: 2,
        });
        expect(refused.status).toBe(400);
        const refusedBody = await refused.json();
        expect(refusedBody).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });
        expect(JSON.stringify(refusedBody)).not.toContain("Desk");
        expect(await revisionCount(flowId)).toBe(2);

        const saved = await post("/v0/flows", { ...posted, baseRevision: 2 });
        expect(saved.status).toBe(201);
        expect(await saved.json()).toMatchObject({ revision: 3, applied: false });
        const kept = JSON.parse(await latestDefinition(flowId)) as { steps: { label?: string; promptText?: string }[] };
        expect(kept.steps.find((step) => step.promptText)?.promptText).toBe(long);
        expect(kept.steps[0]).toMatchObject({ label: "Front desk" });
        expect(await revisionCount(flowId)).toBe(3);
      }
    } finally {
      limits.maxChars = shipped;
    }
  });
});

describe("definitionWithAgentPrompt", () => {
  it("returns the same definition when the text already matches", () => {
    const definition = {
      schemaVersion: "v0",
      flowId: FLOW_ID,
      name: "Agent first desk",
      revision: 1,
      entryStepId: STEP_ID,
      steps: [{ id: STEP_ID, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null }],
    };
    expect(definitionWithAgentPrompt(definition, STEP_ID, PUBLISHED, PUBLISHED)).toMatchObject({ ok: true, unchanged: true });
    const changed = definitionWithAgentPrompt(definition, STEP_ID, EDITED, PUBLISHED);
    expect(changed).toMatchObject({ ok: true, unchanged: false });
    if (!changed.ok) return;
    expect(changed.definition.steps).toMatchObject([{ promptText: EDITED }]);
    const drafted = { ...definition, steps: [{ ...definition.steps[0], promptText: EDITED }] };
    expect(definitionWithAgentPrompt(drafted, STEP_ID, EDITED, "Other table body.")).toMatchObject({ ok: true, unchanged: true });
    const restored = definitionWithAgentPrompt(definition, STEP_ID, EDITED, "Other table body.");
    expect(restored.ok && !restored.unchanged).toBe(true);
    if (restored.ok) expect(restored.definition.steps).toMatchObject([{ promptText: EDITED }]);
    const dropped = definitionWithAgentPrompt(drafted, STEP_ID, PUBLISHED, PUBLISHED);
    expect(dropped.ok && !dropped.unchanged).toBe(true);
    if (dropped.ok) {
      const steps = dropped.definition.steps as Record<string, unknown>[];
      expect(steps[0]).not.toHaveProperty("promptText");
    }
    const padded = definitionWithAgentPrompt(drafted, STEP_ID, PUBLISHED, `  ${PUBLISHED}\r\n`);
    expect(padded.ok && !padded.unchanged).toBe(true);
    if (padded.ok) {
      const steps = padded.definition.steps as Record<string, unknown>[];
      expect(steps[0]).not.toHaveProperty("promptText");
    }
    expect(definitionWithAgentPrompt(definition, "missing", EDITED, PUBLISHED)).toEqual({ ok: false, error: "not_found" });
    expect(definitionWithAgentPrompt({ ...definition, steps: [{ id: "greet", type: "play" }] }, "greet", EDITED, "")).toEqual({
      ok: false,
      error: "not_agent_step",
    });
  });
});

describe("call path prompt", () => {
  const pcm = new Uint8Array([9, 8, 7, 6]);

  // Each test places calls of its own. The kit's limit of six provider opens a minute starts over for each.
  beforeEach(async () => {
    await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      if (!rows[0]) return;
      const parsed = JSON.parse(String(rows[0].state_json)) as { providerOpenTimes?: number[] };
      parsed.providerOpenTimes = [];
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
  });

  function installProvider() {
    network.resetHandlers();
    const clients: { received: string[] }[] = [];
    const connect = (url: string) =>
      ws.link(url).addEventListener("connection", ({ client }) => {
        const received: string[] = [];
        clients.push({ received });
        client.addEventListener("message", (event) => {
          const text = String(event.data);
          received.push(text);
          let parsed: { setup?: unknown } = {};
          try {
            parsed = JSON.parse(text) as { setup?: unknown };
          } catch {
            parsed = {};
          }
          if (parsed.setup) {
            client.send(JSON.stringify({ setupComplete: {} }));
            let binary = "";
            for (const byte of pcm) binary += String.fromCharCode(byte);
            client.send(
              JSON.stringify({
                serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } }] } },
              }),
            );
          }
        });
        // accept() happens on the first send. Without it the Worker's setup frame is never delivered.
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

  async function openSocket(token: string): Promise<WebSocket> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://operators.invalid/v0/device/socket", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    if (!response.webSocket) throw new Error(`socket status ${response.status}`);
    response.webSocket.accept();
    return response.webSocket;
  }

  async function placeCall(token: string, generation: number, intentId: string): Promise<{ socket: WebSocket; clients: { received: string[] }[] }> {
    const clients = installProvider();
    const socket = await openSocket(token);
    const seen: string[] = [];
    const waiters: ((value: string) => void)[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const waiter = waiters.shift();
      if (waiter) waiter(event.data);
      else seen.push(event.data);
    });
    const next = () => {
      const queued = seen.shift();
      if (queued !== undefined) return { cancel() {}, done: Promise.resolve(queued) };
      let settle: (value: string) => void = () => undefined;
      const done = new Promise<string>((resolve) => {
        settle = resolve;
      });
      waiters.push(settle);
      return {
        done,
        cancel() {
          const index = waiters.indexOf(settle);
          if (index >= 0) waiters.splice(index, 1);
        },
      };
    };
    const until = async (needle: string) => {
      const started = Date.now();
      const limit = 8_000;
      while (Date.now() - started < limit) {
        const remaining = limit - (Date.now() - started);
        const pending = next();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const message = await new Promise<string>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}`)), remaining);
            void pending.done.then(resolve, reject);
          });
          if (message.includes(needle)) return;
        } catch (error) {
          pending.cancel();
          throw error;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      throw new Error(`timed out waiting for ${needle}`);
    };
    socket.send(JSON.stringify({ v: 0, type: "hello", credentialGeneration: generation, contractRevision: CONTRACT_REVISION }));
    await until("socket_ready");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId }));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const started = Date.now();
    let recorded = false;
    while (Date.now() - started < 15_000) {
      recorded = await runInDurableObject(stub, (instance, state) => {
        const link = (instance as unknown as { link: { pendingBind: { intentId: string } | null; boundIntentId: string | null } }).link;
        if (link.pendingBind?.intentId === intentId || link.boundIntentId === intentId) return true;
        const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
        const parsed = (rows[0] ? JSON.parse(String(rows[0].state_json)) : {}) as {
          pendingAttempt?: { intentId?: string } | null;
          closedIntentIds?: string[];
        };
        return parsed.pendingAttempt?.intentId === intentId || (parsed.closedIntentIds ?? []).includes(intentId);
      });
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!recorded) throw new Error(`offhook ${intentId} was not recorded`);
    await runDurableObjectAlarm(stub);
    await until("\"agentReady\":true");
    return { socket, clients };
  }

  async function hangUp(socket: WebSocket): Promise<void> {
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const clear = await runInDurableObject(stub, (instance) => {
        const link = (instance as unknown as { link: { pendingBind: unknown; boundIntentId: string | null } }).link;
        return link.pendingBind === null && link.boundIntentId === null;
      });
      if (clear) break;
      await runDurableObjectAlarm(stub);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    socket.close(1000, "done");
    await new Promise((resolve) => setTimeout(resolve, 30));
  }

  it("keeps a saved draft off the next call until Apply, and an in-flight call keeps the prompt it started with", async () => {
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const mintedBody = (await minted.json()) as { token: string; generation: number };
    const token = mintedBody.token;
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);

    const first = await placeCall(token, mintedBody.generation, "intent_table");
    expect(instruction(first.clients)).toBe(PUBLISHED);
    await hangUp(first.socket);

    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED, baseRevision: 1 })).status).toBe(201);
    const drafted = await placeCall(token, mintedBody.generation, "intent_draft");
    expect(instruction(drafted.clients)).toBe(PUBLISHED);
    await hangUp(drafted.socket);

    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);
    const applied = await placeCall(token, mintedBody.generation, "intent_applied");
    expect(instruction(applied.clients)).toBe(EDITED);
    const setupsBefore = (applied.clients[0]?.received ?? []).filter((line) => line.includes("systemInstruction"));
    expect(setupsBefore).toHaveLength(1);
    const newer = `${EDITED} Still the desk.`;
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: newer, baseRevision: 2 })).status).toBe(201);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 3 })).status).toBe(200);
    const setupsAfter = (applied.clients[0]?.received ?? []).filter((line) => line.includes("systemInstruction"));
    expect(setupsAfter).toEqual(setupsBefore);
    expect(applied.clients[0]?.received.join("\n")).not.toContain(newer);
    expect(instruction(applied.clients)).toBe(EDITED);
    await hangUp(applied.socket);
    expect(applied.clients[0]?.received.join("\n")).not.toContain(newer);

    const follow = await placeCall(token, mintedBody.generation, "intent_follow");
    expect(instruction(follow.clients)).toBe(newer);
    await hangUp(follow.socket);
  });

  it("sends a saved and applied 12,000-character prompt to the provider whole, and still does after the cap is lowered", async () => {
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const mintedBody = (await minted.json()) as { token: string; generation: number };
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const long = `${"Desk 字🙂\n".repeat(AGENT_PROMPT_LIMITS.maxChars / 8).slice(0, -1)}.`;
    expect([...long]).toHaveLength(AGENT_PROMPT_LIMITS.maxChars);
    expect((await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: long, baseRevision: 1 })).status).toBe(201);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);
    const call = await placeCall(mintedBody.token, mintedBody.generation, "intent_long");
    expect(instruction(call.clients)).toBe(long);
    await hangUp(call.socket);

    // A later release lowers the cap on new text. The revision already saved still applies and still calls.
    const limits = AGENT_PROMPT_LIMITS as { maxChars: number };
    const shipped = limits.maxChars;
    limits.maxChars = 4_000;
    try {
      expect(agentPromptText(long)).toBeUndefined();
      expect(storedAgentPromptText(long)).toBe(long);
      await env.CONFIG_DB.prepare(
        "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 3, ?, ?, 0)",
      )
        .bind(FLOW_ID, JSON.stringify({ ...JSON.parse(await appliedDefinition()), revision: 3 }), new Date().toISOString())
        .run();
      expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 3 })).status).toBe(200);
      const later = await placeCall(mintedBody.token, mintedBody.generation, "intent_long_lowered");
      expect(instruction(later.clients)).toBe(long);
      await hangUp(later.socket);
    } finally {
      limits.maxChars = shipped;
    }
  });

  it("applies the entry agent step's language on the call: a listed language, then detect (auto)", async () => {
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const mintedBody = (await minted.json()) as { token: string; generation: number };
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const sentText = (clients: { received: string[] }[]) => {
      const raw = clients.at(-1)?.received.find((line) => line.includes("systemInstruction")) ?? "{}";
      return (JSON.parse(raw) as { setup: { systemInstruction: { parts: { text: string }[] } } }).setup.systemInstruction.parts[0]!.text;
    };
    const stored = JSON.parse(SEEDED) as { steps: { promptText?: string; language?: string }[] };
    stored.steps[0]!.promptText = EDITED;
    for (const [index, language] of (["fr-FR", "auto"] as const).entries()) {
      stored.steps[0]!.language = language;
      await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ?, applied = 1 WHERE flow_id = ? AND revision = 1")
        .bind(JSON.stringify(stored), FLOW_ID)
        .run();
      const call = await placeCall(mintedBody.token, mintedBody.generation, `intent_language_${index}`);
      const text = sentText(call.clients);
      if (language === "auto") {
        expect(text.endsWith(`\n\n${BACKGROUND_AUDIO_INSTRUCTION}`)).toBe(true);
        expect(withoutBackgroundLine(text)).toMatch(/\n\nWhen this call started it was [^\n]+ where the caller is\.\n\nReply in the language the caller speaks\. If you are not sure which language that is, ask the caller\.$/);
        expect(text.startsWith(`${EDITED}\n\n`)).toBe(true);
      }
      else {
        expect(text.startsWith(`${EDITED}\n\n`)).toBe(true);
        expect(text).toContain("Always speak and reply in French");
        expect(text).not.toContain("English");
      }
      expect(call.clients.at(-1)?.received.join("")).not.toContain("languageCode");
      await hangUp(call.socket);
    }
  });

  it("loads, saves, and applies a revision that already holds a now-forbidden character", async () => {
    const legacy = `${EDITED}\u180e`;
    const stored = JSON.parse(SEEDED) as { steps: { promptText?: string }[] };
    stored.steps[0]!.promptText = legacy;
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ?, applied = 1 WHERE flow_id = ? AND revision = 1")
      .bind(JSON.stringify(stored), FLOW_ID)
      .run();
    const refused = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: legacy, baseRevision: 1 });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_prompt_text" });
    const posted = await post("/v0/flows", {
      ...JSON.parse(SEEDED),
      steps: [{ id: STEP_ID, type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, promptText: legacy }],
    });
    expect(posted.status).toBe(400);
    expect(await posted.json()).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_prompt_text"] });

    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const mintedBody = (await minted.json()) as { token: string; generation: number };
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const loaded = await placeCall(mintedBody.token, mintedBody.generation, "intent_legacy");
    expect(instruction(loaded.clients)).toBe(legacy);
    await hangUp(loaded.socket);

    const draft = { ...JSON.parse(SEEDED), revision: 2, steps: [{ ...(JSON.parse(SEEDED) as { steps: object[] }).steps[0], promptText: legacy }] };
    await env.CONFIG_DB.prepare(
      "INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 2, ?, ?, 0)",
    )
      .bind(FLOW_ID, JSON.stringify(draft), new Date().toISOString())
      .run();
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 2 })).status).toBe(200);

    const saved = await post(`/v0/flows/${FLOW_ID}/steps/${STEP_ID}/prompt`, { text: EDITED, baseRevision: 2 });
    expect(saved.status).toBe(201);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 3")
      .bind(FLOW_ID)
      .first<{ definition_json: string }>();
    const clean = JSON.parse(row?.definition_json ?? "{}") as { steps: { promptText?: string }[] };
    expect(clean.steps[0]?.promptText).toBe(EDITED);
    expect(clean.steps[0]?.promptText).not.toContain("\u180e");
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 3 })).status).toBe(200);
    const repaired = await placeCall(mintedBody.token, mintedBody.generation, "intent_repaired");
    expect(instruction(repaired.clients)).toBe(EDITED);
    await hangUp(repaired.socket);
  });
});
