import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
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
import migration16 from "../backend/migrations/0016_text_number_in_step.sql?raw";
import { walkFrom } from "../backend/src/flow-runner";
import { TEXTS_PER_HOUR, sendStepTexts } from "../backend/src/step-texts";
import type { FlowRevision, TextStep } from "../shared/contracts/flow";
import { emergencyPhoneNumber, validateFlow } from "../shared/schema/flow";
import worker from "../backend/src/index";
import { resetCheckLimitForTests } from "../backend/src/http/integrations";
import { geminiCredentialEnv } from "../backend/src/integrations/gemini";
import { normalizeKey, readIntegrationFields, recordCheck, saveIntegrationFields, savedInstanceIds, savedMarker } from "../backend/src/integrations/key-store";
import { webhookPhoneName, webhookSignature } from "../backend/src/integrations/webhook";
import { recordCallLog } from "../backend/src/call-log";
import { setGatewayConnectForTests, type GatewayConnect, type GatewaySocket } from "../backend/src/integrations/sip";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { INTEGRATIONS, type IntegrationStatus } from "../shared/contracts/integrations";
import { network } from "./network";

/*
 * Integrations: the catalog's status route and the write-only Gemini key. Every key here is made up, and no test
 * reaches Google: the one check request is answered by a local handler.
 */

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const KEY = "AIzaSyntheticTestKey-0123456789abcdefXYZ";
const OTHER_KEY = "AIzaSyntheticTestKey-second-9876543210";
const MODEL_URL = "https://generativelanguage.googleapis.com/v1beta/models/:model";
const TWILIO = {
  accountSid: "AC0123456789abcdef0123456789abcdef",
  authToken: "fedcba9876543210fedcba9876543210",
  callerNumber: "+15550100000",
};
const TWILIO_ACCOUNT_URL = "https://api.twilio.com/2010-04-01/Accounts/:sid.json";
const TWILIO_NUMBERS_URL = "https://api.twilio.com/2010-04-01/Accounts/:sid/IncomingPhoneNumbers.json";

let cookie = "";
let checkStatus = 200;
let checkKeys: string[] = [];
let checkUrls: string[] = [];
let twilioStatus = 200;
let twilioAccountState = "active";
let twilioOwned: string[] = [];
let twilioAuth: string[] = [];
let twilioUrls: string[] = [];
let hookStatus = 200;
let hookCalls: { url: string; body: string; signature: string | null; redirect: boolean }[] = [];
const HOOK = "https://hooks.example.com/yada/abcdef0123456789";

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

async function list(): Promise<{ text: string; rows: IntegrationStatus[]; keyStoreReady: boolean }> {
  const response = await workerFetch("/v0/integrations", { headers: { cookie } });
  expect(response.status).toBe(200);
  const text = await response.text();
  const body = JSON.parse(text) as { integrations: IntegrationStatus[]; keyStoreReady: boolean };
  return { text, rows: body.integrations, keyStoreReady: body.keyStoreReady };
}

async function gemini(): Promise<IntegrationStatus> {
  const row = (await list()).rows.find((item) => item.id === "gemini");
  if (!row) throw new Error("no gemini row");
  return row;
}

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration11, migration12, migration13, migration14, migration15, migration16]) {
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
  checkStatus = 200;
  checkKeys = [];
  checkUrls = [];
  network.use(
    http.get(MODEL_URL, ({ request }) => {
      checkKeys.push(request.headers.get("x-goog-api-key") ?? "");
      checkUrls.push(request.url);
      return HttpResponse.json({ name: "models/x" }, { status: checkStatus });
    }),
    http.get(TWILIO_ACCOUNT_URL, ({ request, params }) => {
      twilioAuth.push(request.headers.get("authorization") ?? "");
      twilioUrls.push(request.url);
      if (twilioStatus !== 200) return HttpResponse.json({ code: 20003, message: "Authenticate" }, { status: twilioStatus });
      return HttpResponse.json({ sid: params.sid, status: twilioAccountState, auth_token: "never-read-by-the-worker" });
    }),
    http.get(TWILIO_NUMBERS_URL, ({ request }) => {
      twilioAuth.push(request.headers.get("authorization") ?? "");
      twilioUrls.push(request.url);
      const asked = new URL(request.url).searchParams.get("PhoneNumber");
      const matches = twilioOwned.filter((number) => number === asked).map((number) => ({ phone_number: number, sid: "PN0" }));
      return HttpResponse.json({ incoming_phone_numbers: matches, page_size: 1 });
    }),
  );
  network.use(
    http.post("https://hooks.example.com/*", async ({ request }) => {
      hookCalls.push({ url: request.url, body: await request.text(), signature: request.headers.get("x-yada-signature"), redirect: false });
      if (hookStatus === 302) return new HttpResponse(null, { status: 302, headers: { location: "https://elsewhere.example.net/steal" } });
      return HttpResponse.json({ ok: true }, { status: hookStatus });
    }),
    http.post("https://elsewhere.example.net/*", ({ request }) => {
      hookCalls.push({ url: request.url, body: "", signature: null, redirect: true });
      return HttpResponse.json({});
    }),
  );
  hookStatus = 200;
  hookCalls = [];
  twilioStatus = 200;
  twilioAccountState = "active";
  twilioOwned = [TWILIO.callerNumber];
  twilioAuth = [];
  twilioUrls = [];
  await env.CONFIG_DB.prepare("DELETE FROM integration_credential").run();
  resetCheckLimitForTests();
});

describe("integrations status", () => {
  it("needs a signed-in operator", async () => {
    expect((await workerFetch("/v0/integrations")).status).toBe(401);
    expect((await workerFetch("/v0/integrations/gemini/key", { method: "POST", body: JSON.stringify({ apiKey: KEY }) })).status).toBe(401);
  });

  it("lists every catalog entry; the AI voices, Twilio, the webhook, the SIP line and Google Calendar are available", async () => {
    const { rows, keyStoreReady } = await list();
    expect(rows.map((row) => row.id)).toEqual(INTEGRATIONS.map((entry) => entry.id));
    expect(keyStoreReady).toBe(true);
    for (const row of rows) {
      if (["gemini", "openai", "xai", "twilio", "webhook", "sip", "google_calendar"].includes(row.id)) continue;
      expect(row).toMatchObject({ state: "not_available", usable: false, savedAt: null, settings: null });
    }
    expect(rows.find((row) => row.id === "twilio")).toMatchObject({ state: "not_set_up", usable: false, settings: null });
    expect(rows.find((row) => row.id === "openai")).toMatchObject({ state: "not_set_up", usable: false });
    expect(rows.find((row) => row.id === "xai")).toMatchObject({ state: "not_set_up", usable: false });
    // The suite's Worker has a server secret, so Gemini starts as set by the server owner.
    expect(rows.find((row) => row.id === "gemini")).toMatchObject({ state: "server_secret", usable: true, savedAt: null });
  });
});

describe("Gemini key", () => {
  it("saves, checks once with the key in a header, and never returns or stores it in plain text", async () => {
    const response = await post("/v0/integrations/gemini/key", { apiKey: `  ${KEY}  ` });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).integration).toMatchObject({ id: "gemini", state: "working", usable: true, problem: null });
    expect(checkKeys).toEqual([KEY]);
    expect(checkUrls[0]).not.toContain(KEY);

    const row = await env.CONFIG_DB.prepare("SELECT ciphertext, iv, saved_by FROM integration_credential WHERE integration_id = 'gemini'").first<{
      ciphertext: string;
      iv: string;
      saved_by: string;
    }>();
    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(KEY);
    expect(atob(row?.ciphertext ?? "")).not.toContain(KEY);

    const listed = await list();
    expect(listed.text).not.toContain(KEY);
    expect(await gemini()).toMatchObject({ state: "working" });
  });

  it("takes over from the server secret for calls", async () => {
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe("local-test-api-key");
    await post("/v0/integrations/gemini/key", { apiKey: KEY });
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe(KEY);
    await post("/v0/integrations/gemini/key", { apiKey: OTHER_KEY });
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe(OTHER_KEY);
    expect((await post("/v0/integrations/gemini/key/delete", {})).status).toBe(200);
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe("local-test-api-key");
    expect(await gemini()).toMatchObject({ state: "server_secret", savedAt: null });
  });

  it("reports a refused key in plain words", async () => {
    checkStatus = 403;
    const response = await post("/v0/integrations/gemini/key", { apiKey: KEY });
    const status = (await response.json()) as { integration: IntegrationStatus };
    expect(status.integration.state).toBe("not_working");
    expect(status.integration.problem).toMatch(/refused the key/);
    checkStatus = 200;
    const again = (await (await post("/v0/integrations/gemini/check", {})).json()) as { integration: IntegrationStatus };
    expect(again.integration.state).toBe("working");
  });

  it("refuses malformed keys, coming-soon integrations, and requests without the dashboard's headers", async () => {
    expect((await post("/v0/integrations/gemini/key", { apiKey: "short" })).status).toBe(400);
    expect((await post("/v0/integrations/gemini/key", { apiKey: "has a space in it 0123456789" })).status).toBe(400);
    expect((await post("/v0/integrations/gemini/key", { apiKey: 42 })).status).toBe(400);
    expect((await post("/v0/integrations/home_assistant/key", { apiKey: KEY })).status).toBe(404);
    expect((await post("/v0/integrations/gemini/key", { apiKey: KEY }, { [CSRF_HEADER]: null })).status).toBe(401);
    expect((await post("/v0/integrations/gemini/key", { apiKey: KEY }, { origin: "https://elsewhere.invalid" })).status).toBe(401);
    const count = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM integration_credential").first<{ n: number }>();
    expect(count?.n).toBe(0);
    expect(checkKeys).toEqual([]);
  });

  it("marks a key it can no longer decrypt as unreadable instead of using it", async () => {
    await post("/v0/integrations/gemini/key", { apiKey: KEY });
    await env.CONFIG_DB.prepare("UPDATE integration_credential SET integration_id = 'gemini', ciphertext = ? WHERE integration_id = 'gemini'")
      .bind(btoa("not the sealed key at all, 32 bytes+"))
      .run();
    expect(await gemini()).toMatchObject({ state: "unreadable", usable: true });
    // The server secret still applies; the unreadable key is never sent anywhere.
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe("local-test-api-key");
  });

  it("normalizes keys as typed", () => {
    expect(normalizeKey(` ${KEY}\n`)).toBe(KEY);
    expect(normalizeKey("x".repeat(257))).toBeNull();
    expect(normalizeKey(null)).toBeNull();
  });
});

async function twilio(): Promise<IntegrationStatus> {
  const row = (await list()).rows.find((item) => item.id === "twilio");
  if (!row) throw new Error("no twilio row");
  return row;
}

describe("Twilio account", () => {
  it("does not record a slow check against details saved after it started", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const before = await savedMarker(env, "twilio");
    expect(before).toEqual(expect.any(String));
    await post("/v0/integrations/twilio/key", { fields: { ...TWILIO, authToken: "f".repeat(32) } });
    const row = () => env.CONFIG_DB.prepare("SELECT check_ok FROM integration_credential WHERE integration_id = 'twilio'").first<{ check_ok: number }>();
    const after = (await row())?.check_ok;
    await recordCheck(env, "twilio", after !== 1, after === 1 ? "refused" : null, before);
    expect((await row())?.check_ok).toBe(after);
    await recordCheck(env, "twilio", after !== 1, after === 1 ? "refused" : null, await savedMarker(env, "twilio"));
    expect((await row())?.check_ok).toBe(after === 1 ? 0 : 1);
  });

  it("saves all three fields, checks the account and the number, and never returns the auth token", async () => {
    const response = await post("/v0/integrations/twilio/key", {
      fields: { accountSid: ` ${TWILIO.accountSid} `, authToken: TWILIO.authToken, callerNumber: "+1 (555) 010-0000" },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(TWILIO.authToken);
    expect(JSON.parse(text).integration).toMatchObject({
      id: "twilio",
      state: "working",
      usable: true,
      problem: null,
      settings: { accountSid: TWILIO.accountSid, callerNumber: TWILIO.callerNumber },
    });
    // One account read and one number lookup, both with Basic auth to Twilio's own host; the token is never in a URL.
    expect(twilioUrls).toHaveLength(2);
    expect(twilioUrls[1]).toContain(`PhoneNumber=${encodeURIComponent(TWILIO.callerNumber)}`);
    for (const url of twilioUrls) {
      expect(url.startsWith("https://api.twilio.com/2010-04-01/Accounts/")).toBe(true);
      expect(url).not.toContain(TWILIO.authToken);
    }
    expect(twilioAuth).toEqual([0, 1].map(() => `Basic ${btoa(`${TWILIO.accountSid}:${TWILIO.authToken}`)}`));

    const row = await env.CONFIG_DB.prepare("SELECT ciphertext, settings_json, secret_format FROM integration_credential WHERE integration_id = 'twilio'").first<{
      ciphertext: string;
      settings_json: string;
      secret_format: number;
    }>();
    expect(row?.secret_format).toBe(2);
    expect(JSON.stringify(row)).not.toContain(TWILIO.authToken);
    expect(atob(row?.ciphertext ?? "")).not.toContain(TWILIO.authToken);
    expect(JSON.parse(row?.settings_json ?? "{}")).toEqual({ accountSid: TWILIO.accountSid, callerNumber: TWILIO.callerNumber });
    expect((await list()).text).not.toContain(TWILIO.authToken);

    const read = await readIntegrationFields(env, "twilio");
    expect(read).toEqual({ kind: "fields", secrets: { authToken: TWILIO.authToken }, settings: { accountSid: TWILIO.accountSid, callerNumber: TWILIO.callerNumber } });
  });

  it("reports refused credentials, an inactive account and a number the account does not own", async () => {
    twilioStatus = 401;
    let status = ((await (await post("/v0/integrations/twilio/key", { fields: TWILIO })).json()) as { integration: IntegrationStatus }).integration;
    expect(status).toMatchObject({ state: "not_working", usable: true });
    expect(status.problem).toMatch(/refused the Account SID and auth token/);

    twilioStatus = 200;
    twilioAccountState = "suspended";
    status = ((await (await post("/v0/integrations/twilio/check", {})).json()) as { integration: IntegrationStatus }).integration;
    expect(status.problem).toMatch(/suspended or closed/);

    twilioAccountState = "active";
    twilioOwned = ["+15550109999"];
    status = ((await (await post("/v0/integrations/twilio/check", {})).json()) as { integration: IntegrationStatus }).integration;
    expect(status.state).toBe("not_working");
    expect(status.problem).toMatch(/not one of its Twilio numbers/);
    expect((await twilio()).problem).toMatch(/not one of its Twilio numbers/);

    twilioOwned = [TWILIO.callerNumber];
    status = ((await (await post("/v0/integrations/twilio/check", {})).json()) as { integration: IntegrationStatus }).integration;
    expect(status.state).toBe("working");
  });

  it("refuses missing, malformed, extra or misplaced fields and saves nothing", async () => {
    const bad: unknown[] = [
      { apiKey: TWILIO.authToken },
      { fields: { accountSid: TWILIO.accountSid, authToken: TWILIO.authToken } },
      { fields: { ...TWILIO, accountSid: "SK0123456789abcdef0123456789abcdef" } },
      { fields: { ...TWILIO, authToken: "too-short" } },
      { fields: { ...TWILIO, callerNumber: "5550100000" } },
      { fields: { ...TWILIO, callerNumber: "+911" } },
      { fields: { ...TWILIO, region: "ie1" } },
      { fields: { ...TWILIO, authToken: 42 } },
      { fields: [TWILIO.accountSid, TWILIO.authToken, TWILIO.callerNumber] },
    ];
    for (const body of bad) expect((await post("/v0/integrations/twilio/key", body)).status).toBe(400);
    const count = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM integration_credential").first<{ n: number }>();
    expect(count?.n).toBe(0);
    expect(twilioUrls).toEqual([]);
  });

  it("will not decrypt the token next to settings it was not saved with", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    // Someone who can write the database, but not read the token, points the account at another number.
    await env.CONFIG_DB.prepare("UPDATE integration_credential SET settings_json = ? WHERE integration_id = 'twilio'")
      .bind(JSON.stringify({ accountSid: TWILIO.accountSid, callerNumber: "+15550109999" }))
      .run();
    expect(await twilio()).toMatchObject({ state: "unreadable", usable: false });
    expect(await readIntegrationFields(env, "twilio")).toEqual({ kind: "unreadable" });
    twilioUrls = [];
    expect((await post("/v0/integrations/twilio/check", {})).status).toBe(200);
    expect(twilioUrls).toEqual([]);
  });

  it("removes the account and leaves Gemini alone", async () => {
    await post("/v0/integrations/gemini/key", { apiKey: KEY });
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const removed = (await (await post("/v0/integrations/twilio/key/delete", {})).json()) as { integration: IntegrationStatus };
    expect(removed.integration).toMatchObject({ state: "not_set_up", savedAt: null, settings: null, usable: false });
    expect(await gemini()).toMatchObject({ state: "working" });
    expect(await readIntegrationFields(env, "twilio")).toEqual({ kind: "none" });
  });

  it("still accepts the Gemini key inside a fields object", async () => {
    const response = await post("/v0/integrations/gemini/key", { fields: { apiKey: KEY } });
    expect(response.status).toBe(200);
    expect((await geminiCredentialEnv(env)).GEMINI_API_KEY).toBe(KEY);
  });
});

async function webhook(): Promise<IntegrationStatus> {
  const row = (await list()).rows.find((item) => item.id === "webhook");
  if (!row) throw new Error("no webhook row");
  return row;
}

describe("Webhook", () => {
  it("saves the address write-only, shows only its host, and checks it with one signed test event", async () => {
    const response = await post("/v0/integrations/webhook/key", { fields: { url: HOOK, signingSecret: "sixteen-chars-or-more" } });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("abcdef0123456789");
    expect(text).not.toContain("sixteen-chars-or-more");
    expect(JSON.parse(text).integration).toMatchObject({ id: "webhook", state: "working", usable: true, settings: { urlHost: "hooks.example.com" } });
    expect(hookCalls).toHaveLength(1);
    const sent = hookCalls[0];
    expect(sent?.url).toBe(HOOK);
    expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({ event: "integration.test" });
    const t = Number(/^t=(\d+),v1=[0-9a-f]{64}$/.exec(sent?.signature ?? "")?.[1]);
    expect(sent?.signature).toBe(await webhookSignature("sixteen-chars-or-more", sent?.body ?? "", t));
    expect((await list()).text).not.toContain("abcdef0123456789");
  });

  it("sends no signature without a secret, and leaves an empty optional secret out", async () => {
    await post("/v0/integrations/webhook/key", { fields: { url: HOOK, signingSecret: "" } });
    expect(hookCalls[0]?.signature).toBeNull();
    expect(await readIntegrationFields(env, "webhook")).toMatchObject({ kind: "fields", secrets: { url: HOOK } });
  });

  it("does not follow a redirect, and says why the check failed", async () => {
    hookStatus = 302;
    const status = ((await (await post("/v0/integrations/webhook/key", { fields: { url: HOOK } })).json()) as { integration: IntegrationStatus }).integration;
    expect(status.state).toBe("not_working");
    expect(status.problem).toMatch(/somewhere else/);
    expect(hookCalls.some((call) => call.redirect)).toBe(false);
    hookStatus = 404;
    const again = ((await (await post("/v0/integrations/webhook/check", {})).json()) as { integration: IntegrationStatus }).integration;
    expect(again.problem).toMatch(/nothing there/);
  });

  it("refuses addresses the rules do not allow, with the reason, and saves nothing", async () => {
    for (const url of ["http://hooks.example.com/x", "https://127.0.0.1/x", "https://nas.local/x", "https://operators.invalid/v0/integrations", "https://u:p@hooks.example.com/x"]) {
      const response = await post("/v0/integrations/webhook/key", { fields: { url } });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string; problem?: string };
      expect(["invalid_fields", "invalid_address"]).toContain(body.error);
    }
    const ip = (await (await post("/v0/integrations/webhook/key", { fields: { url: "https://10.0.0.8/hook" } })).json()) as { error: string; field: string; problem: string };
    expect(ip).toMatchObject({ error: "invalid_address", field: "url", problem: "Use a host name, not an IP address." });
    expect((await post("/v0/integrations/webhook/key", { fields: { url: HOOK, signingSecret: "short" } })).status).toBe(400);
    const count = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM integration_credential").first<{ n: number }>();
    expect(count?.n).toBe(0);
    expect(hookCalls).toEqual([]);
  });

  it("tells the webhook when a call ends, with no number in the event", async () => {
    await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit (kit_id, display_name, group_id) SELECT 'kit_hook_test', 'Hall Phone', group_id FROM kit_group LIMIT 1")
      .run();
    await post("/v0/integrations/webhook/key", { fields: { url: HOOK, signingSecret: "sixteen-chars-or-more" } });
    hookCalls = [];
    const startedAt = Date.parse("2026-11-25T15:00:00.000Z");
    await recordCallLog(env, {
      kitId: "kit_hook_test",
      startedAt,
      endedAt: startedAt + 61_400,
      direction: "out",
      kind: "phone",
      otherParty: "+15550109999",
      outcome: "answered",
    });
    expect(hookCalls).toHaveLength(1);
    const event = JSON.parse(hookCalls[0]?.body ?? "{}");
    expect(event).toMatchObject({
      event: "call.ended",
      call: { phoneId: "kit_hook_test", phoneName: "Hall Phone", direction: "out", kind: "phone", outcome: "answered", startedAt: "2026-11-25T15:00:00.000Z", durationSeconds: 61 },
    });
    expect(hookCalls[0]?.body).not.toContain("5550109999");
    expect(hookCalls[0]?.body).not.toContain("9999");
    expect(hookCalls[0]?.signature).toMatch(/^t=\d+,v1=/);
  });

  it("never reports an emergency call to the webhook", async () => {
    await post("/v0/integrations/webhook/key", { fields: { url: HOOK } });
    hookCalls = [];
    await recordCallLog(env, { kitId: "kit_hook_test", startedAt: 1, endedAt: 2, direction: "out", kind: "emergency", outcome: "rejected" });
    expect(hookCalls).toEqual([]);
  });

  it("leaves number-like words and email addresses out of the phone name", () => {
    expect(webhookPhoneName("Hall Phone")).toBe("Hall Phone");
    expect(webhookPhoneName("Room 12")).toBe("Room 12");
    expect(webhookPhoneName("Mum 07700 900123")).toBe("Mum");
    expect(webhookPhoneName("Mum +447700900123")).toBe("Mum");
    expect(webhookPhoneName("Desk ada@example.com")).toBe("Desk");
    expect(webhookPhoneName("555-0199")).toBeNull();
    expect(webhookPhoneName(null)).toBeNull();
  });

  it("sends nothing at the end of a call when no webhook is set up", async () => {
    await recordCallLog(env, { kitId: "kit_hook_test", startedAt: 1, endedAt: 2, direction: "in", kind: "phone", outcome: "missed" });
    expect(hookCalls).toEqual([]);
    expect((await webhook()).state).toBe("not_set_up");
  });
});

const SIP = {
  lineName: "Home line",
  gatewayUrl: "wss://gateway.example.com/yada",
  gatewayToken: "gateway-token-0123456789abcdef",
  sipServer: "sip.example.com",
  sipPort: "5061",
  transport: "tls",
  sipUsername: "1001",
  sipPassword: "sip-pass-not-shown",
  callerId: "+1 555 010 0000",
};

type GatewayScript = { status?: number; reply?: string | null | (string | null)[]; failed?: true; sendThrows?: true };

function fakeGateway(script: GatewayScript, seen: { url: string; token: string; sent: string[]; closed?: boolean }[]): GatewayConnect {
  return async (url, token) => {
    const entry: { url: string; token: string; sent: string[]; closed?: boolean } = { url, token, sent: [] as string[] };
    seen.push(entry);
    if (script.failed) return { failed: true };
    if (script.status) return { status: script.status };
    const listeners: Record<string, ((event: { data: unknown }) => void)[]> = { message: [], close: [], error: [] };
    const socket: GatewaySocket = {
      send(message) {
        entry.sent.push(message);
        if (script.sendThrows) throw new Error("socket closed");
        const reply = script.reply;
        if (reply === undefined) return;
        queueMicrotask(() => {
          for (const one of Array.isArray(reply) ? reply : [reply]) {
            if (one === null) for (const listener of listeners.close ?? []) listener({ data: null });
            else for (const listener of listeners.message ?? []) listener({ data: one });
          }
        });
      },
      close() {
        entry.closed = true;
      },
      addEventListener(type: string, listener: (event: { data: unknown }) => void) {
        listeners[type]?.push(listener);
      },
    } as GatewaySocket;
    return { socket };
  };
}

async function sipLines(): Promise<IntegrationStatus[]> {
  const response = await workerFetch("/v0/integrations", { headers: { cookie } });
  const body = (await response.json()) as { instances: Record<string, IntegrationStatus[]> };
  return body.instances.sip ?? [];
}

async function sip(): Promise<IntegrationStatus> {
  const row = (await list()).rows.find((item) => item.id === "sip");
  if (!row) throw new Error("no sip row");
  return row;
}

describe("SIP line", () => {
  it("saves the line, sends the password only to the gateway, and is working once the gateway is registered", async () => {
    const seen: { url: string; token: string; sent: string[] }[] = [];
    setGatewayConnectForTests(fakeGateway({ reply: JSON.stringify({ type: "status", registered: true }) }, seen));
    try {
      const response = await post("/v0/integrations/sip/key", { fields: SIP });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(SIP.sipPassword);
      expect(text).not.toContain(SIP.gatewayToken);
      expect(JSON.parse(text).integration).toMatchObject({
        id: "sip",
        state: "working",
        settings: { lineName: "Home line", gatewayUrl: SIP.gatewayUrl, sipServer: "sip.example.com", sipPort: "5061", transport: "tls", sipUsername: "1001", callerId: "+15550100000" },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ url: SIP.gatewayUrl, token: SIP.gatewayToken });
      const hello = JSON.parse(seen[0]?.sent[0] ?? "{}");
      expect(hello).toMatchObject({
        type: "hello",
        protocol: "yada-sip-gateway.v0",
        purpose: "check",
        sip: { server: "sip.example.com", port: 5061, transport: "tls", username: "1001", password: SIP.sipPassword, callerId: "+15550100000" },
      });
      expect((await list()).text).not.toContain(SIP.sipPassword);
    } finally {
      setGatewayConnectForTests(null);
    }
  });

  it("names each way a gateway check can fail", async () => {
    const cases: [GatewayScript, RegExp][] = [
      [{ status: 401 }, /refused the token/],
      [{ status: 200 }, /not a SIP gateway/],
      [{ failed: true }, /could not be reached/],
      [{ reply: null }, /did not report back/],
      [{ reply: ["not json", null] }, /did not report back/],
      [{ sendThrows: true }, /could not be reached/],
      [{ reply: JSON.stringify({ type: "status", registered: false }) }, /could not sign in to the SIP server/],
    ];
    for (const [script, problem] of cases) {
      setGatewayConnectForTests(fakeGateway(script, []));
      try {
        resetCheckLimitForTests();
        const status = ((await (await post("/v0/integrations/sip/key", { fields: SIP })).json()) as { integration: IntegrationStatus }).integration;
        expect(status.state).toBe("not_working");
        expect(status.problem).toMatch(problem);
      } finally {
        setGatewayConnectForTests(null);
      }
    }
    expect((await sip()).state).toBe("not_working");
  });

  it("waits past a greeting for the status, and closes the socket when sending fails", async () => {
    setGatewayConnectForTests(fakeGateway({ reply: [JSON.stringify({ type: "hello" }), "keepalive", JSON.stringify({ type: "status", registered: true })] }, []));
    try {
      const status = ((await (await post("/v0/integrations/sip/key", { fields: SIP })).json()) as { integration: IntegrationStatus }).integration;
      expect(status.state).toBe("working");
    } finally {
      setGatewayConnectForTests(null);
    }
    const seen: { url: string; token: string; sent: string[]; closed?: boolean }[] = [];
    setGatewayConnectForTests(fakeGateway({ sendThrows: true }, seen));
    try {
      resetCheckLimitForTests();
      await post("/v0/integrations/sip/check", {});
      expect(seen[0]?.closed).toBe(true);
    } finally {
      setGatewayConnectForTests(null);
    }
  });

  it("holds the gateway and the SIP server to the address rules, and refuses bad ports and transports", async () => {
    const seen: { url: string; token: string; sent: string[] }[] = [];
    setGatewayConnectForTests(fakeGateway({ reply: "{}" }, seen));
    try {
      const bad: Record<string, string>[] = [
        { gatewayUrl: "https://gateway.example.com/yada" },
        { gatewayUrl: "wss://192.168.1.20/yada" },
        { gatewayUrl: "wss://pbx.local/yada" },
        { sipServer: "10.0.0.5" },
        { sipServer: "pbx.lan" },
        { sipServer: "localhost" },
        { sipPort: "70000" },
        { sipPort: "0" },
        { transport: "ws" },
        { gatewayToken: "short" },
        { sipPassword: "" },
        { lineName: "x".repeat(41) },
        { lineName: "Two\nlines" },
        { callerId: "555" },
      ];
      for (const change of bad) expect((await post("/v0/integrations/sip/key", { fields: { ...SIP, ...change } })).status, JSON.stringify(change)).toBe(400);
      const { callerId: _omit, ...withoutCaller } = SIP;
      expect((await post("/v0/integrations/sip/key", { fields: withoutCaller })).status).toBe(200);
      expect(seen).toHaveLength(1);
    } finally {
      setGatewayConnectForTests(null);
    }
  });

  it("will not hand the password to a gateway address edited in the database", async () => {
    setGatewayConnectForTests(fakeGateway({ reply: JSON.stringify({ type: "status", registered: true }) }, []));
    await post("/v0/integrations/sip/key", { fields: SIP });
    const row = await env.CONFIG_DB.prepare("SELECT settings_json FROM integration_credential WHERE integration_id = 'sip'").first<{ settings_json: string }>();
    const moved = { ...JSON.parse(row?.settings_json ?? "{}"), gatewayUrl: "wss://attacker.example.net/" };
    await env.CONFIG_DB.prepare("UPDATE integration_credential SET settings_json = ? WHERE integration_id = 'sip'").bind(JSON.stringify(moved)).run();
    const seen: { url: string; token: string; sent: string[] }[] = [];
    setGatewayConnectForTests(fakeGateway({ reply: "{}" }, seen));
    try {
      await post("/v0/integrations/sip/check", {});
      expect(seen).toEqual([]);
      expect(await sip()).toMatchObject({ state: "unreadable" });
    } finally {
      setGatewayConnectForTests(null);
    }
  });
});

describe("Send a text step number", () => {
  const withText = (to: unknown) => ({
    schemaVersion: "v0",
    flowId: "flow_x",
    name: "x",
    revision: 1,
    entryStepId: "text_a",
    steps: [
      { id: "text_a", type: "text", to, text: "Hello", nextStepId: "hang_b" },
      { id: "hang_b", type: "hangup", reason: "completed" },
    ],
  });

  it("rewrites revisions saved with a saved-number text step to carry the number in the step", async () => {
    await applySql(`CREATE TABLE dial_target (target_id TEXT PRIMARY KEY, label TEXT NOT NULL, number_e164 TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL);
      CREATE UNIQUE INDEX dial_target_number ON dial_target (number_e164)`);
    await env.CONFIG_DB.prepare("INSERT INTO dial_target VALUES ('num_aaaaaaaaaaaa', 'Mom', '+15550101111', 'x', 't')").run();
    const legacy = {
      schemaVersion: "v0",
      flowId: "flow_legacy_texts",
      name: "Legacy",
      revision: 1,
      entryStepId: "text_a",
      steps: [
        { id: "text_a", type: "text", targetId: "num_aaaaaaaaaaaa", text: "Picked up", nextStepId: "text_gone" },
        { id: "text_gone", type: "text", targetId: "num_bbbbbbbbbbbb", text: "Number removed", nextStepId: "dial_c" },
        { id: "dial_c", type: "dial", targetId: "kit_back_room", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null },
      ],
    };
    await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_legacy_texts', 1, ?, 'x', 1)")
      .bind(JSON.stringify(legacy))
      .run();
    await applySql(migration16);
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = 'flow_legacy_texts'").first<{ definition_json: string }>();
    const steps = (JSON.parse(row?.definition_json ?? "{}") as { steps: Record<string, unknown>[] }).steps;
    expect(steps.map((step) => step.id)).toEqual(["text_a", "text_gone", "dial_c"]);
    expect(steps[0]).toEqual({ id: "text_a", type: "text", text: "Picked up", nextStepId: "text_gone", to: "+15550101111" });
    // Its saved number was already gone: an empty number, which the dashboard asks to be filled in.
    expect(steps[1]).toMatchObject({ to: "" });
    expect(steps[1]).not.toHaveProperty("targetId");
    // A Dial step's target is a phone, not a saved number, and is left alone.
    expect(steps[2]).toMatchObject({ targetId: "kit_back_room" });
    const fixed = { ...legacy, steps: [steps[0], { id: "dial_c", type: "hangup", reason: "completed" }] };
    expect(validateFlow({ ...fixed, steps: [{ ...steps[0], nextStepId: "dial_c" }, fixed.steps[1]] }).ok).toBe(true);
    // The stored revision, with its now-empty number, still runs: that step sends nothing. A new save needs a number.
    const stored = { ...legacy, steps: [steps[0], { ...steps[1], nextStepId: null }] };
    expect(validateFlow(stored, { storedPrompt: true }).ok).toBe(true);
    expect(validateFlow(stored).ok).toBe(false);
    expect(await env.CONFIG_DB.prepare("SELECT name FROM sqlite_master WHERE name = 'dial_target'").first()).toBeNull();
    await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = 'flow_legacy_texts'").run();
  });

  it("keeps the number in the step, as E.164", () => {
    const valid = validateFlow(withText("+15550101111"));
    expect(valid.ok && valid.flow.steps[0]).toMatchObject({ type: "text", to: "+15550101111" });
    for (const to of ["5550101111", "+1 555 010 1111", "+0555010111", "", 15550101111, "+1555010111122233"]) {
      expect(validateFlow(withText(to)).ok, String(to)).toBe(false);
    }
  });

  it("refuses an emergency number when the flow is saved", () => {
    for (const to of ["+1911", "+44999", "+61000", "+112"]) {
      const result = validateFlow(withText(to));
      expect(result.ok, to).toBe(false);
    }
    const extra = validateFlow(withText("+15550101111"), { extraEmergencyNumbers: ["15550101111"] });
    expect(extra.ok).toBe(false);
    expect(!extra.ok && extra.errors.map((error) => error.code)).toContain("emergency_not_configurable_in_flow");
  });

  it("no longer serves the saved-numbers list", async () => {
    expect((await workerFetch("/v0/numbers", { headers: { cookie } })).status).toBe(404);
  });
});

describe("step runner walk", () => {
  const flow = (steps: FlowRevision["steps"], entryStepId: string): FlowRevision => ({ schemaVersion: "v0", flowId: "flow_x", name: "x", revision: 1, entryStepId, steps });
  const text = (id: string, nextStepId: string | null): TextStep => ({ id, type: "text", to: "+15550101111", text: id, nextStepId });
  const agent = { id: "agent_a", type: "agent" as const, promptId: "prompt_x", maxDurationMs: 1000, nextStepId: "text_c" };

  it("collects texts up to Talk to AI, then from the step after it to the end", () => {
    const f = flow([text("text_a", "text_b"), text("text_b", "agent_a"), agent, text("text_c", "hang_d"), { id: "hang_d", type: "hangup", reason: "completed" }], "text_a");
    const before = walkFrom(f, f.entryStepId);
    expect(before.texts.map((step) => step.id)).toEqual(["text_a", "text_b"]);
    expect(before.stop).toMatchObject({ kind: "agent", step: { id: "agent_a" } });
    const after = walkFrom(f, "text_c");
    expect(after.texts.map((step) => step.id)).toEqual(["text_c"]);
    expect(after.stop).toEqual({ kind: "end" });
  });

  it("collects Say a message steps with typed words, and ends a flow with no Talk to AI", () => {
    const say = (id: string, nextStepId: string | null) => ({ id, type: "play" as const, text: `${id} words`, nextStepId });
    const f = flow([say("say_a", "text_b"), text("text_b", "say_c"), say("say_c", "hang_d"), { id: "hang_d", type: "hangup", reason: "completed" }], "say_a");
    const walked = walkFrom(f, f.entryStepId);
    expect(walked.says.map((step) => step.id)).toEqual(["say_a", "say_c"]);
    expect(walked.texts.map((step) => step.id)).toEqual(["text_b"]);
    expect(walked.stop).toEqual({ kind: "end" });
    const loop = flow([say("say_a", "say_b"), say("say_b", "say_a")], "say_a");
    expect(walkFrom(loop, "say_a").stop).toEqual({ kind: "loop" });
  });

  it("stops at a step the Worker does not run yet, and at a loop", () => {
    const unsupported = flow([text("text_a", "play_b"), { id: "play_b", type: "play", assetId: "asset_x", nextStepId: null }], "text_a");
    expect(walkFrom(unsupported, "text_a").stop).toMatchObject({ kind: "unsupported", step: { id: "play_b" } });
    const loop = flow([text("text_a", "text_b"), text("text_b", "text_a")], "text_a");
    const walked = walkFrom(loop, "text_a");
    expect(walked.stop).toEqual({ kind: "loop" });
    expect(walked.texts.map((step) => step.id)).toEqual(["text_a", "text_b"]);
  });
});

describe("step texts", () => {
  beforeEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM text_send_log").run();
  });

  const step: TextStep = { id: "text_a", type: "text", to: "+15550101111", text: "Hello", nextStepId: null };

  it("skips every text when Twilio is not set up", async () => {
    const calls: string[] = [];
    const outcomes = await sendStepTexts(env, "kit_x", [step], async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 201 });
    });
    expect(outcomes).toEqual(["skipped"]);
    expect(calls).toEqual([]);
  });

  it("stops at the hourly cap", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const now = Date.now();
    for (let i = 0; i < TEXTS_PER_HOUR; i += 1) {
      await env.CONFIG_DB.prepare("INSERT INTO text_send_log (send_id, kit_id, target_id, sent_at, outcome) VALUES (?, 'kit_x', 'text_a', ?, 'sent')")
        .bind(`s${i}`, now - 1000)
        .run();
    }
    const calls: string[] = [];
    const outcomes = await sendStepTexts(env, "kit_x", [step], async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 201 });
    });
    expect(outcomes).toEqual(["skipped"]);
    expect(calls).toEqual([]);
  });

  it("lets only one of several phones sending at once take the hour's last text", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const now = Date.now();
    for (let i = 0; i < TEXTS_PER_HOUR - 1; i += 1) {
      await env.CONFIG_DB.prepare("INSERT INTO text_send_log (send_id, kit_id, target_id, sent_at, outcome) VALUES (?, 'kit_x', 'text_a', ?, 'sent')")
        .bind(`s${i}`, now - 1000)
        .run();
    }
    let sends = 0;
    // Twilio answers slowly, so every phone has checked the cap before any send has finished.
    const slow: typeof fetch = async () => {
      sends += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response("{}", { status: 201 });
    };
    const results = await Promise.all(["kit_a", "kit_b", "kit_c", "kit_d"].map((kit) => sendStepTexts(env, kit, [step], slow)));
    expect(results.flat().sort()).toEqual(["sent", "skipped", "skipped", "skipped"]);
    expect(sends).toBe(1);
    const sent = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM text_send_log WHERE outcome IN ('sent', 'reserved')").first<{ n: number }>();
    expect(sent?.n).toBe(TEXTS_PER_HOUR);
  });

  it("gives a failed send's place back", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    expect(await sendStepTexts(env, "kit_x", [step], async () => new Response("{}", { status: 400 }))).toEqual(["failed"]);
    const rows = await env.CONFIG_DB.prepare("SELECT outcome FROM text_send_log").all<{ outcome: string }>();
    expect(rows.results.map((row) => row.outcome)).toEqual(["failed"]);
  });

  it("treats an owner-added emergency number as emergency, at save and at send", async () => {
    expect(emergencyPhoneNumber("+15550101111")).toBe(false);
    expect(emergencyPhoneNumber("+15550101111", ["15550101111"])).toBe(true);
    expect(emergencyPhoneNumber("+1911")).toBe(true);
    // Added the national way, with a trunk 0: still matched.
    expect(emergencyPhoneNumber("+447700900123", ["07700900123"])).toBe(true);
    expect(emergencyPhoneNumber("+447700900124", ["07700900123"])).toBe(false);
    // A number added to the emergency list after the flow was saved is still never texted.
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const calls: string[] = [];
    const later = { ...env, EMERGENCY_EXTRA_NUMBERS: "15550101111" } as unknown as Env;
    const outcomes = await sendStepTexts(later, "kit_x", [step], async (url) => {
      calls.push(String(url));
      return new Response("{}", { status: 201 });
    });
    expect(outcomes).toEqual(["skipped"]);
    expect(calls).toEqual([]);
  });

  it("keeps a send with no clear answer counted toward the hour", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    expect(await sendStepTexts(env, "kit_x", [step], async () => new Response("{}", { status: 502 }))).toEqual(["failed"]);
    const rows = await env.CONFIG_DB.prepare("SELECT outcome FROM text_send_log").all<{ outcome: string }>();
    expect(rows.results.map((row) => row.outcome)).toEqual(["reserved"]);
  });

  it("reports a refused send as failed", async () => {
    await post("/v0/integrations/twilio/key", { fields: TWILIO });
    const outcomes = await sendStepTexts(env, "kit_x", [step], async () => new Response("{}", { status: 400 }));
    expect(outcomes).toEqual(["failed"]);
  });
});

describe("several SIP lines", () => {
  it("never passes the limit or loses a line when adds race, and keeps lines in the order they were added", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip' OR integration_id LIKE 'sip\\_%' ESCAPE '\\'").run();
    const add = (id: string) => saveIntegrationFields(env, id, { gatewayToken: "t", sipPassword: "p" }, { lineName: id }, "test", { baseId: "sip", max: 5 });
    // Two adds both chose `sip`; only one may have it.
    const sipTwice = await Promise.all([add("sip"), add("sip")]);
    expect(sipTwice.filter((result) => result && "savedAt" in result)).toHaveLength(1);
    expect(sipTwice.filter((result) => result && "refused" in result && result.refused === "taken")).toHaveLength(1);
    const many = await Promise.all(["sip_00000001", "sip_00000002", "sip_00000003", "sip_00000004", "sip_00000005", "sip_00000006"].map(add));
    expect(many.filter((result) => result && "savedAt" in result)).toHaveLength(4);
    expect(many.filter((result) => result && "refused" in result && result.refused === "limit")).toHaveLength(2);
    const ids = await savedInstanceIds(env, "sip");
    expect(ids).toHaveLength(5);
    // Changing the first line's details keeps its place.
    await saveIntegrationFields(env, "sip", { gatewayToken: "t2", sipPassword: "p2" }, { lineName: "Changed" }, "test");
    expect((await savedInstanceIds(env, "sip"))[0]).toBe("sip");
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip' OR integration_id LIKE 'sip\\_%' ESCAPE '\\'").run();
  });

  it("does not write back a line removed while its change was on the way, nor overwrite a line added in a race", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip' OR integration_id LIKE 'sip\\_%' ESCAPE '\\'").run();
    const add = (id: string, name: string) =>
      saveIntegrationFields(env, id, { gatewayToken: "t", sipPassword: "p" }, { lineName: name }, "test", { baseId: "sip", max: 5 });
    expect(await add("sip_00000001", "Removed")).toMatchObject({ savedAt: expect.any(String) });
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip_00000001'").run();
    // The change of a removed line writes nothing, so it cannot come back past the limit.
    expect(await saveIntegrationFields(env, "sip_00000001", { gatewayToken: "t", sipPassword: "p" }, { lineName: "Back" }, "test", "update")).toEqual({
      refused: "missing",
    });
    expect(await savedInstanceIds(env, "sip")).toEqual([]);

    // Four lines are added, then the main line is saved through `key` while another add takes `sip` first.
    for (let n = 2; n <= 5; n += 1) await add(`sip_0000000${n}`, `Line ${n}`);
    expect(await add("sip", "Raced add")).toMatchObject({ savedAt: expect.any(String) });
    setGatewayConnectForTests(fakeGateway({ reply: JSON.stringify({ type: "status", registered: true }) }, []));
    try {
      const raced = await post("/v0/integrations/sip/key", { fields: { ...SIP, lineName: "Main" } });
      expect(raced.status).toBe(200);
      expect(await savedInstanceIds(env, "sip")).toHaveLength(5);
      // With five lines and the main one gone, `key` on the main id is held to the limit.
      await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip'").run();
      await add("sip_00000006", "Line 6");
      resetCheckLimitForTests();
      expect((await post("/v0/integrations/sip/key", { fields: SIP })).status).toBe(409);
      expect(await savedInstanceIds(env, "sip")).toHaveLength(5);
    } finally {
      setGatewayConnectForTests(null);
    }
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'sip' OR integration_id LIKE 'sip\\_%' ESCAPE '\\'").run();
  });

  it("adds named lines up to the limit, checks each against its own gateway, and removes one without touching the rest", async () => {
    const seen: { url: string; token: string; sent: string[] }[] = [];
    setGatewayConnectForTests(fakeGateway({ reply: JSON.stringify({ type: "status", registered: true }) }, seen));
    try {
      const first = await post("/v0/integrations/sip/add", { fields: SIP });
      expect(first.status).toBe(200);
      expect(((await first.json()) as { integration: IntegrationStatus }).integration).toMatchObject({ id: "sip", state: "working" });
      const office = { ...SIP, lineName: "Office", gatewayUrl: "wss://office.example.com/yada", sipUsername: "2002" };
      const second = await post("/v0/integrations/sip/add", { fields: office });
      expect(second.status).toBe(200);
      const added = ((await second.json()) as { integration: IntegrationStatus }).integration;
      expect(added.id).toMatch(/^sip_[0-9a-f]{8}$/);
      expect(added).toMatchObject({ state: "working", settings: { lineName: "Office", sipUsername: "2002" } });
      expect(seen.map((item) => item.url)).toEqual([SIP.gatewayUrl, office.gatewayUrl]);
      expect((await sipLines()).map((line) => line.settings?.lineName)).toEqual(["Home line", "Office"]);
      // The main row is still the first line, as before.
      expect((await sip()).settings?.lineName).toBe("Home line");

      // A check on one line reaches only that line's gateway.
      expect((await post(`/v0/integrations/${added.id}/check`, {})).status).toBe(200);
      expect(seen.at(-1)?.url).toBe(office.gatewayUrl);

      for (let n = 3; n <= 5; n += 1) {
        resetCheckLimitForTests();
        expect((await post("/v0/integrations/sip/add", { fields: { ...SIP, lineName: `Line ${n}` } })).status).toBe(200);
      }
      const full = await post("/v0/integrations/sip/add", { fields: { ...SIP, lineName: "Line 6" } });
      expect(full.status).toBe(409);
      expect(await full.json()).toMatchObject({ error: "limit_reached", max: 5 });
      expect(await sipLines()).toHaveLength(5);

      expect((await post(`/v0/integrations/${added.id}/key/delete`, {})).status).toBe(200);
      expect((await sipLines()).map((line) => line.settings?.lineName)).toEqual(["Home line", "Line 3", "Line 4", "Line 5"]);
    } finally {
      setGatewayConnectForTests(null);
    }
  });

  it("refuses an instance id that was never added, and instances of an integration that allows only one", async () => {
    expect((await post("/v0/integrations/sip_0123abcd/key", { fields: SIP })).status).toBe(404);
    expect((await post("/v0/integrations/sip_0123abcd/check", {})).status).toBe(404);
    expect((await post("/v0/integrations/twilio_0123abcd/key", { fields: TWILIO })).status).toBe(404);
    expect((await post("/v0/integrations/twilio/add", { fields: TWILIO })).status).toBe(404);
    expect(await sipLines()).toEqual([]);
  });
});

describe("ChatGPT and xAI keys", () => {
  const OPENAI_KEY = "sk-synthetic-openai-key-0123456789abcdef";
  const XAI_KEY = "xai-synthetic-key-0123456789abcdefghij";
  let realtimeAuth: string[] = [];
  let realtimeUrls: string[] = [];
  let realtimeStatus = 200;

  beforeEach(async () => {
    realtimeAuth = [];
    realtimeUrls = [];
    realtimeStatus = 200;
    const answer = (request: { url: string; headers: Headers }) => {
      realtimeAuth.push(request.headers.get("authorization") ?? "");
      realtimeUrls.push(request.url);
      return HttpResponse.json({ id: "model" }, { status: realtimeStatus });
    };
    network.use(
      http.get("https://api.openai.com/v1/models/:model", ({ request }) => answer(request)),
      http.get("https://api.x.ai/v1/models/:model", ({ request }) => answer(request)),
      http.get("https://api.x.ai/v1/models", ({ request }) => {
        realtimeUrls.push(request.url);
        return HttpResponse.json({ data: [] }, { status: 200 });
      }),
    );
  });

  it("saves an xAI key and checks it against xAI's model with the key in a header only", async () => {
    const response = await post("/v0/integrations/xai/key", { apiKey: XAI_KEY });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(XAI_KEY);
    expect(JSON.parse(text).integration).toMatchObject({ id: "xai", state: "working", usable: true });
    expect(realtimeUrls).toEqual(["https://api.x.ai/v1/models/grok-voice-latest"]);
    expect(realtimeAuth).toEqual([`Bearer ${XAI_KEY}`]);
  });

  it("checks an xAI key against the model list when xAI does not list the voice model itself", async () => {
    realtimeStatus = 404;
    const response = await post("/v0/integrations/xai/key", { apiKey: XAI_KEY });
    expect(((await response.json()) as { integration: IntegrationStatus }).integration).toMatchObject({ id: "xai", state: "working" });
    expect(realtimeUrls).toEqual(["https://api.x.ai/v1/models/grok-voice-latest", "https://api.x.ai/v1/models"]);
  });

  it("reports a refused OpenAI key in plain words", async () => {
    realtimeStatus = 401;
    const response = await post("/v0/integrations/openai/key", { apiKey: OPENAI_KEY });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { integration: IntegrationStatus };
    expect(body.integration).toMatchObject({ id: "openai", state: "not_working" });
    expect(body.integration.problem).toContain("OpenAI refused the key");
    expect(realtimeUrls).toEqual(["https://api.openai.com/v1/models/gpt-realtime-2.1"]);
  });

  it("needs no account-wide choice: the integrations list reports only each key's state", async () => {
    expect((await post("/v0/integrations/xai/key", { apiKey: XAI_KEY })).status).toBe(200);
    const body = (await (await workerFetch("/v0/integrations", { headers: { cookie } })).json()) as Record<string, unknown>;
    expect(body.aiVoice).toBeUndefined();
    expect((await post("/v0/integrations/ai-voice", { provider: "xai" })).status).toBe(404);
  });
});

describe("Computer Companion", () => {
  const base = "/v0/companions";
  const pair = (code: string) => workerFetch(base + "/redeem", { method: "POST", headers: { authorization: "Bearer " + code } });
  const open = (token: string) => workerFetch(base + "/socket", { headers: { upgrade: "websocket", authorization: "Bearer " + token } });
  const devices = async () => (await workerFetch(base, { headers: { cookie } })).json();

  it("requires operator and CSRF, and invalidates cancelled and superseded codes", async () => {
    expect((await workerFetch(base)).status).toBe(401);
    expect((await post(base + "/pair", { name: "Test" }, { [CSRF_HEADER]: null })).status).toBe(401);
    const first = await (await post(base + "/pair", { name: "First" })).json<{code: string}>();
    const second = await (await post(base + "/pair", { name: "Second" })).json<{code: string}>();
    expect(first.code).toMatch(/^[a-f0-9]{32}$/);
    expect((await pair(first.code)).status).toBe(401);
    await post(base + "/cancel", {});
    expect((await pair(second.code)).status).toBe(401);
  });

  it("pairs once, shows counts only and disconnects a revoked socket", async () => {
    const { code } = await (await post(base + "/pair", { name: "Omarchy" })).json<{code: string}>();
    const both = await Promise.all([pair(code), pair(code)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 401]);
    const { token, id } = await both.find(r => r.ok)!.json<{token: string; id: string}>();
    expect(await devices()).toMatchObject({ devices: [{ name: "Omarchy", id, online: false, inventory: null }] });
    expect((await open("0".repeat(64))).status).toBe(401);
    const ws = (await open(token)).webSocket!;
    ws.accept();
    const closed = new Promise<void>(resolve => ws.addEventListener("close", () => resolve()));
    const inventory = { servers: 1, failed: 0, tools: 3 };
    ws.send(JSON.stringify({ type: "inventory", ...inventory, secret: "never return" }));
    await expect.poll(devices).toMatchObject({ devices: [{ name: "Omarchy", id, online: true, inventory }] });
    expect((await post(base + "/" + id + "/revoke", {})).status).toBe(200);
    await closed;
    ws.close();
    expect((await open(token)).status).toBe(401);
    expect(await devices()).toMatchObject({ devices: [] });
  });

  it("sets and clears an action's own PIN for an operator only, checks its format and never returns it", async () => {
    const { code } = await (await post(base + "/pair", { name: "Garage" })).json<{code: string}>();
    const { token, id } = await (await pair(code)).json<{token: string; id: string}>();
    const ws = (await open(token)).webSocket!;
    ws.accept();
    const action = "a".repeat(32);
    const ref = id + "." + action;
    ws.send(JSON.stringify({ type: "inventory", servers: 1, failed: 0, tools: 1, actions: [{ id: action, label: "Open garage" }] }));
    await expect.poll(async () => JSON.stringify(await devices())).toContain(action);
    const actionPin = (body: unknown, headers?: Record<string, string | null>) => post(base + "/action-pin", body, headers);

    // Same rule as the household PIN: a signed-in operator with the CSRF header.
    expect((await actionPin({ ref, pin: "24680" }, { cookie: null })).status).toBe(401);
    expect((await actionPin({ ref, pin: "24680" }, { [CSRF_HEADER]: null })).status).toBe(401);
    expect((await workerFetch(base + "/action-pin", { method: "GET", headers: { cookie } })).status).toBe(401);
    expect((await actionPin({ ref, pin: "24680" })).status).toBe(409); // household PIN first
    expect((await post(base + "/pin", { pin: "01467" })).status).toBe(200);

    for (const pin of ["1234", "123456", "12a45", 24680, undefined]) expect((await actionPin({ ref, pin })).status).toBe(400);
    for (const bad of ["x", id, id + "." + action + ".1", id.toUpperCase() + "." + action]) expect((await actionPin({ ref: bad, pin: "24680" })).status).toBe(400);
    expect((await actionPin({ ref: id + "." + "b".repeat(32), pin: "24680" })).status).toBe(404);
    expect((await actionPin({ ref: "f".repeat(32) + "." + action, pin: "24680" })).status).toBe(404);

    const saved = await actionPin({ ref, pin: "24680" });
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain("24680");
    const listed = await (await workerFetch(base, { headers: { cookie } })).text();
    expect(listed).not.toContain("24680");
    expect(listed).not.toContain("01467");
    expect(JSON.parse(listed)).toMatchObject({ pinConfigured: true, devices: [{ id, inventory: { actions: [{ id: action, hasOwnPin: true }] } }] });
    // A new household PIN leaves the action's own PIN in place.
    expect((await post(base + "/pin", { pin: "13579" })).status).toBe(200);
    expect(JSON.parse(await (await workerFetch(base, { headers: { cookie } })).text())).toMatchObject({ devices: [{ inventory: { actions: [{ hasOwnPin: true }] } }] });

    expect((await actionPin({ ref, pin: null })).status).toBe(200);
    expect(await devices()).toMatchObject({ devices: [{ inventory: { actions: [{ id: action, hasOwnPin: false }] } }] });
    expect((await post(base + "/" + id + "/revoke", {})).status).toBe(200);
    ws.close();
  });
});
