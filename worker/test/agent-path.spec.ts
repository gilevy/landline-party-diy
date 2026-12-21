import { createExecutionContext, createScheduledController, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { http, HttpResponse, ws } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { fireDueAlarms } from "../backend/src/alarms";
import migration16 from "../backend/migrations/0016_text_number_in_step.sql?raw";
import migration18 from "../backend/migrations/0018_kit_firmware_version.sql?raw";
import migration19 from "../backend/migrations/0019_firmware_builds.sql?raw";
import migration20 from "../backend/migrations/0020_kit_firmware_update.sql?raw";
import migration21 from "../backend/migrations/0021_kit_room_filter.sql?raw";
import { saveIntegrationFields, saveIntegrationKey } from "../backend/src/integrations/key-store";
import resetCommand from "../scripts/reset-operator.mjs?raw";
import resetLibrary from "../scripts/reset-operator-lib.mjs?raw";
import {
  CallRecorder,
  CAPTURE_HEADER_RETRY_MS,
  CAPTURE_RETENTION_MS,
  CAPTURE_SEGMENT_SAMPLES,
  CAPTURE_STALE_MS,
  CAPTURE_WAV_HEADER_BYTES,
  captureWavHeader,
  crc32,
  crc32Combine,
  finishCapture,
  linearToMulaw,
  mulawToLinear,
  readCapture,
  captureStoresCalls,
  CRON_RESERVED,
  CRON_SUBREQUEST_LIMIT,
  emptySweepBudget,
  startCapture,
  sweepCaptures,
} from "../backend/src/capture";
import { sweepCallLogs } from "../backend/src/call-log";
import { closeOwned, emptyLinkMemory, endCapture, SPEECH_TAIL_MS } from "../backend/src/do/device-link";
import { dtmfKeyOf } from "../backend/src/speech/answer";
import { speechCacheKey } from "../backend/src/speech/tts";
import { collectTranscription, createTranscriptCollector } from "../backend/src/transcript";
import worker from "../backend/src/index";
import { apiTestHooks } from "./hooks";
import { hashPassword } from "../backend/src/http/passwords";
import { deleteExpiredOperationalRecords } from "../backend/src/retention";
import { CSRF_HEADER, sha256Hex } from "../shared/contracts/auth";
import { applyRemoteTermination, type AttemptSnapshot, type TerminationNotice } from "../shared/contracts/termination";
import { emptyPingTable, retirePing, trackPing } from "../shared/contracts/ping-ledger";
import { SERVER_MESSAGE_KEYS } from "../shared/contracts/realtime";
import { CONTRACT_REVISION } from "../shared/contracts/version";
import { network } from "./network";
import { makeSigningKey, signedKitImage, type SigningKey } from "./firmware-signing";
import { BACKGROUND_AUDIO_INSTRUCTION } from "../backend/src/provider/gemini-live";

/** The prompt without the background-audio line that ends every setup's system instruction. */
const withoutBackgroundLine = (text: string) => text.slice(0, text.length - BACKGROUND_AUDIO_INSTRUCTION.length - 2);

const ORIGIN = "https://operators.invalid";
/** Synthetic placeholder from vitest.config.ts. At least 32 bytes. */
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
/** Emergency numbers that must never appear in a server datagram value. */
const EMERGENCY_NUMBER = /^\+?(911|112|999|000|110|119|933)$/;
const PASSWORD = "synthetic-operator-pass";
const EPHEMERAL = "local-test-ephemeral-token";
const seenProviderUrls: string[] = [];
let providerHarness: {
  emit: (data: string) => void;
  clients: { send: (data: string) => void; received: string[]; closed?: boolean; close?: () => void }[];
  staleClient: { send: (data: string) => void } | null;
} | null = null;
let scriptUplink = 0;
const API_KEY = "local-test-api-key";
const GEMINI_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const GEMINI_HTTPS = GEMINI_WSS.replace("wss://", "https://");
/** The plain Live endpoint, used when the Worker has an API key and no pre-minted token. */
const GEMINI_KEYED_WSS = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const GEMINI_KEYED_HTTPS = GEMINI_KEYED_WSS.replace("wss://", "https://");

let cookie = "";
let deviceToken = "";
let deviceGeneration = 1;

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
  const created = await setupOperator();
  expect(created.status).toBe(201);
  const again = await setupOperator();
  expect(again.status).toBe(401);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
  expect(logged.status).toBe(200);
  const setCookie = logged.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("Secure");
  expect(setCookie).toContain("SameSite=Strict");
  cookie = setCookie.split(";")[0] ?? "";
  const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
  expect(minted.status).toBe(201);
  const mintedBody = (await minted.json()) as { token: string; generation: number };
  deviceToken = mintedBody.token;
  deviceGeneration = mintedBody.generation;
  expect(deviceToken.length).toBeGreaterThan(32);
});

afterEach(async () => {
  vi.restoreAllMocks();
  network.resetHandlers();
  const extraKits = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id != 'kit_desk_handset'")
    .all<{ kit_id: string }>()
    .then((rows) => rows.results.map((row) => row.kit_id))
    .catch(() => [] as string[]);
  for (const kitId of ["kit_desk_handset", ...extraKits]) await resetKitObject(kitId);
  await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0, audience = 'adult' WHERE kit_id = 'kit_desk_handset'").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM kit_credential WHERE kit_id != 'kit_desk_handset'").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM flow_assignment WHERE kit_id != 'kit_desk_handset'").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id != 'kit_desk_handset'").run().catch(() => undefined);
  await env.CONFIG_DB.prepare(
    `DELETE FROM flow_revision WHERE flow_id != 'flow_agent_first_desk'
       AND NOT EXISTS (SELECT 1 FROM flow_assignment a WHERE a.flow_id = flow_revision.flow_id)`,
  )
    .run()
    .catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM login_throttle").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = 'flow_agent_first_desk' AND revision > 1").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?")
    .bind(
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}',
      "flow_agent_first_desk",
    )
    .run()
    .catch(() => undefined);
});

/** Resets one kit's Durable Object: link memory, sockets, stored machine state, alarm, and env/DB patches. */
async function resetKitObject(kitId: string): Promise<void> {
  const stub = env.KIT_PRESENCE.getByName(kitId);
  await runInDurableObject(stub, async (instance, state) => {
    const raw = instance as unknown as { env: { GEMINI_LIVE_MODEL: string }; __restoreDirectory?: () => void };
    raw.__restoreDirectory?.();
    raw.__restoreDirectory = undefined;
    raw.env.GEMINI_LIVE_MODEL = "gemini-3.8-live";
    const link = (instance as unknown as { link?: { turn: Promise<void>; captureDone: Promise<void>; kitId: string | null } }).link;
    if (link) {
      const turn = link.turn;
      const captureDone = link.captureDone;
      const kitId = link.kitId;
      // Keep `turn` so an in-flight device message still finishes in order. Everything else is this test's alone.
      Object.assign(link, emptyLinkMemory(), { turn, captureDone, kitId });
    }
    for (const socket of state.getWebSockets()) {
      try {
        socket.close(1000, "reset");
      } catch {
        /* already closed */
      }
    }
    const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
    if (!rows[0]) return;
    const parsed = JSON.parse(String(rows[0].state_json)) as {
      providerOpenTimes?: number[];
      droppedProviderAudio?: number;
      session?: unknown;
      pendingAttempt?: unknown;
      flowActivated?: boolean;
      closedIntentIds?: string[];
      status?: string;
      ring?: unknown;
      presence?: string;
      presenceDeadline?: number;
    };
    parsed.session = null;
    parsed.pendingAttempt = null;
    parsed.flowActivated = false;
    parsed.closedIntentIds = [];
    parsed.providerOpenTimes = [];
    parsed.droppedProviderAudio = 0;
    parsed.ring = null;
    parsed.presence = "never_observed";
    parsed.presenceDeadline = undefined;
    parsed.status = "unknown";
    state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    await state.storage.deleteAlarm();
  }).catch(() => undefined);
}

describe("operator API", () => {
  it("rejects missing credentials, bad passwords, csrf, and stale sessions the same way", async () => {
    expect((await workerFetch("/v0/readiness")).status).toBe(401);
    const wrong = await post("/v0/session", { username: "ada_operator", password: "not-the-password" });
    const missing = await post("/v0/session", { username: "nobody_here", password: PASSWORD });
    expect(await wrong.json()).toEqual(await missing.json());
    expect(wrong.status).toBe(401);
    const noCsrf = await workerFetch("/v0/session", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
    });
    expect(noCsrf.status).toBe(401);
    const body = JSON.stringify(await noCsrf.json());
    expect(body).not.toContain(PASSWORD);
    expect(body).not.toContain(EPHEMERAL);
    expect(body).not.toContain(API_KEY);

    await env.CONFIG_DB.prepare("UPDATE operator_session SET expires_at = ?").bind("2000-01-01T00:00:00.000Z").run();
    expect((await authed("/v0/readiness")).status).toBe(401);
    await env.CONFIG_DB.prepare("UPDATE operator_session SET expires_at = ?")
      .bind(new Date(Date.now() + 60_000).toISOString())
      .run();
    expect((await authed("/v0/readiness")).status).toBe(200);
  });

  it("returns assignment and readiness without treating configuration as consent or live proof", async () => {
    const ready = await authed("/v0/readiness");
    const readiness = (await ready.json()) as {
      liveProviderProof: boolean;
      emergency: { ready: boolean };
      publicAi: { configured: boolean; optedIn: boolean; configuredIsConsent: boolean };
      recording: { implemented: boolean };
      capability: { verification: { outputMimeToken: string; modelRuntimeVerified: boolean }; apiKeyOpensSocket: boolean };
      occupancy: { autoRedial: boolean; idleMeansHandsetAvailable: boolean };
    };
    expect(readiness.liveProviderProof).toBe(false);
    expect(readiness.emergency.ready).toBe(false);
    expect(readiness.occupancy.autoRedial).toBe(false);
    expect(readiness.occupancy.idleMeansHandsetAvailable).toBe(false);
    expect(readiness.publicAi.configured).toBe(true);
    expect(readiness.publicAi.optedIn).toBe(false);
    expect(readiness.publicAi.configuredIsConsent).toBe(false);
    expect(readiness.recording.implemented).toBe(false);
    expect(readiness.capability.verification.modelRuntimeVerified).toBe(false);
    expect(readiness.capability.verification.outputMimeToken).toBe("unverified");
    expect(readiness.capability.apiKeyOpensSocket).toBe(false);
    expect(JSON.stringify(readiness)).not.toContain(EPHEMERAL);

    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as {
      assignment: { flowId: string; revision: number; entryType: string };
      presence: { status: string };
      publicAi: { optedIn: boolean };
    };
    expect(kit.assignment).toMatchObject({ flowId: "flow_agent_first_desk", revision: 1, entryType: "agent" });
    expect(kit.presence.status).toBe("unknown");
    expect(kit.publicAi.optedIn).toBe(false);

    const saved = await post("/v0/flows", { name: "other" });
    expect(saved.status).toBe(400);
    const ring = await post("/v0/kits/kit_desk_handset/ring", {});
    expect(ring.status).toBe(200);
    expect(await ring.json()).toMatchObject({ outcome: "no_answer", retry: false, kitId: null });
    const after = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { assignment: { revision: number } };
    expect(after.assignment.revision).toBe(1);
  });

  it("deletes operational rows at 30 days", async () => {
    const now = Date.UTC(2026, 10, 9, 21, 3, 0);
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    await env.CONFIG_DB.prepare(
      "INSERT INTO operational_record (record_id, record_class, event_name, created_at) VALUES ('audit-old', 'audit', 'login_succeeded', ?)",
    )
      .bind(cutoff)
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO operational_record (record_id, record_class, event_name, created_at) VALUES ('audit-keep', 'audit', 'login_succeeded', ?)",
    )
      .bind(cutoff + 1)
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO operator_session (session_hash, expires_at, revoked_at, operator_id, created_at) VALUES ('sess-old', ?, NULL, 'op', ?)",
    )
      .bind(new Date(now + 86_400_000).toISOString(), cutoff)
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO operator_session (session_hash, expires_at, revoked_at, operator_id, created_at) VALUES ('sess-keep', ?, NULL, 'op', ?)",
    )
      .bind(new Date(now + 86_400_000).toISOString(), cutoff + 1)
      .run();
    await env.CONFIG_DB.prepare("INSERT INTO login_throttle (subject, window_start, attempts) VALUES ('throttle-old', ?, 1)").bind(cutoff).run();
    await env.CONFIG_DB.prepare("INSERT INTO login_throttle (subject, window_start, attempts) VALUES ('throttle-keep', ?, 1)").bind(cutoff + 1).run();
    const deleted = await deleteExpiredOperationalRecords(env.CONFIG_DB, now);
    expect(deleted).toMatchObject({ audit: 1, sessions: 1, throttle: 1 });
    const audit = await env.CONFIG_DB.prepare(
      "SELECT record_id FROM operational_record WHERE record_id IN ('audit-old', 'audit-keep') ORDER BY record_id",
    ).all<{ record_id: string }>();
    expect(audit.results.map((row) => row.record_id)).toEqual(["audit-keep"]);
    const sessions = await env.CONFIG_DB.prepare(
      "SELECT session_hash FROM operator_session WHERE session_hash IN ('sess-old', 'sess-keep') ORDER BY session_hash",
    ).all<{ session_hash: string }>();
    expect(sessions.results.map((row) => row.session_hash)).toEqual(["sess-keep"]);
    const throttle = await env.CONFIG_DB.prepare(
      "SELECT subject FROM login_throttle WHERE subject IN ('throttle-old', 'throttle-keep') ORDER BY subject",
    ).all<{ subject: string }>();
    expect(throttle.results.map((row) => row.subject)).toEqual(["throttle-keep"]);
    await env.CONFIG_DB.prepare(
      "INSERT INTO operational_record (record_id, record_class, event_name, created_at) VALUES ('audit-scheduled', 'audit', 'login_succeeded', 0)",
    ).run();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: now }), env, ctx);
    await waitOnExecutionContext(ctx);
    const gone = await env.CONFIG_DB.prepare("SELECT record_id FROM operational_record WHERE record_id = 'audit-scheduled'").first();
    expect(gone).toBeNull();
    const marker = await env.CONFIG_DB.prepare(
      "SELECT event_name FROM operational_record WHERE event_name = 'retention_deleted'",
    ).first<{ event_name: string }>();
    expect(marker?.event_name).toBe("retention_deleted");
  });

  it("replaces a locked password from the operator reset command and does not log the new password", async () => {
    await guessUntilBackoff("ada_operator");
    const locked = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.19");
    expect(locked.status).toBe(429);
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((item) => String(item)).join(" "));
      original(...args);
    };
    let password = "";
    try {
      const reset = await workerFetch("/v0/setup/operator-reset", {
        method: "POST",
        headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "x-yy-bootstrap": BOOTSTRAP },
      });
      expect(reset.status).toBe(200);
      const body = (await reset.json()) as { password?: string; username?: string };
      password = body.password ?? "";
      expect(body.username).toBe("ada_operator");
      expect(password.length).toBeGreaterThanOrEqual(12);
      expect(JSON.stringify(body)).not.toContain(BOOTSTRAP);
    } finally {
      console.log = original;
    }
    expect(lines.join("\n")).not.toContain(password);
    expect(resetCommand).toContain("result.password");
    expect(resetLibrary).toContain("body.password");
    expect(resetLibrary).toContain('redirect: "manual"');
    expect(`${resetCommand}\n${resetLibrary}`).not.toMatch(/e-?mail|smtp|mailto/i);
    expect(resetCommand).not.toContain("stdout.write(token");
    const stored = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record").all<{ event_name: string }>();
    expect(JSON.stringify(stored.results)).not.toContain(password);
    expect(stored.results.some((row) => row.event_name === "operator_reset")).toBe(true);
    const fresh = await post("/v0/session", { username: "ada_operator", password }, "192.0.2.40");
    expect(fresh.status).toBe(200);
    const old = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "192.0.2.41");
    expect(old.status).toBe(401);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const restored = await hashPassword(PASSWORD, salt);
    const saltHex = [...salt].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    await env.CONFIG_DB.prepare("UPDATE operator SET password_hash = ?, password_salt = ?").bind(restored, saltHex).run();
    await env.CONFIG_DB.prepare("DELETE FROM login_throttle").run();
    const relogin = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "192.0.2.42");
    expect(relogin.status).toBe(200);
    cookie = (relogin.headers.get("set-cookie") ?? "").split(";")[0] ?? cookie;
  });

  it("serves only an applied flow revision and assigns the same flow without copying it", async () => {
    const current = await authed("/v0/flows/flow_agent_first_desk");
    const published = (await current.json()) as { flow: { name: string; revision: number } };
    expect(published.flow.revision).toBe(1);
    const edited = await post("/v0/flows", { ...published.flow, name: "Agent first desk edited" });
    expect(edited.status).toBe(201);
    const draft = (await edited.json()) as { revision: number; applied: boolean };
    expect(draft.applied).toBe(false);
    expect(draft.revision).toBe(2);
    const during = await authed("/v0/flows/flow_agent_first_desk");
    const still = (await during.json()) as { flow: { name: string; revision: number } };
    expect(still.flow.revision).toBe(1);
    expect(still.flow.name).toBe("Agent first desk");
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_pin");
    const firstCall = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const firstFlow = JSON.parse(firstCall.find((message) => message.includes("flow_assigned")) ?? "{}") as { revision?: number };
    expect(firstFlow.revision).toBe(1);
    const pinned = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { session?: { pinnedFlow?: { revision?: number } } | null };
      return parsed.session?.pinnedFlow?.revision ?? null;
    });
    expect(pinned).toBe(1);
    const applied = await post("/v0/flows/flow_agent_first_desk/apply", { revision: 2 });
    expect(applied.status).toBe(200);
    const next = await authed("/v0/flows/flow_agent_first_desk");
    const served = (await next.json()) as { applied: boolean; flow: Record<string, unknown> & { name: string; revision: number } };
    expect(served.flow.revision).toBe(2);
    expect(served.applied).toBe(true);
    // R6-16: publication state is not copied into the definition, so GET never serves a stale applied:false.
    expect("applied" in served.flow).toBe(false);
    const storedDefinition = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 2")
      .bind("flow_agent_first_desk")
      .first<{ definition_json: string }>();
    expect(storedDefinition?.definition_json).not.toContain("applied");
    expect(JSON.parse(storedDefinition?.definition_json ?? "{}").revision).toBe(2);
    const pinnedAfterApply = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { session?: { pinnedFlow?: { revision?: number } } | null };
      return parsed.session?.pinnedFlow?.revision ?? null;
    });
    // In-flight call keeps its pin.
    expect(pinnedAfterApply).toBe(1);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    // R6-14: the next off-hook on the device picks up the latest applied revision.
    await offhookAndPump(socket, "intent_after_apply", { socketEpoch: 2 });
    const secondCall = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const secondFlow = JSON.parse(secondCall.find((message) => message.includes("flow_assigned")) ?? "{}") as { revision?: number };
    expect(secondFlow.revision).toBe(2);
    const pinnedNext = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(pinnedNext.ok && pinnedNext.state.session?.pinnedFlow.revision).toBe(2);
    socket.close(1000, "done");
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_flow_peer', 'Peer', 'group_front_room', 0, 'adult')",
    ).run();
    const assigned = await post("/v0/kits/kit_flow_peer/flow", { flowId: "flow_agent_first_desk" });
    expect(assigned.status).toBe(200);
    const assignment = (await assigned.json()) as { copiedDefinition: boolean; revisionCount: number };
    expect(assignment.copiedDefinition).toBe(false);
    expect(assignment.revisionCount).toBe(2);
    const peer = (await (await authed("/v0/kits/kit_flow_peer")).json()) as { assignment: { flowId: string; revision: number } };
    expect(peer.assignment.flowId).toBe("flow_agent_first_desk");
    expect(peer.assignment.revision).toBe(2);
    // R6-16: the assignment stores a flow, not a revision. There is no column to drift.
    const columns = await env.CONFIG_DB.prepare("SELECT name FROM pragma_table_info('flow_assignment')").all<{ name: string }>();
    expect(columns.results.map((column) => column.name).sort()).toEqual(["flow_id", "kit_id"]);
  });

  it("gives concurrent flow edits distinct revisions and refuses a stale baseRevision", async () => {
    const base = ((await (await authed("/v0/flows/flow_agent_first_desk")).json()) as { flow: Record<string, unknown> }).flow;
    const edits = await Promise.all(
      [0, 1, 2, 3].map((index) => post("/v0/flows", { ...base, name: `Concurrent edit ${index}` })),
    );
    expect(edits.map((response) => response.status)).toEqual([201, 201, 201, 201]);
    const revisions = (await Promise.all(edits.map(async (response) => ((await response.json()) as { revision: number }).revision))).sort();
    expect(revisions).toEqual([2, 3, 4, 5]);
    const stale = await post("/v0/flows", { ...base, name: "Stale edit", baseRevision: 3 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "revision_conflict", currentRevision: 5 });
    const matching = await post("/v0/flows", { ...base, name: "Matching edit", baseRevision: 5 });
    expect(matching.status).toBe(201);
    expect(await matching.json()).toMatchObject({ revision: 6, applied: false });
    const badBase = await post("/v0/flows", { ...base, baseRevision: "5" });
    expect(badBase.status).toBe(400);
    const rows = await env.CONFIG_DB.prepare("SELECT revision, definition_json, applied FROM flow_revision WHERE flow_id = ? ORDER BY revision")
      .bind("flow_agent_first_desk")
      .all<{ revision: number; definition_json: string; applied: number }>();
    expect(rows.results.map((row) => row.revision)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const row of rows.results) expect(JSON.parse(row.definition_json).revision).toBe(row.revision);
    expect(rows.results.filter((row) => row.applied === 1).map((row) => row.revision)).toEqual([1]);
    const served = (await (await authed("/v0/flows/flow_agent_first_desk")).json()) as { flow: { revision: number } };
    expect(served.flow.revision).toBe(1);
  });
});

describe("device socket and agent path", () => {
  beforeEach(async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  });

  it("rings one idle kit on its socket, keeps the alarm at or before the ring deadline while pinging, and cancels", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_ring_peer', 'Ring peer', 'group_front_room', 0, 'adult')",
    ).run();
    const before = Date.now();
    const ringing = await post("/v0/kits/kit_desk_handset/ring", {});
    expect(ringing.status).toBe(200);
    const body = (await ringing.json()) as { outcome: string; retry: boolean; kitId: string | null; ringId: string; deadline: number };
    expect(body).toMatchObject({ outcome: "ringing", retry: false, kitId: "kit_desk_handset" });
    expect(body.deadline - before).toBeGreaterThanOrEqual(30_000);
    expect(body.deadline - Date.now()).toBeLessThanOrEqual(30_000);
    // R6-3: the kit itself is told to ring.
    const rung = await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    expect(JSON.parse(rung.find((message) => message.includes('"type":"ring"')) ?? "{}")).toEqual({
      v: 0,
      type: "ring",
      ringId: body.ringId,
      deadline: body.deadline,
    });
    const peer = await env.KIT_PRESENCE.getByName("kit_ring_peer").getPublicState("kit_ring_peer");
    expect(peer.ok && peer.state.ring).toBe("none");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // R6-2: pings never push the alarm past the ring deadline. The stored deadline is not rewritten.
    for (const nonce of ["ring-ping-1", "ring-ping-2", "ring-ping-3"]) {
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce }));
      await readUntil(inbox, (message) => message.includes(nonce));
      const scheduled = await runInDurableObject(stub, async (_instance, state) => {
        const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
        const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: { deadline?: number } | null };
        return { alarm: await state.storage.getAlarm(), deadline: parsed.ring?.deadline ?? null };
      });
      expect(scheduled.deadline).toBe(body.deadline);
      expect(scheduled.alarm).not.toBeNull();
      expect(scheduled.alarm!).toBeLessThanOrEqual(body.deadline);
    }
    // P3: the group is not re-rung while this ring is outstanding; another idle kit would be chosen, never a retry.
    const cancelled = await post("/v0/kits/kit_desk_handset/ring/cancel", {});
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ cancelled: true });
    const cancel = await readUntil(inbox, (message) => message.includes("ring_cancel"));
    expect(JSON.parse(cancel.find((message) => message.includes("ring_cancel")) ?? "{}")).toEqual({
      v: 0,
      type: "ring_cancel",
      ringId: body.ringId,
      reason: "cancelled",
    });
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.ring).toBe("none");
    expect(after.ok && after.state.session).toBeNull();
    const peerAfter = await env.KIT_PRESENCE.getByName("kit_ring_peer").getPublicState("kit_ring_peer");
    expect(peerAfter.ok && peerAfter.state.ring).toBe("none");
    // A ring on a kit whose socket then closes ends as no-answer instead of staying "offered".
    const again = (await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { outcome: string; kitId: string };
    expect(again).toMatchObject({ outcome: "ringing", kitId: "kit_desk_handset" });
    await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    socket.close(1000, "done");
    await waitFor(async () => {
      const view = await stub.getPublicState("kit_desk_handset");
      return view.ok && view.state.ring === "none" && view.state.status === "offline";
    });
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("ends an unanswered ring as no_answer at its deadline even while the kit keeps pinging", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "admitted" }));
    await readUntil(inbox, (message) => message.includes("admitted"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // Same production offer path the API uses (offerDeviceRing), with a deadline chosen at offer time.
    const deadline = Date.now() + 1_500;
    const offered = await stub.operatorOfferRing("kit_desk_handset", "ring_short", deadline);
    expect(offered.ok).toBe(true);
    await readUntil(inbox, (message) => message.includes('"type":"ring"') && message.includes("ring_short"));
    let index = 0;
    while (Date.now() < deadline) {
      const nonce = `short-${index}`;
      index += 1;
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce }));
      await readUntil(inbox, (message) => message.includes(nonce));
      const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      if (Date.now() < deadline) {
        expect(alarm).not.toBeNull();
        expect(alarm!).toBeLessThanOrEqual(deadline);
      }
      await delay(200);
    }
    // The alarm is due; run it if the runtime has not already fired it.
    await pumpDesk();
    const ended = await readUntil(inbox, (message) => message.includes("ring_cancel"));
    expect(JSON.parse(ended.find((message) => message.includes("ring_cancel")) ?? "{}")).toEqual({
      v: 0,
      type: "ring_cancel",
      ringId: "ring_short",
      reason: "no_answer",
    });
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.ring).toBe("none");
    expect(after.ok && after.state.session).toBeNull();
    expect(after.ok && after.state.status).toBe("idle");
    // Not stuck: the kit is idle again, so the next Group Ring rings it.
    const next = (await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { outcome: string; kitId: string | null };
    expect(next).toMatchObject({ outcome: "ringing", kitId: "kit_desk_handset" });
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    socket.close(1000, "done");
  });

  it("answers on the first off-hook and sends ring_cancel to every other ringing kit in the group", async () => {
    installFake("silent");
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_ring_other', 'Ring other', 'group_front_room', 0, 'adult')",
    ).run();
    const minted = await post("/v0/kits/kit_ring_other/device-credential", {});
    expect(minted.status).toBe(201);
    const otherToken = ((await minted.json()) as { token: string }).token;
    const desk = await openDevice(deviceToken);
    const deskInbox = collect(desk);
    admit(desk);
    await readUntil(deskInbox, (message) => message.includes("socket_ready"));
    const other = await openDevice(otherToken);
    const otherInbox = collect(other);
    admit(other, 1);
    await readUntil(otherInbox, (message) => message.includes("socket_ready"));
    const first = (await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { kitId: string; ringId: string };
    expect(first.kitId).toBe("kit_desk_handset");
    const second = (await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { kitId: string; ringId: string };
    expect(second.kitId).toBe("kit_ring_other");
    await readUntil(deskInbox, (message) => message.includes('"type":"ring"') && message.includes(first.ringId));
    await readUntil(otherInbox, (message) => message.includes('"type":"ring"') && message.includes(second.ringId));
    // Desk goes off-hook first: that answers its ring.
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(desk, "intent_ring_answer");
    await readUntil(deskInbox, (message) => message.includes("hello_ok") && message.includes("intent_ring_answer"));
    const cancelled = await readUntil(otherInbox, (message) => message.includes("ring_cancel"));
    expect(JSON.parse(cancelled.find((message) => message.includes("ring_cancel")) ?? "{}")).toEqual({
      v: 0,
      type: "ring_cancel",
      ringId: second.ringId,
      reason: "answered_elsewhere",
    });
    const otherView = await env.KIT_PRESENCE.getByName("kit_ring_other").getPublicState("kit_ring_other");
    expect(otherView.ok && otherView.state.ring).toBe("none");
    expect(otherView.ok && otherView.state.session).toBeNull();
    const deskView = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(deskView.ok && deskView.state.ring).toBe("none");
    expect(deskView.ok && deskView.state.session).not.toBeNull();
    // The answering kit is not sent ring_cancel for its own ring.
    desk.send(JSON.stringify({ v: 0, type: "ping", nonce: "answer-barrier" }));
    const deskTail = await readUntil(deskInbox, (message) => message.includes("answer-barrier"));
    expect(deskTail.some((message) => message.includes("ring_cancel"))).toBe(false);
    desk.close(1000, "done");
    other.close(1000, "done");
  });

  it("keeps both kits responsive when two ringing kits go off-hook at the same moment", async () => {
    installFake("silent");
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_ring_twin', 'Ring twin', 'group_front_room', 0, 'adult')",
    ).run();
    const minted = await post("/v0/kits/kit_ring_twin/device-credential", {});
    const twinToken = ((await minted.json()) as { token: string }).token;
    const desk = await openDevice(deviceToken);
    const deskInbox = collect(desk);
    admit(desk);
    await readUntil(deskInbox, (message) => message.includes("socket_ready"));
    const twin = await openDevice(twinToken);
    const twinInbox = collect(twin);
    admit(twin, 1);
    await readUntil(twinInbox, (message) => message.includes("socket_ready"));
    expect(((await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { kitId: string }).kitId).toBe("kit_desk_handset");
    expect(((await (await post("/v0/kits/kit_desk_handset/ring", {})).json()) as { kitId: string }).kitId).toBe("kit_ring_twin");
    await readUntil(deskInbox, (message) => message.includes('"type":"ring"'));
    await readUntil(twinInbox, (message) => message.includes('"type":"ring"'));
    desk.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_twin_desk" }));
    twin.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_twin_other" }));
    await awaitOffhook("intent_twin_desk");
    await awaitOffhook("intent_twin_other", "kit_ring_twin");
    // Each kit's message queue still turns over: a ping after the simultaneous answers gets its pong.
    desk.send(JSON.stringify({ v: 0, type: "ping", nonce: "twin-desk" }));
    twin.send(JSON.stringify({ v: 0, type: "ping", nonce: "twin-other" }));
    await readUntil(deskInbox, (message) => message.includes("twin-desk"));
    await readUntil(twinInbox, (message) => message.includes("twin-other"));
    for (const kitId of ["kit_desk_handset", "kit_ring_twin"]) {
      const view = await env.KIT_PRESENCE.getByName(kitId).getPublicState(kitId);
      expect(view.ok && view.state.ring, kitId).toBe("none");
    }
    desk.close(1000, "done");
    twin.close(1000, "done");
  });

  it("does not open the provider or mark agent ready without opt-in", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false })).status).toBe(200);
    const fake = installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n1" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_desk");
    const messages = await readUntil(inbox, (message) => message.includes("opt_in_required"));
    expect(messages.join("")).not.toContain('"agentReady":true');
    expect(fake.clients).toHaveLength(0);
    socket.send(JSON.stringify({ v: 0, type: "hangup" }));
    await readUntil(inbox, (message) => message.includes('"ack"'));
    socket.close(1000, "done");
  });

  it("sends GEMINI_LIVE_VOICE to Google on a real call", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: { GEMINI_LIVE_VOICE: string } }).env.GEMINI_LIVE_VOICE = "Gacrux";
    });
    try {
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "voice1" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, "intent_voice");
      await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
      const setup = JSON.parse(fake.clients[0]?.received[0] ?? "{}") as { setup?: { generationConfig?: unknown } };
      expect(setup.setup?.generationConfig).toEqual({
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Gacrux" } } },
      });
      socket.close(1000, "done");
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { GEMINI_LIVE_VOICE: string } }).env.GEMINI_LIVE_VOICE = "";
      });
    }
  });

  it("sends the Talk to AI step's own voice ahead of GEMINI_LIVE_VOICE", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const withVoice =
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null,"voice":"Kore"}]}';
    const normalFlow =
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}';
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(withVoice, "flow_agent_first_desk").run();
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: { GEMINI_LIVE_VOICE: string } }).env.GEMINI_LIVE_VOICE = "Gacrux";
    });
    try {
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "voice2" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, "intent_step_voice");
      await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
      const setup = JSON.parse(fake.clients[0]?.received[0] ?? "{}") as { setup?: { generationConfig?: unknown } };
      expect(setup.setup?.generationConfig).toEqual({
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      });
      socket.close(1000, "done");
    } finally {
      await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(normalFlow, "flow_agent_first_desk").run();
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { GEMINI_LIVE_VOICE: string } }).env.GEMINI_LIVE_VOICE = "";
      });
    }
  });

  /**
   * A handset call whose agent step offers one PIN-protected computer action. The model asks for the PIN in its own
   * voice (the audio before the tool call); the Worker synthesizes nothing and only plays tones.
   */
  async function pinCall(intentId: string, body: (call: {
    fake: ReturnType<typeof installFake>; socket: WebSocket; inbox: ReturnType<typeof collect>;
    computer: WebSocket; requests: string[]; stub: ReturnType<typeof env.KIT_PRESENCE.getByName>;
  }) => Promise<void>, options: { call?: boolean } = {}) {
    const room = env.COMPANIONS.getByName("household");
    const ticket = await room.issue("Handset approval test");
    const device = (await room.redeem(ticket!.code))!;
    await room.setPin("01467");
    const computer = (await workerFetch("/v0/companions/socket", {
      headers: { Upgrade: "websocket", Authorization: "Bearer " + device.token },
    })).webSocket!;
    computer.accept();
    const id = "a".repeat(32);
    const requests: string[] = [];
    computer.addEventListener("message", e => requests.push(String(e.data)));
    computer.send(JSON.stringify({type:"inventory", servers:1, tools:1, failed:0, actions:[{id,label:"Test lights"}]}));
    const flowId = "flow_agent_first_desk";
    const original = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id=? AND revision=1")
      .bind(flowId).first<string>("definition_json");
    const update = env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json=? WHERE flow_id=? AND revision=1");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // Speech synthesis must not run on this path. Mocked so a regression fails here rather than calling out.
    const speech = vi.spyOn(env.AI, "run").mockImplementation((async () => new ArrayBuffer(4)) as never);
    let kit: WebSocket | undefined;
    try {
      await waitFor(async () => !!(await room.listDevices()).find(d => d.id === device.id)?.inventory);
      const flow = JSON.parse(original!);
      flow.steps[0].companionActions = [device.id + "." + id];
      await update.bind(JSON.stringify(flow), flowId).run();
      const {fake, socket, inbox} = await readyCall(intentId);
      kit = socket;
      socket.send(JSON.stringify({v:0,type:"ping",nonce:"yy_rotary_v1"}));
      await readUntil(inbox, m => m.includes('"rotary":true'));
      const setup = fake.clients[0]?.received[0] ?? "";
      expect(setup).toContain("Test lights (needs the caller's PIN)");
      expect(setup).toContain("tell the caller briefly in your own words that you need their PIN");
      // The model's own PIN request, then its call, in one turn (or, with `call: false`, the request with no call).
      fake.emit(providerAudio([1, 2, 3, 4]));
      if (options.call !== false) fake.emit(JSON.stringify({toolCall:{functionCalls:[{name:"companion_0",id:"approval"}]}}));
      expect(setup).toContain("keypad after the tone");
      // Fill the scrubber history so the first nudge reaches the fake.
      await nudgeProvider(socket, inbox, 0);
      await nudgeProvider(socket, inbox, 1, new Uint8Array(1920));
      await readUntil(inbox, m => m.includes('"type":"audio_out"') && m.includes('"byteLength":4'));
      expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([1, 2, 3, 4]));
      await body({fake, socket, inbox, computer, requests, stub});
      // No Worker voice on the PIN step.
      expect(speech).not.toHaveBeenCalled();
    } finally {
      speech.mockRestore();
      kit?.close(1000,"done");
      await update.bind(original, flowId).run();
      await room.revoke(device.id);
      computer.close();
    }
  }

  /** 16 kHz PCM16 of `ms` of key 7 (852 + 1209 Hz), or of a 440 Hz hum when `key` is null. */
  function keySound(key: "7" | null, ms: number): Uint8Array {
    const out = new Uint8Array(Math.round(ms * 16) * 2);
    const view = new DataView(out.buffer);
    for (let i = 0; i < out.byteLength / 2; i++) {
      const t = i / 16_000;
      view.setInt16(i * 2, Math.round(key ? 6000 * (Math.sin(2 * Math.PI * 852 * t) + Math.sin(2 * Math.PI * 1209 * t)) : 6000 * Math.sin(2 * Math.PI * 440 * t)), true);
    }
    return out;
  }
  function joinBytes(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.byteLength; }
    return out;
  }
  /** True if any 410-sample stretch of `bytes` holds a key. */
  function holdsKey(bytes: Uint8Array): boolean {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = Float64Array.from({length: Math.floor(bytes.byteLength / 2)}, (_, i) => view.getInt16(i * 2, true));
    for (let at = 0; at + 410 <= samples.length; at += 10) if (dtmfKeyOf(samples.subarray(at, at + 410)) !== null) return true;
    return false;
  }
  /** Three presses of 7 between stretches of hum, as 20 ms frames. */
  const dialedFrames = () => {
    const all = joinBytes([keySound(null, 100), keySound("7", 80), keySound(null, 100), keySound("7", 120), keySound(null, 60), keySound("7", 80), keySound(null, 160)]);
    return Array.from({length: all.byteLength / 640}, (_, n) => all.slice(n * 640, n * 640 + 640));
  };
  /**
   * Sends caller frames one at a time from uplink seq 2 on (after `pinCall`'s two), and stands a spy in for the call's recorder, so a test
   * sees exactly what the model and the recording were given. Messages read meanwhile are kept in `seen`.
   */
  async function callerSide(socket: WebSocket, inbox: ReturnType<typeof collect>, stub: ReturnType<typeof env.KIT_PRESENCE.getByName>) {
    let seq = 2;
    const seen: string[] = [];
    const recorded: Uint8Array[] = [];
    const original = await runInDurableObject(stub, instance => {
      const link = (instance as unknown as {link: {capture: unknown}}).link;
      const before = link.capture;
      link.capture = {addUplink: (bytes: Uint8Array) => { recorded.push(bytes.slice()); }, addDownlink: () => {}};
      return before;
    });
    return {
      seen, recorded,
      async send(frames: Uint8Array[]) {
        for (const frame of frames) {
          const at = seq++;
          socket.send(JSON.stringify({v:0, type:"audio_in", seq:at, format:"pcm_s16le_16000", byteLength:frame.byteLength}));
          seen.push(...await readUntil(inbox, m => m.includes('"ref":"audio_in"') && m.includes(`"seq":${at}}`)));
          socket.send(frame);
        }
      },
      async restore() {
        await runInDurableObject(stub, instance => { (instance as unknown as {link: {capture: unknown}}).link.capture = original; });
      },
    };
  }
  /** The caller audio the fake Gemini was sent, from message `from` on, decoded. */
  function sentToGemini(fake: ReturnType<typeof installFake>, from: number): Uint8Array {
    return joinBytes(fake.clients[0]!.received.slice(from).flatMap(m => {
      const parsed = JSON.parse(m) as {realtimeInput?: {audio?: {data: string}}};
      const data = parsed.realtimeInput?.audio?.data;
      return data ? [Uint8Array.from(atob(data), c => c.charCodeAt(0))] : [];
    }));
  }

  it("blanks touch tones from the model and the recording when the model asks for a PIN without opening a request", async () => {
    await pinCall("intent_pin_no_request", async ({fake, socket, inbox, stub, requests}) => {
      const from = fake.clients[0]!.received.length;
      const caller = await callerSide(socket, inbox, stub);
      try {
        const frames = dialedFrames();
        expect(holdsKey(joinBytes(frames))).toBe(true);
        await caller.send(frames);
        // The held nudge and all but the last three 20 ms frames.
        await waitFor(() => sentToGemini(fake, from).byteLength === 1920 + (frames.length - 3) * 640);
        await waitFor(() => caller.recorded.length === frames.length - 2);
        expect(holdsKey(sentToGemini(fake, from))).toBe(false);
        expect(holdsKey(joinBytes(caller.recorded))).toBe(false);
        // The hum before the first key reaches the recording untouched.
        expect(caller.recorded[1]).toEqual(frames[0]);
        // Each press got the low "nothing to confirm" tone, and nothing was sent to the computer.
        // (Usually already read while the frames were being sent.)
        if (!caller.seen.some(m => m.includes('"type":"audio_out"'))) await readUntil(inbox, m => m.includes('"type":"audio_out"'));
        expect(requests.some(r => r.includes('"invoke"'))).toBe(false);
      } finally {
        await caller.restore();
      }
    }, {call: false});
  });

  it("ends a kit call if Gemini cancels while the model's PIN request is still playing", async () => {
    await pinCall("intent_approval", async ({fake, socket, inbox, requests, stub}) => {
      // The kit has not acknowledged the model's speech, so no tone may follow it yet.
      await delay(1500);
      socket.send(JSON.stringify({v:0, type:"ping", nonce:"pin-wait"}));
      const seen = await readUntil(inbox, m => m.includes('"pong"') && m.includes("pin-wait"));
      expect(seen.some(m => m.includes('"audio_out"'))).toBe(false);
      await runInDurableObject(stub, () => {
        fake.clients[0]!.send(JSON.stringify({toolCallCancellation:{ids:["approval"]}}));
      });
      await readUntil(inbox, m => m.includes('"type":"hangup"'));
      expect(requests).toEqual([]);
    });
  });

  it("plays the PIN tone after the model's request, retries a wrong PIN with tones only, and keeps digits from the model", async () => {
    await pinCall("intent_approval_tone", async ({fake, socket, inbox, computer, requests, stub}) => {
      const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
      const generation = view.ok ? view.state.session?.generation : undefined;
      expect(generation).toBeTypeOf("number");
      // From the call on, no caller audio reaches the model or the recording: not during the model's speech (touch
      // tones included, which are not taken as digits before the tone), after the tone, or after the retry tones.
      const from = fake.clients[0]!.received.length;
      const caller = await callerSide(socket, inbox, stub);
      const hum = () => { const all = keySound(null, 100); return [0, 1, 2, 3, 4].map(n => all.slice(n * 640, n * 640 + 640)); };
      try {
        await caller.send(dialedFrames());
        // The greeting frame and the model's PIN request.
        socket.send(JSON.stringify({v:0, type:"ack", ref:"audio_out", seq:0, generation}));
        const acked = Date.now();
        socket.send(JSON.stringify({v:0, type:"ack", ref:"audio_out", seq:1, generation}));
        // The ready tone: 200 ms in two frames, only once the speech is acknowledged and the play buffer has drained.
        const readTone = async (frames: number) => {
          const bytes: number[] = [];
          for (let n = 0; n < frames; n++) {
            const header = (await readUntil(inbox, m => m.includes('"type":"audio_out"'))).at(-1)!;
            const {seq, byteLength} = JSON.parse(header) as {seq:number; byteLength:number};
            bytes.push(byteLength);
            expect((await pcmBytes(await inbox.next())).byteLength).toBe(byteLength);
            socket.send(JSON.stringify({v:0, type:"ack", ref:"audio_out", seq, generation}));
          }
          return bytes.reduce((a, b) => a + b, 0);
        };
        expect(await readTone(2)).toBe(200 * 48);
        expect(Date.now() - acked).toBeGreaterThanOrEqual(800);
        // Digits during the play buffer must neither count nor generate pips.
        for (const digit of "11111") socket.send(JSON.stringify({v:0, type:"digit", digit}));
        await delay(950);
        await caller.send(hum());
        for (const digit of "99999") socket.send(JSON.stringify({v:0, type:"digit", digit}));
        // A low double beep and then the ready tone: 1.1 s, with no spoken "Incorrect PIN".
        let pips = 0;
        let retry = 0;
        while (retry === 0) {
          const header = (await readUntil(inbox, m => m.includes('"type":"audio_out"'), {budgetMs: 8_000})).at(-1)!;
          const {seq, byteLength} = JSON.parse(header) as {seq:number; byteLength:number};
          await inbox.next();
          socket.send(JSON.stringify({v:0, type:"ack", ref:"audio_out", seq, generation}));
          if (byteLength === 30 * 48) pips += 1;
          else retry = byteLength;
        }
        expect(pips).toBe(5);
        expect(retry + await readTone(10)).toBe(1100 * 48);
        // Digits during the play buffer must neither count nor generate pips.
        for (const digit of "11111") socket.send(JSON.stringify({v:0, type:"digit", digit}));
        await delay(1250);
        await caller.send(hum());
        for (const digit of "01467") socket.send(JSON.stringify({v:0, type:"digit", digit}));
        await waitFor(() => requests.some(r => r.includes('"invoke"')));
        const invoke = JSON.parse(requests.find(r => r.includes('"invoke"'))!) as {request:string};
        computer.send(JSON.stringify({type:"result", request:invoke.request, output:"lights on"}));
        await waitFor(() => fake.clients[0]!.received.some(m => m.includes("toolResponse")));
        const toModel = fake.clients[0]!.received.join("\n");
        expect(toModel).toContain("lights on");
        expect(toModel).not.toContain("01467");
        expect(toModel).not.toContain("99999");
        expect(requests.join("\n")).not.toContain("01467");
        expect(sentToGemini(fake, from).byteLength).toBe(0);
        expect(caller.recorded).toEqual([]);
        // No tone was swallowed while the caller's frames were sent.
        expect(caller.seen.some(m => m.includes('"type":"audio_out"'))).toBe(false);
      } finally {
        await caller.restore();
      }
    });
  });

  it("routes pickup, provider setup, both audio directions, hangup, and late frames", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n2" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_desk");
    const assigned = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    expect(assigned.join("")).toContain("hello_ok");
    expect(assigned.join("")).toContain("flow_agent_first_desk");
    const helloAt = assigned.findIndex((message) => message.includes("hello_ok"));
    const flowAt = assigned.findIndex((message) => message.includes("flow_assigned"));
    expect(helloAt).toBeGreaterThanOrEqual(0);
    expect(flowAt).toBeGreaterThan(helloAt);
    const untilReady = await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(untilReady.join("")).toContain('"agentReady":true');
    const statuses = untilReady.filter((message) => message.includes('"type":"status"'));
    expect(statuses.every((message) => !message.includes("sessionId"))).toBe(true);
    expect(untilReady.join("")).not.toContain(EPHEMERAL);
    expect(untilReady.join("")).not.toContain("Synthetic adult desk assistant");
    expect(fake.clients).toHaveLength(1);
    const setup = fake.clients[0]?.received[0] ?? "";
    expect(setup).toContain("models/gemini-3.8-live");
    expect(setup).not.toContain(EPHEMERAL);
    expect(setup).not.toContain(API_KEY);
    expect(setup).not.toContain("key=");

    const audio = await readUntil(inbox, (message) => message.includes("audio_out"));
    expect(audio.join("")).toContain('"seq":0');
    expect(audio.join("")).toContain("pcm_s16le_24000");
    const binary = await inbox.next();
    expect(await pcmBytes(binary)).toEqual(new Uint8Array([9, 8, 7, 6]));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await waitFor(() => (fake.clients[0]?.received.some((item) => item.includes("audio/pcm;rate=16000")) ?? false));

    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as {
      presence: { status: string; session: unknown; ignoredLateProviderFrames: number };
    };
    expect(kit.presence.status).toBe("idle");
    expect(kit.presence.session).toBeNull();
    socket.send(JSON.stringify({ v: 0, type: "hangup" }));
    await readUntil(inbox, (message) => message.includes('"ack"'));
    const still = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { status: string; session: unknown } };
    expect(still.presence.status).toBe("idle");
    expect(still.presence.session).toBeNull();
    const ready = (await (await authed("/v0/readiness")).json()) as { liveProviderProof: boolean };
    expect(ready.liveProviderProof).toBe(false);
    socket.close(1000, "done");
  });

  it("takes Google's binary frames through the real provider listener: setup, no-op frames, then audio to the kit", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const log = captureProviderLog();
    const blobReads = vi.spyOn(Blob.prototype, "text");
    const decodes = vi.spyOn(TextDecoder.prototype, "decode");
    const fake = installFake("ready", { binary: true });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "nb" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_binary");
    // The setup reply arrived as a binary frame and was understood: the kit is told the agent is ready.
    const untilReady = await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(untilReady.join("")).toContain('"agentReady":true');
    // The model's 24 kHz audio, also in a binary frame, reaches the kit byte for byte.
    const audio = await readUntil(inbox, (message) => message.includes("audio_out"));
    expect(audio.join("")).toContain("pcm_s16le_24000");
    expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([9, 8, 7, 6]));
    // The kit's 16 kHz audio reaches the provider as realtimeInput.audio.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await waitFor(() => fake.clients[0]?.received.some((item) => item.includes('"realtimeInput"') && item.includes("audio/pcm;rate=16000")) ?? false);
    // The agent is asked to speak first: one turn, once, right after setup, holding only the fixed instruction.
    const greetings = (fake.clients[0]?.received ?? []).filter((item) => item.includes('"clientContent"'));
    expect(greetings).toHaveLength(1);
    expect(JSON.parse(greetings[0] ?? "{}")).toEqual({
      clientContent: { turns: [{ role: "user", parts: [{ text: "The caller just picked up. Greet them briefly." }] }], turnComplete: true },
    });
    expect((fake.clients[0]?.received ?? []).findIndex((item) => item.includes('"clientContent"'))).toBe(1);
    // The socket was asked for ArrayBuffers and gave them: the frames were decoded as such, and no Blob was read.
    expect(blobReads).not.toHaveBeenCalled();
    expect(decodes.mock.calls.filter((call) => call[0] instanceof ArrayBuffer).length).toBeGreaterThanOrEqual(4);
    // Nothing was dropped on the way: not the setup reply, not sessionResumptionUpdate, not the empty frame. The
    // one line is for the fake's own `{"ignored":true}` greeting, by key name only.
    expect(log.of("provider_frame_dropped")).toEqual([{ event: "provider_frame_dropped", reason: "unsupported_frame", keys: ["ignored"] }]);
    expect(log.of("provider_frame_ignored")).toEqual([]);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown; ignoredLateProviderFrames: number } };
    expect(kit.presence.session).not.toBeNull();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("still reads the frames when the runtime hands them over as Blobs", async () => {
    // What production did on the first live call: binaryType stayed "blob". Refuse the request for ArrayBuffers.
    const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "binaryType");
    expect(typeof descriptor?.set).toBe("function");
    vi.spyOn(WebSocket.prototype, "binaryType", "set").mockImplementation(() => undefined);
    const log = captureProviderLog();
    const blobReads = vi.spyOn(Blob.prototype, "text");
    const { socket, inbox } = await readyCall("intent_blob", { binary: true });
    // event.data was a Blob for every binary frame: setupComplete, sessionResumptionUpdate, {} and the audio.
    expect(blobReads.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(blobReads.mock.contexts.every((context) => context instanceof Blob)).toBe(true);
    expect(log.of("provider_frame_dropped").filter((line) => line.reason !== "unsupported_frame")).toEqual([]);
    expect(log.of("provider_frame_ignored")).toEqual([]);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("plays a turn whose first part is a thought and whose audio comes after it", async () => {
    const log = captureProviderLog();
    const { fake, socket, inbox } = await readyCall("intent_thought", { binary: true });
    fake.emit(providerTurn([{ text: "private reasoning that must not be logged", thought: true }, inline24k([5, 5, 6, 6])]));
    await nudgeProvider(socket, inbox, 0);
    const audio = await readUntil(inbox, (message) => message.includes("audio_out") && message.includes('"seq":1'));
    expect(audio.join("")).toContain("pcm_s16le_24000");
    expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([5, 5, 6, 6]));
    expect(JSON.stringify(log.lines)).not.toContain("private reasoning");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("ends the call on any top-level provider error and logs it once, by key name only", async () => {
    const log = captureProviderLog();
    const { fake, socket, inbox } = await readyCall("intent_error");
    fake.emit(JSON.stringify({ error: { code: 500, status: "INTERNAL", message: "detail that must not be logged" } }));
    await nudgeProvider(socket, inbox, 0);
    const ended = await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    expect(ended.join("")).toContain('"type":"hangup"');
    expect(ended.join("")).not.toContain("detail that must not be logged");
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown } };
    expect(kit.presence.session).toBeNull();
    // One line for the ending, though the provider socket's own close follows the error. Wait for that close to
    // have happened, and for anything it queued to have run, before counting.
    await waitFor(() => fake.clients[0]?.closed === true);
    await pumpDesk();
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "error_frame", keys: ["error"] }]);
    expect(JSON.stringify(log.lines)).not.toContain("detail that must not be logged");
    socket.close(1000, "done");
  });

  it("logs audio that arrives before setup as not_ready, and does not play it", async () => {
    const log = captureProviderLog();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("silent");
    // Queued now, delivered the moment the provider receives the setup message, with no setupComplete before it.
    fake.emit(providerTurn([inline24k([3, 3, 4, 4])]));
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_early" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_early");
    await waitFor(() => log.of("provider_frame_dropped").some((line) => line.reason === "not_ready"));
    expect(log.of("provider_frame_dropped").filter((line) => line.reason === "not_ready")).toEqual([
      { event: "provider_frame_dropped", reason: "not_ready", keys: ["serverContent"] },
    ]);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: { agentReady: boolean } | null } };
    expect(kit.presence.session?.agentReady).toBe(false);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("logs a tool call by key name only", async () => {
    const log = captureProviderLog();
    const { fake, socket, inbox } = await readyCall("intent_tool");
    fake.emit(JSON.stringify({ toolCall: { functionCalls: [{ name: "secret_tool", args: { q: "secret argument" } }] } }));
    await nudgeProvider(socket, inbox, 0);
    await waitFor(() => log.of("provider_frame_dropped").some((line) => line.reason === "tool_call"));
    expect(log.of("provider_frame_dropped").filter((line) => line.reason === "tool_call")).toEqual([
      { event: "provider_frame_dropped", reason: "tool_call", keys: ["toolCall"] },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain("secret");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("logs each kind of session ending once: setup timeout, the flow's time limit, and a local hangup", async () => {
    const log = captureProviderLog();
    // Setup never completes: the alarm ends it.
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_ends" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_ends_a");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
    const backdate = async (field: "sessionStartedAt", ms: number) =>
      runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
        const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
        const parsed = JSON.parse(String(rows[0]?.state_json)) as Record<string, number>;
        parsed[field] = Date.now() - ms;
        state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
      });
    await backdate("sessionStartedAt", 9_000);
    expect(await runDurableObjectAlarm(env.KIT_PRESENCE.getByName("kit_desk_handset"))).toBe(true);
    await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "setup_timeout" }]);
    // The setup went out and never finished: its metrics line has the send time, usageReports: 0, and nothing after it.
    const timedOut = log.of("provider_session_metrics");
    expect(timedOut).toHaveLength(1);
    expect(Object.keys(timedOut[0] ?? {}).sort()).toEqual(["event", "promptChars", "setupSentMs", "usageReports"]);
    expect(timedOut[0]).toMatchObject({ usageReports: 0 });
    socket.close(1000, "done");
    await resetKitObject("kit_desk_handset");

    // A call that runs to the flow's limit.
    log.lines.length = 0;
    const second = await readyCall("intent_ends_b");
    await backdate("sessionStartedAt", 301_000);
    expect(await runDurableObjectAlarm(env.KIT_PRESENCE.getByName("kit_desk_handset"))).toBe(true);
    await readUntil(second.inbox, (message) => message.includes("duration_exceeded"));
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "duration_exceeded" }]);
    second.socket.close(1000, "done");
    await resetKitObject("kit_desk_handset");

    // The kit hangs up.
    log.lines.length = 0;
    const third = await readyCall("intent_ends_c");
    third.socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(third.inbox, (message) => message.includes('"idle"'));
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "local" }]);
    await waitFor(() => third.fake.clients[0]?.closed === true);
    third.socket.close(1000, "done");
    await resetKitObject("kit_desk_handset");

    // The kit's socket closes with the call still up.
    log.lines.length = 0;
    const fourth = await readyCall("intent_ends_d");
    fourth.socket.close(1000, "gone");
    await waitFor(() => fourth.fake.clients[0]?.closed === true);
    await waitFor(() => log.of("provider_session_closed").length > 0);
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "device_closed" }]);
    // Nothing more is said about that session by the alarm that follows.
    await pumpDesk();
    expect(log.of("provider_session_closed")).toHaveLength(1);
  });

  it("ends a call left behind by a vanished kit once, when the kit reconnects", async () => {
    const log = captureProviderLog();
    const first = await readyCall("intent_left");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // The old socket goes without the Worker's close handler running, which leaves the session and its provider
    // behind, as a kit that vanished and was only later noticed would. The handler itself is skipped for this one
    // close. Changing what the object remembers about the connection is not enough: any message from the kit that
    // is still on its way (the ack `readyCall` ends with) puts that memory back, and the close then ends the call.
    const missed = { closes: 0 };
    await runInDurableObject(stub, (instance) => {
      const raw = instance as unknown as { webSocketClose?: (ws: WebSocket) => Promise<void> };
      raw.webSocketClose = async () => {
        missed.closes += 1;
        delete raw.webSocketClose;
      };
    });
    try {
      // A message handled after that step and before the close is the order that used to fail under load. It is
      // made to happen every time here.
      await pingBarrier(first.socket, first.inbox, "n_late");
      first.socket.close(1000, "gone");
      await waitFor(() => missed.closes === 1);
    } finally {
      // Never leave the handler skipped for the tests that follow.
      await runInDurableObject(stub, (instance) => {
        delete (instance as unknown as { webSocketClose?: unknown }).webSocketClose;
      });
    }
    await waitFor(async () => (await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length)) === 0);
    expect(log.of("provider_session_closed")).toEqual([]);
    expect(first.fake.clients[0]?.closed).toBe(false);
    // The kit comes back.
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_back" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await waitFor(() => first.fake.clients[0]?.closed === true);
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "device_reconnected" }]);
    // The alarm finds no half-closed session to report a second time.
    await pumpDesk();
    expect(log.of("provider_session_closed")).toHaveLength(1);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown } };
    expect(kit.presence.session).toBeNull();
    socket.close(1000, "done");
  });

  it("logs a session's first five unsupported frames, then counts the rest on its closing line", async () => {
    const log = captureProviderLog();
    const { fake, socket, inbox } = await readyCall("intent_noisy");
    // The fake's own `{"ignored":true}` was the first. Eight more follow.
    for (let index = 0; index < 8; index += 1) fake.emit(JSON.stringify({ [`odd${index}`]: "a value that must not be logged" }));
    await nudgeProvider(socket, inbox, 0);
    await waitFor(() => log.of("provider_frame_dropped").filter((line) => line.reason === "unsupported_frame").length >= 5);
    await pumpDesk();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const unsupported = log.of("provider_frame_dropped").filter((line) => line.reason === "unsupported_frame");
    expect(unsupported.map((line) => line.keys)).toEqual([["ignored"], ["odd0"], ["odd1"], ["odd2"], ["odd3"]]);
    expect(log.of("provider_session_closed")).toEqual([{ event: "provider_session_closed", reason: "local", suppressed: 4 }]);
    expect(JSON.stringify(log.lines)).not.toContain("must not be logged");
    socket.close(1000, "done");
  });

  it("logs one metrics line per session, with setup and first-audio times and the token counts, and never text", async () => {
    const log = captureProviderLog();
    const { fake, socket, inbox } = await readyCall("intent_metrics");
    const setup = JSON.parse(fake.clients[0]?.received.find((line) => line.includes('"setup"')) ?? "{}") as {
      setup?: { contextWindowCompression?: unknown };
    };
    expect(setup.setup?.contextWindowCompression).toEqual({ slidingWindow: {} });
    fake.emit(JSON.stringify({ usageMetadata: { promptTokenCount: 3_120, responseTokenCount: 40, totalTokenCount: 3_160 } }));
    fake.emit(
      JSON.stringify({
        serverContent: { turnComplete: true, outputTranscription: { text: "words that must not be logged" } },
        usageMetadata: {
          promptTokenCount: 3_500,
          responseTokenCount: 25,
          totalTokenCount: 3_525,
          promptTokensDetails: [{ modality: "TEXT", tokenCount: 3_120 }],
        },
      }),
    );
    await nudgeProvider(socket, inbox, 0);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await waitFor(async () =>
      (await runInDurableObject(stub, (instance) => {
        const link = (instance as unknown as { link: { providerMetrics: { usageReports: number } | null } }).link;
        return link.providerMetrics?.usageReports ?? 0;
      })) === 2,
    );
    expect(log.of("provider_session_metrics")).toEqual([]);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const lines = log.of("provider_session_metrics");
    expect(lines).toHaveLength(1);
    const line = lines[0] as Record<string, number>;
    expect(Object.keys(line).sort()).toEqual([
      "event",
      "firstAudioMs",
      "firstPromptTokenCount",
      "promptChars",
      "promptTokenCount",
      "responseTokenCount",
      "setupMs",
      "setupSentMs",
      "totalTokenCount",
      "usageReports",
    ]);
    expect(line).toMatchObject({ usageReports: 2, firstPromptTokenCount: 3_120, promptTokenCount: 3_500, responseTokenCount: 40, totalTokenCount: 3_525 });
    expect(line.promptChars).toBeGreaterThan(0);
    expect(line.setupSentMs).toBeLessThanOrEqual(line.setupMs!);
    expect(line.setupMs).toBeLessThanOrEqual(line.firstAudioMs!);
    expect(JSON.stringify(log.lines)).not.toContain("must not be logged");
    // A second ending of the same session prints nothing more.
    await pumpDesk();
    expect(log.of("provider_session_metrics")).toHaveLength(1);
    socket.close(1000, "done");
  });

  it("prints no metrics line when in-memory counts are gone, as after an eviction or a deploy mid-call", async () => {
    const log = captureProviderLog();
    const { socket, inbox } = await readyCall("intent_metrics_evicted");
    await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
      (instance as unknown as { link: { providerMetrics: unknown } }).link.providerMetrics = null;
    });
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    expect(log.of("provider_session_metrics")).toEqual([]);
    socket.close(1000, "done");
  });

  it("does not send the greeting turn when the flow's agent step says greetFirst false", async () => {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?")
      .bind(
        '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null,"greetFirst":false}]}',
        "flow_agent_first_desk",
      )
      .run();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready", { binary: true });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "ng" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_quiet");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    await readUntil(inbox, (message) => message.includes("audio_out"));
    expect((fake.clients[0]?.received ?? []).some((item) => item.includes('"clientContent"'))).toBe(false);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("does not abort the provider connection once it is open: the open's time limit ends with the open", async () => {
    // Found live: the fetch that opened the provider socket was given AbortSignal.timeout(8 s). The signal stays
    // attached to the connection, so 8 seconds into every call it fired and the socket died with code 1006.
    const signals: AbortSignal[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("generativelanguage.googleapis.com") && init?.signal) signals.push(init.signal);
      return realFetch(input, init);
    });
    const log = captureProviderLog();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_signal" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_signal");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    // Well past the open's time limit, with the kit pinging as it would.
    for (let waited = 0; waited < 9; waited += 1) {
      await delay(1_000);
      if (waited % 4 === 3) socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_signal_${waited}` }));
    }
    expect(signals[0]?.aborted).toBe(false);
    expect(fake.clients).toHaveLength(1);
    expect(log.of("provider_session_closed")).toEqual([]);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown } };
    expect(kit.presence.session).not.toBeNull();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
  });

  it("cancels while the provider is connecting and ignores a late setup", async () => {
    const fake = installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n3" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_cancel");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
    socket.send(JSON.stringify({ v: 0, type: "cancel", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as {
      presence: { status: string; session: { agentReady: boolean } | null };
    };
    expect(kit.presence.session?.agentReady ?? false).toBe(false);
    expect(kit.presence.status).not.toBe("in_call");
    expect(fake.clients).toHaveLength(1);
    socket.close(1000, "done");
  });

  it("stops on provider auth failure without echoing the token or reconnecting", async () => {
    const fake = installFake("auth");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n4" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_auth");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const messages = await readUntil(inbox, (message) => message.includes("provider_auth_failed"));
    expect(messages.join("")).not.toContain(EPHEMERAL);
    expect(fake.clients).toHaveLength(1);
    socket.close(1000, "done");
  });

  it("times out setup through the durable object alarm", async () => {
    const fake = installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n5" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_timeout");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
    await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { sessionStartedAt?: number };
      parsed.sessionStartedAt = Date.now() - 9_000;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const ran = await runDurableObjectAlarm(env.KIT_PRESENCE.getByName("kit_desk_handset"));
    expect(ran).toBe(true);
    const messages = await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    expect(messages.join("")).not.toContain('"agentReady":true');
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown } };
    expect(kit.presence.session).toBeNull();
    socket.close(1000, "done");
  });

  it("replaces a second socket and still rejects a second offhook as busy, then shows offline after disconnect", async () => {
    const fake = installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n6" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    let replacedCode = 0;
    socket.addEventListener("close", (event) => {
      replacedCode = event.code;
    });
    const second = await openDevice(deviceToken);
    await waitFor(() => replacedCode === 4001);
    expect(replacedCode).toBe(4001);
    const secondInbox = collect(second);
    admit(second);
    await offhookAndPump(second, "intent_busy");
    await readUntil(secondInbox, (message) => message.includes("flow_assigned"));
    await waitFor(() => (fake.clients[0]?.received.length ?? 0) > 0);
    second.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_busy_2" }));
    const busy = await readUntil(secondInbox, (message) => message.includes('"busy"'));
    expect(busy.join("")).toContain("busy");
    second.close(1000, "done");
    await delay(30);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { status: string } };
    expect(kit.presence.status).toBe("offline");
    expect(kit.presence.status).not.toBe("idle");
  });

  it("does not resurrect a hung-up generation on reconnect", async () => {
    const firstFake = installFake("ready");
    const first = await openDevice(deviceToken);
    const firstInbox = collect(first);
    admit(first);
    first.send(JSON.stringify({ v: 0, type: "ping", nonce: "n7" }));
    await readUntil(firstInbox, (message) => message.includes('"idle"'));
    await offhookAndPump(first, "intent_old");
    await readUntil(firstInbox, (message) => message.includes("flow_assigned"));
    await readUntil(firstInbox, (message) => message.includes('"agentReady":true'));
    const firstView = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    const generation = firstView.ok ? firstView.state.session?.generation : undefined;
    first.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(firstInbox, (message) => message.includes('"type":"hangup"'));
    first.close(1000, "done");

    const second = await openDevice(deviceToken);
    const secondInbox = collect(second);
    admit(second);
    second.send(JSON.stringify({ v: 0, type: "ping", nonce: "n8" }));
    await readUntil(secondInbox, (message) => message.includes('"idle"'));
    await offhookAndPump(second, "intent_new");
    const rejected = await readUntil(secondInbox, (message) => message.includes("hello_ok"));
    expect(rejected.join("")).toContain("intent_new");
    expect(rejected.join("")).not.toContain("intent_old");
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as {
      presence: { session: { generation: number; agentReady: boolean } | null };
    };
    expect(kit.presence.session).not.toBeNull();
    expect(kit.presence.session?.generation).not.toBe(Number(generation));
    expect(generation).toBeTypeOf("number");
    expect(kit.presence.session?.generation).toBeGreaterThan(generation ?? 0);
    expect(firstFake.clients.length).toBeGreaterThan(0);
    second.close(1000, "done");
  });

  it("rate limits control messages and backpressures outbound audio", async () => {
    const fake = installFake("manual");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "rate" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_rate");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const pressure = await readUntil(inbox, (message) => message.includes("backpressure"));
    expect(pressure.join("")).toContain("backpressure");
    for (let index = 0; index < 40; index += 1) {
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `p${index}` }));
    }
    const limited = await readUntil(inbox, (message) => message.includes("rate_limited"));
    expect(limited.join("")).toContain("rate_limited");
    socket.close(1000, "done");
  });

  it("keeps another kit credential from changing Desk Handset", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES (?, ?, ?, 0)")
      .bind("kit_other_handset", "Other Handset", "group_front_room")
      .run();
    const minted = await post("/v0/kits/kit_other_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const otherToken = ((await minted.json()) as { token: string }).token;
    const before = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { status: string } };
    const other = await openDevice(otherToken);
    const inbox = collect(other);
    admit(other);
    await offhookAndPump(other, "intent_other", { kitId: "kit_other_handset" });
    await readUntil(inbox, (message) => message.includes("unsupported") || message.includes("not_found") || message.includes("attempt_closed"));
    const after = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { status: string; session: unknown } };
    expect(after.presence.status).toBe(before.presence.status);
    expect(after.presence.session ?? null).toBeNull();
    const denied = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: "Bearer not-a-real-device-token", Origin: "https://evil.example" },
    });
    expect(denied.status).toBe(401);
    other.close(1000, "done");
  });

  it("keeps two uplink descriptors outstanding and rejects a short binary without freeing the later one", async () => {
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_pipe");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 1, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, (message) => message.includes('"seq":1'));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 2, format: "pcm_s16le_16000", byteLength: 4 }));
    const third = await readUntil(inbox, (message) => message.includes("backpressure"));
    expect(third.join("")).toContain("backpressure");
    socket.send(new Uint8Array([1, 0, 2, 0]));
    socket.send(new Uint8Array([3, 0, 4, 0]));
    await waitFor(() => (fake.clients[0]?.received.filter((item) => item.includes("audio/pcm;rate=16000")).length ?? 0) >= 2);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 2, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 3, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, (message) => message.includes('"seq":3'));
    const before = fake.clients[0]?.received.length ?? 0;
    socket.send(new Uint8Array([1, 0]));
    const mismatch = await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(mismatch.join("")).toContain("unsupported");
    const mismatchError = JSON.parse(mismatch.find((message) => message.includes("expectedSeq")) ?? mismatch.find((message) => message.includes("unsupported")) ?? "{}") as { expectedSeq?: number };
    expect(mismatchError.expectedSeq).toBe(2);
    expect(fake.clients[0]?.received.length).toBe(before);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 2, format: "pcm_s16le_16000", byteLength: 4 }));
    const retry = await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(retry.join("")).toContain("unsupported");
    socket.send(new Uint8Array([5, 0, 6, 0]));
    await waitFor(() => (fake.clients[0]?.received.length ?? 0) > before);
    socket.close(1000, "done");
  });

  it("sustains uplink audio without the control limiter", async () => {
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_sustain");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    for (let seq = 0; seq < 20; seq += 1) {
      socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: 4 }));
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `s${seq}` }));
      await readUntil(inbox, (message) => message.includes(`"s${seq}"`));
      socket.send(new Uint8Array([1, 0, 1, 0]));
    }
    await waitFor(() => (fake.clients[0]?.received.filter((item) => item.includes("audio/pcm;rate=16000")).length ?? 0) === 20);
    expect(fake.clients[0]?.received.filter((item) => item.includes("audio/pcm;rate=16000")).length).toBe(20);
    socket.close(1000, "done");
  });

  it("resumes uplink from the kit's count after a gap, and still refuses a seq behind the count", async () => {
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_gap");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const forwarded = () => fake.clients[0]?.received.filter((item) => item.includes("audio/pcm;rate=16000")).length ?? 0;
    const uplinkAck = (seq: number) => (message: string) => message.includes('"ref":"audio_in"') && message.includes(`"seq":${seq}}`);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await waitFor(() => forwarded() >= 1);
    // The kit's numbering is ahead: frames 1 to 4 were refused somewhere and it has moved on. Nothing is reserved.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 5, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, uplinkAck(5));
    socket.send(new Uint8Array([3, 0, 4, 0]));
    await waitFor(() => forwarded() >= 2);
    // The count carries on from there.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 6, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, uplinkAck(6));
    // A gap while a reserved frame still waits for its bytes is refused: the bytes that follow belong to seq 6.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 9, format: "pcm_s16le_16000", byteLength: 4 }));
    const gapWhileReserved = await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(gapWhileReserved.some(uplinkAck(9))).toBe(false);
    socket.send(new Uint8Array([5, 0, 6, 0]));
    await waitFor(() => forwarded() >= 3);
    // A seq behind the count is a replay and is refused.
    await delay(1_100);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 2, format: "pcm_s16le_16000", byteLength: 4 }));
    const behind = await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(behind.some(uplinkAck(2))).toBe(false);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 7, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, uplinkAck(7));
    socket.send(new Uint8Array([7, 0, 8, 0]));
    await waitFor(() => forwarded() >= 4);
    expect(forwarded()).toBe(4);
    socket.close(1000, "done");
  });

  it("holds provider audio that does not fit the window and sends it as exact seq acks return credit", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    installFake("silent");
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_credit");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeTruthy();
    if (!view.ok || !view.state.session) return;
    const generation = view.state.session.generation;
    for (let index = 0; index < 4; index += 1) deliverProvider(socket, providerAudio([1, 2, 3, 4]));
    await readUntil(inbox, (message) => message.includes('"seq":3'));
    // A fifth frame arrives with the window full. The kit is told, and the frame is held rather than dropped.
    deliverProvider(socket, providerAudio([5, 5, 5, 5]));
    const blocked = await readUntil(inbox, (message) => message.includes("backpressure"));
    expect(blocked.join("")).toContain("backpressure");
    expect(blocked.some((message) => isAudioOut(message, 4))).toBe(false);
    expect(await pendingDownlink()).toEqual({ frames: 1, bytes: 4 });
    // A sixth is held behind it, in order.
    deliverProvider(socket, providerAudio([6, 6, 6, 6]));
    await waitFor(async () => (await pendingDownlink()).frames === 2);
    // Credit for one frame releases exactly one held frame, as the next seq, with no new provider audio needed.
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 3, generation }));
    const fifth = await readUntil(inbox, (message) => isAudioOut(message, 4));
    expect(fifth.some((message) => isAudioOut(message, 5))).toBe(false);
    expect(await pendingDownlink()).toEqual({ frames: 1, bytes: 4 });
    // A repeated ack, an ack for a seq that was never sent, and one for the wrong generation release nothing.
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 3, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 99, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation: generation + 1 }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "dup" }));
    const afterDup = await readUntil(inbox, (message) => message.includes("dup"));
    expect(afterDup.some((message) => isAudioOut(message, 5))).toBe(false);
    expect(await pendingDownlink()).toEqual({ frames: 1, bytes: 4 });
    // The next real credit releases the second held frame.
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation }));
    const sixth = await readUntil(inbox, (message) => isAudioOut(message, 5));
        expect(await pendingDownlink()).toEqual({ frames: 0, bytes: 0 });
    // The caller speaks over the model: audio still waiting is stale and is discarded, not delivered late.
    deliverProvider(socket, providerAudio([7, 7, 7, 7]));
    deliverProvider(socket, providerAudio([8, 8, 8, 8]));
    await waitFor(async () => (await pendingDownlink()).frames === 2);
    deliverProvider(socket, JSON.stringify({ serverContent: { interrupted: true } }));
    await waitFor(async () => (await pendingDownlink()).frames === 0);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 1, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "cut" }));
    const afterCut = await readUntil(inbox, (message) => message.includes("cut"));
    expect(afterCut.some((message) => isAudioOut(message, 6))).toBe(false);
    // Hanging up empties the hold as well.
    deliverProvider(socket, providerAudio([9, 9, 9, 9]));
    deliverProvider(socket, providerAudio([9, 9, 9, 9]));
    await waitFor(async () => (await pendingDownlink()).frames >= 1);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    expect(await pendingDownlink()).toEqual({ frames: 0, bytes: 0 });
    socket.close(1000, "done");
  });

  it("does not bind a cancelled attempt onto the next offhook", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_a");
    const first = await readUntil(inbox, (message) => message.includes("intent_a"));
    expect(first.join("")).toContain("hello_ok");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_b", socketEpoch: 2 }));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 2 }));
    const closed = await readUntil(inbox, (message) => message.includes("attempt_closed"));
    expect(closed.join("")).toContain("intent_b");
    expect(closed.filter((message) => message.includes("hello_ok") && message.includes("intent_b"))).toEqual([]);
    await offhookAndPump(socket, "intent_c", { socketEpoch: 3 });
    const next = await readUntil(inbox, (message) => message.includes("intent_c"));
    expect(next.join("")).toContain("hello_ok");
    expect(next.join("")).not.toContain("intent_b");
    socket.close(1000, "done");
  });

  it("treats a repeated offhook as the same pending attempt and as busy once bound", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_same" }));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_same" }));
    await pingBarrier(socket, inbox, "same-barrier");
    await pumpDesk();
    const bound = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    const hellos = bound.filter((message) => message.includes("hello_ok") && message.includes("intent_same"));
    expect(hellos).toHaveLength(1);
    const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_other" }));
    const busy = await readUntil(inbox, (message) => message.includes('"busy"'));
    expect(busy.join("")).toContain("busy");
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session?.sessionId).toBe(view.ok ? view.state.session?.sessionId : "");
    expect(after.ok && after.state.session?.agentReady).toBe(view.ok ? view.state.session?.agentReady : false);
    socket.send(JSON.stringify({ v: 0, type: "cancel", socketEpoch: 1 }));
    const ended = await readUntil(inbox, (message) => message.includes('"cause":"cancel"'));
    expect(ended.join("")).toContain('"cause":"cancel"');
    expect(ended.join("")).not.toContain("ring_clear");
    socket.close(1000, "done");
  });

  it("ignores an unsolicited maximum hangup generation and still accepts the live call", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_floor");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    const before = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    socket.send(JSON.stringify({ v: 0, type: "hangup", generation: 4294967295 }));
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation"));
    expect(stale.join("")).toContain("4294967295");
    const during = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(during.ok && during.state.session?.generation).toBe(before.ok ? before.state.session?.generation : 0);
    expect(during.ok && during.state.lastClosedGeneration).not.toBe(4294967295);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    await expectProviderClosed();
    socket.close(1000, "done");
  });

  it("ends a live socket when the credential is revoked and rejects the old token", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    let closed = false;
    socket.addEventListener("close", () => {
      closed = true;
    });
    await offhookAndPump(socket, "intent_revoke");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    expect((await post("/v0/kits/kit_desk_handset/device-credential/revoke", {})).status).toBe(200);
    await waitFor(() => closed);
    await expectProviderClosed();
    const stale = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(stale.status).toBe(401);
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;
    const replacement = await openDevice(deviceToken);
    expect(replacement.readyState).toBe(WebSocket.OPEN);
    replacement.close(1000, "done");
  });

  it("stops a live provider when consent is withdrawn", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_consent");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false })).status).toBe(200);
    const ended = await readUntil(inbox, (message) => message.includes("opt_in_required"));
    expect(ended.join("")).toContain('"type":"hangup"');
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { session: unknown } };
    expect(kit.presence.session).toBeNull();
    await expectProviderClosed();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    socket.close(1000, "done");
  });

  it("rejects a valid device token that also sends Origin, and a cookie with the wrong origin", async () => {
    const withOrigin = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}`, Origin: "https://operators.invalid" },
    });
    expect(withOrigin.status).toBe(401);
    const mutation = await workerFetch("/v0/kits/kit_desk_handset/ai-opt-in", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://evil.example",
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ optedIn: true, providerTermsConfirmed: true }),
    });
    expect(mutation.status).toBe(401);
  });

  it("throttles repeated login attempts and caps concurrent password checks", async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await post("/v0/session", { username: "throttle_user", password: "not-the-password" }, "203.0.113.8");
      expect(response.status).toBe(401);
    }
    const limited = await post("/v0/session", { username: "throttle_user", password: "not-the-password" }, "203.0.113.8");
    expect(limited.status).toBe(429);
    const otherIp = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.80");
    expect(otherIp.status).toBe(200);
    const hooks = await apiTestHooks();
    expect(hooks.beginPasswordCheck("203.0.113.8")).toBe(true);
    expect(hooks.beginPasswordCheck("203.0.113.8")).toBe(true);
    expect(hooks.beginPasswordCheck("203.0.113.8")).toBe(false);
    expect(hooks.beginPasswordCheck("203.0.113.80")).toBe(true);
    hooks.endPasswordCheck("203.0.113.8");
    hooks.endPasswordCheck("203.0.113.8");
    hooks.endPasswordCheck("203.0.113.80");
  });

  it("migration 0010 switches AI off on every kit not marked adult, so none goes live without the terms tick", async () => {
    for (const [kitId, audience] of [["kit_m10_adult", "adult"], ["kit_m10_kid", "kid"], ["kit_m10_child", "child"], ["kit_m10_unknown", "unknown"]] as const) {
      await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, 'M10', 'group_front_room', 1, ?)")
        .bind(kitId, audience)
        .run();
    }
    await applySql(migration10);
    const rows = await env.CONFIG_DB.prepare("SELECT kit_id, ai_opt_in FROM kit WHERE kit_id LIKE 'kit_m10_%' ORDER BY kit_id").all<{ kit_id: string; ai_opt_in: number }>();
    expect(rows.results).toEqual([
      { kit_id: "kit_m10_adult", ai_opt_in: 1 },
      { kit_id: "kit_m10_child", ai_opt_in: 0 },
      { kit_id: "kit_m10_kid", ai_opt_in: 0 },
      { kit_id: "kit_m10_unknown", ai_opt_in: 0 },
    ]);
    // After it, a kid's phone is off until the user switches it on with the tick.
    const kid = (await (await authed("/v0/kits/kit_m10_kid")).json()) as { publicAi: { optedIn: boolean } };
    expect(kid.publicAi.optedIn).toBe(false);
    expect((await post("/v0/kits/kit_m10_kid/ai-opt-in", { optedIn: true })).status).toBe(400);
    expect((await post("/v0/kits/kit_m10_kid/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  });

  it("switches AI on for any audience once the provider-terms tick is given, and never without it", async () => {
    for (const audience of ["adult", "child", "kid", "unknown"]) {
      const kitId = `kit_ai_${audience}`;
      await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, ?, 'group_front_room', 0, ?)")
        .bind(kitId, "AI Test", audience)
        .run();
      for (const bad of [{ optedIn: true }, { optedIn: true, providerTermsConfirmed: false }, { optedIn: true, providerTermsConfirmed: "yes" }]) {
        const refused = await post(`/v0/kits/${kitId}/ai-opt-in`, bad);
        expect(refused.status).toBe(400);
        expect(JSON.stringify(await refused.json())).toContain("provider_terms_required");
      }
      const stillOff = (await (await authed(`/v0/kits/${kitId}`)).json()) as { publicAi: { optedIn: boolean } };
      expect(stillOff.publicAi.optedIn).toBe(false);
      const on = await post(`/v0/kits/${kitId}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true });
      expect(on.status).toBe(200);
      expect(JSON.stringify(await on.json())).not.toContain("audience_refused");
      const nowOn = (await (await authed(`/v0/kits/${kitId}`)).json()) as { publicAi: { optedIn: boolean } };
      expect(nowOn.publicAi.optedIn).toBe(true);
      // Off needs no tick.
      expect((await post(`/v0/kits/${kitId}/ai-opt-in`, { optedIn: false })).status).toBe(200);
    }
  });

  it("keeps the capture switch off by default and asks every phone for the notice, with no kid-specific case", async () => {
    const OFF = { enabled: false, storesCalls: false };
    const ON = { enabled: true, storesCalls: false };
    const captureOf = async (kitId: string) => {
      const body = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; capture: unknown }[] };
      return body.kits.find((kit) => kit.kitId === kitId)?.capture;
    };
    const row = (kitId: string) =>
      env.CONFIG_DB.prepare("SELECT ai_opt_in, capture_opt_in, capture_notice_confirmed_at AS notice FROM kit WHERE kit_id = ?")
        .bind(kitId)
        .first<{ ai_opt_in: number; capture_opt_in: number; notice: number | null }>();

    // Default off, and switching AI on does not switch capture on.
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    expect(await captureOf("kit_desk_handset")).toEqual(OFF);

    for (const [kitId, audience] of [["kit_desk_handset", "adult"], ["kit_kid_capture", "kid"], ["kit_unknown_capture", "unknown"]] as const) {
      if (kitId !== "kit_desk_handset") {
        await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, ?, 'group_front_room', 0, ?)")
          .bind(kitId, "Capture Test", audience)
          .run();
      }
      expect(await captureOf(kitId)).toEqual(OFF);
      // The notice tick is required, and it is the only one, whatever the audience.
      for (const bad of [{ enabled: true }, { enabled: true, noticePosted: false }, { enabled: true, noticePosted: "yes" }]) {
        const refused = await post(`/v0/kits/${kitId}/capture`, bad);
        expect(refused.status).toBe(400);
        expect(JSON.stringify(await refused.json())).toContain("notice_required");
      }
      expect((await post(`/v0/kits/${kitId}/capture`, { noticePosted: true })).status).toBe(400);
      expect((await row(kitId))?.capture_opt_in).toBe(0);
      const on = await post(`/v0/kits/${kitId}/capture`, { enabled: true, noticePosted: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ kitId, capture: ON, affects: "next_call_only" });
      const stored = await row(kitId);
      expect(stored?.capture_opt_in).toBe(1);
      expect(stored?.notice).toBeTypeOf("number");
      expect(await captureOf(kitId)).toEqual(ON);
      // Changing a phone's audience does not change its switch.
      await env.CONFIG_DB.prepare("UPDATE kit SET audience = ? WHERE kit_id = ?").bind(audience === "adult" ? "kid" : "adult", kitId).run();
      expect(await captureOf(kitId)).toEqual(ON);
      await env.CONFIG_DB.prepare("UPDATE kit SET audience = ? WHERE kit_id = ?").bind(audience, kitId).run();
      // Off needs no tick and clears the confirmation.
      expect((await post(`/v0/kits/${kitId}/capture`, { enabled: false })).status).toBe(200);
      expect(await row(kitId)).toMatchObject({ capture_opt_in: 0, notice: null });
      expect(await captureOf(kitId)).toEqual(OFF);
    }

    // The capture switch and the AI switch stay independent.
    expect((await row("kit_kid_capture"))?.ai_opt_in).toBe(0);

    expect((await post("/v0/kits/kit_missing/capture", { enabled: true, noticePosted: true })).status).toBe(404);
    // No session: refused before anything is read.
    const anonymous = await workerFetch("/v0/kits/kit_desk_handset/capture", {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, noticePosted: true }),
    });
    expect(anonymous.status).toBe(401);
    // A signed-in browser from another origin, or without the CSRF header, changes nothing.
    const on2 = { enabled: true, noticePosted: true };
    const wrongOrigin = await workerFetch("/v0/kits/kit_desk_handset/capture", {
      method: "POST",
      headers: { origin: "https://evil.example", [CSRF_HEADER]: "1", "content-type": "application/json", cookie },
      body: JSON.stringify(on2),
    });
    expect(wrongOrigin.status).toBe(401);
    const noCsrf = await workerFetch("/v0/kits/kit_desk_handset/capture", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", cookie },
      body: JSON.stringify(on2),
    });
    expect(noCsrf.status).toBe(401);
    expect((await row("kit_desk_handset"))?.capture_opt_in).toBe(0);
    const audit = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM operational_record WHERE event_name = 'capture_changed'").first<{ n: number }>();
    expect(audit?.n).toBe(6);
  });

  it("lets the owner set a phone's audience, and leaves the AI and recording switches alone", async () => {
    const row = (kitId: string) =>
      env.CONFIG_DB.prepare("SELECT audience, ai_opt_in, capture_opt_in, capture_notice_confirmed_at AS notice FROM kit WHERE kit_id = ?")
        .bind(kitId)
        .first<{ audience: string; ai_opt_in: number; capture_opt_in: number; notice: number | null }>();
    const audienceOf = async (kitId: string) => {
      const body = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; audience: string }[] };
      return body.kits.find((kit) => kit.kitId === kitId)?.audience;
    };
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_audience_test', 'Audience Test', 'group_front_room', 0, 'kid')").run();
    expect((await post("/v0/kits/kit_audience_test/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    expect((await post("/v0/kits/kit_audience_test/capture", { enabled: true, noticePosted: true })).status).toBe(200);
    const before = await row("kit_audience_test");

    const on = await post("/v0/kits/kit_audience_test/audience", { adultsOnly: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ kitId: "kit_audience_test", audience: "adult", adultsOnly: true });
    expect(await audienceOf("kit_audience_test")).toBe("adult");
    const off = await post("/v0/kits/kit_audience_test/audience", { adultsOnly: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ kitId: "kit_audience_test", audience: "unknown", adultsOnly: false });
    expect(await audienceOf("kit_audience_test")).toBe("unknown");
    // Neither change touched the AI switch, the recording switch or its notice time.
    const after = await row("kit_audience_test");
    expect(after).toMatchObject({ ai_opt_in: 1, capture_opt_in: 1, notice: before?.notice });

    for (const bad of [{}, { adultsOnly: "yes" }, { adultsOnly: 1 }, { audience: "adult" }]) {
      const refused = await post("/v0/kits/kit_audience_test/audience", bad);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(await refused.json())).toContain("invalid_message");
    }
    expect((await post("/v0/kits/kit_missing/audience", { adultsOnly: true })).status).toBe(404);

    const anonymous = await workerFetch("/v0/kits/kit_audience_test/audience", {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
      body: JSON.stringify({ adultsOnly: true }),
    });
    expect(anonymous.status).toBe(401);
    const wrongOrigin = await workerFetch("/v0/kits/kit_audience_test/audience", {
      method: "POST",
      headers: { origin: "https://evil.example", [CSRF_HEADER]: "1", "content-type": "application/json", cookie },
      body: JSON.stringify({ adultsOnly: true }),
    });
    expect(wrongOrigin.status).toBe(401);
    const noCsrf = await workerFetch("/v0/kits/kit_audience_test/audience", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", cookie },
      body: JSON.stringify({ adultsOnly: true }),
    });
    expect(noCsrf.status).toBe(401);
    expect((await row("kit_audience_test"))?.audience).toBe("unknown");

    // One content-free record per change, and nothing about the phone but its id in the log line.
    const audit = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM operational_record WHERE event_name = 'audience_changed'").first<{ n: number }>();
    expect(audit?.n).toBe(2);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      expect((await post("/v0/kits/kit_audience_test/audience", { adultsOnly: true })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "audience_changed");
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(events[0]?.kitId).toBe("kit_audience_test");
  });

  it("still loads the dashboard, with no capture block, on a database without migration 0009", async () => {
    const columns = ["capture_opt_in", "capture_notice_confirmed_at"];
    for (const column of columns) await env.CONFIG_DB.prepare(`ALTER TABLE kit DROP COLUMN ${column}`).run();
    try {
      const response = await authed("/v0/dashboard");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { kits: Record<string, unknown>[] };
      expect(body.kits.length).toBeGreaterThan(0);
      for (const kit of body.kits) expect(kit).not.toHaveProperty("capture");
      const refused = await post("/v0/kits/kit_desk_handset/capture", { enabled: true, noticePosted: true });
      expect(refused.status).toBe(503);
      expect(JSON.stringify(await refused.json())).toContain("capture_unavailable");
    } finally {
      await applySql(migration9);
    }
    const restored = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; capture?: unknown }[] };
    expect(restored.kits.find((kit) => kit.kitId === "kit_desk_handset")?.capture).toEqual({ enabled: false, storesCalls: false });
  });

  it("clears a ring without emitting a call hangup", async () => {
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: { ringId: string; acknowledged: boolean } | null };
      parsed.ring = { ringId: "ring_front", acknowledged: false };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "ring" }));
    await readUntil(inbox, (message) => message.includes('"pong"'));
    const prior = await stub.getPublicState("kit_desk_handset");
    socket.send(JSON.stringify({ v: 0, type: "hangup" }));
    const cleared = await readUntil(inbox, (message) => message.includes("ring_clear"));
    expect(cleared.join("")).toContain("ring_front");
    expect(cleared.some((message) => message.includes('"type":"hangup"'))).toBe(false);
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.ring).toBe("none");
    expect(view.ok && view.state.lastClosedGeneration).toBe(prior.ok ? prior.state.lastClosedGeneration : 0);
    socket.close(1000, "done");
  });

  it("ends the session at maxDuration and splits multipart provider audio", async () => {
    installFake("ready");
    const shortFlow =
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":1000,"nextStepId":null}]}';
    const normalFlow =
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}';
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(shortFlow, "flow_agent_first_desk").run();
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_duration");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    await delay(1100);
    await pumpDesk();
    const ended = await readUntil(inbox, (message) => message.includes("duration_exceeded"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    expect(ended.join("")).toContain('"reason":"policy"');
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeNull();
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(normalFlow, "flow_agent_first_desk").run();
    socket.close(1000, "done");
  });
});

/** True for the downlink descriptor with this seq. An uplink ack carries a "seq" too, so the type is checked. */
function isAudioOut(message: string, seq: number): boolean {
  return message.includes('"type":"audio_out"') && message.includes(`"seq":${seq},`);
}

async function pendingDownlink(): Promise<{ frames: number; bytes: number }> {
  const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
  return runInDurableObject(stub, (instance) => {
    const link = (instance as unknown as { link: { pendingDownlink: Uint8Array[]; pendingDownlinkBytes: number } }).link;
    return { frames: link.pendingDownlink.length, bytes: link.pendingDownlinkBytes };
  });
}

function providerAudio(bytes: number[]): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return JSON.stringify({
    serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } }] } },
  });
}

/**
 * `binary` makes the fake provider answer the way Google does: every server frame is a binary WebSocket frame
 * holding JSON, and `setupComplete` is followed by a `sessionResumptionUpdate` and an empty `{}` frame.
 */
function installFake(mode: "ready" | "silent" | "auth" | "manual" | "refuse", options: { binary?: boolean } = {}) {
  const wire = (text: string): string | ArrayBuffer => {
    if (!options.binary) return text;
    const bytes = new TextEncoder().encode(text);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };
  const clients: { send: (data: string) => void; received: string[]; closed: boolean; close: () => void }[] = [];
  const pending: string[] = [];
  seenProviderUrls.length = 0;
  scriptUplink = 0;
  const harness = {
    clients,
    staleClient: null as { send: (data: string) => void } | null,
    emit(data: string) {
      pending.push(data);
    },
  };
  const connect = (url: string) =>
    ws.link(url).addEventListener("connection", ({ client }) => {
      const address = client as { url?: { href?: string } };
      seenProviderUrls.push(address.url?.href ?? "no-url");
      const received: string[] = [];
      const handle = {
        send: (data: string) => client.send(data),
        received,
        // Set when the Worker's end of this provider socket has closed.
        closed: false,
        // Closed from this handler, on the fake's next inbound frame. Calling client.close() from the test
        // runs outside the Durable Object that owns the socket.
        closing: false,
        close: () => {
          handle.closing = true;
        },
      };
      client.addEventListener("close", () => {
        handle.closed = true;
      });
      clients.push(handle);
      client.addEventListener("message", (event) => {
        if (handle.closing) {
          client.close();
          return;
        }
        const text = String(event.data);
        received.push(text);
        if (mode !== "silent") {
          const parsed = JSON.parse(text) as { setup?: unknown; realtimeInput?: unknown };
          if (parsed.setup && mode === "refuse") {
            // As Google might refuse a setup field: the socket closes with 1007 before any setupComplete.
            client.close(1007, "invalid setup");
            return;
          }
          if (parsed.setup && mode === "auth") {
            client.send(JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED", message: EPHEMERAL } }));
          }
          if (parsed.setup && (mode === "ready" || mode === "manual")) {
            client.send(wire(JSON.stringify({ setupComplete: {} })));
            if (options.binary) {
              client.send(wire(JSON.stringify({ sessionResumptionUpdate: {} })));
              client.send(wire("{}"));
            }
            const pcm = new Uint8Array([9, 8, 7, 6]);
            let binary = "";
            for (const byte of pcm) binary += String.fromCharCode(byte);
            const frame = JSON.stringify({
              serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } }] } },
            });
            const count = mode === "manual" ? 6 : 1;
            for (let index = 0; index < count; index += 1) client.send(wire(frame));
          }
        }
        if (harness.staleClient && harness.staleClient !== handle && !received.includes("stale-sent")) {
          received.push("stale-sent");
          try {
            harness.staleClient.send(providerAudio([1, 2, 3, 4]));
          } catch {
            /* The previous provider socket is already closed. */
          }
        }
        while (pending.length > 0) {
          const next = pending.shift();
          if (next) client.send(next);
        }
      });
      client.send("{\"ignored\":true}");
    });
  network.use(connect(GEMINI_WSS), connect(GEMINI_KEYED_WSS));
  providerHarness = harness;
  return harness;
}

function deliverProvider(socket: WebSocket, data: string): void {
  emitProvider(data);
  const seq = scriptUplink;
  scriptUplink += 1;
  socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: 4 }));
  socket.send(new Uint8Array([1, 0, 2, 0]));
}

function emitProvider(data: string): void {
  if (!providerHarness) throw new Error("provider harness is not installed");
  providerHarness.emit(data);
}

/**
 * The Worker's provider log lines, as it prints them. Read from console.log itself, which is synchronous, and not
 * from the operational table, whose writes are fire-and-forget and may land after an assertion.
 */
function captureProviderLog(): { lines: Record<string, unknown>[]; of: (event: string) => Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    try {
      const parsed = JSON.parse(String(line)) as Record<string, unknown>;
      if (typeof parsed.event === "string" && parsed.event.startsWith("provider_")) lines.push(parsed);
    } catch {
      /* Not one of the Worker's JSON lines. */
    }
  });
  return { lines, of: (event) => lines.filter((line) => line.event === event) };
}

/** A model turn with the given parts, as the provider would send it. */
function providerTurn(parts: unknown[]): string {
  return JSON.stringify({ serverContent: { modelTurn: { parts } } });
}

function inline24k(bytes: number[]): { inlineData: { mimeType: string; data: string } } {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } };
}

/** Opens the kit socket, goes off-hook and waits until the agent is ready and the fake's first audio has arrived. */
async function readyCall(intentId: string, options: { binary?: boolean } = {}) {
  expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  const fake = installFake("ready", options);
  const socket = await openDevice(deviceToken);
  const inbox = collect(socket);
  admit(socket);
  socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_${intentId}` }));
  await readUntil(inbox, (message) => message.includes('"idle"'));
  await offhookAndPump(socket, intentId);
  await readUntil(inbox, (message) => message.includes('"agentReady":true'));
  await readUntil(inbox, (message) => message.includes("audio_out"));
  expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([9, 8, 7, 6]));
  // Free the window slot the first frame took.
  socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0 }));
  return { fake, socket, inbox };
}

/** Sends one uplink frame, which makes the fake provider deliver whatever was queued with `emit`. */
async function nudgeProvider(socket: WebSocket, inbox: ReturnType<typeof collect>, seq: number, pcm?: Uint8Array): Promise<void> {
  const bytes = pcm ?? new Uint8Array([1, 0, 2, 0]);
  socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: bytes.byteLength }));
  await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
  socket.send(bytes);
}

async function openDevice(token: string): Promise<WebSocket> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://operators.invalid/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  if (!response.webSocket) throw new Error(`socket status ${response.status} ${await response.clone().text()}`);
  response.webSocket.accept();
  return response.webSocket;
}

function admit(socket: WebSocket, generation = deviceGeneration): void {
  socket.send(
    JSON.stringify({ v: 0, type: "hello", credentialGeneration: generation, contractRevision: CONTRACT_REVISION }),
  );
}

/** Every server datagram must use only the keys its type lists and must never carry an emergency number. */
function checkServerMessage(data: string): void {
  const parsed = JSON.parse(data) as Record<string, unknown>;
  const type = String(parsed.type) as keyof typeof SERVER_MESSAGE_KEYS;
  const allowed = SERVER_MESSAGE_KEYS[type] as readonly string[] | undefined;
  if (!allowed) throw new Error(`unknown server message type ${type}`);
  for (const key of Object.keys(parsed)) {
    if (!allowed.includes(key)) throw new Error(`server message ${type} carried unlisted key ${key}`);
  }
  for (const value of Object.values(parsed)) {
    if (typeof value === "string" && EMERGENCY_NUMBER.test(value)) throw new Error(`server message ${type} carried an emergency number`);
  }
}

function collect(ws: WebSocket) {
  const queue: (string | ArrayBuffer | Blob)[] = [];
  const waiters: ((value: string | ArrayBuffer | Blob) => void)[] = [];
  ws.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer | Blob;
    if (typeof data === "string") checkServerMessage(data);
    const waiter = waiters.shift();
    if (waiter) waiter(data);
    else queue.push(data);
  });
  return {
    next: () => {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise<string | ArrayBuffer | Blob>((resolve) => waiters.push(resolve));
    },
    /** Puts messages back at the head, in order, so a barrier does not swallow what a test reads next. */
    requeue: (messages: (string | ArrayBuffer | Blob)[]) => {
      queue.unshift(...messages);
    },
  };
}

/** Default read budget. Raise it per call only where the path itself takes longer (named at each call site). */
const READ_BUDGET_MS = 5_000;
/** How long the offhook barrier waits for the Durable Object to record the attempt. */
const OFFHOOK_BARRIER_MS = 10_000;

async function readUntil(
  inbox: ReturnType<typeof collect>,
  predicate: (message: string) => boolean,
  options: { budgetMs?: number } = {},
): Promise<string[]> {
  const budgetMs = options.budgetMs ?? READ_BUDGET_MS;
  const seen: string[] = [];
  const started = Date.now();
  let pending: Promise<string | ArrayBuffer | Blob> | null = null;
  while (Date.now() - started < budgetMs) {
    const source: Promise<string | ArrayBuffer | Blob> = pending ?? inbox.next();
    const next = await Promise.race([
      source.then((value: string | ArrayBuffer | Blob) => ({ ready: true as const, value })),
      delay(150).then(() => ({ ready: false as const })),
    ]);
    if (!next.ready) {
      pending = source;
      continue;
    }
    pending = null;
    if (typeof next.value !== "string") {
      seen.push("binary");
      if (predicate("binary")) return seen;
      continue;
    }
    seen.push(next.value);
    if (predicate(next.value)) return seen;
  }
  const safe = seen.map((message) => message.replaceAll(EPHEMERAL, "[token]").replaceAll(API_KEY, "[key]").slice(0, 220));
  throw new Error(`timed out: ${safe.join(" || ")} urls ${seenProviderUrls.join(",")}`);
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > 5_000) throw new Error("condition timed out");
    await delay(20);
  }
}

function pumpDesk(): Promise<boolean> {
  return pumpKit("kit_desk_handset");
}

/**
 * Barrier for R6-4: resolves once the kit's Durable Object has processed this offhook (pending, bound, or closed).
 * Running the alarm before that point finds no pending bind and the test then waits on nothing.
 */
async function offhookRecorded(intentId: string, kitId: string): Promise<boolean> {
  const stub = env.KIT_PRESENCE.getByName(kitId);
  return runInDurableObject(stub, (instance, state) => {
    const link = (instance as unknown as { link: { pendingBind: { intentId: string } | null; boundIntentId: string | null } }).link;
    if (link.pendingBind?.intentId === intentId || link.boundIntentId === intentId) return true;
    const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
    const parsed = (rows[0] ? JSON.parse(String(rows[0].state_json)) : {}) as {
      pendingAttempt?: { intentId?: string } | null;
      closedIntentIds?: string[];
    };
    return parsed.pendingAttempt?.intentId === intentId || (parsed.closedIntentIds ?? []).includes(intentId);
  });
}

/**
 * Waits until the kit has recorded this offhook. With the device socket, a ping sent after the offhook is the
 * barrier: its pong means that turn has finished, and one read checks the result. The poll remains for a caller
 * that already sent the offhook and has no socket to ping.
 */
let offhookBarrierSerial = 0;

async function awaitOffhook(intentId: string, kitId = "kit_desk_handset", socket?: WebSocket): Promise<void> {
  if (socket) {
    // The nonce must not contain the intent id: tests wait on that id, and would stop on this pong.
    offhookBarrierSerial += 1;
    const nonce = `yybarrier${offhookBarrierSerial}`;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.removeEventListener("message", onMessage);
        reject(new Error(`offhook ${intentId} was not recorded by ${kitId}`));
      }, OFFHOOK_BARRIER_MS);
      const onMessage = (event: MessageEvent) => {
        if (typeof event.data !== "string" || !event.data.includes('"pong"') || !event.data.includes(nonce)) return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve();
      };
      socket.addEventListener("message", onMessage);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce }));
    });
    if (await offhookRecorded(intentId, kitId)) return;
    throw new Error(`offhook ${intentId} was not recorded by ${kitId}`);
  }
  const started = Date.now();
  while (true) {
    if (await offhookRecorded(intentId, kitId)) return;
    if (Date.now() - started > OFFHOOK_BARRIER_MS) throw new Error(`offhook ${intentId} was not recorded by ${kitId}`);
    await delay(10);
  }
}

/** Sends offhook, waits for the Durable Object to record it, then runs the bind alarm. */
async function offhookAndPump(
  socket: WebSocket,
  intentId: string,
  options: { socketEpoch?: number; kitId?: string } = {},
): Promise<boolean> {
  const kitId = options.kitId ?? "kit_desk_handset";
  socket.send(
    JSON.stringify(
      options.socketEpoch === undefined
        ? { v: 0, type: "offhook", intentId }
        : { v: 0, type: "offhook", intentId, socketEpoch: options.socketEpoch },
    ),
  );
  await awaitOffhook(intentId, kitId, socket);
  return pumpKit(kitId);
}

/** Ping/pong barrier: every message sent before it has been handled. Other replies are put back in the inbox. */
async function pingBarrier(socket: WebSocket, inbox: ReturnType<typeof collect>, nonce: string): Promise<void> {
  socket.send(JSON.stringify({ v: 0, type: "ping", nonce }));
  const seen = await readUntil(inbox, (message) => message.includes('"pong"') && message.includes(nonce));
  inbox.requeue(seen.slice(0, -1).map((message) => (message === "binary" ? new ArrayBuffer(0) : message)));
}

function pumpKit(kitId: string): Promise<boolean> {
  return runDurableObjectAlarm(env.KIT_PRESENCE.getByName(kitId));
}

async function pcmBytes(data: string | ArrayBuffer | Blob): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(await data.arrayBuffer());
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Set by the firmware update tests: the public key this Worker trusts builds from. */
let firmwareSigningKey = "";
/** Set by a firmware test to replace a binding for its next requests. */
let envPatch: Partial<typeof env> = {};

function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const configured =
    firmwareSigningKey || Object.keys(envPatch).length > 0
      ? ({ ...env, ...(firmwareSigningKey ? { FIRMWARE_SIGNING_KEY: firmwareSigningKey } : {}), ...envPatch } as typeof env)
      : env;
  return worker.fetch(new Request(`https://operators.invalid${path}`, init), configured, ctx).then(async (response) => {
    await waitOnExecutionContext(ctx);
    return response;
  });
}

function authed(path: string): Promise<Response> {
  return workerFetch(path, { headers: { cookie } });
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

function setupOperator(): Promise<Response> {
  return workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: {
      origin: ORIGIN,
      [CSRF_HEADER]: "1",
      "content-type": "application/json",
      "x-yy-bootstrap": BOOTSTRAP,
    },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
}

describe("multipart provider audio", () => {
  beforeEach(async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  });

  it("forwards every pcm part and splits chunks above 4800 bytes", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    const payload = JSON.stringify({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("abcd") } },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa("12345678") } },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: base64Length(9600) } },
          ],
        },
      },
    });
    emitProvider(JSON.stringify({ setupComplete: {} }));
    emitProvider(payload);
    await offhookAndPump(socket, "intent_parts");
    const frames = await readUntil(inbox, (message) => message.includes('"seq":3'));
    expect(frames.join("")).toContain('"byteLength":4');
    expect(frames.join("")).toContain('"byteLength":8');
    expect(frames.join("")).toContain('"byteLength":4800');
    socket.close(1000, "done");
  });

  it("marks presence offline after the ping deadline with no session", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "deadline" }));
    await readUntil(inbox, (message) => message.includes('"pong"'));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { presenceDeadline?: number };
      parsed.presenceDeadline = Date.now() - 1_000;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    expect(await pumpDesk()).toBe(true);
    const kit = (await (await authed("/v0/kits/kit_desk_handset")).json()) as { presence: { status: string } };
    expect(kit.presence.status).toBe("offline");
    socket.close(1000, "done");
  });
});

describe("residual production paths", () => {
  beforeEach(async () => {
    await resetKitObject("kit_desk_handset");
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  });

  it("closes a replaced pending intent before accepting the next one", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_first" }));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_second" }));
    await pingBarrier(socket, inbox, "replace-barrier");
    await pumpDesk();
    let sawRefusal = false;
    let sawFirstHello = false;
    const messages = await readUntil(inbox, (message) => {
      if (message.includes("intent_second") && (message.includes("stale_generation") || message.includes("busy"))) sawRefusal = true;
      if (message.includes("hello_ok") && message.includes("intent_first")) sawFirstHello = true;
      return sawRefusal && sawFirstHello;
    });
    expect(messages.join("")).toContain("hello_ok");
    expect(messages.join("")).toContain("intent_first");
    expect(messages.filter((message) => message.includes("hello_ok") && message.includes("intent_second"))).toEqual([]);
    const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session?.generation).toBeGreaterThan(0);
    socket.close(1000, "done");
  });

  it("emits provider_failure when connect fails and when the provider says goAway", async () => {
    network.use(http.all("https://generativelanguage.googleapis.com/*", () => new HttpResponse("no", { status: 500 })));
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_fail");
    const failed = await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    expect(failed.join("")).toContain('"reason":"provider_failure"');
    const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeNull();
    socket.close(1000, "done");
    network.resetHandlers();

    installFake("silent");
    emitProvider(JSON.stringify({ goAway: { timeLeft: "0s" } }));
    const again = await openDevice(deviceToken);
    const againInbox = collect(again);
    admit(again);
    await offhookAndPump(again, "intent_go");
    await readUntil(againInbox, (message) => message.includes("hello_ok"));
    const gone = await readUntil(againInbox, (message) => message.includes("provider_unavailable"));
    expect(gone.join("")).toContain('"reason":"provider_failure"');
    again.close(1000, "done");
  });

  it("keeps the attachment epoch after link memory is cleared", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_epoch" }));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    const closed = await readUntil(inbox, (message) => message.includes("attempt_closed"));
    const nextEpoch = /"nextSocketEpoch":(\d+)/.exec(closed.join("\n"))?.[1];
    expect(nextEpoch).toBeTruthy();
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { connectionId: string | null; socketEpoch: number; socketReadySent: boolean; pendingBind: null } }).link;
      link.connectionId = "";
      link.socketEpoch = 1;
      link.socketReadySent = false;
      link.pendingBind = null;
    });
    await offhookAndPump(socket, "intent_after", { socketEpoch: Number(nextEpoch) });
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_after"));
    expect(hello.join("")).not.toContain("stale_generation");
    const parsed = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { connectionId?: string };
    expect((parsed.connectionId ?? "").length).toBeGreaterThan(10);
    socket.close(1000, "done");
  });

  it("ends the call instead of emitting sequence 4294967295", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_seq");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const live = await stub.getPublicState("kit_desk_handset");
    if (!live.ok || !live.state.session) throw new Error("missing session");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { link: { downlinkSeq: number } }).link.downlinkSeq = 4294967294;
    });
    deliverProvider(socket, providerAudio([1, 2, 3, 4]));
    const first = await readUntil(inbox, (message) => message.includes("4294967294"));
    expect(first.join("")).toContain('"seq":4294967294');
    deliverProvider(socket, providerAudio([1, 2, 3, 4]));
    const ended = await readUntil(inbox, (message) => message.includes("seq_exhausted"));
    expect(ended.join("")).not.toContain("4294967295");
    expect(ended.join("")).toContain('"type":"hangup"');
    expect(ended.join("")).not.toContain('"seq":0');
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    socket.close(1000, "done");
  });

  it("refuses the seventh provider open in a minute", async () => {
    installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { providerOpenTimes?: number[] };
      parsed.providerOpenTimes = [Date.now(), Date.now(), Date.now(), Date.now(), Date.now(), Date.now()];
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_budget");
    const refused = await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    expect(refused.join("")).toContain("attempt_closed");
    expect(refused.join("")).not.toContain("hello_ok");
    socket.close(1000, "done");
  });

  it("ignores a provider frame that is not the live socket", async () => {
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_foreign");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const before = await stub.getPublicState("kit_desk_handset");
    if (!before.ok || !before.state.session) throw new Error("missing session");
    const first = providerHarness?.clients[0];
    await runInDurableObject(stub, async (instance) => {
      const link = (instance as unknown as { link: { provider: WebSocket | null } }).link;
      const source = link.provider;
      link.provider = null;
      source?.dispatchEvent(new MessageEvent("message", { data: providerAudio([9, 8, 7, 6]) }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      link.provider = source;
    });
    const counted = await stub.getPublicState("kit_desk_handset");
    expect(counted.ok && counted.state.ignoredLateProviderFrames).toBe(before.state.ignoredLateProviderFrames + 1);
    expect(counted.ok && counted.state.session?.sessionId).toBe(before.state.session.sessionId);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    if (providerHarness && first) providerHarness.staleClient = first;
    await offhookAndPump(socket, "intent_foreign_next", { socketEpoch: 2 });
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const next = await stub.getPublicState("kit_desk_handset");
    if (!next.ok || !next.state.session) throw new Error("missing next session");
    const extra = await Promise.race([inbox.next(), delay(40).then(() => "")]);
    await expectProviderClosed();
    expect(next.ok && next.state.session?.sessionId).not.toBe(before.state.session.sessionId);
    expect(next.ok && next.state.session?.agentReady).toBe(true);
    expect(typeof extra === "string" ? extra : "").not.toContain('"seq":1');
    expect(next.state.ignoredLateProviderFrames).toBe(before.state.ignoredLateProviderFrames + 1);
    socket.close(1000, "done");
  });

  it("keeps downlink sequence after a barge-in, and admits a kid phone switched on through the route", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_barge");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    deliverProvider(socket, providerAudio([1, 2, 3, 4]));
    deliverProvider(socket, JSON.stringify({ serverContent: { interrupted: true } }));
    deliverProvider(socket, providerAudio([5, 6, 7, 8]));
    const frames = await readUntil(inbox, (message) => message.includes('"seq":1'));
    expect(frames.join("")).toContain('"seq":0');
    expect(frames.join("")).toContain('"seq":1');
    socket.close(1000, "done");

    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_minor_handset', 'Minor', 'group_front_room', 0, 'kid')",
    ).run();
    await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES ('kit_minor_handset', 'flow_agent_first_desk')").run();
    // Switched on the way the owner does it, with the provider-terms tick, not by writing D1.
    expect((await post("/v0/kits/kit_minor_handset/ai-opt-in", { optedIn: true })).status).toBe(400);
    expect((await post("/v0/kits/kit_minor_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const minted = await post("/v0/kits/kit_minor_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const mintedBody = (await minted.json()) as { token: string; generation: number };
    const minor = await openDevice(mintedBody.token);
    const minorInbox = collect(minor);
    admit(minor, mintedBody.generation);
    await offhookAndPump(minor, "intent_minor", { kitId: "kit_minor_handset" });
    // A phone not marked adult is admitted like any other (no special cases for kids).
    const admitted = await readUntil(minorInbox, (message) => message.includes("hello_ok"));
    expect(admitted.join("")).not.toContain("audience_refused");
    minor.close(1000, "done");
  });

  it("rejects an oversized login body and reads both emergency switch values", async () => {
    const oversized = await workerFetch("/v0/session", {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "cf-connecting-ip": "203.0.113.50" },
      body: JSON.stringify({ username: "ada_operator", password: "x".repeat(5000) }),
    });
    expect(oversized.status).toBe(401);
    const binding = env as { EMERGENCY_MODE: string };
    const previous = binding.EMERGENCY_MODE;
    try {
      binding.EMERGENCY_MODE = "event_no911";
      const enabled = (await (await authed("/v0/readiness")).json()) as { emergency: { ready: boolean; eventNo911: boolean } };
      expect(enabled.emergency.eventNo911).toBe(true);
      expect(enabled.emergency.ready).toBe(false);
      binding.EMERGENCY_MODE = "";
      const disabled = (await (await authed("/v0/readiness")).json()) as { emergency: { ready: boolean; eventNo911: boolean } };
      expect(disabled.emergency.eventNo911).toBe(false);
      expect(disabled.emergency.ready).toBe(false);
    } finally {
      binding.EMERGENCY_MODE = previous;
    }
  });

  it("ignores a late provider setup after hangup, a new intent, revoke, and consent withdrawal", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const hung = await heldUpgrade("intent_hold_hangup");
    hung.socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(hung.inbox, (message) => message.includes('"type":"hangup"'));
    const endedId = hung.sessionId;
    await hung.lateSetup();
    const afterHangup = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(afterHangup.ok && afterHangup.state.session).toBeNull();
    await expectProviderNotOpen();
    await offhookAndPump(hung.socket, "intent_hold_next", { socketEpoch: 2 });
    await readUntil(hung.inbox, (message) => message.includes("hello_ok") && message.includes("intent_hold_next"));
    const next = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!next.ok || !next.state.session) throw new Error("missing next session");
    expect(next.state.session.sessionId).not.toBe(endedId);
    expect(next.state.session.agentReady).toBe(false);
    await hung.lateSetup();
    const still = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(still.ok && still.state.session?.sessionId).toBe(next.state.session.sessionId);
    expect(still.ok && still.state.session?.agentReady).toBe(false);
    hung.socket.close(1000, "done");
    await delay(40);

    const revoked = await heldUpgrade("intent_hold_revoke");
    const revoke = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
    expect(revoke.status).toBe(200);
    await revoked.lateSetup();
    const afterRevoke = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(afterRevoke.ok && afterRevoke.state.session).toBeNull();
    await expectProviderNotOpen();
    expect((await workerFetch("/v0/device/socket", { headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` } })).status).toBe(401);
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;

    const withdrawn = await heldUpgrade("intent_hold_consent");
    const consent = await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false });
    expect(consent.status).toBe(200);
    await withdrawn.lateSetup();
    const afterConsent = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(afterConsent.ok && afterConsent.state.session).toBeNull();
    await expectProviderNotOpen();
    expect(afterConsent.ok && afterConsent.state.session?.sessionId).not.toBe(withdrawn.sessionId);
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    withdrawn.socket.close(1000, "done");
  });

  it("closes the attempt when the setup alarm throws and does not bind that ticket", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    await env.CONFIG_DB.prepare("ALTER TABLE prompt RENAME TO prompt_held").run();
    try {
      installFake("silent");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      await offhookAndPump(socket, "intent_alarm_throw");
      const failed = await readUntil(inbox, (message) => message.includes("provider_unavailable"));
      expect(failed.join("")).toContain("attempt_closed");
      expect(failed.join("")).not.toContain("hello_ok");
      const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
      expect(view.ok && view.state.session).toBeNull();
      socket.close(1000, "done");
    } finally {
      await env.CONFIG_DB.prepare("ALTER TABLE prompt_held RENAME TO prompt").run();
    }
  });

  it("returns revocation_pending when the end notice throws and does not reopen the session", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_notify_revoke");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    const before = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!before.ok || !before.state.session) throw new Error("missing session");
    await armBrokenNotify();
    const revoked = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
    expect(revoked.status).toBe(503);
    expect(await revoked.json()).toMatchObject({ error: "notice_failed" });
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    await expectProviderClosed();
    expect((await workerFetch("/v0/device/socket", { headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` } })).status).toBe(401);
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;
    installFake("silent");
    const replacement = await openDevice(deviceToken);
    const replacementInbox = collect(replacement);
    admit(replacement);
    await offhookAndPump(replacement, "intent_after_revoke");
    await readUntil(replacementInbox, (message) => message.includes("hello_ok"));
    const live = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(live.ok && live.state.session?.sessionId).not.toBe(before.state.session.sessionId);
    expect(live.ok && live.state.session?.generation).not.toBe(before.state.session.generation);
    replacement.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(replacementInbox, (message) => message.includes('"type":"hangup"'));
    replacement.close(1000, "done");

    installFake("silent");
    const consentSocket = await openDevice(deviceToken);
    const consentInbox = collect(consentSocket);
    admit(consentSocket);
    await offhookAndPump(consentSocket, "intent_notify_consent");
    await readUntil(consentInbox, (message) => message.includes("hello_ok"));
    const consentBefore = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!consentBefore.ok || !consentBefore.state.session) throw new Error("missing consent session");
    await armBrokenNotify();
    const consent = await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false });
    expect(consent.status).toBe(503);
    expect(await consent.json()).toMatchObject({ error: "notice_failed" });
    const consentAfter = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(consentAfter.ok && consentAfter.state.session).toBeNull();
    await expectProviderClosed();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const again = await openDevice(deviceToken);
    const againInbox = collect(again);
    admit(again);
    await offhookAndPump(again, "intent_after_consent");
    const refused = await readUntil(againInbox, (message) => message.includes("hello_ok") || message.includes("opt_in_required"));
    expect(refused.join("")).toContain("hello_ok");
    const restored = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(restored.ok && restored.state.session?.sessionId).not.toBe(consentBefore.state.session.sessionId);
    again.close(1000, "done");

    installFake("silent");
    const rotateSocket = await openDevice(deviceToken);
    const rotateInbox = collect(rotateSocket);
    admit(rotateSocket);
    await offhookAndPump(rotateSocket, "intent_notify_rotate");
    await readUntil(rotateInbox, (message) => message.includes("hello_ok"));
    const rotateBefore = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!rotateBefore.ok || !rotateBefore.state.session) throw new Error("missing rotate session");
    await armBrokenNotify();
    const rotatedAgain = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(rotatedAgain.status).toBe(503);
    expect(await rotatedAgain.json()).toMatchObject({ error: "notice_failed" });
    const rotateAfter = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(rotateAfter.ok && rotateAfter.state.session).toBeNull();
    await expectProviderClosed();
    const recovered = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(recovered.status).toBe(201);
    const recoveredBody = (await recovered.json()) as { token: string; generation: number };
    deviceToken = recoveredBody.token;
    deviceGeneration = recoveredBody.generation;
    rotateSocket.close(1000, "done");
  });

  it("frees a paced downlink ack and refuses a fifth unacked frame", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_pace");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const generation = Number(/"generation":(\d+)/.exec(hello.join("\n"))?.[1]);
    for (let seq = 0; seq < 5; seq += 1) {
      deliverProvider(socket, providerAudio([seq + 1, 2, 3, 4]));
      await readUntil(inbox, (message) => message.includes(`"seq":${seq}`));
      socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq, generation }));
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `pace-${seq}` }));
      await readUntil(inbox, (message) => message.includes(`pace-${seq}`));
    }
    const pacedDepth = await downlinkDepth();
    expect(pacedDepth).toBe(0);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");

    installFake("silent");
    const overrun = await openDevice(deviceToken);
    const overrunInbox = collect(overrun);
    admit(overrun);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    for (let seq = 0; seq < 5; seq += 1) emitProvider(providerAudio([seq + 1, 2, 3, 4]));
    await offhookAndPump(overrun, "intent_overrun");
    const blocked = await readUntil(overrunInbox, (message) => message.includes("backpressure"));
    expect(blocked.join("")).toContain("backpressure");
    expect(blocked.join("")).not.toContain('"seq":4');
    expect(await downlinkDepth()).toBe(4);
    const live = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(live.ok && live.state.session).not.toBeNull();
    overrun.close(1000, "done");
  });

  it("keeps B after a polled relift when A's hangup echo and server reply arrive twice", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const terminal = installFake("auth");
    const first = await openDevice(deviceToken);
    const firstInbox = collect(first);
    admit(first);
    await offhookAndPump(first, "intent_relift_a");
    const failed = await readUntil(firstInbox, (message) => message.includes("provider_auth_failed"));
    const serverHangup = JSON.parse(failed.find((message) => message.includes('"type":"hangup"')) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    };
    const serverError = JSON.parse(failed.find((message) => message.includes("provider_auth_failed")) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    };
    expect(serverHangup.socketEpoch).toBe(serverError.socketEpoch);
    first.close(1000, "done");
    network.resetHandlers();

    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_relift_hook_a");
    const helloA = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const parsedA = JSON.parse(helloA.find((message) => message.includes("hello_ok")) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    };
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    const hook = await readUntil(inbox, (message) => message.includes('"ref":"hangup"'));
    const ack = JSON.parse(hook.find((message) => message.includes('"ref":"hangup"')) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
    };
    const hookHangup = JSON.parse(hook.find((message) => message.includes('"cause":"hook"')) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
      nextSocketEpoch: number;
    };
    expect(ack.generation).toBe(parsedA.generation);
    expect(ack.sessionId).toBe(parsedA.sessionId);
    expect(ack.socketEpoch).toBe(parsedA.socketEpoch);
    expect(hookHangup.nextSocketEpoch).toBe(parsedA.socketEpoch + 1);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    emitProvider(providerAudio([1, 2, 3, 4]));

    await offhookAndPump(socket, "intent_relift_b", { socketEpoch: hookHangup.nextSocketEpoch });
    const helloB = await readUntil(inbox, (message) => message.includes("intent_relift_b"));
    const parsedB = JSON.parse(helloB.find((message) => message.includes("hello_ok")) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    };
    expect(parsedB.sessionId).not.toBe(parsedA.sessionId);
    await readUntil(inbox, (message) => message.includes('"seq":0'));
    const before = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!before.ok || !before.state.session) throw new Error("missing B");
    const snapshot = attemptFrom(parsedB, before.state.lastClosedGeneration, true);
    for (const notice of [
      noticeFrom("hook_ack", { ...hookHangup, generation: ack.generation, sessionId: ack.sessionId, socketEpoch: ack.socketEpoch }),
      noticeFrom("server_hangup", serverHangup),
      noticeFrom("server_error", serverError),
      noticeFrom("server_hangup", hookHangup),
    ]) {
      const once = applyRemoteTermination(snapshot, notice);
      const twice = applyRemoteTermination(once.state, notice);
      expect(once.applied).toBe(false);
      expect(twice.applied).toBe(false);
      expect(twice.state).toEqual(snapshot);
    }
    const staleHangup = JSON.stringify({ v: 0, type: "hangup", generation: parsedA.generation, socketEpoch: parsedA.socketEpoch });
    socket.send(staleHangup);
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation"));
    expect(stale.join("")).toContain("stale_generation");
    socket.send(staleHangup);
    await readUntil(inbox, (message) => message.includes("stale_generation"));
    const during = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(during.ok && during.state.session?.sessionId).toBe(parsedB.sessionId);
    expect(during.ok && during.state.session?.generation).toBe(parsedB.generation);
    expect(during.ok && during.state.session?.agentReady).toBe(before.state.session.agentReady);
    expect(during.ok && during.state.lastClosedGeneration).toBe(before.state.lastClosedGeneration);
    expect(await downlinkDepth()).toBe(1);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation: parsedB.generation }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "relift-credit" }));
    await readUntil(inbox, (message) => message.includes("relift-credit"));
    expect(await downlinkDepth()).toBe(0);
    deliverProvider(socket, providerAudio([5, 6, 7, 8]));
    await readUntil(inbox, (message) => message.includes('"seq":1'));

    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { connectionId: string | null; socketEpoch: number; pendingBind: null; boundIntentId: string | null } }).link;
      link.connectionId = null;
      link.socketEpoch = 1;
      link.pendingBind = null;
      link.boundIntentId = null;
    });
    socket.send(staleHangup);
    await readUntil(inbox, (message) => message.includes("stale_generation"));
    const rebuilt = await stub.getPublicState("kit_desk_handset");
    expect(rebuilt.ok && rebuilt.state.session?.sessionId).toBe(parsedB.sessionId);
    expect(rebuilt.ok && rebuilt.state.session?.agentReady).toBe(before.state.session.agentReady);
    expect(rebuilt.ok && rebuilt.state.lastClosedGeneration).toBe(before.state.lastClosedGeneration);
    expect(await downlinkDepth()).toBe(1);
    socket.close(1000, "done");

    installFake("silent");
    const reconnected = await openDevice(deviceToken);
    const reconnectedInbox = collect(reconnected);
    admit(reconnected);
    await offhookAndPump(reconnected, "intent_relift_c");
    const helloC = await readUntil(reconnectedInbox, (message) => message.includes("intent_relift_c"));
    const parsedC = JSON.parse(helloC.find((message) => message.includes("hello_ok")) ?? "{}") as {
      generation: number;
      sessionId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    };
    const floor = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!floor.ok || !floor.state.session) throw new Error("missing C");
    const reconnectedSnapshot = attemptFrom(parsedC, floor.state.lastClosedGeneration, false);
    for (const notice of [noticeFrom("hook_ack", ack), noticeFrom("server_hangup", serverHangup), noticeFrom("server_error", serverError)]) {
      const echoed = applyRemoteTermination(reconnectedSnapshot, notice);
      const duplicate = applyRemoteTermination(echoed.state, notice);
      expect(duplicate.applied).toBe(false);
      expect(duplicate.state).toEqual(reconnectedSnapshot);
    }
    reconnected.send(staleHangup);
    reconnected.send(staleHangup);
    await readUntil(reconnectedInbox, (message) => message.includes("stale_generation"));
    const finalState = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(finalState.ok && finalState.state.session?.sessionId).toBe(parsedC.sessionId);
    expect(finalState.ok && finalState.state.lastClosedGeneration).toBe(floor.state.lastClosedGeneration);
    expect(finalState.ok && finalState.state.session?.agentReady).toBe(floor.state.session.agentReady);
    reconnected.close(1000, "done");
    expect(terminal.clients.length).toBeGreaterThan(0);
  });

  it("retires one rate-limited ping nonce, keeps media moving, and pongs again after the control window", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_ping_limit");
    const hello = await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const readyEpoch = JSON.parse(hello.find((message) => message.includes("socket_ready")) ?? "{}") as { socketEpoch: number };
    const generation = Number(/"generation":(\d+)/.exec(hello.join("\n"))?.[1]);
    const before = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    if (!before.ok || !before.state.session) throw new Error("missing session");
    let refused = "";
    for (let index = 0; index < 40 && !refused; index += 1) {
      const nonce = `lim${index}`;
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce }));
      const batch = await readUntil(inbox, (message) => message.includes(`"${nonce}"`));
      const joined = batch.join("\n");
      if (joined.includes("rate_limited")) {
        refused = nonce;
        expect(joined).toContain(`"nonce":"${nonce}"`);
        expect(joined).not.toContain('"type":"pong"');
        const error = JSON.parse(batch.find((message) => message.includes("rate_limited")) ?? "{}") as {
          nonce: string;
          connectionId: string;
          socketEpoch: number;
          serverEpoch: number;
        };
        const tracked = trackPing(
          trackPing(
            { ...emptyPingTable(), mediaSeq: 1, sessionId: before.state.session.sessionId },
            { nonce: error.nonce, connectionId: error.connectionId, socketEpoch: readyEpoch.socketEpoch, serverEpoch: error.serverEpoch, sentAt: 0 },
            0,
          ).table,
          { nonce: "other", connectionId: error.connectionId, socketEpoch: readyEpoch.socketEpoch, serverEpoch: error.serverEpoch, sentAt: 0 },
          0,
        ).table;
        const once = retirePing(tracked, { kind: "rate_limited", nonce: error.nonce, connectionId: error.connectionId, socketEpoch: error.socketEpoch, serverEpoch: error.serverEpoch });
        const twice = retirePing(once.table, { kind: "rate_limited", nonce: error.nonce, connectionId: error.connectionId, socketEpoch: error.socketEpoch, serverEpoch: error.serverEpoch });
        const otherConnection = retirePing(tracked, { kind: "error", nonce: error.nonce, connectionId: "conn_other", socketEpoch: error.socketEpoch, serverEpoch: error.serverEpoch });
        expect(error.socketEpoch).toBe(readyEpoch.socketEpoch);
        expect(once.retired).toBe(true);
        expect(once.table.pending.map((item) => item.nonce)).toEqual(["other"]);
        expect(once.table.mediaSeq).toBe(1);
        expect(once.table.sessionId).toBe(before.state.session.sessionId);
        expect(twice.retired).toBe(false);
        expect(otherConnection.retired).toBe(false);
        expect(otherConnection.table.pending).toHaveLength(2);
      }
    }
    expect(refused).not.toBe("");
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation }));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    const media = await readUntil(inbox, (message) => message.includes('"ref":"audio_in"') || message.includes("rate_limited"));
    expect(media.join("")).toContain('"ref":"audio_in"');
    expect(media.join("")).not.toContain("rate_limited");
    expect(await downlinkDepth()).toBe(0);
    await delay(10_500);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "lim-after" }));
    const recovered = await readUntil(inbox, (message) => message.includes("lim-after"));
    expect(recovered.join("")).toContain('"type":"pong"');
    const pong = JSON.parse(recovered.find((message) => message.includes('"type":"pong"')) ?? "{}") as {
      nonce: string;
      connectionId: string;
      socketEpoch: number;
      serverEpoch: number;
    };
    const ready = JSON.parse(hello.find((message) => message.includes("socket_ready")) ?? "{}") as {
      connectionId: string;
      socketEpoch: number;
      serverEpoch: number;
    };
    expect(pong.nonce).toBe("lim-after");
    expect(pong.connectionId).toBe(ready.connectionId);
    expect(pong.socketEpoch).toBe(ready.socketEpoch);
    expect(pong.serverEpoch).toBe(before.state.serverEpoch);
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session?.sessionId).toBe(before.state.session.sessionId);
    expect(after.ok && after.state.session?.generation).toBe(before.state.session.generation);
    socket.close(1000, "done");
  });

  it("refuses uplink descriptors before bind on the first and later epochs, and ignores stale bytes", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    emitProvider(JSON.stringify({ setupComplete: {} }));
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    const early = await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(early.join("")).not.toContain('"ref":"audio_in"');
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_uplink_a" }));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    await pingBarrier(socket, inbox, "uplink-barrier");
    await pumpDesk();
    const pending = await readUntil(inbox, (message) => message.includes("hello_ok"));
    expect(pending.join("")).not.toContain('"ref":"audio_in"');
    const ready = await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(ready.join("")).toContain("flow_assigned");
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    const admitted = await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
    expect(admitted.join("")).toContain('"seq":0');
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await offhookAndPump(socket, "intent_uplink_b", { socketEpoch: 2 });
    const again = await readUntil(inbox, (message) => message.includes("intent_uplink_b"));
    expect(again.join("")).toContain("hello_ok");
    expect(again.join("")).not.toContain('"ref":"audio_in"');
    const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session?.agentReady).toBe(false);
    socket.send(JSON.stringify({ v: 0, type: "hangup" }));
    const untouched = await readUntil(inbox, (message) => message.includes("stale_generation"));
    expect(untouched.join("")).toContain("stale_generation");
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session?.sessionId).toBe(view.ok ? view.state.session?.sessionId : "");
    socket.close(1000, "done");
  });

  it("frees only the acked downlink slot and does not free on a missing generation", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    emitProvider(JSON.stringify({ setupComplete: {} }));
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_depth");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const generation = Number(/"generation":(\d+)/.exec(hello.join("\n"))?.[1]);
    for (let index = 0; index < 4; index += 1) deliverProvider(socket, providerAudio([1, 2, 3, 4]));
    await readUntil(inbox, (message) => message.includes('"seq":3'));
    expect(await downlinkDepth()).toBe(4);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 3 }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "depth-bare" }));
    await readUntil(inbox, (message) => message.includes("depth-bare"));
    expect(await downlinkDepth()).toBe(4);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 3, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "depth-3" }));
    await readUntil(inbox, (message) => message.includes("depth-3"));
    expect(await downlinkDepth()).toBe(3);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 3, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 99, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "depth-dup" }));
    await readUntil(inbox, (message) => message.includes("depth-dup"));
    expect(await downlinkDepth()).toBe(3);
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "depth-0" }));
    await readUntil(inbox, (message) => message.includes("depth-0"));
    expect(await downlinkDepth()).toBe(2);
    socket.close(1000, "done");
  });

  it("orders a ping behind a delayed credential read and closes when that read throws", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await armDirectory(stub, { delayMs: 250 });
    try {
      const socket = await openDevice(deviceToken);
      const seen: string[] = [];
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") seen.push(event.data);
      });
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "after-hello" }));
      await delay(40);
      expect(seen.join("")).not.toContain("after-hello");
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { link: { socketEpoch: number } }).link.socketEpoch = 9;
      });
      await waitFor(() => seen.some((message) => message.includes("after-hello")));
      const pong = JSON.parse(seen.find((message) => message.includes("after-hello")) ?? "{}") as { socketEpoch?: number };
      expect(pong.socketEpoch).toBe(1);
      const readyAt = seen.findIndex((message) => message.includes("socket_ready"));
      const pongAt = seen.findIndex((message) => message.includes("after-hello"));
      expect(readyAt).toBeGreaterThanOrEqual(0);
      expect(pongAt).toBeGreaterThan(readyAt);
      socket.close(1000, "done");
    } finally {
      await restoreDirectory(stub);
    }

    await armDirectory(stub, { fail: true });
    try {
      const socket = await openDevice(deviceToken);
      let closed = false;
      let reason = "";
      socket.addEventListener("close", (event) => {
        closed = true;
        reason = event.reason;
      });
      admit(socket);
      await waitFor(() => closed);
      expect(reason).toBe("directory_unavailable");
      expect(reason).not.toBe("revoked");
      const view = await stub.getPublicState("kit_desk_handset");
      expect(view.ok && view.state.session).toBeNull();
    } finally {
      await restoreDirectory(stub);
    }
  });

  it("does not bind a revoked or withdrawn pending attempt, and aborts a fetch that is still awaiting", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const holdStub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // Credential reads: #0 hello, #1 offhook, #2 the bind's own recheck. Only #2 is held, so the attempt is still
    // pending (not bound) when the revoke lands, whether the alarm is pumped here or fires on its own.
    await armDirectory(holdStub, { delayMs: 800, delayReads: [2] });
    const revoked = await openDevice(deviceToken);
    const revokedInbox = collect(revoked);
    admit(revoked);
    revoked.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_pending_revoke" }));
    await awaitOffhook("intent_pending_revoke");
    const holding = pumpDesk();
    await delay(100);
    const revoke = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
    expect(revoke.status).toBe(200);
    await holding;
    await restoreDirectory(holdStub);
    let pendingRead = revokedInbox.next();
    const revokedSeen: string[] = [];
    const revokeStarted = Date.now();
    while (Date.now() - revokeStarted < 1_500) {
      const next = await Promise.race([
        pendingRead.then((value) => ({ ready: true as const, value })),
        delay(200).then(() => ({ ready: false as const })),
      ]);
      if (!next.ready) continue;
      pendingRead = revokedInbox.next();
      if (typeof next.value === "string") revokedSeen.push(next.value);
    }
    expect(revokedSeen.join("")).not.toContain("hello_ok");
    const revokedState = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(revokedState.ok && revokedState.state.session).toBeNull();
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;

    installFake("silent");
    // Hold the bind's credential recheck (#2) so consent is withdrawn while the attempt is still pending.
    await armDirectory(holdStub, { delayMs: 800, delayReads: [2] });
    const withdrawn = await openDevice(deviceToken);
    const withdrawnSeen: string[] = [];
    withdrawn.addEventListener("message", (event) => {
      if (typeof event.data === "string") withdrawnSeen.push(event.data);
    });
    admit(withdrawn);
    withdrawn.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_pending_consent" }));
    await awaitOffhook("intent_pending_consent");
    const consentHold = pumpDesk();
    await delay(100);
    const consent = await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false });
    expect(consent.status).toBe(200);
    await consentHold;
    await restoreDirectory(holdStub);
    await waitFor(() => withdrawnSeen.some((message) => message.includes("attempt_closed")));
    expect(withdrawnSeen.join("")).toContain("attempt_closed");
    expect(withdrawnSeen.join("")).not.toContain("hello_ok");
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    withdrawn.close(1000, "done");

    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    let releaseFetch = () => {};
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let lateClosed = false;
    network.use(
      http.get(GEMINI_HTTPS, async () => {
        await fetchGate;
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        if (!client || !server) return new HttpResponse(null, { status: 500 });
        server.accept();
        server.addEventListener("close", () => {
          lateClosed = true;
        });
        return new Response(null, { status: 101, webSocket: client });
      }),
    );
    const socket = await openDevice(deviceToken);
    const seen: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") seen.push(event.data);
    });
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_fetch_hold" }));
    await awaitOffhook("intent_fetch_hold");
    const pumping = pumpDesk();
    await delay(40);
    const mid = await stub.getPublicState("kit_desk_handset");
    expect(mid.ok && Boolean(mid.state.session)).toBe(true);
    expect(mid.ok && mid.state.session?.agentReady).toBe(false);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    releaseFetch();
    await pumping;
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    expect(seen.join("")).not.toContain('"agentReady":true');
    await waitFor(() => lateClosed);
    const installed = await runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { provider: WebSocket | null } }).link;
      return link.provider === null;
    });
    expect(installed).toBe(true);
    socket.close(1000, "done");
  });

  it("rebuilds a wiped link from storage and the attachment", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    emitProvider(JSON.stringify({ setupComplete: {} }));
    const socket = await openDevice(deviceToken);
    const seen: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") seen.push(event.data);
    });
    admit(socket);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // hello was already read before this hook. Credential reads seen here: #0 offhook, #1 bind recheck (held).
    // The wipe lands while the attempt is still pending.
    // Read #1 is held on a barrier, not a timer: the test knows the read has begun before it wipes the link, and
    // lets it go only after the wipe has landed.
    let reached = false;
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await armDirectory(stub, { hold: { reads: [1], reached: () => (reached = true), released } });
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_wiped" }));
    await awaitOffhook("intent_wiped");
    const held = pumpDesk();
    await waitFor(() => reached);
    await runInDurableObject(stub, async (instance) => {
      const { emptyLinkMemory } = await import("../backend/src/do/device-link");
      const link = (instance as unknown as { link: Record<string, unknown> }).link;
      const blank = emptyLinkMemory() as unknown as Record<string, unknown>;
      const turn = link.turn;
      for (const key of Object.keys(blank)) link[key] = blank[key];
      link.turn = turn;
    });
    release();
    await held;
    await restoreDirectory(stub);
    await offhookAndPump(socket, "intent_after_wipe", { socketEpoch: 1 });
    await waitFor(() => seen.some((message) => message.includes("intent_after_wipe")));
    expect(seen.join("")).toContain("attempt_closed");
    expect(seen.join("")).toContain("intent_wiped");
    expect(seen.join("")).toContain("hello_ok");
    socket.close(1000, "done");
  });

  it("stops sending rate_limited after the error budget and rejects an unknown model", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const seen: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") seen.push(event.data);
    });
    admit(socket);
    await waitFor(() => seen.some((message) => message.includes("socket_ready")));
    for (let index = 0; index < 50; index += 1) {
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `budget${index}` }));
    }
    await delay(300);
    const limited = seen.filter((message) => message.includes("rate_limited"));
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.length).toBeLessThanOrEqual(12);
    socket.close(1000, "done");

    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: { GEMINI_LIVE_MODEL: string } }).env.GEMINI_LIVE_MODEL = "not-a-real-model";
    });
    try {
      installFake("silent");
      const modelSocket = await openDevice(deviceToken);
      const modelSeen: string[] = [];
      modelSocket.addEventListener("message", (event) => {
        if (typeof event.data === "string") modelSeen.push(event.data);
      });
      admit(modelSocket);
      await offhookAndPump(modelSocket, "intent_model");
      await waitFor(() => modelSeen.some((message) => message.includes("unsupported")));
      expect(modelSeen.join("")).not.toContain("hello_ok");
      expect(modelSeen.join("")).not.toContain('"agentReady":true');
      const view = await stub.getPublicState("kit_desk_handset");
      expect(view.ok && view.state.session).toBeNull();
      modelSocket.close(1000, "done");
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { GEMINI_LIVE_MODEL: string } }).env.GEMINI_LIVE_MODEL = "gemini-3.8-live";
      });
    }
  });

  it("cancels an oversized streamed login, locks bootstrap guesses, and returns 503 when revocation throws", async () => {
    const chunks = new TextEncoder().encode(
      `{"username":"ada_operator","password":"${PASSWORD}","pad":"${"x".repeat(5000)}"}`,
    );
    const streamed = new Response(chunks).body;
    const oversized = await workerFetch("/v0/session", {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" },
      body: streamed,
      duplex: "half",
    } as RequestInit);
    expect(oversized.status).toBe(401);

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => {
      lines.push(String(message));
      originalLog(message);
    };
    try {
      const ok = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.81");
      expect(ok.status).toBe(200);
    } finally {
      console.log = originalLog;
    }
    expect(lines.some((line) => line.includes("login_succeeded"))).toBe(true);

    await env.CONFIG_DB.prepare("DELETE FROM operator").run();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await workerFetch("/v0/setup/operator", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          [CSRF_HEADER]: "1",
          "content-type": "application/json",
          "x-yy-bootstrap": "wrong-token",
          "cf-connecting-ip": "203.0.113.90",
        },
        body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
      });
      expect(response.status).toBe(401);
    }
    const locked = await workerFetch("/v0/setup/operator", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
        "x-yy-bootstrap": "wrong-token",
        "cf-connecting-ip": "203.0.113.90",
      },
      body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
    });
    expect(locked.status).toBe(429);
    const created = await setupOperator();
    expect(created.status).toBe(201);
    expect((await authed("/v0/readiness")).status).toBe(401);
    const relogin = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
    expect(relogin.status).toBe(200);
    cookie = (relogin.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TABLE machine");
    });
    try {
      const revoked = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
      expect(revoked.status).toBe(503);
      expect(await revoked.json()).toMatchObject({ error: "revocation_pending" });
      const failedMint = await post("/v0/kits/kit_desk_handset/device-credential", {});
      expect(failedMint.status).toBe(503);
      const failedBody = (await failedMint.json()) as { error: string; token?: string };
      expect(failedBody.error).toBe("revocation_pending");
      expect(typeof failedBody.token).toBe("string");
      expect((failedBody.token ?? "").length).toBeGreaterThan(32);
    } finally {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK (id = 1), bound_kit_id TEXT, state_json TEXT NOT NULL)",
        );
        state.storage.sql.exec(
          "INSERT OR REPLACE INTO machine (id, bound_kit_id, state_json) VALUES (1, NULL, ?)",
          JSON.stringify({
            status: "unknown",
            presence: "never_observed",
            generation: 0,
            lastClosedGeneration: 0,
            session: null,
            ring: null,
            ignoredLateProviderFrames: 0,
            serverEpoch: 1,
            minCredentialGeneration: 0,
            providerOpenTimes: [],
            droppedProviderAudio: 0,
          }),
        );
      });
    }
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;
  });

  it("does not let a delayed refusal of A swallow an admitted B", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false })).status).toBe(200);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    // Credential reads: #0 hello, #1 A's offhook, #2 A's bind recheck (held 800 ms), #3 B's offhook, #4 B's bind.
    await armDirectory(stub, { delayMs: 800, delayReads: [2] });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_delay_a" }));
    await awaitOffhook("intent_delay_a");
    const pumping = pumpDesk();
    await delay(100);
    // B replaces A while A's refusal is still suspended in its credential read.
    await offhookAndPump(socket, "intent_delay_b", { socketEpoch: 1 });
    await pumping;
    let sawA = false;
    let sawB = false;
    const closed = await readUntil(inbox, (message) => {
      if (message.includes("attempt_closed") && message.includes("intent_delay_a")) sawA = true;
      if (message.includes("attempt_closed") && message.includes("intent_delay_b")) sawB = true;
      return sawA && sawB;
    });
    expect(closed.some((message) => message.includes("hello_ok"))).toBe(false);
    const forA = JSON.parse(closed.find((message) => message.includes("intent_delay_a")) ?? "{}") as { connectionId: string };
    const forB = JSON.parse(closed.find((message) => message.includes("intent_delay_b")) ?? "{}") as { connectionId: string };
    expect(forA.connectionId).toBe(forB.connectionId);
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeNull();
    socket.close(1000, "done");
    await restoreDirectory(stub);
  });

  it("does not let a ping rewrite a session ended during the credential read", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_ping_revoke");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const sessionId = (JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { sessionId?: string }).sessionId;
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { link: { lastCredentialCheckAt: number } }).link.lastCredentialCheckAt = 0;
    });
    await armDirectory(stub, { delayMs: 300 });
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "during-revoke" }));
    await delay(20);
    const revoked = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
    expect(revoked.status).toBe(200);
    await delay(400);
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    expect(JSON.stringify(after)).not.toContain(sessionId ?? "missing-session");
    await restoreDirectory(stub);
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;
  });

  it("still ends the call when hangup arrives after the control budget is full", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_quota_end");
    await readUntil(inbox, (message) => message.includes("flow_assigned"));
    for (let index = 0; index < 40; index += 1) {
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `quota${index}` }));
    }
    await delay(200);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"ref":"hangup"'));
    const view = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeNull();
    socket.close(1000, "done");
  });

  it("forwards a 100 ms cadence that is above one second of audio and under the headroom", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_cadence");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    await waitFor(() => fake.clients.length > 0);
    for (let seq = 0; seq < 11; seq += 1) {
      socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: 3200 }));
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `cadence${seq}` }));
      await readUntil(inbox, (message) => message.includes(`"cadence${seq}"`));
      socket.send(new Uint8Array(3200));
    }
    await waitFor(() => (fake.clients[0]?.received.filter((frame) => frame.includes("audio/pcm;rate=16000")).length ?? 0) === 11);
    expect(fake.clients[0]?.received.filter((frame) => frame.includes("audio/pcm;rate=16000")).length).toBe(11);
    socket.close(1000, "done");
  });

  it("refuses offhook before hello and refuses an unknown model before a provider socket", async () => {
    const early = await openDevice(deviceToken);
    const earlyInbox = collect(early);
    early.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_before_hello" }));
    await readUntil(earlyInbox, (message) => message.includes("unsupported"));
    let earlyClosed = false;
    early.addEventListener("close", () => {
      earlyClosed = true;
    });
    await waitFor(() => earlyClosed || early.readyState === WebSocket.CLOSED);
    expect(early.readyState === WebSocket.CLOSED || earlyClosed).toBe(true);

    const fake = installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: { GEMINI_LIVE_MODEL: string } }).env.GEMINI_LIVE_MODEL = "not-a-real-model";
    });
    try {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const socket = await openDevice(deviceToken);
      const modelInbox = collect(socket);
      admit(socket);
      await offhookAndPump(socket, "intent_model_gate");
      const refusedModel = await readUntil(modelInbox, (message) => message.includes("unsupported"));
      expect(refusedModel.join("")).not.toContain("hello_ok");
      expect(fake.clients.length).toBe(0);
      socket.close(1000, "done");
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { env: { GEMINI_LIVE_MODEL: string } }).env.GEMINI_LIVE_MODEL = "gemini-3.8-live";
      });
    }
  });

  it("replaces a live socket and still drops the current one when presence expires", async () => {
    const first = await openDevice(deviceToken);
    const seen: string[] = [];
    first.addEventListener("message", (event) => {
      if (typeof event.data === "string") seen.push(event.data);
    });
    admit(first);
    first.send(JSON.stringify({ v: 0, type: "ping", nonce: "half-open" }));
    await waitFor(() => seen.some((message) => message.includes("half-open")));
    let replacedCode = 0;
    first.addEventListener("close", (event) => {
      replacedCode = event.code;
    });
    const next = await openDevice(deviceToken);
    await waitFor(() => replacedCode === 4001);
    expect(replacedCode).toBe(4001);
    expect(next.readyState).toBe(WebSocket.OPEN);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { presenceDeadline?: number; presence?: string; session?: unknown };
      parsed.presence = "fresh";
      parsed.presenceDeadline = Date.now() - 1_000;
      parsed.session = null;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    let closed = false;
    next.addEventListener("close", () => {
      closed = true;
    });
    await pumpDesk();
    await waitFor(() => closed);
    const again = await openDevice(deviceToken);
    expect(again.readyState).toBe(WebSocket.OPEN);
    again.close(1000, "done");
  });

  it("keeps the bound-session recheck scheduled after the provider handshake", async () => {
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_watch");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const scheduled = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => state.storage.getAlarm());
    expect(scheduled).not.toBeNull();
    expect(scheduled!).toBeGreaterThan(Date.now());
    expect(scheduled!).toBeLessThanOrEqual(Date.now() + 6_000);
    socket.close(1000, "done");
  });

  it("does not let an older ticket close a newer attempt with the same intent", () => {
    const current = {
      ticket: 2,
      intentId: "intent_a",
      socketEpoch: 1,
      serverEpoch: 1,
      credentialGeneration: 1,
      connectionId: "conn",
      ws: {} as WebSocket,
    };
    const host = { memory: { pendingBind: current, socketEpoch: 1, notifyFailed: false } } as Parameters<typeof closeOwned>[0];
    closeOwned(host, {} as Parameters<typeof closeOwned>[1], current.ws, { ...current, ticket: 1 }, "refused", "opt_in_required");
    expect(host.memory.pendingBind).toBe(current);
    expect(host.memory.socketEpoch).toBe(1);
    const idle = { memory: { pendingBind: null, socketEpoch: 1, notifyFailed: false, kitId: null } } as Parameters<typeof closeOwned>[0];
    closeOwned(idle, {} as Parameters<typeof closeOwned>[1], current.ws, current, "refused", "opt_in_required");
    expect(idle.memory.pendingBind).toBeNull();
    expect(idle.memory.socketEpoch).toBe(1);
  });

  it("reaches each refusal branch for A and then admits B on the next epoch", async () => {
    // B's attempt binds and opens the provider. Without a fake that open went to the real network and the test
    // passed or failed on how the refused connection happened to be timed.
    installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const normalFlow =
      '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}';
    const cases: { name: string; prepare: () => Promise<void>; during: () => Promise<void>; hello: boolean }[] = [
      {
        name: "opt_in",
        prepare: async () => {
          expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false })).status).toBe(200);
        },
        during: async () => {
          expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
        },
        hello: true,
      },
      {
        name: "missing",
        prepare: async () => {
          await env.CONFIG_DB.prepare("DELETE FROM flow_assignment WHERE kit_id = 'kit_desk_handset'").run();
        },
        during: async () => {
          await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES ('kit_desk_handset', 'flow_agent_first_desk')").run();
        },
        hello: true,
      },
      {
        name: "prompt",
        prepare: async () => {
          await env.CONFIG_DB.prepare("UPDATE prompt SET body = '' WHERE prompt_id = 'prompt_adult_desk'").run();
        },
        during: async () => {
          await env.CONFIG_DB.prepare("UPDATE prompt SET body = 'Synthetic adult desk assistant for an offline contract test. Stay on ordinary front-desk questions.' WHERE prompt_id = 'prompt_adult_desk'").run();
        },
        hello: true,
      },
      ];
    try {
      for (const item of cases) {
        await item.prepare();
        const socket = await openDevice(deviceToken);
        const inbox = collect(socket);
        admit(socket);
        await offhookAndPump(socket, `intent_${item.name}_a`);
        const expectedBranch = item.name === "opt_in" ? "opt_in_required" : item.name === "missing" ? "not_found" : "unsupported";
        const refused = await readUntil(inbox, (message) => message.includes(expectedBranch) && message.includes(`intent_${item.name}_a`));
        expect(refused.join("")).toContain(expectedBranch);
        const refusal = JSON.parse(
          refused.find((message) => message.includes(expectedBranch) && message.includes(`intent_${item.name}_a`)) ?? "{}",
        ) as { intentId?: string; socketEpoch?: number; terminal?: boolean };
        expect(refusal.intentId).toBe(`intent_${item.name}_a`);
        expect(refusal.socketEpoch).toBe(1);
        expect(refusal.terminal).toBe(true);
        await item.during();
        await offhookAndPump(socket, `intent_${item.name}_b`, { socketEpoch: 2 });
        if (item.hello) {
          const messages = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes(`intent_${item.name}_b`));
          const hello = JSON.parse(messages.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number; intentId: string };
          expect(hello.intentId).toBe(`intent_${item.name}_b`);
          expect(hello.socketEpoch).toBe(2);
          expect(messages.join("")).not.toContain(`intent_${item.name}_a`);
          const view = await stub.getPublicState("kit_desk_handset");
          expect(view.ok && view.state.session).not.toBeNull();
          expect(messages.some((message) => message.includes("hello_ok") && message.includes(`intent_${item.name}_a`))).toBe(false);
          socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 2 }));
          await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
        } else {
          let sawA = false;
          let sawB = false;
          const messages = await readUntil(inbox, (message) => {
            if (message.includes("attempt_closed") && message.includes(`intent_${item.name}_a`)) sawA = true;
            if (message.includes("attempt_closed") && message.includes(`intent_${item.name}_b`)) sawB = true;
            return sawA && sawB;
          });
          const mixed = messages.find((message) => message.includes(`intent_${item.name}_a`) && message.includes(`intent_${item.name}_b`));
          expect(mixed).toBeUndefined();
          const view = await stub.getPublicState("kit_desk_handset");
          expect(view.ok && view.state.session).toBeNull();
        }
        socket.close(1000, "done");
        await restoreDirectory(stub);
      }
      } finally {
      await env.CONFIG_DB.prepare("UPDATE kit SET audience = 'adult', ai_opt_in = 1 WHERE kit_id = 'kit_desk_handset'").run();
      await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = 'flow_agent_first_desk'").bind(normalFlow).run();
      await env.CONFIG_DB.prepare(
        "INSERT INTO flow_assignment (kit_id, flow_id) VALUES ('kit_desk_handset', 'flow_agent_first_desk') ON CONFLICT(kit_id) DO UPDATE SET flow_id = excluded.flow_id",
      ).run();
      await env.CONFIG_DB.prepare("UPDATE prompt SET body = 'Synthetic adult desk assistant for an offline contract test. Stay on ordinary front-desk questions.' WHERE prompt_id = 'prompt_adult_desk'").run();
      await restoreDirectory(stub);
      const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
      if (minted.status === 201) {
        const rotated = (await minted.json()) as { token: string; generation: number };
        deviceToken = rotated.token;
        deviceGeneration = rotated.generation;
      }
    }
  });

  it("accepts a fresh unscoped offhook, rejects a later unscoped offhook, and keeps a closed intent closed", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_epoch_a");
    const first = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_epoch_a"));
    const helloA = JSON.parse(first.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number };
    expect(helloA.socketEpoch).toBe(1);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_epoch_b" }));
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation") && message.includes("intent_epoch_b"));
    expect(stale.join("")).toContain("stale_generation");
    await offhookAndPump(socket, "intent_epoch_b", { socketEpoch: 2 });
    const second = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_epoch_b"));
    const helloB = JSON.parse(second.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number };
    expect(helloB.socketEpoch).toBe(2);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 2 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_epoch_a", socketEpoch: 3 }));
    const closed = await readUntil(inbox, (message) => message.includes("stale_generation") && message.includes("intent_epoch_a"));
    expect(closed.join("")).toContain("stale_generation");
    socket.send(JSON.stringify({ v: 0, type: "cancel" }));
    const ack = await readUntil(inbox, (message) => message.includes('"type":"ack"'));
    expect(ack.join("")).toContain('"ref":"cancel"');
    expect(ack.join("")).not.toContain('"ref":"hangup"');
    socket.close(1000, "done");
  });

  it("keeps B on the epoch advertised before replacement", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_keep_a" }));
    await offhookAndPump(socket, "intent_keep_b", { socketEpoch: 1 });
    const messages = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_keep_b"));
    const hello = JSON.parse(messages.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number; intentId: string };
    const closedA = JSON.parse(messages.find((message) => message.includes("attempt_closed") && message.includes("intent_keep_a")) ?? "{}") as {
      socketEpoch: number;
      nextSocketEpoch: number;
    };
    expect(hello.socketEpoch).toBe(1);
    expect(closedA.socketEpoch).toBe(1);
    expect(closedA.nextSocketEpoch).toBe(1);
    socket.close(1000, "done");
  });

  it("reports a phone of unknown audience as opted in when its switch is on, and refuses a mismatched hello", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES ('kit_unknown_handset', 'Unknown', 'group_front_room', 1)").run();
    const kit = (await (await authed("/v0/kits/kit_unknown_handset")).json()) as { publicAi: { optedIn: boolean } };
    expect(kit.publicAi.optedIn).toBe(true);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    socket.send(JSON.stringify({ v: 0, type: "hello", credentialGeneration: deviceGeneration, contractRevision: CONTRACT_REVISION + 1 }));
    const helloError = await readUntil(inbox, (message) => message.includes("unsupported"));
    const parsed = JSON.parse(helloError.find((message) => message.includes("unsupported")) ?? "{}") as { scope: string; terminal: boolean };
    expect(parsed.scope).toBe("connection");
    expect(parsed.terminal).toBe(true);
    // A hello that fails to parse still gets socket_ready first, then the terminal error.
    const readyAt = helloError.findIndex((message) => message.includes("socket_ready"));
    const errorAt = helloError.findIndex((message) => message.includes('"type":"error"'));
    expect(readyAt).toBeGreaterThanOrEqual(0);
    expect(errorAt).toBeGreaterThan(readyAt);
    await waitFor(() => socket.readyState === WebSocket.CLOSED);
    await env.CONFIG_DB.prepare("UPDATE kit SET audience = 'kid', ai_opt_in = 1 WHERE kit_id = 'kit_desk_handset'").run();
    const minor = (await (await authed("/v0/readiness?kitId=kit_desk_handset")).json()) as { publicAi: { optedIn: boolean } };
    expect(minor.publicAi.optedIn).toBe(true);
    await env.CONFIG_DB.prepare("UPDATE kit SET audience = 'adult', ai_opt_in = 1 WHERE kit_id = 'kit_desk_handset'").run();
  });

  it("notifies revoke with the pre-bump server epoch and ends a directory-only revoke", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_revoke_epoch");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const bound = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { serverEpoch: number };
    const revoked = await post("/v0/kits/kit_desk_handset/device-credential/revoke", {});
    expect(revoked.status).toBe(200);
    const notice = await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    const hangup = JSON.parse(notice.find((message) => message.includes('"type":"hangup"')) ?? "{}") as { serverEpoch: number };
    expect(hangup.serverEpoch).toBe(bound.serverEpoch);
    const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(minted.status).toBe(201);
    const rotated = (await minted.json()) as { token: string; generation: number };
    deviceToken = rotated.token;
    deviceGeneration = rotated.generation;
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const again = await openDevice(deviceToken);
    const againInbox = collect(again);
    admit(again);
    await offhookAndPump(again, "intent_directory_revoke");
    await readUntil(againInbox, (message) => message.includes("hello_ok"));
    const checked = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
      return (instance as unknown as { link: { lastCredentialCheckAt: number } }).link.lastCredentialCheckAt;
    });
    expect(checked).toBeGreaterThan(Date.now() - 5_000);
    await env.CONFIG_DB.prepare("UPDATE kit_credential SET revoked_at = ? WHERE kit_id = 'kit_desk_handset'").bind(new Date().toISOString()).run();
    again.send(JSON.stringify({ v: 0, type: "ping", nonce: "cadence-holds" }));
    await readUntil(againInbox, (message) => message.includes("cadence-holds"));
    const during = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(during.ok && during.state.session).not.toBeNull();
    expect(await pumpDesk()).toBe(true);
    await readUntil(againInbox, (message) => message.includes("unauthorized") || message.includes('"type":"hangup"'));
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    const rotatedAgain = await post("/v0/kits/kit_desk_handset/device-credential", {});
    expect(rotatedAgain.status).toBe(201);
    const next = (await rotatedAgain.json()) as { token: string; generation: number };
    deviceToken = next.token;
    deviceGeneration = next.generation;
  });

  it("stops device bearer lookups before the directory after the per-address cap", async () => {
    let limited = 0;
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const response = await workerFetch("/v0/device/socket", {
        headers: { Upgrade: "websocket", Authorization: "Bearer not-a-real-device-token-padding", "cf-connecting-ip": "198.51.100.77" },
      });
      if (response.status === 429) {
        limited = attempt + 1;
        break;
      }
      expect(response.status).toBe(401);
    }
    expect(limited).toBe(151);
  });

  it("does not bump a stale ring answer and connects the matching off-hook", async () => {
    installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: { ringId: string; acknowledged: boolean } | null };
      parsed.ring = { ringId: "ring_epoch", acknowledged: false };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_ring_stale", socketEpoch: 9 }));
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation"));
    expect(stale.join("")).toContain("stale_generation");
    const epoch = await runInDurableObject(stub, (instance) => (instance as unknown as { link: { socketEpoch: number } }).link.socketEpoch);
    expect(epoch).toBe(1);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_ring_live", { socketEpoch: 1 });
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_ring_live"));
    const body = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number };
    expect(body.socketEpoch).toBe(1);
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.ring).toBe("none");
    expect(view.ok && view.state.session).not.toBeNull();
    socket.close(1000, "done");
  });

  it("clears a persisted session that has no socket and no alarm", async () => {
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as Record<string, unknown>;
      parsed.session = {
        sessionId: "sess_orphaned",
        generation: 4,
        agentReady: true,
        providerReady: true,
        optedIn: true,
        pinnedFlow: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent", maxDurationMs: 300000 },
        execution: "not_run",
      };
      parsed.generation = 4;
      parsed.status = "in_call";
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_rejoin");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_rejoin"));
    expect(hello.join("")).not.toContain("busy");
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session?.sessionId).not.toBe("sess_orphaned");
    socket.close(1000, "done");
  });

  it("persists provider audio that does not fill a frame", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_odd");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    deliverProvider(socket, providerAudio([1, 2, 3]));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "odd-drop" }));
    await readUntil(inbox, (message) => message.includes("odd-drop"));
    const dropped = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      return JSON.parse(String(rows[0]?.state_json)) as { droppedProviderAudio?: number };
    });
    expect(dropped.droppedProviderAudio).toBe(1);
    socket.close(1000, "done");
  });

  it("backs off a guessed username without a hard lockout and never blocks a trusted device", async () => {
    const hooks = await apiTestHooks();
    const owner = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "192.0.2.80");
    expect(owner.status).toBe(200);
    const trusted = setCookies(owner).find((value) => value.startsWith("__Host-yy_trusted="));
    expect(trusted).toBeDefined();
    expect(trusted).toContain("HttpOnly");
    expect(trusted).toContain("Secure");
    expect(trusted).toContain("SameSite=Strict");
    expect(trusted).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    const trustedPair = (trusted ?? "").split(";")[0] ?? "";

    // Distributed guesses: eight are free, then the username backs off. No address repeats.
    const limitedAt = await guessUntilBackoff("ada_operator");
    expect(limitedAt).toBeGreaterThan(8);
    expect(limitedAt).toBeLessThanOrEqual(12);

    hooks.resetPasswordVerificationCount();
    const untrusted = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.250");
    expect(untrusted.status).toBe(429);
    expect(Number(untrusted.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(untrusted.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(hooks.passwordVerificationCount()).toBe(0);

    // The owner's browser holds the trusted-device cookie and is not blocked by the attacker's guesses.
    const fromTrusted = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.251", trustedPair);
    expect(fromTrusted.status).toBe(200);
    expect(hooks.passwordVerificationCount()).toBe(1);

    // A sustained attacker cannot raise the delay past the 60 s bound.
    const nameKey = `name:${await sha256Hex("name\nada_operator")}`;
    await env.CONFIG_DB.prepare("INSERT OR REPLACE INTO login_throttle (subject, window_start, attempts, blocked_until) VALUES (?, ?, 5000, NULL)")
      .bind(nameKey, Date.now())
      .run();
    const before = Date.now();
    const guess = await post("/v0/session", { username: "ada_operator", password: "not-the-password" }, "198.51.100.200");
    expect(guess.status).toBe(401);
    const blocked = await env.CONFIG_DB.prepare("SELECT blocked_until FROM login_throttle WHERE subject = ?").bind(nameKey).first<{ blocked_until: number }>();
    expect(blocked?.blocked_until ?? 0).toBeGreaterThan(before);
    expect((blocked?.blocked_until ?? 0) - before).toBeLessThanOrEqual(60_000 + 5_000);

    // Not indefinite: once the bounded delay has passed, an untrusted owner logs in again.
    await env.CONFIG_DB.prepare("UPDATE login_throttle SET blocked_until = ? WHERE subject = ?").bind(Date.now() - 1, nameKey).run();
    const afterDelay = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.252");
    expect(afterDelay.status).toBe(200);

    // A cookie from another account or a forged value is not trusted.
    await guessUntilBackoff("ada_operator", 150);
    const forged = await post("/v0/session", { username: "ada_operator", password: PASSWORD }, "203.0.113.253", `__Host-yy_trusted=${"0".repeat(64)}`);
    expect(forged.status).toBe(429);
  });

  it("arms a presence deadline for a socket that has not pinged", async () => {
    const first = await openDevice(deviceToken);
    const scheduled = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => state.storage.getAlarm());
    expect(scheduled).not.toBeNull();
    expect(scheduled!).toBeGreaterThan(Date.now());
    expect(scheduled!).toBeLessThanOrEqual(Date.now() + 66_000);
    expect(scheduled!).toBeGreaterThan(Date.now() + 60_000);
    let replacedCode = 0;
    first.addEventListener("close", (event) => {
      replacedCode = event.code;
    });
    const second = await openDevice(deviceToken);
    await waitFor(() => replacedCode === 4001);
    expect(replacedCode).toBe(4001);
    expect(second.readyState).toBe(WebSocket.OPEN);
    const rearmed = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => state.storage.getAlarm());
    expect(rearmed).not.toBeNull();
    expect(rearmed!).toBeGreaterThan(Date.now());
    expect(rearmed!).toBeLessThanOrEqual(Date.now() + 66_000);
    expect(rearmed!).toBeGreaterThan(Date.now() + 60_000);
    let closed = false;
    let reason = "";
    second.addEventListener("close", (event) => {
      closed = true;
      reason = event.reason;
    });
    // The deadline is 65 s out. Move it into the past instead of waiting it out, then let the alarm run.
    await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { presenceDeadline?: number };
      parsed.presenceDeadline = Date.now() - 1;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    if (second.readyState === WebSocket.OPEN) expect(await pumpDesk()).toBe(true);
    await waitFor(() => closed);
    expect(reason).toBe("presence");
    const next = await openDevice(deviceToken);
    expect(next.readyState).toBe(WebSocket.OPEN);
    next.close(1000, "done");
  });

  it("runs the session watch after consent is withdrawn without zeroing the cadence", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_watch_run");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const checked = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
      return (instance as unknown as { link: { lastCredentialCheckAt: number } }).link.lastCredentialCheckAt;
    });
    expect(checked).toBeGreaterThan(Date.now() - 5_000);
    await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0 WHERE kit_id = 'kit_desk_handset'").run();
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "consent-cadence" }));
    await readUntil(inbox, (message) => message.includes("consent-cadence"));
    const during = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(during.ok && during.state.session).not.toBeNull();
    expect(await pumpDesk()).toBe(true);
    const ended = await readUntil(inbox, (message) => message.includes("opt_in_required"));
    expect(ended.join("")).toContain('"type":"hangup"');
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    socket.close(1000, "done");
  });

  it("refuses a pending bind from the credential recheck inside finishPendingBind", async () => {
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await armDirectory(stub, { delayMs: 800, delayAfter: 1 });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_bind_revoke" }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "bind-stored" }));
    await readUntil(inbox, (message) => message.includes("bind-stored"));
    const running = pumpDesk();
    await delay(50);
    await env.CONFIG_DB.prepare("UPDATE kit_credential SET revoked_at = ? WHERE kit_id = 'kit_desk_handset'").bind(new Date().toISOString()).run();
    try {
      await running;
      const refused = await readUntil(inbox, (message) => message.includes("unauthorized") && message.includes("intent_bind_revoke"));
      expect(refused.join("")).toContain("attempt_closed");
      expect(refused.join("")).not.toContain("hello_ok");
    } finally {
      await restoreDirectory(stub);
      const minted = await post("/v0/kits/kit_desk_handset/device-credential", {});
      if (minted.status === 201) {
        const next = (await minted.json()) as { token: string; generation: number };
        deviceToken = next.token;
        deviceGeneration = next.generation;
      }
      socket.close(1000, "done");
    }
  });

  it("records a busy offhook intent and then keeps it closed", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_live_busy");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const bound = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number };
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_busy_closed", socketEpoch: bound.socketEpoch }));
    await readUntil(inbox, (message) => message.includes("busy") && message.includes("intent_busy_closed"));
    const stored = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      return JSON.parse(String(rows[0]?.state_json)) as { closedIntentIds?: string[] };
    });
    expect(stored.closedIntentIds).toContain("intent_busy_closed");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: bound.socketEpoch }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_busy_closed", socketEpoch: bound.socketEpoch + 1 }));
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation") && message.includes("intent_busy_closed"));
    expect(stale.join("")).toContain("stale_generation");
    socket.close(1000, "done");
  });

  it("stays silent for each spent error budget path", async () => {
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const spend = () => runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { errorCount: number; errorWindowStart: number } }).link;
      link.errorCount = 12;
      link.errorWindowStart = Date.now();
    });
    const idle = await openDevice(deviceToken);
    const idleSeen: string[] = [];
    idle.addEventListener("message", (event) => {
      if (typeof event.data === "string") idleSeen.push(event.data);
    });
    admit(idle);
    await waitFor(() => idleSeen.some((message) => message.includes("socket_ready")));
    await spend();
    idle.send(JSON.stringify({ v: 0, type: "hangup" }));
    idle.send(JSON.stringify({ v: 0, type: "ping", nonce: "after-idle-silence" }));
    await waitFor(() => idleSeen.some((message) => message.includes("after-idle-silence")));
    expect(idleSeen.some((message) => message.includes('"ref":"hangup"'))).toBe(false);
    idle.close(1000, "done");

    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: { ringId: string; acknowledged: boolean } | null };
      parsed.ring = { ringId: "ring_silent", acknowledged: false };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const ringing = await openDevice(deviceToken);
    const ringSeen: string[] = [];
    ringing.addEventListener("message", (event) => {
      if (typeof event.data === "string") ringSeen.push(event.data);
    });
    admit(ringing);
    await waitFor(() => ringSeen.some((message) => message.includes("socket_ready")));
    await spend();
    ringing.send(JSON.stringify({ v: 0, type: "hangup" }));
    ringing.send(JSON.stringify({ v: 0, type: "ping", nonce: "after-ring-silence" }));
    await waitFor(() => ringSeen.some((message) => message.includes("after-ring-silence")));
    expect(ringSeen.some((message) => message.includes("ring_clear"))).toBe(false);
    const cleared = await stub.getPublicState("kit_desk_handset");
    expect(cleared.ok && cleared.state.ring).toBe("none");
    ringing.close(1000, "done");

    installFake("silent");
    const live = await openDevice(deviceToken);
    const liveSeen: string[] = [];
    live.addEventListener("message", (event) => {
      if (typeof event.data === "string") liveSeen.push(event.data);
    });
    admit(live);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(live, "intent_error_budget");
    await waitFor(() => liveSeen.some((message) => message.includes("hello_ok")));
    const hello = JSON.parse(liveSeen.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number; generation: number };
    await spend();
    live.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: hello.socketEpoch, generation: hello.generation + 1 }));
    live.send(JSON.stringify({ v: 0, type: "ping", nonce: "after-stale-silence" }));
    await waitFor(() => liveSeen.some((message) => message.includes("after-stale-silence")));
    expect(liveSeen.some((message) => message.includes("stale_generation"))).toBe(false);
    const still = await stub.getPublicState("kit_desk_handset");
    expect(still.ok && still.state.session).not.toBeNull();
    live.close(1000, "done");

    const early = await openDevice(deviceToken);
    const earlySeen: string[] = [];
    early.addEventListener("message", (event) => {
      if (typeof event.data === "string") earlySeen.push(event.data);
    });
    admit(early);
    await waitFor(() => earlySeen.some((message) => message.includes("socket_ready")));
    await spend();
    early.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 4 }));
    early.send(JSON.stringify({ v: 0, type: "ping", nonce: "after-audio-silence" }));
    await waitFor(() => earlySeen.some((message) => message.includes("after-audio-silence")));
    expect(earlySeen.some((message) => message.includes("unsupported"))).toBe(false);
    early.close(1000, "done");
  });

  it("accepts one more 3200-byte frame above 32000 bytes and rejects the frame past 48000", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_byte_bound");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { uplinkBytesInWindow: number; uplinkWindowStart: number; nextUplinkSeq: number; uplink: unknown[] } }).link;
      link.uplinkBytesInWindow = 32_000;
      link.uplinkWindowStart = Date.now();
      link.nextUplinkSeq = 0;
      link.uplink = [];
    });
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 3200 }));
    socket.send(new Uint8Array(3200));
    await waitFor(() => (fake.clients[0]?.received.filter((frame) => frame.includes("audio/pcm;rate=16000")).length ?? 0) >= 1);
    const forwarded = fake.clients[0]?.received.filter((frame) => frame.includes("audio/pcm;rate=16000")).length ?? 0;
    await runInDurableObject(stub, (instance) => {
      const link = (instance as unknown as { link: { uplinkBytesInWindow: number; uplinkWindowStart: number } }).link;
      link.uplinkBytesInWindow = 48_000;
      link.uplinkWindowStart = Date.now();
    });
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 1, format: "pcm_s16le_16000", byteLength: 3200 }));
    socket.send(new Uint8Array(3200));
    const blocked = await readUntil(inbox, (message) => message.includes("backpressure"));
    expect(blocked.join("")).toContain("backpressure");
    expect(fake.clients[0]?.received.filter((frame) => frame.includes("audio/pcm;rate=16000")).length).toBe(forwarded);
    socket.close(1000, "done");
  });

  it("clears flowActivated on device close when no session is bound", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { flowActivated?: boolean; session?: unknown };
      parsed.flowActivated = true;
      parsed.session = null;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    socket.close(1000, "done");
    await waitFor(async () => {
      const stored = await runInDurableObject(stub, (_instance, state) => {
        const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
        return JSON.parse(String(rows[0]?.state_json)) as { flowActivated?: boolean };
      });
      return stored.flowActivated !== true;
    });
  });

  it("keeps the distinct-address lookup table inside a fixed cap", async () => {
    const { resetDeviceLookups, deviceLookupAddressCount } = await apiTestHooks();
    resetDeviceLookups();
    for (let index = 0; index < 70; index += 1) {
      const response = await workerFetch("/v0/device/socket", {
        headers: {
          Upgrade: "websocket",
          Authorization: "Bearer not-a-real-device-token-padding",
          "cf-connecting-ip": `203.0.113.${index + 1}`,
        },
      });
      expect(response.status).toBe(401);
      expect(deviceLookupAddressCount()).toBeLessThanOrEqual(64);
    }
    expect(deviceLookupAddressCount()).toBe(64);
    resetDeviceLookups();
  });

  it("does not forward provider audio before setupComplete", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const seen: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") seen.push(event.data);
    });
    admit(socket);
    emitProvider(providerAudio([1, 2, 3, 4]));
    emitProvider(JSON.stringify({ setupComplete: {} }));
    emitProvider(providerAudio([5, 6, 7, 8]));
    await offhookAndPump(socket, "intent_early_audio");
    await waitFor(() => seen.some((message) => message.includes("audio_out")));
    const text = seen.join("\n");
    const readyAt = text.indexOf('"agentReady":true');
    const audioAt = text.indexOf("audio_out");
    expect(readyAt).toBeGreaterThanOrEqual(0);
    expect(audioAt).toBeGreaterThan(readyAt);
    socket.close(1000, "done");
  });

  it("refuses a matching-epoch hangup for a different generation", async () => {
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_generation_compare");
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const bound = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { socketEpoch: number; generation: number };
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: bound.socketEpoch, generation: bound.generation + 1 }));
    const stale = await readUntil(inbox, (message) => message.includes("stale_generation"));
    expect(stale.join("")).toContain("stale_generation");
    const during = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(during.ok && during.state.session).not.toBeNull();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: bound.socketEpoch, generation: bound.generation }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
  });

  it("evicts the oldest closed intent at the cap, binds a 33rd fresh intent, and keeps a recently closed intent closed", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const stored = Array.from({ length: 32 }, (_unused, index) => `intent_closed_${index}`);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { closedIntentIds?: string[] };
      parsed.closedIntentIds = stored;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    // A 33rd fresh intent is not refused because the list is full.
    await offhookAndPump(socket, "intent_past_cap");
    const bound = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_past_cap"));
    expect(bound.join("")).not.toContain("stale_generation");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    const view = await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      return JSON.parse(String(rows[0]?.state_json)) as { closedIntentIds?: string[]; pendingAttempt?: unknown };
    });
    // FIFO: the oldest id was evicted and the list stays at the cap.
    expect(view.closedIntentIds).toEqual([...stored.slice(1), "intent_past_cap"]);
    // A recently closed intent, on the current epoch, stays closed.
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_closed_31", socketEpoch: 2 }));
    const refused = await readUntil(inbox, (message) => message.includes("stale_generation") && message.includes("intent_closed_31"));
    expect(refused.join("")).not.toContain("hello_ok");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_past_cap", socketEpoch: 2 }));
    await readUntil(inbox, (message) => message.includes("stale_generation") && message.includes("intent_past_cap"));
    const after = await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      return JSON.parse(String(rows[0]?.state_json)) as { pendingAttempt?: unknown };
    });
    expect(after.pendingAttempt ?? null).toBeNull();
    socket.close(1000, "done");
  });

  it("restores the dropped-audio counter from storage after a wipe", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { droppedProviderAudio?: number };
      parsed.droppedProviderAudio = 4;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
      (instance as unknown as { link: { droppedProviderAudio: number } }).link.droppedProviderAudio = 0;
    });
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "drop-restore" }));
    await readUntil(inbox, (message) => message.includes("drop-restore"));
    const restored = await runInDurableObject(stub, (instance) => (instance as unknown as { link: { droppedProviderAudio: number } }).link.droppedProviderAudio);
    expect(restored).toBe(4);
    socket.close(1000, "done");
  });

  it("keeps the bind serial of a refused attempt in stored state", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_serial");
    await readUntil(inbox, (message) => message.includes("hello_ok"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const stored = await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      return JSON.parse(String(rows[0]?.state_json)) as { bindSerial?: number };
    });
    expect(stored.bindSerial ?? 0).toBeGreaterThanOrEqual(1);
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { link: { bindSerial: number } }).link.bindSerial = 0;
    });
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "serial-restore" }));
    await readUntil(inbox, (message) => message.includes("serial-restore"));
    const serial = await runInDurableObject(stub, (instance) => (instance as unknown as { link: { bindSerial: number } }).link.bindSerial);
    expect(serial).toBe(stored.bindSerial);
    socket.close(1000, "done");
  });

  it("closes a restored pending attempt when the alarm throws after a wipe", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_restore_throw" }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "pending-stored" }));
    await readUntil(inbox, (message) => message.includes("pending-stored"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const { emptyLinkMemory } = await import("../backend/src/do/device-link");
      const link = (instance as unknown as { link: Record<string, unknown> }).link;
      const turn = link.turn;
      const blank = emptyLinkMemory() as unknown as Record<string, unknown>;
      for (const key of Object.keys(blank)) link[key] = blank[key];
      link.turn = turn;
      await state.storage.setAlarm(Date.now());
    });
    await env.CONFIG_DB.prepare("ALTER TABLE prompt RENAME TO prompt_held_restore").run();
    try {
      await pumpDesk();
      const failed = await readUntil(inbox, (message) => message.includes("provider_unavailable") && message.includes("intent_restore_throw"));
      expect(failed.join("")).toContain("attempt_closed");
      expect(failed.join("")).not.toContain("hello_ok");
    } finally {
      await env.CONFIG_DB.prepare("ALTER TABLE prompt_held_restore RENAME TO prompt").run();
    }
    socket.close(1000, "done");
  });

  it("answers a stored ring once and rejects the next off-hook as busy", async () => {
    installFake("silent");
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: { ringId: string; acknowledged: boolean } | null };
      parsed.ring = { ringId: "ring_answer_once", acknowledged: false };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    emitProvider(JSON.stringify({ setupComplete: {} }));
    await offhookAndPump(socket, "intent_answer_once", { socketEpoch: 1 });
    const hello = await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_answer_once"));
    const first = JSON.parse(hello.find((message) => message.includes("hello_ok")) ?? "{}") as { sessionId?: string };
    const answered = await stub.getPublicState("kit_desk_handset");
    expect(answered.ok && answered.state.ring).toBe("none");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_answer_late", socketEpoch: 1 }));
    const busy = await readUntil(inbox, (message) => message.includes("busy") && message.includes("intent_answer_late"));
    expect(busy.some((message) => message.includes("hello_ok"))).toBe(false);
    const after = await stub.getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session?.sessionId).toBe(first.sessionId);
    socket.close(1000, "done");
  });

  it("refuses a pending bind that finds a session already bound", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_busy_bind" }));
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "busy-barrier" }));
    await readUntil(inbox, (message) => message.includes("busy-barrier"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { session?: unknown };
      parsed.session = {
        sessionId: "sess_already",
        generation: 4,
        agentReady: false,
        providerReady: false,
        optedIn: true,
        pinnedFlow: {
          schemaVersion: "v0",
          flowId: "flow_agent_first_desk",
          name: "Agent first desk",
          revision: 1,
          entryStepId: "agent_entry",
          entryType: "agent",
          steps: [],
        },
        execution: "not_run",
      };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    await pumpDesk();
    const refused = await readUntil(inbox, (message) => message.includes("busy") && message.includes("intent_busy_bind"));
    expect(refused.join("")).toContain("attempt_closed");
    expect(refused.join("")).not.toContain("hello_ok");
    const closed = JSON.parse(refused.find((message) => message.includes("attempt_closed")) ?? "{}") as {
      socketEpoch?: number;
      nextSocketEpoch?: number;
    };
    expect(closed.socketEpoch).toBe(1);
    expect(closed.nextSocketEpoch).toBe(2);
    const epochs = await runInDurableObject(stub, (instance, state) => {
      const link = (instance as unknown as { link: { socketEpoch: number } }).link;
      const attached = state.getWebSockets()[0]?.deserializeAttachment() as { socketEpoch?: number } | undefined;
      return { link: link.socketEpoch, attached: attached?.socketEpoch };
    });
    expect(epochs).toEqual({ link: 2, attached: 2 });
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session?.sessionId).toBe("sess_already");
    socket.close(1000, "done");
  });
});

type HeldClient = { release: () => void; send: (data: string) => void };

function holdProvider(): { clients: HeldClient[] } {
  const clients: HeldClient[] = [];
  network.resetHandlers();
  network.use(
    ws.link(GEMINI_WSS).addEventListener("connection", async ({ client }) => {
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const queued: string[] = [];
      let wake = () => {};
      clients.push({
        release,
        send(data: string) {
          queued.push(data);
          wake();
        },
      });
      await gate;
      while (queued.length > 0) {
        const next = queued.shift();
        if (!next) break;
        try {
          client.send(next);
        } catch {
          /* The provider socket is already closed. */
        }
      }
    }),
  );
  return { clients };
}

async function heldUpgrade(intentId: string): Promise<{
  socket: WebSocket;
  inbox: ReturnType<typeof collect>;
  held: { clients: HeldClient[] };
  sessionId: string;
  lateSetup: () => Promise<void>;
}> {
  const held = holdProvider();
  const socket = await openDevice(deviceToken);
  const inbox = collect(socket);
  admit(socket);
  socket.send(JSON.stringify({ v: 0, type: "offhook", intentId }));
  await awaitOffhook(intentId, "kit_desk_handset", socket);
  const pumping = pumpDesk();
  await waitFor(() => held.clients.length > 0);
  await delay(30);
  const mid = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
  if (!mid.ok || !mid.state.session || mid.state.session.agentReady) throw new Error("upgrade did not stay pending");
  return {
    socket,
    inbox,
    held,
    sessionId: mid.state.session.sessionId,
    lateSetup: async () => {
      held.clients[0]?.send(JSON.stringify({ setupComplete: {} }));
      held.clients[0]?.release();
      await delay(40);
      await pumping.catch(() => undefined);
    },
  };
}

async function armBrokenNotify(): Promise<void> {
  await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
    const link = (instance as unknown as { link: { device: WebSocket | null } }).link;
    const device = link.device;
    if (!device) throw new Error("no device socket");
    const original = device.send.bind(device);
    let used = false;
    const wrapped = (data: string | ArrayBuffer | ArrayBufferView) => {
      if (!used) {
        used = true;
        throw new Error("notify failed");
      }
      original(data);
    };
    device.send = wrapped as typeof device.send;
  });
}

async function armDirectory(
  stub: DurableObjectStub,
  options: {
    delayMs?: number;
    fail?: boolean;
    delayAfter?: number;
    delayReads?: number[];
    /** Holds the listed reads until `released` resolves, and calls `reached` when each one begins. No timers. */
    hold?: { reads: number[]; reached: () => void; released: Promise<void> };
  },
): Promise<void> {
  await runInDurableObject(stub, (instance) => {
    const raw = instance as unknown as { env: { CONFIG_DB: D1Database }; __restoreDirectory?: () => void };
    const db = raw.env.CONFIG_DB;
    const original = db.prepare.bind(db);
    let reads = 0;
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, prop, receiver) {
          if (prop === "bind") {
            return (...args: unknown[]) => wrap(target.bind(...(args as [string])));
          }
          if (prop === "first") {
            return async () => {
              const index = reads;
              reads += 1;
              if (options.fail) throw new Error("directory down");
              if (options.hold?.reads.includes(index)) {
                options.hold.reached();
                await options.hold.released;
              }
              const selected = options.delayReads ? options.delayReads.includes(index) : index >= (options.delayAfter ?? 0);
              if (options.delayMs && selected) {
                await new Promise((resolve) => setTimeout(resolve, options.delayMs));
              }
              return target.first();
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    db.prepare = ((sql: string) => {
      const statement = original(sql);
      if (sql !== "SELECT generation, revoked_at FROM kit_credential WHERE kit_id = ?") return statement;
      return wrap(statement);
    }) as D1Database["prepare"];
    raw.__restoreDirectory = () => {
      db.prepare = original;
    };
  });
}

async function restoreDirectory(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (instance) => {
    (instance as unknown as { __restoreDirectory?: () => void }).__restoreDirectory?.();
  });
}

async function expectProviderNotOpen(): Promise<void> {
  const ready = await closedProviderState();
  expect(ready === 2 || ready === 3).toBe(true);
}

async function expectProviderClosed(): Promise<void> {
  const started = Date.now();
  let ready = -1;
  while (Date.now() - started < 1000) {
    ready = await closedProviderState();
    if (ready === 3) return;
    await delay(25);
  }
  expect(ready).toBe(3);
}

async function closedProviderState(): Promise<number> {
  const ready = await runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
    const link = (instance as unknown as { link: { provider: WebSocket | null; closedProvider: WebSocket | null } }).link;
    return link.closedProvider?.readyState ?? link.provider?.readyState ?? -1;
  });
  return ready;
}

async function downlinkDepth(): Promise<number> {
  return runInDurableObject(env.KIT_PRESENCE.getByName("kit_desk_handset"), (instance) => {
    return (instance as unknown as { link: { downlink: unknown[] } }).link.downlink.length;
  });
}

function attemptFrom(
  hello: { connectionId: string; serverEpoch: number; socketEpoch: number; generation: number; sessionId: string },
  closedGeneration: number,
  ready: boolean,
): AttemptSnapshot {
  return {
    connectionId: hello.connectionId,
    serverEpoch: hello.serverEpoch,
    socketEpoch: hello.socketEpoch,
    intentId: null,
    generation: hello.generation,
    sessionId: hello.sessionId,
    pending: false,
    sessionBound: true,
    agentReady: ready,
    mediaSeq: 0,
    closedGeneration,
    highestRejectedGeneration: 0,
  };
}

function noticeFrom(
  kind: TerminationNotice["kind"],
  message: { connectionId?: string; serverEpoch?: number; socketEpoch: number; generation: number; sessionId: string },
): TerminationNotice {
  return {
    kind,
    connectionId: message.connectionId ?? "",
    serverEpoch: message.serverEpoch ?? 0,
    socketEpoch: message.socketEpoch,
    generation: message.generation,
    sessionId: message.sessionId,
  };
}

function base64Length(length: number): string {
  let binary = "";
  for (let index = 0; index < length; index += 1) binary += String.fromCharCode(index & 255);
  return btoa(binary);
}

function post(path: string, body: unknown, ip = "203.0.113.1", extraCookie?: string): Promise<Response> {
  return workerFetch(path, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      [CSRF_HEADER]: "1",
      "content-type": "application/json",
      cookie: extraCookie ? `${cookie}; ${extraCookie}` : cookie,
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify(body),
  });
}

function setCookies(response: Response): string[] {
  return response.headers.getSetCookie();
}

/** Wrong guesses for `username`, each from a new address, until the per-username backoff answers 429. */
async function guessUntilBackoff(username: string, firstOctet = 1): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await post("/v0/session", { username, password: "not-the-password" }, `198.51.${100 + Math.floor((firstOctet + attempt) / 250)}.${((firstOctet + attempt) % 250) + 1}`);
    if (response.status === 429) return attempt + 1;
    expect(response.status).toBe(401);
  }
  throw new Error("username never backed off");
}

describe("R7 regressions", () => {
  it("throttles the reset endpoint per address and per day before comparing the secret", async () => {
    const reset = (secret: string, ip: string) =>
      workerFetch("/v0/setup/operator-reset", {
        method: "POST",
        headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "x-yy-bootstrap": secret, "cf-connecting-ip": ip },
      });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect((await reset("wrong-bootstrap-secret-wrong-bootstrap", "198.18.0.1")).status).toBe(401);
    }
    // Ninth from the same address is refused even with the right secret, so no password is issued.
    const perAddress = await reset(BOOTSTRAP, "198.18.0.1");
    expect(perAddress.status).toBe(429);
    expect(JSON.stringify(await perAddress.json())).not.toContain("password");
    // Daily cap across addresses: 24 counted attempts per day per secret (8 above plus 16 here), then 429 for everyone.
    for (let attempt = 0; attempt < 16; attempt += 1) {
      expect((await reset("wrong-bootstrap-secret-wrong-bootstrap", `198.18.1.${attempt + 1}`)).status).toBe(401);
    }
    const capped = await reset(BOOTSTRAP, "198.18.2.1");
    expect(capped.status).toBe(429);
    const stored = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record WHERE event_name = 'reset_throttled'").first();
    expect(stored).not.toBeNull();
  });

  it("refuses setup and reset when the bootstrap secret is shorter than 32 bytes", async () => {
    const withSecret = (secret: string) =>
      new Proxy(env, { get: (target, prop) => (prop === "OPERATOR_BOOTSTRAP_TOKEN" ? secret : Reflect.get(target, prop)) }) as Env;
    const call = async (path: string, secret: string, presented: string) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request(`https://operators.invalid${path}`, {
          method: "POST",
          headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": presented, "cf-connecting-ip": "198.18.3.1" },
          body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
        }),
        withSecret(secret),
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return response;
    };
    const short = "x".repeat(31);
    for (const path of ["/v0/setup/operator", "/v0/setup/operator-reset"]) {
      const refused = await call(path, short, short);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: "not_configured" });
      expect((await call(path, "", "")).status).toBe(503);
    }
    // Exactly 32 bytes passes the strength gate; a wrong presented secret is then an ordinary 401.
    const enough = "y".repeat(32);
    expect((await call("/v0/setup/operator-reset", enough, "z".repeat(32))).status).toBe(401);
    // Multi-byte characters count as bytes, not characters: 11 three-byte characters are 33 bytes.
    expect((await call("/v0/setup/operator-reset", "€".repeat(11), "z".repeat(32))).status).toBe(401);
    expect((await call("/v0/setup/operator-reset", "€".repeat(10), "z".repeat(32))).status).toBe(503);
  });

  it("never follows a redirect with the bootstrap secret and requires https except on loopback", async () => {
    const { requestOperatorReset, resetTargetAllowed } = await import("../scripts/reset-operator-lib.mjs");
    const calls: { url: string; init: RequestInit }[] = [];
    const redirecting = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid/collect" } });
    };
    const refused = await requestOperatorReset({ token: BOOTSTRAP, url: "https://owner.invalid/v0/setup/operator-reset", origin: ORIGIN, fetchImpl: redirecting });
    expect(refused).toEqual({ ok: false, error: "redirect_refused" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://owner.invalid/v0/setup/operator-reset");
    expect(calls[0]?.init.redirect).toBe("manual");
    for (const status of [301, 303, 307, 308]) {
      const result = await requestOperatorReset({
        token: BOOTSTRAP,
        url: "https://owner.invalid/v0/setup/operator-reset",
        origin: ORIGIN,
        fetchImpl: async () => new Response(null, { status, headers: { location: "https://elsewhere.invalid/" } }),
      });
      expect(result).toEqual({ ok: false, error: "redirect_refused" });
    }
    const plain = await requestOperatorReset({ token: BOOTSTRAP, url: "http://owner.invalid/v0/setup/operator-reset", origin: ORIGIN, fetchImpl: redirecting });
    expect(plain).toEqual({ ok: false, error: "https_required" });
    expect(calls).toHaveLength(1);
    expect(resetTargetAllowed("http://localhost:8787/v0/setup/operator-reset").ok).toBe(true);
    expect(resetTargetAllowed("http://127.0.0.1:8787/v0/setup/operator-reset").ok).toBe(true);
    expect(resetTargetAllowed("http://localhost.evil.invalid/v0/setup/operator-reset").ok).toBe(false);
    expect(resetTargetAllowed("https://user:pass@owner.invalid/v0/setup/operator-reset").ok).toBe(false);
    const ok = await requestOperatorReset({
      token: BOOTSTRAP,
      url: "https://owner.invalid/v0/setup/operator-reset",
      origin: ORIGIN,
      fetchImpl: async () => Response.json({ password: "synthetic-new-password" }),
    });
    expect(ok).toEqual({ ok: true, password: "synthetic-new-password" });
    // Through the real fetch: the redirect target is never contacted.
    let elsewhere = 0;
    network.use(
      http.post("https://owner.invalid/v0/setup/operator-reset", () => new HttpResponse(null, { status: 302, headers: { location: "https://elsewhere.invalid/collect" } })),
      http.post("https://elsewhere.invalid/collect", () => {
        elsewhere += 1;
        return HttpResponse.json({ password: "stolen" });
      }),
    );
    const real = await requestOperatorReset({ token: BOOTSTRAP, url: "https://owner.invalid/v0/setup/operator-reset", origin: ORIGIN });
    expect(real.ok).toBe(false);
    expect(elsewhere).toBe(0);
  });

  it("returns the contract envelope and records http_rejected when a route handler throws", async () => {
    const before = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operational_record WHERE event_name = 'http_rejected'").first<{ count: number }>();
    await env.CONFIG_DB.prepare("ALTER TABLE flow_revision RENAME TO flow_revision_held").run();
    let response: Response;
    try {
      response = await authed("/v0/flows/flow_agent_first_desk");
    } finally {
      await env.CONFIG_DB.prepare("ALTER TABLE flow_revision_held RENAME TO flow_revision").run();
    }
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ contractVersion: "v0.2", contractRevision: CONTRACT_REVISION, error: "unsupported" });
    const after = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operational_record WHERE event_name = 'http_rejected'").first<{ count: number }>();
    expect((after?.count ?? 0) - (before?.count ?? 0)).toBe(1);
  });

  it("deletes operator sessions with a NULL created_at once they expire", async () => {
    const now = Date.now();
    await env.CONFIG_DB.prepare(
      "INSERT INTO operator_session (session_hash, expires_at, revoked_at, operator_id, created_at) VALUES ('sess-null-expired', ?, NULL, 'op', NULL)",
    )
      .bind(new Date(now - 1_000).toISOString())
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO operator_session (session_hash, expires_at, revoked_at, operator_id, created_at) VALUES ('sess-null-live', ?, NULL, 'op', NULL)",
    )
      .bind(new Date(now + 3_600_000).toISOString())
      .run();
    const deleted = await deleteExpiredOperationalRecords(env.CONFIG_DB, now);
    expect(deleted.sessions).toBeGreaterThanOrEqual(1);
    const left = await env.CONFIG_DB.prepare(
      "SELECT session_hash FROM operator_session WHERE session_hash IN ('sess-null-expired', 'sess-null-live') ORDER BY session_hash",
    ).all<{ session_hash: string }>();
    expect(left.results.map((row) => row.session_hash)).toEqual(["sess-null-live"]);
    await env.CONFIG_DB.prepare("DELETE FROM operator_session WHERE session_hash = 'sess-null-live'").run();
  });

  it("tears down a session and a ring through webSocketError", async () => {
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_transport_error");
    await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_transport_error"));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    await runInDurableObject(stub, async (instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { ring?: unknown };
      parsed.ring = { ringId: "ring_transport", acknowledged: false, deadline: Date.now() + 30_000 };
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
      const ws = state.getWebSockets()[0];
      if (!ws) throw new Error("no device socket");
      await (instance as unknown as { webSocketError(ws: WebSocket, error: unknown): Promise<void> }).webSocketError(ws, new Error("transport"));
    });
    const view = await stub.getPublicState("kit_desk_handset");
    expect(view.ok && view.state.session).toBeNull();
    expect(view.ok && view.state.ring).toBe("none");
    expect(view.ok && view.state.status).toBe("offline");
    socket.close(1000, "done");
  });

  it("reports readiness for the kit named in the query, not a hard-wired kit", async () => {
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_ready_other', 'Ready other', 'group_front_room', 1, 'adult')",
    ).run();
    await env.CONFIG_DB.prepare("INSERT INTO flow_assignment (kit_id, flow_id) VALUES ('kit_ready_other', 'flow_agent_first_desk')").run();
    await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0 WHERE kit_id = 'kit_desk_handset'").run();
    type Ready = { publicAi: { optedIn: boolean }; kit: null | { kitId: string; displayName: string; flowId: string | null; revision: number | null; entryType: string | null; ringPolicy: string | null } };
    const other = (await (await authed("/v0/readiness?kitId=kit_ready_other")).json()) as Ready;
    expect(other.publicAi.optedIn).toBe(true);
    expect(other.kit).toMatchObject({ kitId: "kit_ready_other", displayName: "Ready other", flowId: "flow_agent_first_desk", revision: 1, entryType: "agent", ringPolicy: "all_idle_kits" });
    const desk = (await (await authed("/v0/readiness?kitId=kit_desk_handset")).json()) as Ready;
    expect(desk.publicAi.optedIn).toBe(false);
    expect(desk.kit?.kitId).toBe("kit_desk_handset");
    const general = (await (await authed("/v0/readiness")).json()) as Ready;
    expect(general.kit).toBeNull();
    expect(general.publicAi.optedIn).toBe(false);
    expect((await authed("/v0/readiness?kitId=kit_missing_here")).status).toBe(404);
    expect((await authed("/v0/readiness?kitId=Bad-Id")).status).toBe(400);
  });
});

describe("r7: Gemini unset guard, typed speech, and flow validation", () => {
  const FLOW_ID = "flow_r7_speech";
  type Mutable = Record<string, unknown>;

  function speechFlow(steps: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { schemaVersion: "v0", flowId: FLOW_ID, name: "R7 speech", revision: 1, entryStepId: steps.length ? (steps[0] as { id: string }).id : "x", steps, ...extra };
  }

  async function withEnv<T>(patch: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    const binding = env as unknown as Mutable;
    const previous = new Map<string, { had: boolean; value: unknown }>();
    for (const [key, value] of Object.entries(patch)) {
      previous.set(key, { had: key in binding, value: binding[key] });
      if (value === undefined) delete binding[key];
      else binding[key] = value;
    }
    try {
      return await run();
    } finally {
      for (const [key, saved] of previous) {
        if (saved.had) binding[key] = saved.value;
        else delete binding[key];
      }
    }
  }

  afterEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = ?").bind(FLOW_ID).run();
    const listed = await env.TTS_CACHE.list({ prefix: "tts/" });
    if (listed.objects.length > 0) await env.TTS_CACHE.delete(listed.objects.map((object) => object.key));
  });

  it("treats unset Gemini secrets like empty: readiness and kit GET are 200 and unconfigured, never 500", async () => {
    for (const value of [undefined, "", "   \t "]) {
      await withEnv({ GEMINI_EPHEMERAL_TOKEN: value, GEMINI_API_KEY: value }, async () => {
        const readiness = await authed("/v0/readiness");
        expect(readiness.status, String(value)).toBe(200);
        const body = (await readiness.json()) as { publicAi: { configured: boolean } };
        expect(body.publicAi.configured).toBe(false);
        const scoped = await authed("/v0/readiness?kitId=kit_desk_handset");
        expect(scoped.status).toBe(200);
        const kit = await authed("/v0/kits/kit_desk_handset");
        expect(kit.status).toBe(200);
        expect(((await kit.json()) as { publicAi: { configured: boolean } }).publicAi.configured).toBe(false);
      });
      // An API key alone is enough: the Worker mints a token for each call.
      await withEnv({ GEMINI_EPHEMERAL_TOKEN: value }, async () => {
        const body = (await (await authed("/v0/readiness")).json()) as { publicAi: { configured: boolean } };
        expect(body.publicAi.configured, String(value)).toBe(true);
      });
      // So is a pre-minted token alone.
      await withEnv({ GEMINI_API_KEY: value }, async () => {
        const body = (await (await authed("/v0/readiness")).json()) as { publicAi: { configured: boolean } };
        expect(body.publicAi.configured, String(value)).toBe(true);
      });
    }
    const configured = (await (await authed("/v0/readiness")).json()) as { publicAi: { configured: boolean } };
    expect(configured.publicAi.configured).toBe(true);
  });

  /** Removes Gemini secrets from the kit's Durable Object for one test, and puts them back. */
  async function withoutDoSecrets<T>(names: string[], run: () => Promise<T>): Promise<T> {
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    const saved = await runInDurableObject(stub, (instance) => {
      const raw = (instance as unknown as { env: Mutable }).env;
      const kept: Record<string, unknown> = {};
      for (const name of names) {
        if (name in raw) kept[name] = raw[name];
        delete raw[name];
      }
      return kept;
    });
    try {
      return await run();
    } finally {
      await runInDurableObject(stub, (instance) => {
        const raw = (instance as unknown as { env: Mutable }).env;
        for (const [name, value] of Object.entries(saved)) raw[name] = value;
      });
    }
  }

  it("refuses an opted-in call as not_configured without contacting Gemini when neither Gemini secret is set", async () => {
    await withoutDoSecrets(["GEMINI_EPHEMERAL_TOKEN", "GEMINI_API_KEY"], async () => {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      await readUntil(inbox, (message) => message.includes("socket_ready"));
      await offhookAndPump(socket, "intent_r7_unset");
      const seen = await readUntil(inbox, (message) => message.includes("not_configured"));
      expect(seen.join("")).not.toContain("hello_ok");
      expect(fake.clients).toHaveLength(0);
      expect(seenProviderUrls).toHaveLength(0);
      socket.close(1000, "done");
    });
  });

  it("opens the provider for a call with the API key alone, on the plain endpoint, with no credential in the URL", async () => {
    await withoutDoSecrets(["GEMINI_EPHEMERAL_TOKEN"], async () => {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      await readUntil(inbox, (message) => message.includes("socket_ready"));
      await offhookAndPump(socket, "intent_r7_keyed");
      const seen = await readUntil(inbox, (message) => message.includes("\"agentReady\":true"));
      expect(seen.join("")).toContain("hello_ok");
      // One provider connection, on the plain endpoint, and nothing secret in its URL or in anything sent to the kit.
      expect(fake.clients).toHaveLength(1);
      expect(seenProviderUrls).toHaveLength(1);
      expect(seenProviderUrls[0]).toBe(GEMINI_KEYED_WSS);
      expect(seenProviderUrls[0]).not.toContain("?");
      expect(seenProviderUrls[0]).not.toContain(API_KEY);
      expect(seen.join("")).not.toContain(API_KEY);
      // The first thing sent is the setup for the allowlisted model.
      expect(fake.clients[0]?.received[0]).toContain("\"model\":\"models/gemini-3.8-live\"");
      socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
      await readUntil(inbox, (message) => message.includes("\"type\":\"hangup\""));
      socket.close(1000, "done");
    });
  });

  it("ends the call as provider_auth_failed when Google refuses the API key at the upgrade", async () => {
    await withoutDoSecrets(["GEMINI_EPHEMERAL_TOKEN"], async () => {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("ready");
      // After the fake, so this answer wins: the upgrade itself is refused.
      network.use(http.get(GEMINI_KEYED_HTTPS, () => new HttpResponse(null, { status: 403 })));
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      await readUntil(inbox, (message) => message.includes("socket_ready"));
      await offhookAndPump(socket, "intent_r7_badkey");
      const seen = await readUntil(inbox, (message) => message.includes("provider_auth_failed"));
      expect(seen.join("")).not.toContain("\"agentReady\":true");
      expect(seen.join("")).not.toContain(API_KEY);
      expect(fake.clients).toHaveLength(0);
      socket.close(1000, "done");
    });
  });

  it("stores trimmed Play text and Gather promptText in definition_json, serves only after Apply, and rejects bad speech", async () => {
    const steps = [
      { id: "greet", type: "play", text: "  Hello from the front room.  ", nextStepId: "menu" },
      { id: "menu", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, promptText: "Press 1 for the desk.", nextStepId: "route" },
      { id: "route", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "bye" }], defaultStepId: "bye" },
      { id: "bye", type: "hangup", reason: "completed" },
    ];
    const saved = await post("/v0/flows", speechFlow(steps));
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ flowId: FLOW_ID, revision: 1, applied: false });
    const row = await env.CONFIG_DB.prepare("SELECT definition_json, applied FROM flow_revision WHERE flow_id = ? AND revision = 1")
      .bind(FLOW_ID)
      .first<{ definition_json: string; applied: number }>();
    expect(row?.applied).toBe(0);
    const stored = JSON.parse(row?.definition_json ?? "{}") as { steps: Record<string, unknown>[] };
    expect(stored.steps[0]).toEqual({ id: "greet", type: "play", text: "Hello from the front room.", nextStepId: "menu" });
    expect(stored.steps[1]?.promptText).toBe("Press 1 for the desk.");
    // A draft is never served.
    expect((await authed(`/v0/flows/${FLOW_ID}`)).status).toBe(404);
    expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 1 })).status).toBe(200);
    const served = (await (await authed(`/v0/flows/${FLOW_ID}`)).json()) as { flow: { steps: Record<string, unknown>[] } };
    expect(served.flow.steps[0]?.text).toBe("Hello from the front room.");

    const rejections: [unknown[], string][] = [
      [[{ id: "greet", type: "play", nextStepId: null }], "play_source_required"],
      [[{ id: "greet", type: "play", assetId: "asset_hello", text: "Hi", nextStepId: null }], "play_source_required"],
      [[{ id: "greet", type: "play", text: "   ", nextStepId: null }], "invalid_speech_text"],
      [[{ id: "greet", type: "play", text: "x".repeat(501), nextStepId: null }], "invalid_speech_text"],
      [[{ id: "greet", type: "play", text: "line\nbreak", nextStepId: null }], "invalid_speech_text"],
      [[{ id: "greet", type: "play", text: "bell\u0007", nextStepId: null }], "invalid_speech_text"],
      [[{ id: "menu", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, promptText: "", nextStepId: null }], "invalid_speech_text"],
    ];
    for (const [bad, code] of rejections) {
      const response = await post("/v0/flows", speechFlow(bad));
      expect(response.status, code).toBe(400);
      expect(((await response.json()) as { flowErrors: string[] }).flowErrors, code).toContain(code);
    }
    // 500 characters after trimming is accepted; an assetId-only Play still is.
    expect((await post("/v0/flows", speechFlow([{ id: "greet", type: "play", text: ` ${"y".repeat(500)} `, nextStepId: null }]))).status).toBe(201);
    expect((await post("/v0/flows", speechFlow([{ id: "greet", type: "play", assetId: "asset_hello", nextStepId: null }]))).status).toBe(201);
  });

  it("rejects self_reference on draft save and on Apply of a stored draft", async () => {
    const hang = { id: "bye", type: "hangup", reason: "completed" };
    const selfCases: unknown[][] = [
      [{ id: "loop", type: "play", text: "Again", nextStepId: "loop" }, hang],
      [{ id: "loop", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, nextStepId: "loop" }, hang],
      [{ id: "loop", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 60000, nextStepId: "loop" }, hang],
      [{ id: "loop", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "loop" }], defaultStepId: "bye" }, hang],
      [{ id: "loop", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "bye" }], defaultStepId: "loop" }, hang],
      [{ id: "loop", type: "dial", targetId: "kit_back_room", timeoutMs: 5000, onAnswerStepId: "loop", onNoAnswerStepId: null }, hang],
      [{ id: "loop", type: "dial", targetId: "kit_back_room", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: "loop" }, hang],
    ];
    for (const steps of selfCases) {
      const response = await post("/v0/flows", speechFlow(steps));
      expect(response.status, JSON.stringify(steps[0])).toBe(400);
      expect(((await response.json()) as { flowErrors: string[] }).flowErrors).toEqual(["self_reference"]);
    }
    // A self-referencing draft written before this rule (or by any other path) cannot be applied.
    await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES (?, 1, ?, ?, 0)")
      .bind(FLOW_ID, JSON.stringify(speechFlow(selfCases[0] ?? [])), new Date().toISOString())
      .run();
    const apply = await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 1 });
    expect(apply.status).toBe(400);
    expect(((await apply.json()) as { flowErrors: string[] }).flowErrors).toEqual(["self_reference"]);
    const still = await env.CONFIG_DB.prepare("SELECT applied FROM flow_revision WHERE flow_id = ? AND revision = 1").bind(FLOW_ID).first<{ applied: number }>();
    expect(still?.applied).toBe(0);
  });

  it("keeps built-in emergency Dial targets rejected and lets the owner's extra list only add numbers", async () => {
    const dial = (targetId: string) => speechFlow([{ id: "call", type: "dial", targetId, timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }]);
    for (const target of ["tel_911", "kit_112", "e999"]) {
      const response = await post("/v0/flows", dial(target));
      expect(response.status, target).toBe(400);
      expect(((await response.json()) as { flowErrors: string[] }).flowErrors).toEqual(["emergency_not_configurable_in_flow"]);
    }
    expect((await post("/v0/flows", dial("tel_5550199"))).status).toBe(201);
    await withEnv({ EMERGENCY_EXTRA_NUMBERS: "555-0199, +1 (800) 555 0100, not-a-number" }, async () => {
      for (const target of ["tel_5550199", "line_18005550100", "tel_911"]) {
        const response = await post("/v0/flows", dial(target));
        expect(response.status, target).toBe(400);
        expect(((await response.json()) as { flowErrors: string[] }).flowErrors).toEqual(["emergency_not_configurable_in_flow"]);
      }
      // A draft saved before the owner added the number cannot be applied afterwards.
      const latest = await env.CONFIG_DB.prepare("SELECT MAX(revision) AS revision FROM flow_revision WHERE flow_id = ?").bind(FLOW_ID).first<{ revision: number }>();
      const apply = await post(`/v0/flows/${FLOW_ID}/apply`, { revision: latest?.revision });
      expect(apply.status).toBe(400);
      expect(((await apply.json()) as { flowErrors: string[] }).flowErrors).toEqual(["emergency_not_configurable_in_flow"]);
    });
    // The extra list cannot remove a built-in: an "empty" or junk list still rejects 911.
    await withEnv({ EMERGENCY_EXTRA_NUMBERS: "-911, !112" }, async () => {
      expect((await post("/v0/flows", dial("tel_911"))).status).toBe(400);
      expect((await post("/v0/flows", dial("kit_112"))).status).toBe(400);
    });
  });

  it("synthesizes speech only from the APPLIED revision with Workers AI, caches it in R2, and fails closed when unbound", async () => {
    const calls: { model: string; input: Record<string, unknown> }[] = [];
    const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);
    const fakeAi = {
      run: async (model: string, input: Record<string, unknown>) => {
        calls.push({ model, input });
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(pcm.slice(0, 4));
            controller.enqueue(pcm.slice(4));
            controller.close();
          },
        });
      },
    };
    const steps = (text: string) => [
      { id: "greet", type: "play", text, nextStepId: "menu" },
      { id: "menu", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, promptText: "Press one.", nextStepId: null },
    ];
    await withEnv({ AI: fakeAi }, async () => {
      expect((await post("/v0/flows", speechFlow(steps("Applied greeting.")))).status).toBe(201);
      // Nothing applied yet: a draft is never spoken.
      expect((await post(`/v0/flows/${FLOW_ID}/steps/greet/speech`, {})).status).toBe(404);
      expect((await post(`/v0/flows/${FLOW_ID}/apply`, { revision: 1 })).status).toBe(200);
      expect((await post("/v0/flows", speechFlow(steps("Draft greeting, not applied.")))).status).toBe(201);

      const first = await post(`/v0/flows/${FLOW_ID}/steps/greet/speech`, {});
      expect(first.status).toBe(200);
      expect(first.headers.get("x-yy-audio-format")).toBe("pcm_s16le_24000");
      expect(first.headers.get("x-yy-flow-revision")).toBe("1");
      expect(first.headers.get("x-yy-speech-cache")).toBe("miss");
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(pcm);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.model).toBe("@cf/deepgram/aura-1");
      expect(calls[0]?.input).toMatchObject({ text: "Applied greeting.", encoding: "linear16", container: "none", sample_rate: 24000 });

      const second = await post(`/v0/flows/${FLOW_ID}/steps/greet/speech`, {});
      expect(second.headers.get("x-yy-speech-cache")).toBe("hit");
      expect(new Uint8Array(await second.arrayBuffer())).toEqual(pcm);
      expect(calls).toHaveLength(1);
      const cached = await env.TTS_CACHE.list({ prefix: "tts/v1/" });
      expect(cached.objects).toHaveLength(1);
      expect(cached.objects[0]?.key).toMatch(/^tts\/v1\/[0-9a-f]{64}\.pcm$/);
      expect(cached.objects[0]?.key).not.toContain("greeting");

      const prompt = await post(`/v0/flows/${FLOW_ID}/steps/menu/speech`, {});
      expect(prompt.status).toBe(200);
      expect(prompt.headers.get("x-yy-speech-source")).toBe("gather_prompt");
      expect(calls.at(-1)?.input.text).toBe("Press one.");
      expect(calls.some((call) => String(call.input.text).includes("Draft greeting"))).toBe(false);
      // Unauthenticated or cross-origin callers cannot spend.
      const anonymous = await workerFetch(`/v0/flows/${FLOW_ID}/steps/greet/speech`, { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1" } });
      expect(anonymous.status).toBe(401);
    });
    await withEnv({ AI: undefined }, async () => {
      const unbound = await post(`/v0/flows/${FLOW_ID}/steps/menu/speech`, {});
      expect(unbound.status).toBe(503);
      expect(await unbound.json()).toMatchObject({ error: "tts_unconfigured" });
    });
    await withEnv({ AI: { run: async () => { throw new Error("synthetic AI failure"); } } }, async () => {
      // Cache hit still serves without contacting AI.
      expect((await post(`/v0/flows/${FLOW_ID}/steps/greet/speech`, {})).status).toBe(200);
      await env.TTS_CACHE.delete((await env.TTS_CACHE.list({ prefix: "tts/" })).objects.map((object) => object.key));
      const failed = await post(`/v0/flows/${FLOW_ID}/steps/greet/speech`, {});
      expect(failed.status).toBe(502);
      expect(await failed.json()).toMatchObject({ error: "tts_failed" });
    });
  });
});

describe("dashboard read and step labels", () => {
  const BASE = {
    schemaVersion: "v0",
    flowId: "flow_agent_first_desk",
    name: "Agent first desk",
    revision: 1,
    entryStepId: "agent_entry",
  };
  const agent = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

  it("refuses the dashboard read without an operator session", async () => {
    const anonymous = await workerFetch("/v0/dashboard", {});
    expect(anonymous.status).toBe(401);
  });

  it("renames groups whose names match ignoring case before making names unique, so the migration cannot fail", async () => {
    const dedupe = migration8.slice(migration8.indexOf("-- dedupe:begin"), migration8.indexOf("-- dedupe:end"));
    expect(dedupe).toContain("CREATE UNIQUE INDEX");
    // The state of a database before 0008: no unique index, and names that differ only by case.
    await applySql("DROP INDEX kit_group_name");
    try {
      await applySql(`INSERT INTO kit_group (group_id, display_name, ring_policy) VALUES
        ('group_dup_a', 'Kitchen', 'one_idle_kit'), ('group_dup_b', 'KITCHEN', 'one_idle_kit'),
        ('group_dup_c', 'kitchen', 'one_idle_kit'), ('group_dup_d', 'Den', 'one_idle_kit')`);
      await applySql(dedupe);
      const rows = await env.CONFIG_DB.prepare("SELECT group_id, display_name FROM kit_group WHERE group_id LIKE 'group_dup_%' ORDER BY group_id").all();
      expect(rows.results).toEqual([
        { group_id: "group_dup_a", display_name: "Kitchen" },
        { group_id: "group_dup_b", display_name: "KITCHEN (2)" },
        { group_id: "group_dup_c", display_name: "kitchen (3)" },
        { group_id: "group_dup_d", display_name: "Den" },
      ]);
      expect((await env.CONFIG_DB.prepare("SELECT display_name FROM kit_group WHERE group_id = 'group_front_room'").first<{ display_name: string }>())?.display_name).toBe("Front Room");
      // The helper table is gone, and the index now holds.
      expect(await env.CONFIG_DB.prepare("SELECT name FROM sqlite_master WHERE name = 'group_name_fix_0008'").first()).toBeNull();
      await expect(applySql("INSERT INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_dup_e', 'kitCHEN', 'one_idle_kit')")).rejects.toThrow(/UNIQUE/);
    } finally {
      await applySql("DELETE FROM kit_group WHERE group_id LIKE 'group_dup_%'");
      await applySql("CREATE UNIQUE INDEX IF NOT EXISTS kit_group_name ON kit_group (lower(display_name))");
    }
  });

  it("picks a free name when the plain suffix is taken, and keeps renamed names within 40 characters", async () => {
    const dedupe = migration8.slice(migration8.indexOf("-- dedupe:begin"), migration8.indexOf("-- dedupe:end"));
    await applySql("DROP INDEX kit_group_name");
    try {
      // "Kitchen (2)" already exists, so the second "kitchen" cannot take it; a 38-character name has no room for " (2)".
      await applySql(`INSERT INTO kit_group (group_id, display_name, ring_policy) VALUES
        ('group_dup_a', 'Kitchen', 'one_idle_kit'), ('group_dup_b', 'kitchen', 'one_idle_kit'),
        ('group_dup_c', 'Kitchen (2)', 'one_idle_kit'), ('group_dup_d', 'LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL', 'one_idle_kit'),
        ('group_dup_e', 'llllllllllllllllllllllllllllllllllllll', 'one_idle_kit')`);
      await applySql(dedupe);
      const rows = (await env.CONFIG_DB.prepare("SELECT group_id, display_name FROM kit_group WHERE group_id LIKE 'group_dup_%' ORDER BY group_id").all<{ group_id: string; display_name: string }>()).results;
      const name = (id: string) => rows.find((row) => row.group_id === id)?.display_name ?? "";
      expect(name("group_dup_a")).toBe("Kitchen");
      expect(name("group_dup_c")).toBe("Kitchen (2)");
      expect(name("group_dup_b")).toMatch(/^kitchen \(2-\d+\)$/);
      expect(name("group_dup_d")).toBe("LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL");
      expect(name("group_dup_e")).toBe("llllllllllllllllllllllllllllllllllll (2)");
      for (const row of rows) expect([...row.display_name].length, row.display_name).toBeLessThanOrEqual(40);
      const keys = rows.map((row) => row.display_name.toLowerCase());
      expect(new Set(keys).size).toBe(keys.length);
    } finally {
      await applySql("DELETE FROM kit_group WHERE group_id LIKE 'group_dup_%'");
      await applySql("CREATE UNIQUE INDEX IF NOT EXISTS kit_group_name ON kit_group (lower(display_name))");
    }
  });

  it("stores a ring time and a version on a new group and refuses a second group with the same name, ignoring case", async () => {
    await applySql("INSERT INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_w2_probe', 'W2 Probe', 'all_idle_kits')");
    const row = await env.CONFIG_DB.prepare("SELECT ring_seconds, version FROM kit_group WHERE group_id = 'group_w2_probe'").first<{ ring_seconds: number; version: number }>();
    try {
      expect(row).toEqual({ ring_seconds: 30, version: 1 });
      await expect(applySql("INSERT INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_w2_twin', 'w2 probe', 'all_idle_kits')")).rejects.toThrow(/UNIQUE/);
    } finally {
      await applySql("DELETE FROM kit_group WHERE group_id IN ('group_w2_probe', 'group_w2_twin')");
    }
  });

  it("lists kits, groups, flows, prompts, and readiness in one read", async () => {
    const response = await authed("/v0/dashboard");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      contractRevision: number;
      groups: { groupId: string; kitCount: number; ringPolicy: string }[];
      kits: { kitId: string; deviceCredential: boolean; assignment: { flowId: string; revision: number; entryType: string } | null; presence: { status: string } }[];
      flows: { flowId: string; applied: { revision: number; steps: unknown[] }; draft: unknown }[];
      prompts: { promptId: string; text: string }[];
      readiness: { kit: unknown; emergency: { ready: boolean } };
    };
    expect(body.contractRevision).toBe(CONTRACT_REVISION);
    // Migration 0008 stores the whole-group rule, and with the group ring route in place the read reports it.
    const stored = await env.CONFIG_DB.prepare("SELECT ring_policy FROM kit_group WHERE group_id = 'group_front_room'").first<{ ring_policy: string }>();
    expect(stored?.ring_policy).toBe("all_idle_kits");
    expect(body.groups).toEqual([{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 1 }]);
    expect(body.kits).toHaveLength(1);
    expect(body.kits[0]).toMatchObject({
      kitId: "kit_desk_handset",
      deviceCredential: true,
      assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
    });
    expect(typeof body.kits[0]?.presence.status).toBe("string");
    expect(body.flows).toHaveLength(1);
    expect(body.flows[0]).toMatchObject({ flowId: "flow_agent_first_desk", applied: { revision: 1 }, draft: null });
    expect(body.prompts.map((prompt) => prompt.promptId)).toEqual(["prompt_adult_desk"]);
    expect(body.readiness.kit).toBeNull();
    expect(body.readiness.emergency.ready).toBe(false);
    // The read never carries a credential, a session, or a bootstrap value.
    const text = JSON.stringify(body);
    expect(text).not.toContain(deviceToken);
    expect(text).not.toContain(BOOTSTRAP);
    expect(text).not.toContain("password");
  });

  it("stores a step label in a draft, shows it as the pending draft, and serves it after Apply", async () => {
    const edited = await post("/v0/flows", { ...BASE, baseRevision: 1, steps: [{ ...agent, label: "  Front desk agent " }] });
    expect(edited.status).toBe(201);
    const pending = (await (await authed("/v0/dashboard")).json()) as {
      flows: { applied: { revision: number; steps: { label?: string }[] }; draft: { revision: number; steps: { label?: string }[] } | null }[];
    };
    expect(pending.flows[0]?.applied.revision).toBe(1);
    expect(pending.flows[0]?.applied.steps[0]?.label).toBeUndefined();
    expect(pending.flows[0]?.draft).toMatchObject({ revision: 2, steps: [{ label: "Front desk agent" }] });
    expect((await post("/v0/flows/flow_agent_first_desk/apply", { revision: 2 })).status).toBe(200);
    const applied = (await (await authed("/v0/dashboard")).json()) as {
      kits: { assignment: { revision: number } }[];
      flows: { applied: { revision: number; steps: { label?: string }[] }; draft: unknown }[];
    };
    expect(applied.flows[0]).toMatchObject({ applied: { revision: 2, steps: [{ label: "Front desk agent" }] }, draft: null });
    expect(applied.kits[0]?.assignment.revision).toBe(2);
  });

  it("rejects a label that is empty, too long, multi-line, or a URL", async () => {
    for (const label of ["", "   ", "x".repeat(41), "two\nlines", "https://example.invalid/x", 7]) {
      const refused = await post("/v0/flows", { ...BASE, steps: [{ ...agent, label }] });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_message", flowErrors: ["invalid_label"] });
    }
  });
});

describe("group routes (W3, W4)", () => {
  type Group = { groupId: string; displayName: string; ringPolicy: string; ringSeconds: number; version: number; kitCount: number };

  async function create(displayName: unknown): Promise<{ status: number; body: { group?: Group; error?: string } }> {
    const response = await post("/v0/groups", { displayName });
    return { status: response.status, body: (await response.json()) as { group?: Group; error?: string } };
  }

  async function made(displayName: string): Promise<Group> {
    const created = await create(displayName);
    if (!created.body.group) throw new Error(`group not created: ${created.body.error}`);
    return created.body.group;
  }

  async function remove(group: Group): Promise<void> {
    const current = await env.CONFIG_DB.prepare("SELECT version FROM kit_group WHERE group_id = ?").bind(group.groupId).first<{ version: number }>();
    if (current) await post(`/v0/groups/${group.groupId}/delete`, { baseVersion: current.version });
  }

  async function groupOf(kitId: string): Promise<string | undefined> {
    return (await env.CONFIG_DB.prepare("SELECT group_id FROM kit WHERE kit_id = ?").bind(kitId).first<{ group_id: string }>())?.group_id;
  }

  it("refuses every group route without an operator session or without the request header", async () => {
    for (const [path, body] of [
      ["/v0/groups", { displayName: "Nope" }],
      ["/v0/groups/group_front_room", { baseVersion: 1, ringSeconds: 20 }],
      ["/v0/groups/group_front_room/delete", { baseVersion: 1 }],
      ["/v0/kits/kit_desk_handset/group", { groupId: "group_front_room" }],
    ] as const) {
      const anonymous = await workerFetch(path, { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(anonymous.status, path).toBe(401);
      const noHeader = await workerFetch(path, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie }, body: JSON.stringify(body) });
      expect(noHeader.status, path).toBe(401);
    }
    const groups = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_group").first<{ count: number }>();
    expect(groups?.count).toBe(1);
  });

  it("reports that this Worker can edit groups", async () => {
    const body = (await (await authed("/v0/dashboard")).json()) as { groupEditing?: boolean; groupRing?: boolean };
    expect(body.groupEditing).toBe(true);
  });

  it("creates an empty group with a Worker-made id, the whole-group rule, and a 30 second ring", async () => {
    const created = await create("  Kitchen   phones ");
    expect(created.status).toBe(201);
    expect(created.body.group).toMatchObject({ displayName: "Kitchen phones", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 0 });
    expect(created.body.group?.groupId).toMatch(/^group_[0-9a-f]{16}$/);
    const listed = (await (await authed("/v0/dashboard")).json()) as { groups: Group[] };
    expect(listed.groups.map((group) => group.displayName).sort()).toEqual(["Front Room", "Kitchen phones"]);
    await remove(created.body.group as Group);
  });

  it("refuses a bad, taken, or emergency-like name and creates nothing", async () => {
    expect(await create("   ")).toMatchObject({ status: 400, body: { error: "invalid_group_name" } });
    expect(await create(42)).toMatchObject({ status: 400, body: { error: "invalid_group_name" } });
    expect(await create("x".repeat(41))).toMatchObject({ status: 400, body: { error: "invalid_group_name" } });
    expect(await create("front  room")).toMatchObject({ status: 409, body: { error: "group_name_taken" } });
    for (const name of ["911", "Call 9-1-1", "Emergency", "Police line", "Fire Department"]) {
      expect(await create(name), name).toMatchObject({ status: 400, body: { error: "emergency_name_refused" } });
    }
    const groups = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_group").first<{ count: number }>();
    expect(groups?.count).toBe(1);
  });

  it("stops at twelve groups", async () => {
    const extra: Group[] = [];
    for (let index = 2; index <= 12; index += 1) extra.push(await made(`Room ${index + 20}`));
    expect(await create("One too many")).toMatchObject({ status: 409, body: { error: "group_limit" } });
    for (const group of extra) await remove(group);
    const groups = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_group").first<{ count: number }>();
    expect(groups?.count).toBe(1);
  });

  it("applies a rename and a ring time together and bumps the version", async () => {
    const group = await made("Garage");
    const response = await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, displayName: "Garage phones", ringSeconds: 15 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ unchanged: false, group: { groupId: group.groupId, displayName: "Garage phones", ringSeconds: 15, version: 2, ringPolicy: "all_idle_kits" } });
    // Only one field: the other is kept.
    const timeOnly = await post(`/v0/groups/${group.groupId}`, { baseVersion: 2, ringSeconds: 20 });
    expect(await timeOnly.json()).toMatchObject({ unchanged: false, group: { displayName: "Garage phones", ringSeconds: 20, version: 3 } });
    await remove(group);
  });

  it("keeps the version when nothing differs and lets a group keep its own name", async () => {
    const group = await made("Porch");
    const same = await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, displayName: "Porch", ringSeconds: 30 });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ unchanged: true, group: { version: 1 } });
    await remove(group);
  });

  it("refuses an edit made on an old version and stores none of it", async () => {
    const group = await made("Attic");
    await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, ringSeconds: 20 });
    const stale = await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, displayName: "Late edit" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "version_conflict", currentVersion: 2 });
    const row = await env.CONFIG_DB.prepare("SELECT display_name, ring_seconds, version FROM kit_group WHERE group_id = ?").bind(group.groupId).first();
    expect(row).toEqual({ display_name: "Attic", ring_seconds: 20, version: 2 });
    await remove(group);
  });

  it("refuses a ring time out of range, another group's name, an emergency-like name, a ring policy, and a bad body", async () => {
    const group = await made("Cellar");
    const edit = async (body: unknown) => {
      const response = await post(`/v0/groups/${group.groupId}`, body);
      return { status: response.status, error: ((await response.json()) as { error?: string }).error };
    };
    for (const ringSeconds of [9, 31, 35, 12.5, "30"]) {
      expect(await edit({ baseVersion: 1, ringSeconds }), String(ringSeconds)).toEqual({ status: 400, error: "ring_seconds_out_of_range" });
    }
    expect(await edit({ baseVersion: 1, displayName: "FRONT ROOM" })).toEqual({ status: 409, error: "group_name_taken" });
    expect(await edit({ baseVersion: 1, displayName: "Police" })).toEqual({ status: 400, error: "emergency_name_refused" });
    expect(await edit({ baseVersion: 1, ringPolicy: "one_idle_kit" })).toEqual({ status: 400, error: "invalid_message" });
    expect(await edit({ ringSeconds: 20 })).toEqual({ status: 400, error: "invalid_message" });
    expect(await edit({ baseVersion: 0, ringSeconds: 20 })).toEqual({ status: 400, error: "invalid_message" });
    const missing = await post("/v0/groups/group_nowhere", { baseVersion: 1, ringSeconds: 20 });
    expect(missing.status).toBe(404);
    // Says what is missing, so a client can tell it from the catch-all 404 of a Worker without this route.
    expect(await missing.json()).toMatchObject({ error: "not_found", missing: "group" });
    const row = await env.CONFIG_DB.prepare("SELECT display_name, ring_policy, ring_seconds, version FROM kit_group WHERE group_id = ?").bind(group.groupId).first();
    expect(row).toEqual({ display_name: "Cellar", ring_policy: "all_idle_kits", ring_seconds: 30, version: 1 });
    await remove(group);
  });

  it("moves a phone to another group without touching its flow, and back", async () => {
    const group = await made("Upstairs");
    const before = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = 'kit_desk_handset'").first<{ flow_id: string }>();
    const moved = await post("/v0/kits/kit_desk_handset/group", { groupId: group.groupId });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ kitId: "kit_desk_handset", groupId: group.groupId, unchanged: false });
    expect(await groupOf("kit_desk_handset")).toBe(group.groupId);
    const after = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = 'kit_desk_handset'").first<{ flow_id: string }>();
    expect(after).toEqual(before);
    const listed = (await (await authed("/v0/dashboard")).json()) as { groups: Group[]; kits: { kitId: string; groupId: string }[] };
    expect(listed.groups.find((item) => item.groupId === group.groupId)?.kitCount).toBe(1);
    expect(listed.groups.find((item) => item.groupId === "group_front_room")?.kitCount).toBe(0);
    expect(listed.kits.find((kit) => kit.kitId === "kit_desk_handset")?.groupId).toBe(group.groupId);
    const again = await post("/v0/kits/kit_desk_handset/group", { groupId: group.groupId });
    expect(await again.json()).toMatchObject({ unchanged: true });
    const back = await post("/v0/kits/kit_desk_handset/group", { groupId: "group_front_room" });
    expect(await back.json()).toMatchObject({ groupId: "group_front_room", unchanged: false });
    await remove(group);
  });

  it("says which of the phone or the group is missing on a move, and moves nothing", async () => {
    const noKit = await post("/v0/kits/kit_nowhere/group", { groupId: "group_front_room" });
    expect(noKit.status).toBe(404);
    expect(await noKit.json()).toMatchObject({ error: "not_found", missing: "kit" });
    const noGroup = await post("/v0/kits/kit_desk_handset/group", { groupId: "group_nowhere" });
    expect(noGroup.status).toBe(404);
    expect(await noGroup.json()).toMatchObject({ error: "not_found", missing: "group" });
    for (const body of [{}, { groupId: 7 }, { groupId: "Not An Id" }]) {
      expect((await post("/v0/kits/kit_desk_handset/group", body)).status).toBe(400);
    }
    expect(await groupOf("kit_desk_handset")).toBe("group_front_room");
  });

  it("deletes only an empty group, on its current version, and never the last one", async () => {
    const group = await made("Spare");
    const remove409 = async (groupId: string, baseVersion: number) => {
      const response = await post(`/v0/groups/${groupId}/delete`, { baseVersion });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    expect(await remove409("group_front_room", 1)).toMatchObject({ status: 409, body: { error: "group_not_empty" } });
    expect(await remove409(group.groupId, 7)).toMatchObject({ status: 409, body: { error: "version_conflict", currentVersion: 1 } });
    expect((await post(`/v0/groups/${group.groupId}/delete`, {})).status).toBe(400);
    expect(await remove409(group.groupId, 1)).toMatchObject({ status: 200, body: { groupId: group.groupId, deleted: true } });
    expect(await remove409(group.groupId, 1)).toMatchObject({ status: 404, body: { error: "not_found", missing: "group" } });
    expect(await remove409("group_front_room", 1)).toMatchObject({ status: 409, body: { error: "group_not_empty" } });
    expect(await groupOf("kit_desk_handset")).toBe("group_front_room");
  });

  it("refuses to delete the last group even when it has no phones", async () => {
    // While any phone exists the last group is never empty. Set the phones aside in a renamed table so the rule
    // behind "group not empty" can be reached, then put everything back.
    const only = await made("Only");
    await env.CONFIG_DB.prepare("ALTER TABLE kit RENAME TO kit_parked").run();
    await env.CONFIG_DB.prepare("CREATE TABLE kit (kit_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, group_id TEXT NOT NULL)").run();
    try {
      const first = await post("/v0/groups/group_front_room/delete", { baseVersion: 1 });
      expect(first.status).toBe(200);
      const last = await post(`/v0/groups/${only.groupId}/delete`, { baseVersion: 1 });
      expect(last.status).toBe(409);
      expect(await last.json()).toMatchObject({ error: "last_group" });
    } finally {
      await env.CONFIG_DB.prepare("DROP TABLE kit").run();
      await env.CONFIG_DB.prepare("ALTER TABLE kit_parked RENAME TO kit").run();
      await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_front_room', 'Front Room', 'all_idle_kits')").run();
      await remove(only);
    }
    expect(await groupOf("kit_desk_handset")).toBe("group_front_room");
  });

  it("records content-free events for group changes and a move, with no group name", async () => {
    const group = await made("Secret Hideout");
    await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, ringSeconds: 20 });
    try {
      expect((await post("/v0/kits/kit_desk_handset/group", { groupId: group.groupId })).status).toBe(200);
    } finally {
      await post("/v0/kits/kit_desk_handset/group", { groupId: "group_front_room" });
    }
    await remove(group);
    const names = ["group_created", "group_updated", "group_deleted", "kit_moved"];
    const rows = await env.CONFIG_DB.prepare(`SELECT * FROM operational_record WHERE event_name IN (${names.map(() => "?").join(", ")})`).bind(...names).all();
    expect(new Set(rows.results.map((row) => row.event_name))).toEqual(new Set(names));
    expect(JSON.stringify(rows.results)).not.toContain("Hideout");
  });

  it("refuses a ring policy on create, and stores nothing", async () => {
    const response = await post("/v0/groups", { displayName: "Policy probe", ringPolicy: "one_idle_kit" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_message" });
    const stored = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_group WHERE display_name = 'Policy probe'").first<{ count: number }>();
    expect(stored?.count).toBe(0);
  });

  it("lets one of two creates at once take a name", async () => {
    const both = await Promise.all([create("Twin name"), create("twin NAME")]);
    try {
      expect(both.map((result) => result.status).sort()).toEqual([201, 409]);
      expect(both.find((result) => result.status === 409)?.body.error).toBe("group_name_taken");
    } finally {
      for (const result of both) if (result.body.group) await remove(result.body.group);
    }
  });

  it("lets one of two edits made on the same version through", async () => {
    const group = await made("Twice edited");
    try {
      const both = await Promise.all([15, 20].map((ringSeconds) => post(`/v0/groups/${group.groupId}`, { baseVersion: 1, ringSeconds })));
      expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
      const refused = (await both.find((response) => response.status === 409)!.json()) as { error: string; currentVersion: number };
      expect(refused).toMatchObject({ error: "version_conflict", currentVersion: 2 });
    } finally {
      await remove(group);
    }
  });

  it("reports a database failure as a server error, not as a taken name", async () => {
    await env.CONFIG_DB.prepare("CREATE TRIGGER group_insert_fails BEFORE INSERT ON kit_group BEGIN SELECT RAISE(ABORT, 'disk trouble'); END").run();
    try {
      const response = await post("/v0/groups", { displayName: "Unlucky" });
      expect(response.status).toBeGreaterThanOrEqual(500);
    } finally {
      await env.CONFIG_DB.prepare("DROP TRIGGER group_insert_fails").run();
    }
  });
});

describe("ring a whole group (W5)", () => {
  type RingReply = { outcome: string; retry: boolean; ringId?: string; deadline?: number; rang: string[]; skipped: { kitId: string; why: string }[] };
  let serial = 0;

  beforeEach(async () => {
    // The desk handset takes real calls in these tests, which needs its AI switch on.
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
  });

  /** A fresh group holding the desk handset (which can take a call) and `extra` more connected phones. */
  async function ringGroup(extra: number): Promise<{
    groupId: string;
    desk: WebSocket;
    deskInbox: ReturnType<typeof collect>;
    others: { kitId: string; socket: WebSocket; inbox: ReturnType<typeof collect> }[];
    done: () => Promise<void>;
  }> {
    serial += 1;
    const created = (await (await post("/v0/groups", { displayName: `Ring group ${serial}` })).json()) as { group: { groupId: string } };
    const groupId = created.group.groupId;
    await post("/v0/kits/kit_desk_handset/group", { groupId });
    const desk = await openDevice(deviceToken);
    const deskInbox = collect(desk);
    admit(desk);
    await readUntil(deskInbox, (message) => message.includes("socket_ready"));
    const others: { kitId: string; socket: WebSocket; inbox: ReturnType<typeof collect> }[] = [];
    for (let index = 0; index < extra; index += 1) {
      // "kit_w5" sorts after "kit_desk_handset", so the desk handset is first in id order.
      const kitId = `kit_w5_${serial}_${index}`;
      await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, ?, ?, 0, 'adult')").bind(kitId, `W5 ${index}`, groupId).run();
      const token = ((await (await post(`/v0/kits/${kitId}/device-credential`, {})).json()) as { token: string }).token;
      const socket = await openDevice(token);
      const inbox = collect(socket);
      admit(socket, 1);
      await readUntil(inbox, (message) => message.includes("socket_ready"));
      others.push({ kitId, socket, inbox });
    }
    const done = async () => {
      desk.close(1000, "done");
      for (const other of others) other.socket.close(1000, "done");
      await post(`/v0/groups/${groupId}/ring/cancel`, {});
      await post("/v0/kits/kit_desk_handset/group", { groupId: "group_front_room" });
      await env.CONFIG_DB.prepare("DELETE FROM kit_credential WHERE kit_id LIKE ?").bind(`kit_w5_${serial}_%`).run();
      await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id LIKE ?").bind(`kit_w5_${serial}_%`).run();
      await env.CONFIG_DB.prepare("DELETE FROM kit_group WHERE group_id = ?").bind(groupId).run();
    };
    return { groupId, desk, deskInbox, others, done };
  }

  async function ring(groupId: string): Promise<RingReply> {
    const response = await post(`/v0/groups/${groupId}/ring`, {});
    expect(response.status).toBe(200);
    return (await response.json()) as RingReply;
  }

  function ringMessage(messages: string[]): unknown {
    return JSON.parse(messages.find((message) => message.includes('"type":"ring"')) ?? "{}");
  }

  async function ringOf(kitId: string): Promise<string | false> {
    const view = await env.KIT_PRESENCE.getByName(kitId).getPublicState(kitId);
    return view.ok && view.state.ring;
  }

  async function withdrawals(): Promise<number> {
    const row = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operational_record WHERE event_name = 'ring_withdrawn_elsewhere'").first<{ count: number }>();
    return row?.count ?? 0;
  }

  /** Waits until the answering phone has finished telling the others to stop, which it does after its own answer. */
  async function withdrawalDone(before: number): Promise<void> {
    for (let tries = 0; tries < 400; tries += 1) {
      if ((await withdrawals()) > before) return;
      await delay(10);
    }
    throw new Error("the answered ring was never withdrawn from the other phones");
  }

  it("reports that this Worker can ring a whole group, and refuses the routes without a session", async () => {
    const body = (await (await authed("/v0/dashboard")).json()) as { groupRing?: boolean };
    expect(body.groupRing).toBe(true);
    for (const path of ["/v0/groups/group_front_room/ring", "/v0/groups/group_front_room/ring/cancel"]) {
      const anonymous = await workerFetch(path, { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" }, body: "{}" });
      expect(anonymous.status, path).toBe(401);
    }
    for (const path of ["/v0/groups/group_nowhere/ring", "/v0/groups/group_nowhere/ring/cancel"]) {
      const missing = await post(path, {});
      expect(missing.status, path).toBe(404);
      expect(await missing.json(), path).toMatchObject({ error: "not_found", missing: "group" });
    }
  });

  it("rings every connected phone with one ring id for the group's ring time, and skips an offline phone", async () => {
    const group = await ringGroup(2);
    try {
      // A third phone that never connected.
      await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, 'W5 offline', ?, 0, 'adult')").bind(`kit_w5_${serial}_z`, group.groupId).run();
      await post(`/v0/groups/${group.groupId}`, { baseVersion: 1, ringSeconds: 15 });
      const before = Date.now();
      const reply = await ring(group.groupId);
      expect(reply).toMatchObject({ outcome: "ringing", retry: false });
      expect(reply.rang).toEqual(["kit_desk_handset", ...group.others.map((other) => other.kitId)]);
      expect(reply.skipped).toEqual([{ kitId: `kit_w5_${serial}_z`, why: "offline" }]);
      expect((reply.deadline ?? 0) - before).toBeGreaterThanOrEqual(15_000);
      expect((reply.deadline ?? 0) - Date.now()).toBeLessThanOrEqual(15_000);
      const expected = { v: 0, type: "ring", ringId: reply.ringId, deadline: reply.deadline };
      expect(ringMessage(await readUntil(group.deskInbox, (message) => message.includes('"type":"ring"')))).toEqual(expected);
      for (const other of group.others) {
        expect(ringMessage(await readUntil(other.inbox, (message) => message.includes('"type":"ring"')))).toEqual(expected);
      }
      // Nothing retries: a second ring finds every phone already ringing and rings nothing.
      const again = await ring(group.groupId);
      expect(again.outcome).toBe("no_answer");
      expect(again.rang).toEqual([]);
      expect(again.ringId).toBeUndefined();
    } finally {
      await group.done();
    }
  });

  it("does not ring a phone that is in a call: it is sent nothing and keeps its call", async () => {
    installFake("silent");
    const group = await ringGroup(1);
    try {
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_busy");
      await readUntil(group.deskInbox, (message) => message.includes("hello_ok") && message.includes("intent_w5_busy"));
      const reply = await ring(group.groupId);
      expect(reply.outcome).toBe("ringing");
      expect(reply.rang).toEqual([group.others[0]?.kitId]);
      expect(reply.skipped).toEqual([{ kitId: "kit_desk_handset", why: "in_use" }]);
      await readUntil(group.others[0]!.inbox, (message) => message.includes('"type":"ring"'));
      // The phone in the call was sent no ring and has none on record.
      group.desk.send(JSON.stringify({ v: 0, type: "ping", nonce: "w5-busy-barrier" }));
      const tail = await readUntil(group.deskInbox, (message) => message.includes("w5-busy-barrier"));
      expect(tail.some((message) => message.includes('"type":"ring"'))).toBe(false);
      const deskView = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
      expect(deskView.ok && deskView.state.ring).toBe("none");
      expect(deskView.ok && deskView.state.session).not.toBeNull();
    } finally {
      await group.done();
    }
  });

  it("stops the other phones when one picks up, by the shared ring id", async () => {
    installFake("silent");
    const group = await ringGroup(2);
    try {
      const reply = await ring(group.groupId);
      expect(reply.rang).toHaveLength(3);
      for (const other of group.others) await readUntil(other.inbox, (message) => message.includes('"type":"ring"'));
      await readUntil(group.deskInbox, (message) => message.includes('"type":"ring"'));
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_answer");
      await readUntil(group.deskInbox, (message) => message.includes("hello_ok") && message.includes("intent_w5_answer"));
      for (const other of group.others) {
        const cancelled = await readUntil(other.inbox, (message) => message.includes("ring_cancel"));
        expect(JSON.parse(cancelled.find((message) => message.includes("ring_cancel")) ?? "{}")).toEqual({
          v: 0,
          type: "ring_cancel",
          ringId: reply.ringId,
          reason: "answered_elsewhere",
        });
        expect(await ringOf(other.kitId)).toBe("none");
      }
      // The answering phone is not sent ring_cancel for its own ring.
      group.desk.send(JSON.stringify({ v: 0, type: "ping", nonce: "w5-answer-barrier" }));
      const tail = await readUntil(group.deskInbox, (message) => message.includes("w5-answer-barrier"));
      expect(tail.some((message) => message.includes("ring_cancel"))).toBe(false);
    } finally {
      await group.done();
    }
  });

  it("still stops a phone that was moved to another group while it was ringing", async () => {
    installFake("silent");
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      const reply = await ring(group.groupId);
      await readUntil(other.inbox, (message) => message.includes('"type":"ring"'));
      const moved = await post(`/v0/kits/${other.kitId}/group`, { groupId: "group_front_room" });
      expect(await moved.json()).toMatchObject({ unchanged: false });
      // The move does not stop the ring that is already sounding.
      expect(await ringOf(other.kitId)).toBe("offered");
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_moved");
      const cancelled = await readUntil(other.inbox, (message) => message.includes("ring_cancel"));
      expect(JSON.parse(cancelled.find((message) => message.includes("ring_cancel")) ?? "{}")).toMatchObject({ ringId: reply.ringId, reason: "answered_elsewhere" });
      expect(await ringOf(other.kitId)).toBe("none");
    } finally {
      await group.done();
    }
  });

  it("leaves a different, later ring alone when the earlier one is answered", async () => {
    installFake("silent");
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      await ring(group.groupId);
      await readUntil(other.inbox, (message) => message.includes('"type":"ring"'));
      // The other phone's ring is withdrawn and it is then offered a different ring.
      await post(`/v0/kits/${other.kitId}/ring/cancel`, {});
      await readUntil(other.inbox, (message) => message.includes("ring_cancel"));
      const later = await env.KIT_PRESENCE.getByName(other.kitId).operatorOfferRing(other.kitId, "ring_w5_later", Date.now() + 30_000);
      expect(later.ok).toBe(true);
      const before = await withdrawals();
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_scoped");
      await readUntil(group.deskInbox, (message) => message.includes("hello_ok") && message.includes("intent_w5_scoped"));
      // The desk handset has now told its peers to drop the answered ring. The later ring is a different one.
      await withdrawalDone(before);
      expect(await ringOf(other.kitId)).toBe("offered");
    } finally {
      await group.done();
    }
  });

  it("rings one phone only for a group still stored as one_idle_kit, moving on past a phone in use", async () => {
    const group = await ringGroup(2);
    try {
      await env.CONFIG_DB.prepare("UPDATE kit_group SET ring_policy = 'one_idle_kit' WHERE group_id = ?").bind(group.groupId).run();
      const first = await ring(group.groupId);
      expect(first).toMatchObject({ outcome: "ringing", rang: ["kit_desk_handset"], skipped: [] });
      // The desk handset now has a ring, so the next phone in id order is the one rung.
      const second = await ring(group.groupId);
      expect(second.rang).toEqual([group.others[0]?.kitId]);
      expect(second.skipped).toEqual([{ kitId: "kit_desk_handset", why: "in_use" }]);
      expect(await ringOf(group.others[1]!.kitId)).toBe("none");
    } finally {
      await group.done();
    }
  });

  it("leaves another ring in the group alone when a group ring that reached one phone is answered", async () => {
    installFake("silent");
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      // The other phone already has a ring of its own, so the group ring reaches the desk handset alone.
      expect((await env.KIT_PRESENCE.getByName(other.kitId).operatorOfferRing(other.kitId, "ring_w5_unrelated", Date.now() + 30_000)).ok).toBe(true);
      const reply = await ring(group.groupId);
      expect(reply).toMatchObject({ rang: ["kit_desk_handset"], skipped: [{ kitId: other.kitId, why: "in_use" }] });
      const before = await withdrawals();
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_alone");
      await readUntil(group.deskInbox, (message) => message.includes("hello_ok") && message.includes("intent_w5_alone"));
      await withdrawalDone(before);
      expect(await ringOf(other.kitId)).toBe("offered");
    } finally {
      await group.done();
    }
  });

  it("does not ring a phone whose offer arrives after another phone answered that ring", async () => {
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      const stub = env.KIT_PRESENCE.getByName(other.kitId);
      // The withdrawal overtakes the offer.
      expect((await stub.operatorCancelRing(other.kitId, "answered_elsewhere", "ring_w5_late")).ok).toBe(false);
      expect(await stub.operatorOfferRing(other.kitId, "ring_w5_late", Date.now() + 30_000, ["kit_desk_handset"])).toMatchObject({ ok: false, error: "busy" });
      expect(await ringOf(other.kitId)).toBe("none");
      // Only that ring is declined. The next one rings.
      expect((await stub.operatorOfferRing(other.kitId, "ring_w5_next", Date.now() + 30_000, [])).ok).toBe(true);
    } finally {
      await group.done();
    }
  });

  it("stops a phone at the ring's own deadline when the withdrawal never reaches it", async () => {
    installFake("silent");
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      // The same ring on both phones, but the desk handset does not know the other phone has it: the state a
      // failed withdrawal leaves behind.
      const deadline = Date.now() + 1_500;
      expect((await env.KIT_PRESENCE.getByName("kit_desk_handset").operatorOfferRing("kit_desk_handset", "ring_w5_lost", deadline, [])).ok).toBe(true);
      expect((await env.KIT_PRESENCE.getByName(other.kitId).operatorOfferRing(other.kitId, "ring_w5_lost", deadline, ["kit_desk_handset"])).ok).toBe(true);
      const before = await withdrawals();
      emitProvider(JSON.stringify({ setupComplete: {} }));
      await offhookAndPump(group.desk, "intent_w5_lost");
      await withdrawalDone(before);
      expect(await ringOf(other.kitId)).toBe("offered");
      const stopped = await readUntil(other.inbox, (message) => message.includes("ring_cancel"));
      expect(JSON.parse(stopped.find((message) => message.includes("ring_cancel")) ?? "{}")).toMatchObject({ ringId: "ring_w5_lost", reason: "no_answer" });
      expect(await ringOf(other.kitId)).toBe("none");
    } finally {
      await group.done();
    }
  });

  it("on cancel, also stops a phone that was moved out of the group while it was ringing", async () => {
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      const reply = await ring(group.groupId);
      await readUntil(other.inbox, (message) => message.includes('"type":"ring"'));
      await post(`/v0/kits/${other.kitId}/group`, { groupId: "group_front_room" });
      const cancelled = await post(`/v0/groups/${group.groupId}/ring/cancel`, {});
      expect(await cancelled.json()).toMatchObject({ cancelled: ["kit_desk_handset", other.kitId] });
      const told = await readUntil(other.inbox, (message) => message.includes("ring_cancel"));
      expect(JSON.parse(told.find((message) => message.includes("ring_cancel")) ?? "{}")).toMatchObject({ ringId: reply.ringId, reason: "cancelled" });
      expect(await ringOf(other.kitId)).toBe("none");
    } finally {
      await group.done();
    }
  });

  it("on cancel, does not follow a ring another group started: that group's other phones keep ringing", async () => {
    const group = await ringGroup(1);
    const other = group.others[0]!;
    try {
      const reply = await ring(group.groupId);
      expect(reply.rang).toEqual(["kit_desk_handset", other.kitId]);
      await readUntil(other.inbox, (message) => message.includes('"type":"ring"'));
      // The other phone moves to Front Room while still ringing for this group. Cancelling Front Room's ring stops
      // that phone, but must not reach back and stop this group's ring on the desk handset.
      await post(`/v0/kits/${other.kitId}/group`, { groupId: "group_front_room" });
      const cancelled = await post("/v0/groups/group_front_room/ring/cancel", {});
      expect(await cancelled.json()).toMatchObject({ cancelled: [other.kitId] });
      expect(await ringOf(other.kitId)).toBe("none");
      expect(await ringOf("kit_desk_handset")).toBe("offered");
    } finally {
      await group.done();
    }
  });

  it("refuses to ring a group over the size limit, and refuses a move into a full group", async () => {
    const big = (await (await post("/v0/groups", { displayName: "Too many phones" })).json()) as { group: { groupId: string } };
    const groupId = big.group.groupId;
    try {
      for (let index = 0; index < 64; index += 1) {
        await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES (?, ?, ?, 0, 'adult')").bind(`kit_w5_big_${index}`, `Big ${index}`, groupId).run();
      }
      const full = await post("/v0/kits/kit_desk_handset/group", { groupId });
      expect(full.status).toBe(409);
      expect(await full.json()).toMatchObject({ error: "group_full" });
      expect((await env.CONFIG_DB.prepare("SELECT group_id FROM kit WHERE kit_id = 'kit_desk_handset'").first<{ group_id: string }>())?.group_id).toBe("group_front_room");
      // At the limit a ring is still taken; every phone here is offline.
      expect(await ring(groupId)).toMatchObject({ outcome: "no_answer", rang: [] });
      await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_w5_big_over', 'Big over', ?, 0, 'adult')").bind(groupId).run();
      const refused = await post(`/v0/groups/${groupId}/ring`, {});
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "group_too_large", maxPhones: 64 });
    } finally {
      await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id LIKE 'kit_w5_big_%'").run();
      await env.CONFIG_DB.prepare("DELETE FROM kit_group WHERE group_id = ?").bind(groupId).run();
    }
  });

  it("rings nothing in an empty group, and withdraws a whole group's ring on cancel", async () => {
    const empty = (await (await post("/v0/groups", { displayName: "Empty ring group" })).json()) as { group: { groupId: string; version: number } };
    expect(await ring(empty.group.groupId)).toMatchObject({ outcome: "no_answer", rang: [], skipped: [], retry: false });
    await post(`/v0/groups/${empty.group.groupId}/delete`, { baseVersion: empty.group.version });
    const group = await ringGroup(1);
    try {
      const reply = await ring(group.groupId);
      expect(reply.rang).toHaveLength(2);
      const cancelled = await post(`/v0/groups/${group.groupId}/ring/cancel`, {});
      expect(await cancelled.json()).toMatchObject({ cancelled: ["kit_desk_handset", group.others[0]?.kitId] });
      const told = await readUntil(group.others[0]!.inbox, (message) => message.includes("ring_cancel"));
      expect(JSON.parse(told.find((message) => message.includes("ring_cancel")) ?? "{}")).toMatchObject({ ringId: reply.ringId, reason: "cancelled" });
      expect(await ringOf("kit_desk_handset")).toBe("none");
      expect(await ringOf(group.others[0]!.kitId)).toBe("none");
    } finally {
      await group.done();
    }
  });
});

describe("adding a phone (POST /v0/kits)", () => {
  type NewKit = { kitId: string; displayName: string; groupId: string; flowId: string; audience: string; deviceCredential: boolean };
  const FLOW = "flow_agent_first_desk";
  const GROUP = "group_front_room";

  async function add(body: Record<string, unknown>): Promise<{ status: number; body: { kit?: NewKit; error?: string; missing?: string } }> {
    const response = await post("/v0/kits", body);
    return { status: response.status, body: (await response.json()) as { kit?: NewKit; error?: string; missing?: string } };
  }

  async function kitCount(): Promise<number> {
    return (await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit").first<{ count: number }>())?.count ?? -1;
  }

  async function assignmentCount(): Promise<number> {
    return (await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_assignment").first<{ count: number }>())?.count ?? -1;
  }

  async function flowRevisionCount(): Promise<number> {
    return (await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM flow_revision").first<{ count: number }>())?.count ?? -1;
  }

  it("refuses without an operator session or without the request header, and adds nothing", async () => {
    const body = JSON.stringify({ displayName: "Kitchen phone", groupId: GROUP, flowId: FLOW });
    const anonymous = await workerFetch("/v0/kits", { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" }, body });
    expect(anonymous.status).toBe(401);
    const noHeader = await workerFetch("/v0/kits", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie }, body });
    expect(noHeader.status).toBe(401);
    const otherOrigin = await workerFetch("/v0/kits", { method: "POST", headers: { origin: "https://evil.example", [CSRF_HEADER]: "1", "content-type": "application/json", cookie }, body });
    expect(otherOrigin.status).toBe(401);
    expect(await kitCount()).toBe(1);
    expect(await flowRevisionCount()).toBe(1);
  });

  it("reports that this Worker can add phones", async () => {
    const body = (await (await authed("/v0/dashboard")).json()) as { kitCreation?: boolean };
    expect(body.kitCreation).toBe(true);
  });

  it("adds a phone with a Worker-made id, its flow, AI off and no credential, and lists it", async () => {
    const before = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 1")
      .bind(FLOW)
      .first<{ definition_json: string }>();
    const created = await add({ displayName: "  Kitchen   phone ", groupId: GROUP, flowId: FLOW });
    expect(created.status).toBe(201);
    expect(created.body.kit).toMatchObject({ displayName: "Kitchen phone", groupId: GROUP, audience: "unknown", deviceCredential: false });
    const kitId = created.body.kit?.kitId ?? "";
    const flowId = created.body.kit?.flowId ?? "";
    expect(kitId).toMatch(/^kit_[0-9a-f]{16}$/);
    expect(flowId).toMatch(/^flow_[0-9a-f]{16}$/);
    expect(flowId).not.toBe(FLOW);
    const stored = await env.CONFIG_DB.prepare("SELECT ai_opt_in, audience FROM kit WHERE kit_id = ?").bind(kitId).first<{ ai_opt_in: number; audience: string }>();
    expect(stored).toEqual({ ai_opt_in: 0, audience: "unknown" });
    const copy = await env.CONFIG_DB.prepare("SELECT revision, applied, definition_json FROM flow_revision WHERE flow_id = ?")
      .bind(flowId)
      .all<{ revision: number; applied: number; definition_json: string }>();
    expect(copy.results).toHaveLength(1);
    expect(copy.results[0]).toMatchObject({ revision: 1, applied: 1 });
    expect(JSON.parse(copy.results[0]?.definition_json ?? "{}")).toMatchObject({ flowId, revision: 1, name: "Agent first desk" });
    const source = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = 1")
      .bind(FLOW)
      .first<{ definition_json: string }>();
    expect(source?.definition_json).toBe(before?.definition_json);
    const desk = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = 'kit_desk_handset'").first<{ flow_id: string }>();
    expect(desk?.flow_id).toBe(FLOW);
    const listed = (await (await authed("/v0/dashboard")).json()) as {
      kits: { kitId: string; displayName: string; deviceCredential: boolean; assignment: { flowId: string } | null; presence: { presence: string } }[];
      groups: { groupId: string; kitCount: number }[];
    };
    const row = listed.kits.find((kit) => kit.kitId === kitId);
    expect(row).toMatchObject({ displayName: "Kitchen phone", deviceCredential: false, assignment: { flowId }, presence: { presence: "never_observed" } });
    expect(listed.kits.find((kit) => kit.kitId === "kit_desk_handset")?.assignment?.flowId).toBe(FLOW);
    expect(listed.groups.find((group) => group.groupId === GROUP)?.kitCount).toBe(2);
  });

  it("stores the adult audience only when asked; AI calls switch on for either phone with the provider-terms tick", async () => {
    const adult = await add({ displayName: "Study phone", groupId: GROUP, flowId: FLOW, adultsOnly: true });
    expect(adult.body.kit?.audience).toBe("adult");
    expect((await post(`/v0/kits/${adult.body.kit?.kitId}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const unknown = await add({ displayName: "Hall phone", groupId: GROUP, flowId: FLOW, adultsOnly: false });
    expect(unknown.body.kit?.audience).toBe("unknown");
    expect((await post(`/v0/kits/${unknown.body.kit?.kitId}/ai-opt-in`, { optedIn: true })).status).toBe(400);
    expect((await post(`/v0/kits/${unknown.body.kit?.kitId}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    expect(await add({ displayName: "Odd phone", groupId: GROUP, flowId: FLOW, adultsOnly: "yes" })).toMatchObject({ status: 400, body: { error: "invalid_message" } });
  });

  it("refuses a bad, taken or emergency-like name and adds nothing", async () => {
    expect(await add({ displayName: "   ", groupId: GROUP, flowId: FLOW })).toMatchObject({ status: 400, body: { error: "invalid_kit_name" } });
    expect(await add({ displayName: 7, groupId: GROUP, flowId: FLOW })).toMatchObject({ status: 400, body: { error: "invalid_kit_name" } });
    expect(await add({ displayName: "x".repeat(41), groupId: GROUP, flowId: FLOW })).toMatchObject({ status: 400, body: { error: "invalid_kit_name" } });
    expect(await add({ displayName: "desk  HANDSET", groupId: GROUP, flowId: FLOW })).toMatchObject({ status: 409, body: { error: "kit_name_taken" } });
    for (const name of ["911", "Call 9-1-1", "Emergency phone", "Police line"]) {
      expect(await add({ displayName: name, groupId: GROUP, flowId: FLOW }), name).toMatchObject({ status: 400, body: { error: "emergency_name_refused" } });
    }
    expect(await kitCount()).toBe(1);
    expect(await assignmentCount()).toBe(1);
    expect(await flowRevisionCount()).toBe(1);
  });

  it("refuses a missing group, a missing or unapplied flow, and a malformed body, and adds nothing", async () => {
    expect(await add({ displayName: "Lost phone", groupId: "group_nowhere", flowId: FLOW })).toMatchObject({ status: 404, body: { error: "not_found", missing: "group" } });
    expect(await add({ displayName: "Lost phone", groupId: GROUP, flowId: "flow_nowhere" })).toMatchObject({ status: 404, body: { error: "not_found", missing: "flow" } });
    await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_draft_only', 1, '{}', ?, 0)")
      .bind(new Date().toISOString())
      .run();
    try {
      expect(await add({ displayName: "Lost phone", groupId: GROUP, flowId: "flow_draft_only" })).toMatchObject({ status: 404, body: { missing: "flow" } });
    } finally {
      await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = 'flow_draft_only'").run();
    }
    for (const body of [{ displayName: "Lost phone", flowId: FLOW }, { displayName: "Lost phone", groupId: GROUP }, { displayName: "Lost phone", groupId: "Front Room", flowId: FLOW }]) {
      expect(await add(body)).toMatchObject({ status: 400, body: { error: "invalid_message" } });
    }
    expect(await kitCount()).toBe(1);
    expect(await assignmentCount()).toBe(1);
    expect(await flowRevisionCount()).toBe(1);
  });

  it("stops at a full group and at the Worker's phone limit", async () => {
    const fill = env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES (?, ?, ?, 0)");
    await env.CONFIG_DB.batch(Array.from({ length: 63 }, (_, index) => fill.bind(`kit_fill_${index}`, `Fill ${index}`, GROUP)));
    expect(await add({ displayName: "One too many", groupId: GROUP, flowId: FLOW })).toMatchObject({ status: 409, body: { error: "group_full" } });
    const other = (await (await post("/v0/groups", { displayName: "Overflow room" })).json()) as { group: { groupId: string; version: number } };
    try {
      expect(await add({ displayName: "One too many", groupId: other.group.groupId, flowId: FLOW })).toMatchObject({ status: 409, body: { error: "kit_limit" } });
      expect(await kitCount()).toBe(64);
      expect(await flowRevisionCount()).toBe(1);
    } finally {
      await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id LIKE 'kit_fill_%'").run();
      await post(`/v0/groups/${other.group.groupId}/delete`, { baseVersion: other.group.version });
    }
  });

  it("never lets two adds of the same name both land", async () => {
    const both = await Promise.all([add({ displayName: "Twin phone", groupId: GROUP, flowId: FLOW }), add({ displayName: "twin phone", groupId: GROUP, flowId: FLOW })]);
    expect(both.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(await kitCount()).toBe(2);
  });

  it("logs only the event and the new kit id, never the name or a token", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const created = await add({ displayName: "Garden phone", groupId: GROUP, flowId: FLOW });
    const kitId = created.body.kit?.kitId ?? "";
    const minted = (await (await post(`/v0/kits/${kitId}/device-credential`, {})).json()) as { token: string };
    vi.restoreAllMocks();
    const kitLines = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "kit_created");
    expect(kitLines).toHaveLength(1);
    expect(Object.keys(kitLines[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(kitLines[0]?.kitId).toBe(kitId);
    const text = lines.join("\n");
    expect(text).not.toContain("Garden phone");
    expect(text).not.toContain(minted.token);
  });

  it("gives the new phone a setup credential it can connect with, after which it reads as set up", async () => {
    const created = await add({ displayName: "Porch phone", groupId: GROUP, flowId: FLOW });
    const kitId = created.body.kit?.kitId ?? "";
    // The dashboard's "never linked" mint: no kit has connected yet, so the condition passes.
    const minted = await post(`/v0/kits/${kitId}/device-credential`, { onlyIfNeverConnected: true });
    expect(minted.status).toBe(201);
    const { token, generation } = (await minted.json()) as { token: string; generation: number };
    expect(generation).toBe(1);
    const socket = await openDevice(token);
    const inbox = collect(socket);
    admit(socket, generation);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_porch" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const listed = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; deviceCredential: boolean; presence: { presence: string } }[] };
    expect(listed.kits.find((kit) => kit.kitId === kitId)).toMatchObject({ deviceCredential: true, presence: { presence: "fresh" } });
    // The Desk Handset was not touched.
    const desk = listed.kits.find((kit) => kit.kitId === "kit_desk_handset");
    expect(desk?.deviceCredential).toBe(true);
    // A page that still thinks no kit has connected cannot cut this one off: nothing is replaced.
    const stale = await post(`/v0/kits/${kitId}/device-credential`, { onlyIfNeverConnected: true });
    expect(stale.status).toBe(409);
    const refused = (await stale.json()) as { error?: string; token?: string };
    expect(refused.error).toBe("kit_connected");
    expect(refused.token).toBeUndefined();
    const kept = await env.CONFIG_DB.prepare("SELECT generation FROM kit_credential WHERE kit_id = ?").bind(kitId).first<{ generation: number }>();
    expect(kept?.generation).toBe(generation);
    // The owner's confirmed replace sends no condition, and replaces it.
    const replaced = await post(`/v0/kits/${kitId}/device-credential`, {});
    expect(replaced.status).toBe(201);
    expect(((await replaced.json()) as { generation: number }).generation).toBe(generation + 1);
    socket.close(1000, "done");
  });

  it("refuses a conditional setup code for a phone whose kit connected and has gone offline (stale)", async () => {
    const created = await add({ displayName: "Shed phone", groupId: GROUP, flowId: FLOW });
    const kitId = created.body.kit?.kitId ?? "";
    const minted = await post(`/v0/kits/${kitId}/device-credential`, {});
    const { token, generation } = (await minted.json()) as { token: string; generation: number };
    const socket = await openDevice(token);
    const inbox = collect(socket);
    admit(socket, generation);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_shed" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve()));
    socket.close(1000, "unplugged");
    await closed;
    // Let the ping deadline pass, so the kit object marks the phone stale as it does for an unplugged kit.
    const stub = env.KIT_PRESENCE.getByName(kitId);
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { presenceDeadline?: number };
      parsed.presenceDeadline = Date.now() - 1_000;
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    await runDurableObjectAlarm(stub);
    const read = await stub.getPublicState(kitId);
    expect(read.state.presence).toBe("stale");
    const refused = await post(`/v0/kits/${kitId}/device-credential`, { onlyIfNeverConnected: true });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { error?: string; token?: string };
    expect(body).toMatchObject({ error: "kit_connected" });
    expect(body.token).toBeUndefined();
    const kept = await env.CONFIG_DB.prepare("SELECT generation FROM kit_credential WHERE kit_id = ?").bind(kitId).first<{ generation: number }>();
    expect(kept?.generation).toBe(generation);
  });

  it("replaces nothing and says so when the kit object's presence cannot be read", async () => {
    const created = await add({ displayName: "Loft phone", groupId: GROUP, flowId: FLOW });
    const kitId = created.body.kit?.kitId ?? "";
    // The kit object does not answer: a stand-in binding whose presence read throws.
    const failing = {
      ...env,
      KIT_PRESENCE: {
        getByName: () => ({
          getPublicState: async () => {
            throw new Error("kit object unavailable");
          },
        }),
      },
    } as unknown as typeof env;
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://operators.invalid/v0/kits/${kitId}/device-credential`, {
        method: "POST",
        headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie, "cf-connecting-ip": "203.0.113.1" },
        body: JSON.stringify({ onlyIfNeverConnected: true }),
      }),
      failing,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: string; token?: string };
    expect(body).toMatchObject({ error: "presence_unknown" });
    expect(body.token).toBeUndefined();
    const stored = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_credential WHERE kit_id = ?").bind(kitId).first<{ count: number }>();
    expect(stored?.count).toBe(0);
  });

  it("refuses a setup-code condition that is not true or false, and replaces nothing", async () => {
    const created = await add({ displayName: "Attic phone", groupId: GROUP, flowId: FLOW });
    const kitId = created.body.kit?.kitId ?? "";
    const refused = await post(`/v0/kits/${kitId}/device-credential`, { onlyIfNeverConnected: "yes" });
    expect(refused.status).toBe(400);
    const stored = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM kit_credential WHERE kit_id = ?").bind(kitId).first<{ count: number }>();
    expect(stored?.count).toBe(0);
  });
});

describe("renaming a phone (POST /v0/kits/:kitId/name)", () => {
  const KIT = "kit_desk_handset";

  afterEach(async () => {
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = 'Desk Handset', capture_opt_in = 0, capture_notice_confirmed_at = NULL WHERE kit_id = ?").bind(KIT).run();
  });

  async function renamedCount(): Promise<number> {
    return (await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM operational_record WHERE event_name = 'kit_renamed'").first<{ n: number }>())?.n ?? -1;
  }

  async function rename(kitId: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await post(`/v0/kits/${kitId}/name`, body as Record<string, unknown>);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  async function nameOf(kitId: string): Promise<string | undefined> {
    return (await env.CONFIG_DB.prepare("SELECT display_name FROM kit WHERE kit_id = ?").bind(kitId).first<{ display_name: string }>())?.display_name;
  }

  /** Everything about a phone except its name, so a test can say a rename left it all as it was. */
  async function everythingElse(kitId: string): Promise<unknown> {
    const kit = await env.CONFIG_DB.prepare("SELECT * FROM kit WHERE kit_id = ?").bind(kitId).first<Record<string, unknown>>();
    const { display_name: _name, ...rest } = kit ?? {};
    const credential = await env.CONFIG_DB.prepare("SELECT * FROM kit_credential WHERE kit_id = ? ORDER BY generation").bind(kitId).all();
    const assignment = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = ?").bind(kitId).first();
    const flows = await env.CONFIG_DB.prepare("SELECT flow_id, revision, applied, definition_json FROM flow_revision ORDER BY flow_id, revision").all();
    const groups = await env.CONFIG_DB.prepare("SELECT * FROM kit_group ORDER BY group_id").all();
    return { kit: rest, credential: credential.results, assignment, flows: flows.results, groups: groups.results };
  }

  it("reports that this Worker can rename phones", async () => {
    const body = (await (await authed("/v0/dashboard")).json()) as { kitRename?: boolean };
    expect(body.kitRename).toBe(true);
  });

  it("renames only the name: the id, credential, group, flow, AI and recording switches stay", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_rename_other', 'Rename Other', 'group_front_room', 0, 'unknown')").run();
    expect((await post(`/v0/kits/${KIT}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    expect((await post(`/v0/kits/${KIT}/capture`, { enabled: true, noticePosted: true })).status).toBe(200);
    // The desk handset already has a device credential from the suite's setup; the comparison covers it.
    const before = await everythingElse(KIT);
    const otherBefore = await everythingElse("kit_rename_other");

    const renamed = await rename(KIT, { displayName: "  Study   desk " });
    expect(renamed).toMatchObject({ status: 200, body: { kitId: KIT, displayName: "Study desk", unchanged: false } });
    expect(await nameOf(KIT)).toBe("Study desk");
    expect(await everythingElse(KIT)).toEqual(before);
    expect(await everythingElse("kit_rename_other")).toEqual(otherBefore);
    expect(await nameOf("kit_rename_other")).toBe("Rename Other");
    const listed = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; displayName: string }[] };
    expect(listed.kits.find((kit) => kit.kitId === KIT)?.displayName).toBe("Study desk");
  });

  it("lets a phone keep its own name in another case, and says when nothing changed", async () => {
    const current = (await nameOf(KIT)) ?? "";
    const recase = await rename(KIT, { displayName: current.toUpperCase() });
    expect(recase).toMatchObject({ status: 200, body: { displayName: current.toUpperCase(), unchanged: false } });
    expect(await nameOf(KIT)).toBe(current.toUpperCase());
    const same = await rename(KIT, { displayName: current.toUpperCase() });
    expect(same).toMatchObject({ status: 200, body: { unchanged: true } });
  });

  it("refuses every name the add-phone route refuses, and changes nothing", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_rename_taken', 'Garage Phone', 'group_front_room', 0, 'unknown')").run();
    const before = await nameOf(KIT);
    const audited = await renamedCount();
    for (const bad of ["   ", 7, null, "x".repeat(41), "bad\u0007name"]) {
      expect(await rename(KIT, { displayName: bad }), String(bad)).toMatchObject({ status: 400, body: { error: "invalid_kit_name" } });
    }
    expect(await rename(KIT, {})).toMatchObject({ status: 400, body: { error: "invalid_kit_name" } });
    expect(await rename(KIT, { displayName: "garage  PHONE" })).toMatchObject({ status: 409, body: { error: "kit_name_taken" } });
    for (const name of ["911", "Call 9-1-1", "Emergency phone", "Police line"]) {
      expect(await rename(KIT, { displayName: name }), name).toMatchObject({ status: 400, body: { error: "emergency_name_refused" } });
    }
    const notObject = await post(`/v0/kits/${KIT}/name`, ["Study desk"] as unknown as Record<string, unknown>);
    expect(notObject.status).toBe(400);
    expect(await nameOf(KIT)).toBe(before);
    expect(await renamedCount()).toBe(audited);
  });

  it("answers 404 for an unknown phone", async () => {
    expect(await rename("kit_missing", { displayName: "Anything" })).toMatchObject({ status: 404, body: { error: "not_found", missing: "kit" } });
  });

  it("refuses without a session, from another origin, or without the request header", async () => {
    const before = await nameOf(KIT);
    const body = JSON.stringify({ displayName: "Sneaky name" });
    const anonymous = await workerFetch(`/v0/kits/${KIT}/name`, { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" }, body });
    expect(anonymous.status).toBe(401);
    const otherOrigin = await workerFetch(`/v0/kits/${KIT}/name`, { method: "POST", headers: { origin: "https://evil.example", [CSRF_HEADER]: "1", "content-type": "application/json", cookie }, body });
    expect(otherOrigin.status).toBe(401);
    const noHeader = await workerFetch(`/v0/kits/${KIT}/name`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", cookie }, body });
    expect(noHeader.status).toBe(401);
    expect(await nameOf(KIT)).toBe(before);
  });

  it("logs only the event and the kit id, never the old or new name", async () => {
    const before = (await nameOf(KIT)) ?? "";
    const audited = await renamedCount();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      expect((await rename(KIT, { displayName: "Secret attic" })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "kit_renamed");
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0] ?? {}).sort()).toEqual(["at", "event", "kitId"]);
    expect(events[0]?.kitId).toBe(KIT);
    const text = lines.join("\n");
    expect(text).not.toContain("Secret attic");
    expect(text).not.toContain(before);
    expect(await renamedCount()).toBe(audited + 1);
  });

  it("never lets two phones be renamed to the same name at once", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) VALUES ('kit_rename_twin', 'Twin B', 'group_front_room', 0, 'unknown')").run();
    const both = await Promise.all([rename(KIT, { displayName: "Twin name" }), rename("kit_rename_twin", { displayName: "twin NAME" })]);
    expect(both.map((result) => result.status).sort()).toEqual([200, 409]);
  });
});

describe("recording a call (step 4: store audio, and delete it)", () => {
  const KIT = "kit_desk_handset";
  const bucket = (env as unknown as { CALL_CAPTURE: R2Bucket }).CALL_CAPTURE;
  interface Row {
    call_id: string;
    kit_id: string;
    started_at: number;
    ended_at: number | null;
    duration_ms: number | null;
    status: string;
    audio_bytes: number | null;
    expires_at: number;
  }
  const rows = async (): Promise<Row[]> => (await env.CONFIG_DB.prepare("SELECT * FROM call_capture ORDER BY started_at, call_id").all<Row>()).results;
  const keys = async (): Promise<string[]> => (await bucket.list({ prefix: "calls/" })).objects.map((object) => object.key).sort();
  const setSwitch = (enabled: boolean, kitId = KIT) =>
    env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = ? WHERE kit_id = ?").bind(enabled ? 1 : 0, kitId).run();
  /** Waits until the Durable Object has stored or abandoned the recording of the call that just ended. */
  const stored = (): Promise<void> =>
    runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => (instance as unknown as { link: { captureDone: Promise<void> } }).link.captureDone);
  const del = (path: string, headers: Record<string, string> = { origin: ORIGIN, [CSRF_HEADER]: "1", cookie }) =>
    workerFetch(path, { method: "DELETE", headers });
  /** Runs with the Durable Object's capture bucket replaced, as a failing bucket or none at all. */
  async function withObjectBucket<T>(replacement: unknown, run: () => Promise<T>): Promise<T> {
    const stub = env.KIT_PRESENCE.getByName(KIT);
    const swap = (value: unknown) =>
      runInDurableObject(stub, (instance) => {
        const holder = (instance as unknown as { env: Record<string, unknown> }).env;
        const before = holder.CALL_CAPTURE;
        if (value === undefined) delete holder.CALL_CAPTURE;
        else holder.CALL_CAPTURE = value;
        return before;
      });
    await swap(replacement);
    try {
      return await run();
    } finally {
      await swap(bucket);
    }
  }
  /** The real bucket, except that a write to a key matching `refuse` fails. */
  const failingBucket = (refuse: RegExp): R2Bucket =>
    ({
      put: (key: string, value: ArrayBuffer | ArrayBufferView | ReadableStream | string | null, options?: R2PutOptions) => {
        if (!refuse.test(key)) return bucket.put(key, value, options);
        if (value instanceof ReadableStream) void value.cancel().catch(() => undefined);
        return Promise.reject(new Error("synthetic write failure"));
      },
      get: (key: string) => bucket.get(key),
      head: (key: string) => bucket.head(key),
      list: (options?: R2ListOptions) => bucket.list(options),
      delete: (key: string | string[]) => bucket.delete(key),
    }) as unknown as R2Bucket;
  const withBucket = (replacement: R2Bucket): Env => ({ ...(env as unknown as Record<string, unknown>), CALL_CAPTURE: replacement }) as unknown as Env;
  /** One call from pick-up to hang-up: the fake's first audio comes down, one caller frame goes up. */
  async function oneCall(intentId: string, during?: () => Promise<void>, uplink?: Uint8Array): Promise<void> {
    const { fake, socket, inbox } = await readyCall(intentId);
    await nudgeProvider(socket, inbox, 0, uplink);
    await waitFor(() => fake.clients[0]?.received.some((item) => item.includes("audio/pcm;rate=16000")) ?? false);
    await during?.();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await stored();
    socket.close(1000, "done");
  }
  /** The linear sample a stored μ-law byte stands for. Mixing is checked after this quantization. */
  const q = (sample: number): number => mulawToLinear(linearToMulaw(sample));
  const samplesOf = (wav: ArrayBuffer): Int16Array => {
    const bytes = new Uint8Array(wav).subarray(CAPTURE_WAV_HEADER_BYTES);
    const out = new Int16Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) out[i] = mulawToLinear(bytes[i] ?? 0);
    return out;
  };
  const mulawFill = (samples: number, value: number): Uint8Array => new Uint8Array(samples).fill(linearToMulaw(value));
  /** A bit-by-bit CRC-32, written apart from the Worker's table version, as 8 lowercase hex characters. */
  const plainCrc = (bytes: Uint8Array): string => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
  };
  const tone = (samples: number, value: number): Uint8Array => new Uint8Array(new Int16Array(samples).fill(value).buffer);
  /** A 24 kHz sine with a linear fade on the last `fade` samples. `dbfs` is the RMS of the body. */
  const pcmFade24 = (body: number, fade: number, dbfs: number, hz = 200): Uint8Array => {
    const peak = 32768 * 10 ** (dbfs / 20) * Math.SQRT2;
    const pcm = new Int16Array(body + fade);
    for (let i = 0; i < pcm.length; i += 1) {
      const env = i < body ? 1 : 1 - (i - body) / Math.max(1, fade);
      pcm[i] = Math.round(peak * env * Math.sin((2 * Math.PI * hz * i) / 24_000));
    }
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  /** A 24 kHz sine, the rate `addDownlink` resamples. `dbfs` is the RMS level. */
  const pcmSine24 = (samples: number, dbfs: number, hz = 200): Uint8Array => {
    const peak = 32768 * 10 ** (dbfs / 20) * Math.SQRT2;
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(peak * Math.sin((2 * Math.PI * hz * i) / 24_000));
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  /** Positive-going zero crossings. A sine of `hz` over one second crosses about `hz` times. */
  const crossings = (samples: ArrayLike<number>, start: number, end: number): number => {
    let count = 0;
    let prev = samples[start] ?? 0;
    for (let i = start + 1; i < end; i += 1) {
      const sample = samples[i] ?? 0;
      if (prev <= 0 && sample > 0) count += 1;
      prev = sample;
    }
    return count;
  };
  /** A sine as pcm_s16le bytes. `dbfs` is the RMS level. 200 Hz fits an integer number of cycles in a 10 ms block. */
  const pcmSine = (samples: number, dbfs: number, hz = 200): Uint8Array => {
    const peak = 32768 * 10 ** (dbfs / 20) * Math.SQRT2;
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(peak * Math.sin((2 * Math.PI * hz * i) / 16_000));
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  /** Same sine, with `peak` as the sample amplitude rather than an RMS level. */
  const pcmPeak = (samples: number, peak: number, hz = 200): Uint8Array => {
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(peak * Math.sin((2 * Math.PI * hz * i) / 16_000));
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  const rmsDb = (samples: ArrayLike<number>, start: number, end: number): number => {
    let sum = 0;
    for (let i = start; i < end; i += 1) {
      const sample = samples[i] ?? 0;
      sum += sample * sample;
    }
    return 20 * Math.log10(Math.sqrt(sum / (end - start)) / 32768);
  };
  /** A 200 Hz tone under a 4 Hz syllable envelope. `depth` 0 is steady; 1 fades to silence between syllables. */
  const pcmModulated = (samples: number, dbfs: number, depth: number, rate: number): Uint8Array => {
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) {
      const env = 1 - depth + depth * (0.5 - 0.5 * Math.cos((2 * Math.PI * 4 * i) / rate));
      pcm[i] = Math.round(4096 * env * Math.sin((2 * Math.PI * 200 * i) / rate));
    }
    let sum = 0;
    for (const sample of pcm) sum += sample * sample;
    const gain = (32768 * 10 ** (dbfs / 20)) / Math.sqrt(sum / samples);
    for (let i = 0; i < samples; i += 1) {
      const value = Math.round((pcm[i] ?? 0) * gain);
      pcm[i] = value > 32767 ? 32767 : value < -32768 ? -32768 : value;
    }
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  /** A 200 Hz tone whose amplitude wanders, scaled so the whole buffer's RMS is `dbfs`. */
  const pcmSpeech = (samples: number, dbfs: number): Uint8Array => {
    const pcm = new Int16Array(samples);
    for (let i = 0; i < samples; i += 1) {
      const wobble = 0.85 + 0.15 * Math.sin((2 * Math.PI * 5 * i) / 16_000);
      pcm[i] = Math.round(4096 * wobble * Math.sin((2 * Math.PI * 200 * i) / 16_000));
    }
    let sum = 0;
    for (const sample of pcm) sum += sample * sample;
    const gain = (32768 * 10 ** (dbfs / 20)) / Math.sqrt(sum / samples);
    for (let i = 0; i < samples; i += 1) pcm[i] = Math.round((pcm[i] ?? 0) * gain);
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  };
  const pcmOf = (bytes: Uint8Array): Int16Array => new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  /** One recording. Every part is stamped with its own time, and the WAV is what was stored. */
  const recorded = async (
    parts: { uplink?: Uint8Array; downlink?: Uint8Array; at: number }[],
    startedAt: number,
    endedAt: number,
  ): Promise<Int16Array> => {
    const recorder = startCapture(env, KIT, startedAt);
    for (const part of parts) {
      if (part.uplink) recorder!.addUplink(part.uplink, part.at);
      if (part.downlink) recorder!.addDownlink(part.downlink, part.at);
    }
    await finishCapture(env, recorder!, endedAt);
    return samplesOf(await (await bucket.get(`calls/${KIT}/${recorder!.callId}/audio.wav`))!.arrayBuffer());
  };
  /** A 44-byte PCM WAV, the shape the deployed recorder writes until this branch. */
  function pcmWav(samples: number, value: number): Uint8Array {
    const dataBytes = samples * 2;
    const out = new Uint8Array(44 + dataBytes);
    const view = new DataView(out.buffer);
    const ascii = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i);
    };
    ascii(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    ascii(8, "WAVE");
    ascii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16_000, true);
    view.setUint32(28, 32_000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, "data");
    view.setUint32(40, dataBytes, true);
    for (let i = 0; i < samples; i += 1) view.setInt16(44 + i * 2, value, true);
    return out;
  }
  /** The fields `captureWavHeader` writes, read back from the stored object. */
  function expectMulawWav(wav: ArrayBuffer, samples?: number): void {
    const view = new DataView(wav);
    const text = (offset: number, length: number) => new TextDecoder().decode(wav.slice(offset, offset + length));
    expect(text(0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
    expect(text(8, 4)).toBe("WAVE");
    expect(text(12, 4)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(18);
    expect(view.getUint16(20, true)).toBe(7);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(16_000);
    expect(view.getUint16(32, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(8);
    expect(view.getUint16(36, true)).toBe(0);
    expect(text(38, 4)).toBe("fact");
    expect(view.getUint32(42, true)).toBe(4);
    const dataBytes = view.getUint32(54, true);
    expect(view.getUint32(46, true)).toBe(dataBytes);
    expect(dataBytes).toBe(wav.byteLength - CAPTURE_WAV_HEADER_BYTES);
    if (samples !== undefined) expect(dataBytes).toBe(samples);
    expect(text(50, 4)).toBe("data");
  }

  beforeAll(async () => {
    await applySql(migration11);
  });

  afterAll(async () => {
    await env.CONFIG_DB.prepare("DROP TABLE IF EXISTS call_capture").run();
  });

  afterEach(async () => {
    await stored().catch(() => undefined);
    await setSwitch(false);
    await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
    const left = await keys();
    if (left.length > 0) await bucket.delete(left);
  });

  it("stores nothing for a phone with recording off: no row and no object", async () => {
    await oneCall("intent_rec_off");
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  it("encodes G.711 μ-law with bias 0x84 and clip 32635, and decodes those codes", () => {
    expect(linearToMulaw(0)).toBe(0xff);
    expect(mulawToLinear(0xff)).toBe(0);
    expect(linearToMulaw(8)).toBe(0xfe);
    expect(mulawToLinear(linearToMulaw(8))).toBe(8);
    expect(linearToMulaw(100)).toBe(0xf2);
    expect(linearToMulaw(-100)).toBe(0x72);
    expect(mulawToLinear(linearToMulaw(100))).toBe(104);
    // The clip. 32635 is the last magnitude the table holds; anything louder is that same code.
    // 32124 is what that code decodes to. This checks the codec, not a recording: an uplink gain stage
    // runs on the linear samples before linearToMulaw, and its limiter does not have to land on this code.
    expect(linearToMulaw(32_635)).toBe(0x80);
    expect(linearToMulaw(32_636)).toBe(0x80);
    expect(linearToMulaw(32_767)).toBe(0x80);
    expect(mulawToLinear(0x80)).toBe(32_124);
    expect(linearToMulaw(-32_635)).toBe(0x00);
    expect(linearToMulaw(-32_768)).toBe(0x00);
    expect(mulawToLinear(0x00)).toBe(-32_124);
    // 1 and -1 sit in the zero interval. The negative code is 0x7F, and its linear value is 0, not -0.
    expect(linearToMulaw(1)).toBe(0xff);
    expect(linearToMulaw(-1)).toBe(0x7f);
    expect(Object.is(mulawToLinear(0x7f), 0)).toBe(true);
    // ffmpeg ulaw2linear (pcm_tablegen.h). 0x8F is the base of segment 7. 0xF0 and 0x70 are one mantissa step.
    expect(mulawToLinear(0x70)).toBe(-120);
    expect(mulawToLinear(0xf0)).toBe(120);
    expect(mulawToLinear(0x8f)).toBe(16_764);
    // The search form of the same encoder, written out so this does not only agree with itself.
    let mismatches = 0;
    for (let sample = -32_768; sample <= 32_767; sample += 1) if (linearToMulaw(sample) !== referenceMulaw(sample)) mismatches += 1;
    expect(mismatches).toBe(0);
  });

  it("stores one mono 16 kHz μ-law WAV and a saved row for a phone with recording on, and no segments are left", async () => {
    await setSwitch(true);
    const before = Date.now();
    // The high-pass seeds on the first sample, so that sample is stored as silence and the step to the second is kept.
    // 500 then 1500 leaves a second sample of 1000, which survives μ-law. A frame of 1 and 2 would not. These two
    // samples never fill a 160-sample block, so the gain stays at unity.
    await oneCall("intent_rec_on", undefined, new Uint8Array([0xf4, 0x01, 0xdc, 0x05]));
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ kit_id: KIT, status: "saved" });
    expect(row!.call_id).toMatch(/^call_[0-9a-f]{32}$/);
    expect(row!.started_at).toBeGreaterThanOrEqual(before);
    expect(row!.ended_at!).toBeGreaterThanOrEqual(row!.started_at);
    expect(row!.expires_at).toBe(row!.ended_at! + CAPTURE_RETENTION_MS);
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
    const object = await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`);
    const wav = await object!.arrayBuffer();
    expect(object!.httpMetadata?.contentType).toBe("audio/wav");
    expect(object!.customMetadata?.crc32).toBe(plainCrc(new Uint8Array(wav)));
    // A reader gets the saved call by its id, and nothing for an id that is unknown or malformed.
    expect(await readCapture(env, row!.call_id, Date.now())).toMatchObject({ call_id: row!.call_id, status: "saved" });
    expect(await readCapture(env, row!.call_id, row!.expires_at)).toBeNull();
    expect(await readCapture(env, "call_ffffffffffffffffffffffffffffffff", Date.now())).toBeNull();
    expect(await readCapture(env, "nonsense", Date.now())).toBeNull();
    expect(wav.byteLength).toBe(row!.audio_bytes);
    expectMulawWav(wav);
    expect(row!.duration_ms).toBe(Math.round(((wav.byteLength - CAPTURE_WAV_HEADER_BYTES) / 16_000) * 1000));
    // Both sides are in the one file. The high-pass seeds on the caller's first sample, so that one adds nothing and
    // the downlink stands alone; the step to the second sample is kept. The fake's first 24 kHz sample is 0x0809, and
    // the 3-tap low-pass starts from silence, so that sample is round(0x0809 / 3). A dropped uplink leaves only that.
    const down = Math.round(0x0809 / 3);
    expect([...samplesOf(wav)].reduce((sum, sample) => sum + sample, 0)).toBe(q(down) + q(1000));
    // The session id the dashboard shows during a call is never the recording's id.
    expect(row!.call_id).not.toContain("-");
  });

  it("pins the switch at the start of the call: switching off during a call still saves it", async () => {
    await setSwitch(true);
    await oneCall("intent_rec_pin_on", async () => {
      await setSwitch(false);
    });
    expect((await rows()).map((row) => row.status)).toEqual(["saved"]);
    expect(await keys()).toHaveLength(1);
  });

  it("pins the switch at the start of the call: switching on during a call records nothing of it", async () => {
    await oneCall("intent_rec_pin_off", async () => {
      await setSwitch(true);
    });
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  it("records a phone the same whatever its audience, and only the phone whose switch is on", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, audience, ai_opt_in, capture_opt_in) VALUES ('kit_rec_kid', 'Kid phone', 'group_front_room', 'kid', 0, 1)").run();
    const now = Date.now();
    for (const kitId of ["kit_rec_kid", KIT]) {
      const recorder = startCapture(env, kitId, now);
      recorder!.addUplink(tone(160, 5), now + 10);
      await finishCapture(env, recorder!, now + 500);
    }
    const all = await rows();
    expect(all.map((row) => [row.kit_id, row.status])).toEqual([["kit_rec_kid", "saved"]]);
    expect(await keys()).toEqual([`calls/kit_rec_kid/${all[0]!.call_id}/audio.wav`]);
  });

  it("leaves not_saved and nothing partial when a segment write fails", async () => {
    await setSwitch(true);
    const now = Date.now();
    // The second ten-second segment cannot be written; the first already was.
    const failing = withBucket(failingBucket(/seg\/000001\.pcm$/));
    const recorder = startCapture(failing, KIT, now);
    for (let second = 0; second < 35; second += 1) recorder!.addUplink(tone(16_000, 7), now + second * 1000);
    await finishCapture(failing, recorder!, now + 35_000);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "not_saved", audio_bytes: null, duration_ms: 35_000, ended_at: now + 35_000 });
    expect(await keys()).toEqual([]);
  });

  it("leaves not_saved and nothing partial when the WAV itself cannot be written, on a real call", async () => {
    await setSwitch(true);
    await withObjectBucket(failingBucket(/audio\.wav$/), () => oneCall("intent_rec_fail"));
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ kit_id: KIT, status: "not_saved", audio_bytes: null });
    expect(await keys()).toEqual([]);
  });

  it("places each side by time, mixes them, and resamples the other side from 24 kHz", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // 12 and 24 are flat. The uplink high-pass is seeded from the first sample, so a held level dies away and the
    // detector does not treat it as speech. The other side is not gained. 150 ms at 24 kHz of 1000 is handed over at
    // 500 ms. The overlap at 550 ms is a sine, so the mix is louder than the agent alone.
    recorder!.addUplink(tone(1600, 12), now);
    recorder!.addDownlink(tone(3600, 1000), now + 500);
    recorder!.addUplink(pcmSine(800, -20), now + 550);
    recorder!.addUplink(pcmSine(160, -20), now + 1000);
    await finishCapture(env, recorder!, now + 1010);
    const [row] = await rows();
    const samples = samplesOf(await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer());
    expect(samples.length).toBe(16_160);
    const at = (index: number) => samples[index];
    expect([at(0), at(1599), at(1600), at(7999)]).toEqual([0, 0, 0, 0]);
    // 3600 samples at 24 kHz are 2400 at 16 kHz: the other side runs from 8000 to 10400.
    // The first output sample is the 3-tap average rising out of silence; a steady tone is unchanged after that.
    expect([at(8000), at(8002), at(8799), at(10_399), at(10_400)]).toEqual([q(Math.round(1000 / 3)), q(1000), q(1000), q(1000), 0]);
    // The agent alone sits near 1000. The sine that starts at 8800 has to move the level, or the two sides did not add.
    const agentOnly = rmsDb(samples, 8200, 8600);
    const mixed = rmsDb(samples, 8800, 9400);
    expect(agentOnly).toBeGreaterThan(-32);
    expect(agentOnly).toBeLessThan(-28);
    expect(mixed).toBeGreaterThan(agentOnly + 6);
    // The file runs to the burst at one second. A gap before it is silence; the burst is a sine, so it is present.
    expect(samples.length).toBe(16_160);
    expect(at(10_500)).toBe(0);
    let burst = 0;
    for (let i = 16_000; i < 16_160; i += 1) burst = Math.max(burst, Math.abs(samples[i] ?? 0));
    expect(burst).toBeGreaterThan(0);
  });

  it("lifts a quiet caller to -20 dBFS in the WAV and does not turn a full-scale agent down", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(3200, -75);
    const uplink = pcmSine(6400, -40);
    const untouched = uplink.slice();
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink, at: now + 200 },
        { downlink: tone(2400, 32767), at: now + 700 },
      ],
      now,
      now + 800,
    );
    expect([...uplink]).toEqual([...untouched]);
    // 80 to 200 ms into the tone, after the attack. The floor is -75, so the cap allows the full rise to -20.
    const caller = rmsDb(samples, 3200 + 1280, 3200 + 3200);
    expect(caller).toBeGreaterThan(-21);
    expect(caller).toBeLessThan(-19);
    let onset = 0;
    for (let i = 3200; i < 3360; i += 1) onset = Math.max(onset, Math.abs(samples[i] ?? 0));
    expect(onset).toBeLessThan(1200);
    // The agent frame is after the caller. μ-law's loudest code decodes to 32124, not 32767.
    expect(samples[12_000]).toBe(q(32767));
  });

  it("lifts speech-like audio at -52 dBFS over a -70 dBFS floor, and stops at the floor-tied cap", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(4800, -70);
    const speech = pcmSpeech(6400, -52);
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: speech, at: now + 300 },
      ],
      now,
      now + 700,
    );
    // Floor -70 ties the cap at 25 dB (-45 minus the floor, under the 30 dB absolute cap), so -52 lands near -27.
    const level = rmsDb(samples, 4800 + 1280, 4800 + 4800);
    expect(level).toBeGreaterThan(-29);
    expect(level).toBeLessThan(-25);
  });

  it("does not boost a high noise floor at -50 dBFS, and ignores digital silence and DC", async () => {
    await setSwitch(true);
    const now = Date.now();
    const noisy = pcmSine(8000, -50);
    const noisyOut = await recorded([{ uplink: noisy, at: now }], now, now + 500);
    // The floor is the tone and the gate clamps at -50, so it must not be lifted toward speech. μ-law is not sample-exact.
    expect(rmsDb(noisyOut, 1600, 6400)).toBeLessThan(-47);
    expect(rmsDb(noisyOut, 1600, 6400)).toBeGreaterThan(-54);
    const hiss = pcmSine(4800, -70);
    const again = pcmSine(4800, -70);
    const afterSilence = await recorded(
      [
        { uplink: hiss, at: now + 10_000 },
        { uplink: tone(8000, 0), at: now + 10_300 },
        { uplink: again, at: now + 10_800 },
      ],
      now + 10_000,
      now + 11_100,
    );
    const tail = rmsDb(afterSilence, afterSilence.length - 3200, afterSilence.length);
    expect(tail).toBeLessThan(-65);
    expect(tail).toBeGreaterThan(-78);
    const dcOut = await recorded([{ uplink: tone(4800, 1000), at: now + 20_000 }], now + 20_000, now + 20_300);
    expect(rmsDb(dcOut, 2400, 4800)).toBeLessThan(-60);
    // -60 is above -85, so it is the floor (cap 15 dB). A gap and a buffer of digital zeros must not replace it,
    // or a following -40 dBFS tone would be free to climb to -20 instead of stopping near -25.
    const quiet = pcmSine(8000, -60);
    const afterZero = pcmSine(4800, -40);
    const kept = await recorded(
      [
        { uplink: quiet, at: now + 30_000 },
        { uplink: tone(8000, 0), at: now + 31_200 },
        { uplink: afterZero, at: now + 32_000 },
      ],
      now + 30_000,
      now + 32_400,
    );
    const capped = rmsDb(kept, kept.length - 2400, kept.length - 400);
    expect(capped).toBeLessThan(-23);
    expect(capped).toBeGreaterThan(-28);
  });

  it("keeps echo at or below -40 dBFS and leaves a caller over the agent unboosted", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(3200, -75);
    const speech = pcmSine(6400, -40);
    const hiss = pcmSine(1600, -75);
    const echo = pcmSine(3200, -50);
    const barge = pcmSine(3200, -35);
    // Four loud frames, one timestamp. mix() lays them end to end (400 ms). A now+duration window would die at 100 ms.
    const burst = [0, 1, 2, 3].map(() => tone(2400, 8_000));
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: speech, at: now + 200 },
        ...burst.map((downlink) => ({ downlink, at: now + 600 })),
        // Hiss between the hand-off and the echo. It must not become the learned return.
        { uplink: hiss, at: now + 1000 },
        { uplink: echo, at: now + 1200 },
        { uplink: barge, at: now + 1400 },
      ],
      now,
      now + 1700,
    );
    // The hiss ends at 1.1 s and the next chunks are within 200 ms, so they join there rather than at their timestamps.
    const echoLevel = rmsDb(samples, 1100 * 16 + 800, 1100 * 16 + 2400);
    expect(echoLevel).toBeLessThanOrEqual(-40);
    // A louder caller is not given the full speech target while the lag window is still open.
    const bargeLevel = rmsDb(samples, 1300 * 16 + 640, 1300 * 16 + 2400);
    expect(bargeLevel).toBeGreaterThan(-38);
    expect(bargeLevel).toBeLessThan(-32);
  });

  it("does not boost a speakerphone echo within 12 dB of the agent", async () => {
    await setSwitch(true);
    const now = Date.now();
    // The echo starts after the agent audio, with a gap past the 200 ms join, so the file holds the echo alone.
    const samples = await recorded(
      [
        { uplink: pcmSine(3200, -75), at: now },
        { downlink: pcmSine24(12_000, -17), at: now + 500 },
        { uplink: pcmSine(8000, -27), at: now + 1_200 },
      ],
      now,
      now + 1_800,
    );
    const level = rmsDb(samples, 1_300 * 16, 1_550 * 16);
    expect(level).toBeLessThan(-24);
    expect(level).toBeGreaterThan(-32);
  });

  it("keeps a learned echo at unity for 300 ms after the window", async () => {
    await setSwitch(true);
    const now = Date.now();
    // A quiet return is learned, then a louder one replaces it. That level, inside the 300 ms after the window, stays put.
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(9_600, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -68), at: now + 350 },
        { uplink: pcmSine(3_200, -50), at: now + 450 },
        { uplink: pcmSine(4_800, -50), at: now + 1_650 },
      ],
      now,
      now + 2_100,
    );
    const level = rmsDb(samples, 1_700 * 16, 1_850 * 16);
    expect(level).toBeLessThanOrEqual(-45);
    expect(level).toBeGreaterThan(-58);
  });

  it("does not dip a caller who keeps talking across the end of an agent turn", async () => {
    await setSwitch(true);
    const now = Date.now();
    // The downlink is handed over before the uplink that overlaps it, the way a live call interleaves the two.
    // Two seconds of floor fill the window. The agent turn is long enough to wipe that window if those blocks were stored.
    const floor = pcmSine(32_000, -70);
    const beforeSpeech = pcmSpeech(6_400, -52);
    const during = pcmSpeech(16_000, -52);
    const afterSpeech = pcmSpeech(32_000, -52);
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: beforeSpeech, at: now + 2_000 },
        { downlink: pcmSine24(24_000, -17), at: now + 2_400 },
        { uplink: during, at: now + 2_400 },
        { uplink: afterSpeech, at: now + 3_400 },
      ],
      now,
      now + 5_400,
    );
    // The agent audio runs 2.4 s to 3.4 s, so the 900 ms window closes at 4.3 s. 300 ms later the caller is back.
    const before = rmsDb(samples, 2_100 * 16, 2_350 * 16);
    const after = rmsDb(samples, 4_600 * 16, 4_850 * 16);
    expect(before).toBeGreaterThan(-32);
    expect(before).toBeLessThan(-24);
    expect(Math.abs(after - before)).toBeLessThan(3);
  });

  it("lands the handset fixture at the levels a quiet caller needs", async () => {
    await setSwitch(true);
    const now = Date.now();
    const hiss = pcmSine(8000, -68);
    const speech = pcmSpeech(8000, -51.5);
    const alone = await recorded(
      [
        { uplink: hiss, at: now },
        { uplink: speech, at: now + 500 },
        { uplink: pcmSine(3200, -68), at: now + 1000 },
      ],
      now,
      now + 1300,
    );
    const speechLevel = rmsDb(alone, 500 * 16 + 1600, 500 * 16 + 6400);
    const hissLevel = rmsDb(alone, 1000 * 16 + 800, 1000 * 16 + 2800);
    // Echo overlaps the agent, then continues alone so the measured stretch is not the agent's own audio.
    const echo30 = await recorded(
      [
        { uplink: pcmSine(3200, -75), at: now + 2_000 },
        { downlink: pcmSine24(16_000, -17), at: now + 2_500 },
        { uplink: pcmSine(16_000, -47), at: now + 2_900 },
      ],
      now + 2_000,
      now + 4_200,
    );
    const echo30Level = rmsDb(echo30, 1_400 * 16, 1_700 * 16);
    const echo40 = await recorded(
      [
        { uplink: pcmSine(3200, -75), at: now + 5_000 },
        { downlink: pcmSine24(16_000, -17), at: now + 5_500 },
        { uplink: pcmSine(16_000, -57), at: now + 5_900 },
      ],
      now + 5_000,
      now + 7_200,
    );
    const echo40Level = rmsDb(echo40, 1_400 * 16, 1_700 * 16);
    const barge = await recorded(
      [
        { uplink: pcmSine(3200, -75), at: now + 8_000 },
        { downlink: pcmSine24(16_000, -17), at: now + 8_500 },
        { uplink: pcmSine(4_800, -47), at: now + 8_900 },
        { uplink: pcmSpeech(16_000, -51.5), at: now + 9_600 },
      ],
      now + 8_000,
      now + 10_800,
    );
    // The agent ends near 1.17 s and the window near 2.07 s. This stretch is after the caller is back on the floor cap.
    const bargeLevel = rmsDb(barge, 2_200 * 16, 2_450 * 16);
    expect(speechLevel).toBeGreaterThan(-30);
    expect(speechLevel).toBeLessThan(-24);
    expect(hissLevel).toBeLessThanOrEqual(-44);
    // The cap must not lift the echo toward -40. -47 and -57 stay near those inputs.
    expect(echo30Level).toBeLessThan(-44);
    expect(echo30Level).toBeGreaterThan(-52);
    expect(echo40Level).toBeLessThan(-50);
    expect(echo40Level).toBeGreaterThan(-62);
    expect(bargeLevel).toBeGreaterThan(-30);
    expect(bargeLevel).toBeLessThan(-18);
  });

  it("holds echo at or below -40 through a phrase fade at a 500 ms lag", async () => {
    await setSwitch(true);
    const now = Date.now();
    // 400 ms of agent, then a 100 ms fade. The echo of the body is 500 ms late, so it arrives as the fade ends.
    const agent = pcmFade24(9_600, 2_400, -17);
    const echo = pcmSine(6_400, -47);
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: agent, at: now + 400 },
        { uplink: echo, at: now + 900 },
      ],
      now,
      now + 1_400,
    );
    const level = rmsDb(samples, 1_000 * 16, 1_200 * 16);
    expect(level).toBeLessThanOrEqual(-40);
    expect(level).toBeGreaterThan(-52);
  });

  it("gives a reply its normal level within 300 ms of the lag window closing", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(6_400, -70);
    const speech = pcmSpeech(16_000, -52);
    const alone = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: speech, at: now + 400 },
      ],
      now,
      now + 1_200,
    );
    const normal = rmsDb(alone, 700 * 16, 1_000 * 16);
    // Agent ends at 0.8 s, so the 900 ms window closes at 1.7 s. The reply began 0.2 s after the agent.
    const soon = await recorded(
      [
        { uplink: floor, at: now + 5_000 },
        { downlink: pcmSine24(9_600, -17), at: now + 5_400 },
        { uplink: speech, at: now + 6_000 },
      ],
      now + 5_000,
      now + 7_100,
    );
    const soonLevel = rmsDb(soon, 1_850 * 16, 2_000 * 16);
    expect(Math.abs(soonLevel - normal)).toBeLessThan(3);
    // A reply 1.5 s after the agent is already outside the window.
    const later = await recorded(
      [
        { uplink: floor, at: now + 10_000 },
        { downlink: pcmSine24(9_600, -17), at: now + 10_400 },
        { uplink: speech, at: now + 12_300 },
      ],
      now + 10_000,
      now + 13_200,
    );
    const laterLevel = rmsDb(later, 2_500 * 16, 2_700 * 16);
    expect(Math.abs(laterLevel - normal)).toBeLessThan(3);
  });

  it("does not dip a caller who pauses across the end of an agent turn", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(6_400, -70);
    const phrase = pcmSpeech(8_000, -52);
    const alone = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: phrase, at: now + 400 },
      ],
      now,
      now + 900,
    );
    const normal = rmsDb(alone, 550 * 16, 800 * 16);
    // Phrases with 250 ms gaps. The agent ends at 1.2 s, so the window closes at 2.1 s.
    const samples = await recorded(
      [
        { uplink: floor, at: now + 5_000 },
        { uplink: phrase, at: now + 5_400 },
        { downlink: pcmSine24(9_600, -17), at: now + 5_800 },
        { uplink: phrase, at: now + 6_200 },
        { uplink: phrase, at: now + 7_000 },
      ],
      now + 5_000,
      now + 7_600,
    );
    const after = rmsDb(samples, 2_200 * 16, 2_400 * 16);
    expect(Math.abs(after - normal)).toBeLessThan(3);
  });

  it("does not learn hiss that sits under the floor", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(4_800, -68), at: now },
        { downlink: pcmSine24(12_000, -17), at: now + 400 },
        { uplink: pcmSine(3_200, -75), at: now + 500 },
        { uplink: pcmSine(4_800, -47), at: now + 1_000 },
      ],
      now,
      now + 1_400,
    );
    // Just after the agent audio, still inside the lag window. Without the floor + 6 guard the hiss sets the coupling.
    const level = rmsDb(samples, 1_050 * 16, 1_130 * 16);
    expect(level).toBeLessThanOrEqual(-40);
    expect(level).toBeGreaterThan(-55);
  });

  it("does not learn an echo before a floor is known", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: tone(3_200, 0), at: now },
        { downlink: pcmSine24(12_000, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -70), at: now + 400 },
        { uplink: pcmSine(4_800, -45), at: now + 900 },
      ],
      now,
      now + 1_300,
    );
    const level = rmsDb(samples, 950 * 16, 1_100 * 16);
    expect(level).toBeLessThanOrEqual(-40);
    expect(level).toBeGreaterThan(-58);
  });

  it("does not let a return learned before a floor quiet the next phrase", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: tone(3_200, 0), at: now },
        { downlink: pcmSine24(9_600, -40), at: now + 300 },
        { uplink: pcmSine(3_200, -60), at: now + 350 },
        { uplink: pcmSine(3_200, -75), at: now + 2_100 },
        { downlink: pcmSine24(9_600, -17), at: now + 2_500 },
        { uplink: pcmSine(3_200, -37), at: now + 3_900 },
      ],
      now,
      now + 4_200,
    );
    // The first phrase had no floor yet, so its uplink is not a return. This block is in the next phrase's hold.
    const level = rmsDb(samples, 3_950 * 16, 4_050 * 16);
    expect(level).toBeGreaterThan(-28);
    expect(level).toBeLessThan(-16);
  });

  it("does not let hiss under the floor quiet the next phrase", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(9_600, -40), at: now + 300 },
        { uplink: pcmSine(3_200, -72), at: now + 400 },
        { downlink: pcmSine24(9_600, -17), at: now + 2_500 },
        { uplink: pcmSine(3_200, -49), at: now + 3_900 },
      ],
      now,
      now + 4_200,
    );
    // The hiss is 3 dB under the floor plus 6 dB, so it is not a return. This block is in the next phrase's hold.
    const level = rmsDb(samples, 3_950 * 16, 4_050 * 16);
    expect(level).toBeGreaterThan(-30);
    expect(level).toBeLessThan(-16);
  });

  it("replaces a quiet coupling when a louder echo stays for 150 ms", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(19_200, -17), at: now + 300 },
        { uplink: pcmSine(4_800, -68), at: now + 400 },
        { uplink: pcmSine(10_400, -27), at: now + 750 },
        { uplink: pcmSine(3_200, -27), at: now + 2_100 },
      ],
      now,
      now + 2_400,
    );
    // In the 300 ms after the window. The run replaced the quiet return, so this still matches and stays put.
    const level = rmsDb(samples, 2_150 * 16, 2_250 * 16);
    expect(level).toBeLessThan(-22);
    expect(level).toBeGreaterThan(-34);
  });

  it("gives a learned echo its speech gain once the 300 ms hold has passed", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(9_600, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -68), at: now + 350 },
        { uplink: pcmSine(3_200, -50), at: now + 450 },
        { uplink: pcmSine(4_800, -50), at: now + 2_200 },
      ],
      now,
      now + 2_600,
    );
    // Past the 300 ms hold, and before the estimate is forgotten. This is speech gain, not a stuck echo.
    const level = rmsDb(samples, 2_300 * 16, 2_450 * 16);
    expect(level).toBeGreaterThan(-30);
    expect(level).toBeLessThan(-16);
  });

  it("does not let one barge-in quiet the replies after the agent", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(6_400, -70);
    const talk = pcmSpeech(8_000, -52);
    const control = await recorded(
      [
        { uplink: floor, at: now },
        { downlink: pcmSine24(9_600, -17), at: now + 500 },
        { uplink: talk, at: now + 2_800 },
      ],
      now,
      now + 3_400,
    );
    const controlLevel = rmsDb(control, 3_000 * 16, 3_200 * 16);
    const poisoned = await recorded(
      [
        { uplink: floor, at: now + 10_000 },
        { uplink: talk, at: now + 10_400 },
        { downlink: pcmSine24(9_600, -17), at: now + 10_500 },
        { uplink: talk, at: now + 12_900 },
        { uplink: talk, at: now + 31_000 },
      ],
      now + 10_000,
      now + 31_600,
    );
    const atTwo = rmsDb(poisoned, 3_100 * 16, 3_300 * 16);
    const atTwenty = rmsDb(poisoned, 21_200 * 16, 21_400 * 16);
    expect(Math.abs(atTwo - controlLevel)).toBeLessThan(2);
    expect(Math.abs(atTwenty - controlLevel)).toBeLessThan(2);
  });

  it("limits a caller who is above a learned echo", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(24_000, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -68), at: now + 400 },
        { uplink: pcmSine(4_800, -45), at: now + 700 },
        { uplink: pcmSine(4_800, -35), at: now + 1_450 },
      ],
      now,
      now + 1_900,
    );
    // The agent audio has ended and the lag window is still open, so this is the ceiling and not the mix.
    const level = rmsDb(samples, 1_550 * 16, 1_700 * 16);
    expect(level).toBeLessThan(-26);
    expect(level).toBeGreaterThan(-40);
  });

  it("does not treat scattered loud blocks as a new echo", async () => {
    await setSwitch(true);
    const now = Date.now();
    // One buffer, so each stretch starts on a block boundary. Loud bursts of 40 ms never run for 150 ms.
    const body = new Int16Array(4800 + 8 * 1_280);
    const fill = (at: number, n: number, db: number) => {
      const amp = 32768 * 10 ** (db / 20) * Math.SQRT2;
      for (let i = 0; i < n; i += 1) {
        body[at + i] = Math.round(amp * Math.sin((2 * Math.PI * 200 * (at + i)) / 16_000));
      }
    };
    fill(0, 4800, -52);
    for (let n = 0; n < 8; n += 1) fill(4800 + n * 1_280, 640, -40);
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -60), at: now },
        { downlink: pcmSine24(28_800, -17), at: now + 200 },
        { uplink: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), at: now + 450 },
        { uplink: pcmSine(3_200, -40), at: now + 2_150 },
      ],
      now,
      now + 2_450,
    );
    // The downlink joins the start of the file, so the window closes at 2.1 s. This is inside the 300 ms hold.
    const level = rmsDb(samples, 2_200 * 16, 2_300 * 16);
    expect(level).toBeGreaterThan(-28);
    expect(level).toBeLessThan(-16);
  });

  it("keeps the echo of a syllabic agent at its input level", async () => {
    await setSwitch(true);
    const now = Date.now();
    const run = async (down: number, floorDb: number) => {
      const echo = pcmModulated(24_000, -17 - down, 0.8, 16_000);
      const samples = await recorded(
        [
          { uplink: pcmSine(3_200, floorDb), at: now + down * 10_000 },
          { downlink: pcmModulated(24_000, -17, 0.8, 24_000), at: now + down * 10_000 + 400 },
          { uplink: echo, at: now + down * 10_000 + 450 },
        ],
        now + down * 10_000,
        now + down * 10_000 + 2_000,
      );
      const input = rmsDb(new Int16Array(echo.buffer, echo.byteOffset, echo.byteLength >> 1), 1_100 * 16, 1_300 * 16);
      const output = rmsDb(samples, 1_550 * 16, 1_750 * 16);
      let peak = -120;
      for (let at = 1_550 * 16; at + 160 <= 1_750 * 16; at += 160) {
        peak = Math.max(peak, rmsDb(samples, at, at + 160));
      }
      expect(output).toBeLessThan(input + 3);
      expect(output).toBeGreaterThan(input - 6);
      expect(peak).toBeLessThan(input + 6);
    };
    await run(30, -64);
    await run(40, -75);
  });

  it("holds a syllabic barge-in to the default ceiling", async () => {
    await setSwitch(true);
    const now = Date.now();
    const caller = pcmModulated(24_000, -52, 0.8, 16_000);
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -68), at: now },
        { downlink: pcmModulated(24_000, -17, 0.8, 24_000), at: now + 400 },
        { uplink: caller, at: now + 450 },
      ],
      now,
      now + 2_000,
    );
    const input = rmsDb(new Int16Array(caller.buffer, caller.byteOffset, caller.byteLength >> 1), 1_100 * 16, 1_300 * 16);
    const output = rmsDb(samples, 1_550 * 16, 1_750 * 16);
    expect(Math.abs(output - input)).toBeLessThan(4);
  });

  it("does not let a barge-in hold the next reply inside the echo tail", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(6_400, -70);
    const talk = pcmSine(3_200, -52);
    const reply = pcmSpeech(6_400, -52);
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { downlink: pcmSine24(9_600, -17), at: now + 500 },
        { uplink: talk, at: now + 500 },
        { uplink: reply, at: now + 1_850 },
      ],
      now,
      now + 2_300,
    );
    const level = rmsDb(samples, 1_950 * 16, 2_050 * 16);
    expect(level).toBeGreaterThan(-32);
    expect(level).toBeLessThan(-22);
  });

  it("forgets a coupling when the next phrase starts after a silent gap", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(19_200, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -68), at: now + 400 },
        { uplink: pcmSine(4_800, -50), at: now + 650 },
        { downlink: pcmSine24(9_600, -17), at: now + 5_500 },
        { uplink: pcmSine(3_200, -50), at: now + 6_900 },
      ],
      now,
      now + 7_200,
    );
    const level = rmsDb(samples, 6_950 * 16, 7_050 * 16);
    expect(level).toBeGreaterThan(-30);
    expect(level).toBeLessThan(-16);
  });

  it("ramps echo-like audio toward unity", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(19_200, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -68), at: now + 400 },
        { uplink: pcmSine(4_800, -50), at: now + 650 },
        { uplink: pcmSine(3_200, -30), at: now + 2_000 },
        { uplink: pcmSine(3_200, -50), at: now + 2_200 },
      ],
      now,
      now + 2_500,
    );
    const onset = rmsDb(samples, 2_210 * 16, 2_225 * 16);
    const settled = rmsDb(samples, 2_245 * 16, 2_290 * 16);
    expect(onset).toBeGreaterThan(settled + 4);
  });

  it("raises an unlearned echo once the 0.9 s window has closed", async () => {
    await setSwitch(true);
    const now = Date.now();
    const samples = await recorded(
      [
        { uplink: pcmSine(3_200, -75), at: now },
        { downlink: pcmSine24(9_600, -17), at: now + 300 },
        { uplink: pcmSine(3_200, -47), at: now + 1_700 },
        { uplink: pcmSine(4_800, -47), at: now + 2_200 },
      ],
      now,
      now + 2_600,
    );
    // The agent ends at 0.7 s, so the 0.9 s window closes at 1.6 s. The tone at 1.75 s is still inside the 300 ms hold and is raised because it was not learned. The later tone is past the hold as well.
    const atOne = rmsDb(samples, 1_750 * 16, 1_850 * 16);
    const later = rmsDb(samples, 2_300 * 16, 2_450 * 16);
    expect(atOne).toBeGreaterThan(-35);
    expect(later).toBeGreaterThan(-35);
  });

  it("does not let a short gap drain the hang", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(3200, -75);
    const speech = pcmSine(3200, -40);
    const later = pcmSine(3200, -70);
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: speech, at: now + 200 },
        // 350 ms after the speech ends. The chunk was 200 ms, so twice that is 400 ms: jitter, not a pause.
        { uplink: later, at: now + 750 },
      ],
      now,
      now + 950,
    );
    const held = rmsDb(samples, 12_000 + 2400, 12_000 + 3200);
    expect(held).toBeGreaterThan(-56);
    expect(held).toBeLessThan(-44);
  });

  it("drops a held gain across a real pause", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(3200, -75);
    // Ends on a peak, so a stale filter output is a thump and not a zero crossing. The length is a whole number of blocks.
    const speech = pcmSine(3200, -40, (16_000 * 40.25) / 3199);
    const later = pcmSine(3200, -70);
    const samples = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: speech, at: now + 200 },
        { uplink: later, at: now + 2200 },
      ],
      now,
      now + 2500,
    );
    // The lead-in lets the phrase rise. With the gain forced to 1 this stays near -40.
    const lifted = rmsDb(samples, 200 * 16 + 1280, 200 * 16 + 2800);
    expect(lifted).toBeGreaterThan(-24);
    expect(lifted).toBeLessThan(-16);
    let onset = 0;
    const gapAt = 2_200 * 16;
    for (let i = gapAt; i < gapAt + 160; i += 1) onset = Math.max(onset, Math.abs(samples[i] ?? 0));
    // The high-pass is re-seeded across this pause. A stale filter output would thump here.
    expect(onset).toBeLessThan(80);
    const tail = rmsDb(samples, samples.length - 2400, samples.length - 400);
    expect(tail).toBeLessThan(-64);
    expect(tail).toBeGreaterThan(-78);
  });

  it("does not clip a loud caller, and does not knee a full-scale one while gain is at unity", async () => {
    await setSwitch(true);
    const now = Date.now();
    const floor = pcmSine(3200, -75);
    const quiet = pcmSine(2400, -40);
    const burst = pcmPeak(4000, 22_000);
    const mixed = await recorded(
      [
        { uplink: floor, at: now },
        { uplink: quiet, at: now + 200 },
        { uplink: burst, at: now + 350 },
      ],
      now,
      now + 600,
    );
    let peak = 0;
    const burstAt = 350 * 16;
    for (let i = burstAt; i < mixed.length; i += 1) peak = Math.max(peak, Math.abs(mixed[i] ?? 0));
    // 22000 with the gain left at 1 stays under this. The knee holds a boosted peak under 31000; the rail does not.
    expect(peak).toBeGreaterThan(25_000);
    // The knee is 30000 before μ-law. The code that holds 30000 decodes a little above it, and nowhere near the rail.
    expect(peak).toBeLessThan(31_000);
    const hot = pcmPeak(1600, 32_767);
    const hotOut = await recorded([{ uplink: hot, at: now + 10_000 }], now + 10_000, now + 10_100);
    let hotPeak = 0;
    for (const sample of hotOut) hotPeak = Math.max(hotPeak, Math.abs(sample));
    expect(hotPeak).toBeGreaterThan(31_000);
  });

  it("keeps the uplink gain continuous when a phrase is split across chunks", async () => {
    await setSwitch(true);
    const started = Date.now();
    const floor = pcmSine(3200, -75);
    const phrase = pcmSine(4800, -40);
    const once = await recorded(
      [
        { uplink: floor, at: started },
        { uplink: phrase, at: started + 200 },
      ],
      started,
      started + 500,
    );
    const lifted = rmsDb(once, 200 * 16 + 1600, 200 * 16 + 4000);
    expect(lifted).toBeGreaterThan(-24);
    expect(lifted).toBeLessThan(-16);
    const sizes = [1, 3, 7, 16, 17, 100, 159, 160, 161, 320, 777];
    const parts: Uint8Array[] = [];
    let offset = 0;
    let index = 0;
    while (offset < phrase.length / 2) {
      const size = Math.min(sizes[index % sizes.length] ?? 1, phrase.length / 2 - offset);
      parts.push(phrase.subarray(offset * 2, (offset + size) * 2));
      offset += size;
      index += 1;
    }
    const split = await recorded(
      [{ uplink: floor, at: started + 10_000 }, ...parts.map((uplink) => ({ uplink, at: started + 10_200 }))],
      started + 10_000,
      started + 10_500,
    );
    expect(split.length).toBe(once.length);
    for (let i = 0; i < once.length; i += 1) expect(split[i], `sample ${i}`).toBe(once[i]);
  });

  it("sends the kit's uplink to the provider unchanged and the agent's audio to the phone unchanged", async () => {
    await setSwitch(true);
    const { fake, socket, inbox } = await readyCall("intent_rec_agc");
    const phone = new Uint8Array([4, 0, 4, 0]);
    emitProvider(providerAudio([...phone]));
    const lead = pcmSine(1600, -75);
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: lead.byteLength }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
    socket.send(lead);
    await readUntil(inbox, (message) => message.includes("audio_out"));
    expect(await pcmBytes(await inbox.next())).toEqual(phone);
    const frame = pcmSine(1600, -40);
    const original = frame.slice();
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 1, format: "pcm_s16le_16000", byteLength: frame.byteLength }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"') && message.includes('"seq":1'));
    socket.send(frame);
    let binary = "";
    for (const byte of original) binary += String.fromCharCode(byte);
    const encoded = btoa(binary);
    await waitFor(() => fake.clients[0]?.received.some((item) => item.includes(encoded)) ?? false);
    expect(fake.clients[0]?.received.find((item) => item.includes(encoded))).toContain("audio/pcm;rate=16000");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await stored();
    socket.close(1000, "done");
    const [row] = await rows();
    const samples = samplesOf(await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer());
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    // The lead-in is the floor, so this phrase is lifted. μ-law rounding of an unboosted frame cannot clear this.
    let sourcePeak = 0;
    for (const sample of pcmOf(original)) sourcePeak = Math.max(sourcePeak, Math.abs(sample));
    expect(sourcePeak).toBeLessThan(600);
    expect(peak).toBeGreaterThan(sourcePeak + 400);
    expect(peak).toBeLessThan(8_000);
  });

  it("writes whole segments as a long call goes on and joins them in order at the end", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // Each second is its own frequency, so a swap fails even though the gain lifts every one of them.
    for (let second = 0; second < 25; second += 1) {
      recorder!.addUplink(pcmSine(16_000, -40, 80 + second * 20), now + second * 1000);
    }
    // Past the first segments: they are already in the bucket while the call is still up.
    await waitFor(async () => (await keys()).some((key) => key.endsWith("seg/000000.pcm")));
    const openSegment = (await keys()).find((key) => key.endsWith("seg/000000.pcm"));
    expect((await bucket.head(openSegment!))!.size).toBe(CAPTURE_SEGMENT_SAMPLES);
    await finishCapture(env, recorder!, now + 25_000);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "saved", duration_ms: 25_000, audio_bytes: CAPTURE_WAV_HEADER_BYTES + 25 * 16_000 });
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
    const samples = samplesOf(await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer());
    expect(CAPTURE_SEGMENT_SAMPLES).toBe(160_000);
    // The stored CRC-32 is the whole file's, built from the segments' running CRC without reading the file back.
    const whole = await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`);
    expect(whole!.customMetadata?.crc32).toBe(plainCrc(new Uint8Array(await whole!.arrayBuffer())));
    for (const second of [0, 9, 10, 19, 20, 24]) {
      const rate = crossings(samples, second * 16_000, (second + 1) * 16_000);
      expect(rate, `second ${second}`).toBeGreaterThan(80 + second * 20 - 4);
      expect(rate, `second ${second}`).toBeLessThan(80 + second * 20 + 4);
    }
  });

  it("keeps no row for a call that ended before any audio passed", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    await finishCapture(env, recorder!, now + 2000);
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  it("deletes a recording 30 days after the call ended, object and row, and keeps one that is not due", async () => {
    await setSwitch(true);
    const now = Date.now();
    for (const startedAt of [now - CAPTURE_RETENTION_MS - 60_000, now - CAPTURE_RETENTION_MS + 60_000]) {
      const recorder = startCapture(env, KIT, startedAt);
      recorder!.addUplink(tone(160, 5), startedAt);
      await finishCapture(env, recorder!, startedAt + 10);
    }
    expect(await keys()).toHaveLength(2);
    const [old, recent] = await rows();
    expect(old!.expires_at).toBeLessThanOrEqual(now);
    expect(recent!.expires_at).toBeGreaterThan(now);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: now }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await rows()).map((row) => row.call_id)).toEqual([recent!.call_id]);
    expect(await keys()).toEqual([`calls/${KIT}/${recent!.call_id}/audio.wav`]);
    // A not_saved row has no object and goes at the same age.
    await env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, expires_at) VALUES ('call_0000000000000000000000000000000a', ?, 1, 2, 'not_saved', 3)").bind(KIT).run();
    const sweepLines: string[] = [];
    const sweepLog = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      sweepLines.push(String(line));
    });
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 1, closed: 0 });
    } finally {
      sweepLog.mockRestore();
    }
    const sweepDeleted = sweepLines.flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as { event?: string; kitId?: string };
        return parsed.event === "capture_deleted" ? [parsed] : [];
      } catch {
        return [];
      }
    });
    expect(sweepDeleted).toHaveLength(1);
    expect(sweepDeleted[0]).not.toHaveProperty("kitId");
    expect((await rows()).map((row) => row.call_id)).toEqual([recent!.call_id]);
  });

  it("closes a call whose Durable Object went away as not_saved, without assembling its segments", async () => {
    const now = Date.now();
    const startedAt = now - CAPTURE_STALE_MS - 1000;
    const insert = (callId: string, at: number) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)")
        .bind(callId, KIT, at, at + CAPTURE_RETENTION_MS)
        .run();
    const kept = "call_000000000000000000000000000000b1";
    const lost = "call_000000000000000000000000000000b2";
    const live = "call_000000000000000000000000000000b3";
    await insert(kept, startedAt);
    await insert(lost, startedAt);
    await insert(live, now - 1000);
    await bucket.put(`calls/${KIT}/${kept}/seg/000000.pcm`, mulawFill(160_000, 4));
    await bucket.put(`calls/${KIT}/${kept}/seg/000001.pcm`, mulawFill(160_000, 6));
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 2 });
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    // A lost call is not assembled. Its segments are deleted and the row is not_saved.
    expect(byId.get(kept)).toMatchObject({ status: "not_saved", audio_bytes: null, expires_at: now + CAPTURE_RETENTION_MS });
    expect(byId.get(lost)).toMatchObject({ status: "not_saved", audio_bytes: null });
    // A call that is still up is left alone.
    expect(byId.get(live)).toMatchObject({ status: "recording" });
    expect(await keys()).toEqual([]);
  });

  it("keeps a whole WAV already in the bucket when closing a stale call, and does not overwrite it", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000d0";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now - CAPTURE_STALE_MS - 1000, now)
      .run();
    const wav = pcmWav(200, 0x0201);
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, wav);
    await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, tone(80, 9));
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 1 });
    const storedWav = new Uint8Array(await (await bucket.get(`calls/${KIT}/${callId}/audio.wav`))!.arrayBuffer());
    expect(storedWav).toEqual(wav);
    expect((await rows())[0]).toMatchObject({ status: "saved", audio_bytes: wav.byteLength, duration_ms: Math.round((400 / 2 / 16_000) * 1000) });
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/audio.wav`]);
  });

  it("DELETE /v0/calls/:callId removes the object and the row, and needs the operator session", async () => {
    await setSwitch(true);
    await oneCall("intent_rec_delete");
    const [row] = await rows();
    const path = `/v0/calls/${row!.call_id}`;
    expect((await del(path, { origin: ORIGIN, [CSRF_HEADER]: "1" })).status).toBe(401);
    expect((await del(path, { origin: "https://elsewhere.invalid", [CSRF_HEADER]: "1", cookie })).status).toBe(401);
    expect((await del(path, { origin: ORIGIN, cookie })).status).toBe(401);
    expect(await rows()).toHaveLength(1);
    expect(await keys()).toHaveLength(1);
    const done = await del(path);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ callId: row!.call_id, deleted: true });
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
    expect((await del(path)).status).toBe(404);
    expect((await del("/v0/calls/call_ffffffffffffffffffffffffffffffff")).status).toBe(404);
    expect((await del("/v0/calls/not-a-call-id")).status).toBe(404);
  });

  it("DELETE /v0/kits/:kitId/calls removes every recording of that phone and no other phone's", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, audience, ai_opt_in, capture_opt_in) VALUES ('kit_rec_other', 'Other phone', 'group_front_room', 'adult', 0, 1)").run();
    await setSwitch(true);
    const now = Date.now();
    for (const kitId of [KIT, KIT, "kit_rec_other"]) {
      const recorder = startCapture(env, kitId, now);
      recorder!.addUplink(tone(160, 5), now);
      await finishCapture(env, recorder!, now + 10);
    }
    expect(await keys()).toHaveLength(3);
    expect((await del(`/v0/kits/${KIT}/calls`, { origin: ORIGIN, [CSRF_HEADER]: "1" })).status).toBe(401);
    const done = await del(`/v0/kits/${KIT}/calls`);
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ kitId: KIT, deleted: 2 });
    const left = await rows();
    expect(left.map((row) => row.kit_id)).toEqual(["kit_rec_other"]);
    expect(await keys()).toEqual([`calls/kit_rec_other/${left[0]!.call_id}/audio.wav`]);
    expect(await (await del(`/v0/kits/${KIT}/calls`)).json()).toMatchObject({ deleted: 0 });
    expect((await del("/v0/kits/kit_nowhere/calls")).status).toBe(404);
    // The switch is not changed by deleting.
    expect(await env.CONFIG_DB.prepare("SELECT capture_opt_in FROM kit WHERE kit_id = ?").bind(KIT).first()).toEqual({ capture_opt_in: 1 });
  });

  it("keeps nothing of a call deleted while it was still up", async () => {
    await setSwitch(true);
    await oneCall("intent_rec_delete_live", async () => {
      const [live] = await rows();
      expect(live).toMatchObject({ status: "recording" });
      expect((await del(`/v0/calls/${live!.call_id}`)).status).toBe(200);
    });
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  it("reports storesCalls only when the Worker can record, and records nothing without the bucket", async () => {
    const captureOf = async () => {
      const body = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; capture: unknown }[] };
      return body.kits.find((kit) => kit.kitId === KIT)?.capture;
    };
    expect(await captureOf()).toEqual({ enabled: false, storesCalls: true });
    const on = await post(`/v0/kits/${KIT}/capture`, { enabled: true, noticePosted: true });
    expect(await on.json()).toMatchObject({ capture: { enabled: true, storesCalls: true }, affects: "next_call_only" });
    const holder = env as unknown as Record<string, unknown>;
    delete holder.CALL_CAPTURE;
    try {
      expect(await captureOf()).toEqual({ enabled: true, storesCalls: false });
      expect(startCapture(env, KIT, Date.now())).toBeNull();
      await withObjectBucket(undefined, () => oneCall("intent_rec_no_bucket"));
    } finally {
      holder.CALL_CAPTURE = bucket;
    }
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  it("logs only content-free event names for a recorded call: no call id, no sizes, no audio", async () => {
    await setSwitch(true);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await oneCall("intent_rec_logs");
    const [row] = await rows();
    expect((await del(`/v0/calls/${row!.call_id}`)).status).toBe(200);
    const events = lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
    const capture = events.filter((event) => String(event.event).startsWith("capture_"));
    expect(capture.map((event) => event.event)).toEqual(["capture_saved", "capture_deleted"]);
    for (const event of capture) expect(Object.keys(event).sort()).toEqual(["at", "event", "kitId"]);
    const everything = lines.join("\n");
    expect(everything).not.toContain(row!.call_id);
    expect(everything).not.toContain("audio.wav");
    expect(everything).not.toContain("calls/");
    const audit = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record WHERE event_name LIKE 'capture_%' ORDER BY created_at, rowid").all<{ event_name: string }>();
    expect(audit.results.map((record) => record.event_name).slice(-2)).toEqual(["capture_saved", "capture_deleted"]);
  });

  it("computes CRC-32 and joins two CRCs as zip expects", () => {
    const text = (value: string) => new TextEncoder().encode(value);
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
    expect(crc32(text("6789"), crc32(text("12345")))).toBe(0xcbf43926);
    expect(crc32Combine(crc32(text("12345")), crc32(text("6789")), 4)).toBe(0xcbf43926);
    const big = tone(200_001, 0x1234);
    expect(crc32Combine(crc32(text("header")), crc32(big), big.byteLength)).toBe(crc32(big, crc32(text("header"))));
    expect(crc32Combine(0x1234, 0, 0)).toBe(0x1234);
  });

  it("keeps a small JSON file beside a saved call, removes it with the call, and keeps none for a call that is not recorded or not saved", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    expect(await recorder!.isRecording()).toBe(true);
    expect(recorder!.keep("../escape.json", "{}")).toBe(false);
    expect(recorder!.keep("audio.wav", "{}")).toBe(false);
    expect(recorder!.keep("transcript.json", "x".repeat(256 * 1024 + 1))).toBe(false);
    expect(recorder!.keep("transcript.json", '{"draft":true}')).toBe(true);
    expect(recorder!.keep("transcript.json", '{"lines":[]}')).toBe(true);
    recorder!.addUplink(tone(160, 5), now);
    await finishCapture(env, recorder!, now + 10);
    const [row] = await rows();
    const prefix = `calls/${KIT}/${row!.call_id}/`;
    expect(await keys()).toEqual([`${prefix}audio.wav`, `${prefix}transcript.json`]);
    expect(await (await bucket.get(`${prefix}transcript.json`))!.text()).toBe('{"lines":[]}');
    expect((await del(`/v0/calls/${row!.call_id}`)).status).toBe(200);
    expect(await keys()).toEqual([]);
    // Not saved: the file beside it is not kept either.
    const failing = withBucket(failingBucket(/audio\.wav$/));
    const lost = startCapture(failing, KIT, now);
    lost!.keep("transcript.json", "{}");
    lost!.addUplink(tone(160, 5), now);
    await finishCapture(failing, lost!, now + 10);
    expect((await rows()).map((entry) => entry.status)).toEqual(["not_saved"]);
    expect(await keys()).toEqual([]);
    // Switch off: nothing at all.
    await setSwitch(false);
    const off = startCapture(env, KIT, now);
    expect(await off!.isRecording()).toBe(false);
    expect(off!.keep("transcript.json", "{}")).toBe(false);
    off!.addUplink(tone(160, 5), now);
    await finishCapture(env, off!, now + 10);
    expect(await rows()).toHaveLength(1);
    expect(await keys()).toEqual([]);
  });

  it("leaves a recorder class usable on its own with a switch that is off: nothing is written", async () => {
    const writes: string[] = [];
    const watching = { ...failingBucket(/never/), put: (key: string) => (writes.push(key), Promise.resolve(null)) } as unknown as R2Bucket;
    const recorder = new CallRecorder(watching, KIT, "call_000000000000000000000000000000c1", 0, Promise.resolve(false));
    for (let second = 0; second < 30; second += 1) recorder.addUplink(tone(16_000, 3), second * 1000);
    expect(await recorder.finish(30_000)).toBe("off");
    expect(writes).toEqual([]);
    const waiting = new CallRecorder(watching, KIT, "call_000000000000000000000000000000c2", 0, new Promise(() => undefined));
    expect(waiting.keep("transcript.json", "{}")).toBe(true);
    expect(waiting.keep("a.json", "{}")).toBe(true);
    expect(waiting.keep("b.json", "{}")).toBe(true);
    expect(waiting.keep("c.json", "{}")).toBe(true);
    expect(waiting.keep("d.json", "{}")).toBe(false);
    expect(waiting.keep("transcript.json", '{"replaced":true}')).toBe(true);
  });

  it("resamples 24 kHz to 16 kHz the same in one chunk or in many chunk sizes", async () => {
    await setSwitch(true);
    const input = new Int16Array(2400);
    for (let i = 0; i < input.length; i += 1) input[i] = ((i * 17) % 2001) - 1000;
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const record = async (parts: Uint8Array[], startedAt: number): Promise<number[]> => {
      const recorder = startCapture(env, KIT, startedAt);
      for (const part of parts) recorder!.addDownlink(part, startedAt);
      await finishCapture(env, recorder!, startedAt + 1000);
      const [row] = await rows();
      const wav = await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer();
      return [...samplesOf(wav)];
    };
    const startedAt = Date.now();
    const once = await record([bytes], startedAt);
    await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
    const leftover = await keys();
    if (leftover.length > 0) await bucket.delete(leftover);
    const parts: Uint8Array[] = [];
    const sizes = [1, 2, 3, 5, 8, 13, 21, 34, 100, 250, 700];
    let offset = 0;
    for (const size of sizes) {
      if (offset >= input.length) break;
      const end = Math.min(input.length, offset + size);
      parts.push(bytes.subarray(offset * 2, end * 2));
      offset = end;
    }
    if (offset < input.length) parts.push(bytes.subarray(offset * 2));
    expect(await record(parts, startedAt + 10_000)).toEqual(once);
  });

  it("saves the WAV when the kit socket closes mid-call and the kit reconnects", async () => {
    await setSwitch(true);
    const { socket, inbox, fake } = await readyCall("intent_rec_reconnect");
    await nudgeProvider(socket, inbox, 0);
    await waitFor(() => fake.clients[0]?.received.some((item) => item.includes("audio/pcm;rate=16000")) ?? false);
    socket.close(1000, "gone");
    await waitFor(async () => (await rows()).some((row) => row.status === "saved"));
    const again = await openDevice(deviceToken);
    const againInbox = collect(again);
    admit(again);
    again.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_rec_back" }));
    await readUntil(againInbox, (message) => message.includes('"idle"'));
    await stored();
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ kit_id: KIT, status: "saved" });
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
    expect((await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.size).toBeGreaterThan(CAPTURE_WAV_HEADER_BYTES);
    again.close(1000, "done");
  });

  it("records at most 15 minutes and drops audio past that cap", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // 24 is flat. The high-pass seeds on the first sample, so the second is silence. The later burst is past the cap.
    recorder!.addUplink(tone(16_000, 24), now);
    recorder!.addUplink(tone(160, 9000), now + 16 * 60 * 1000);
    await finishCapture(env, recorder!, now + 20 * 60 * 1000);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "saved", duration_ms: 15 * 60 * 1000, audio_bytes: CAPTURE_WAV_HEADER_BYTES + 16_000 * 60 * 15 });
    const stored = await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer();
    const samples = samplesOf(stored);
    expect(samples.length).toBe(16_000 * 60 * 15);
    expect(samples[0]).toBe(0);
    expect(samples[15_999]).toBe(0);
    expect(samples[16_000]).toBe(0);
    expect(samples[samples.length - 1]).toBe(0);
  });

  it("abandons a recording when more than 8 MiB of audio is waiting on the bucket", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // 53 ten-second segments are queued before any write runs: 8,480,000 bytes of μ-law, over the 8 MiB backlog.
    // A flat tone would be removed by the uplink high-pass and would not count. This one stays loud.
    const loud = new Int16Array(16_000 * 530);
    for (let i = 0; i < loud.length; i += 1) loud[i] = i % 2 === 0 ? 4_000 : -4_000;
    recorder!.addUplink(new Uint8Array(loud.buffer), now);
    await finishCapture(env, recorder!, now + 530_000);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(await keys()).toEqual([]);
  });

  it("keeps a recording through silence that would exceed the backlog if those bytes counted", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // Nine minutes of μ-law is 8,640,000 bytes, over the 8 MiB backlog. Silence must not count toward it.
    recorder!.addUplink(tone(16_000 * 60 * 9, 0), now);
    await finishCapture(env, recorder!, now + 9 * 60 * 1000);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "saved", duration_ms: 9 * 60 * 1000 });
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
    const wav = new Uint8Array(await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer());
    expect(wav[CAPTURE_WAV_HEADER_BYTES]).toBe(0xff);
    expect(wav[wav.byteLength - 1]).toBe(0xff);
  });

  it("writes a silent segment as μ-law 0xFF while the call is still up", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    recorder!.addUplink(tone(160, 1000), now);
    // The gap flushes the empty ten-second segment between the two utterances.
    recorder!.addUplink(tone(160, 1000), now + 25_000);
    await waitFor(async () => (await keys()).some((key) => key.endsWith("seg/000001.pcm")));
    const key = (await keys()).find((item) => item.endsWith("seg/000001.pcm"));
    const segment = new Uint8Array(await (await bucket.get(key!))!.arrayBuffer());
    expect(segment.byteLength).toBe(CAPTURE_SEGMENT_SAMPLES);
    expect(segment.every((byte) => byte === 0xff)).toBe(true);
    await finishCapture(env, recorder!, now + 25_000);
  });

  it("pads an odd-length hangup so the data chunk is even", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    // Three samples is odd, so the WAV pads one byte. The high-pass seeds on the first, and the step to 24 is kept.
    recorder!.addUplink(new Uint8Array(new Int16Array([0, 24, 200]).buffer), now);
    await finishCapture(env, recorder!, now);
    const [row] = await rows();
    const payload = (row!.audio_bytes ?? 0) - CAPTURE_WAV_HEADER_BYTES;
    expect(payload).toBe(4);
    const wav = await (await bucket.get(`calls/${KIT}/${row!.call_id}/audio.wav`))!.arrayBuffer();
    expectMulawWav(wav, 4);
    const bytes = new Uint8Array(wav);
    expect(bytes[CAPTURE_WAV_HEADER_BYTES]).toBe(0xff);
    expect(bytes[CAPTURE_WAV_HEADER_BYTES + 1]).toBe(linearToMulaw(24));
    expect(bytes[CAPTURE_WAV_HEADER_BYTES + 2]).toBe(linearToMulaw(200));
    expect(bytes[CAPTURE_WAV_HEADER_BYTES + 3]).toBe(0xff);
  });

  it("stores half the bytes of 16-bit PCM for the same samples", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    recorder!.addUplink(tone(16_000, 1000), now);
    await finishCapture(env, recorder!, now + 1000);
    const [row] = await rows();
    expect(row!.audio_bytes).toBe(CAPTURE_WAV_HEADER_BYTES + 16_000);
  });

  it("with the bucket bound but migration 0011 missing, stores no row, logs capture_not_saved, and storesCalls is false", async () => {
    await setSwitch(true);
    await env.CONFIG_DB.prepare("DROP TABLE call_capture").run();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const body = (await (await authed("/v0/dashboard")).json()) as { kits: { kitId: string; capture?: { enabled: boolean; storesCalls: boolean } }[] };
      expect(body.kits.find((kit) => kit.kitId === KIT)?.capture).toEqual({ enabled: true, storesCalls: false });
      expect(await captureStoresCalls(env)).toBe(false);
      await oneCall("intent_rec_no_table");
      expect(await keys()).toEqual([]);
      const events = lines.flatMap((line) => {
        try {
          return [JSON.parse(line) as { event?: string }];
        } catch {
          return [];
        }
      });
      expect(events.some((event) => event.event === "capture_not_saved")).toBe(true);
    } finally {
      spy.mockRestore();
      await applySql(migration11);
    }
  });

  it("captureStoresCalls is false only when the call_capture table is missing", async () => {
    expect(await captureStoresCalls(env)).toBe(true);
    const database = (message: string) =>
      ({
        prepare: () => ({
          first: () => Promise.reject(new Error(message)),
        }),
      }) as unknown as D1Database;
    const withDatabase = (message: string): Env =>
      ({ ...(env as unknown as Record<string, unknown>), CONFIG_DB: database(message) }) as unknown as Env;
    expect(await captureStoresCalls(withDatabase("D1_ERROR: no such table: call_capture: SQLITE_ERROR"))).toBe(false);
    await expect(captureStoresCalls(withDatabase("D1_ERROR: database is locked"))).rejects.toThrow(/locked/);
  });

  it("reports speechStored user_switch_only from readiness when this Worker can record", async () => {
    const body = (await (await authed("/v0/readiness")).json()) as { retention: { speechStored: unknown } };
    expect(body.retention.speechStored).toBe("user_switch_only");
    expect(body.retention).not.toHaveProperty("kidSpeechStored");
  });

  it("expires a saved call even when a stale call has many segments", async () => {
    const now = Date.now();
    const staleId = "call_000000000000000000000000000000d1";
    const dueId = "call_000000000000000000000000000000d2";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(staleId, KIT, now - CAPTURE_STALE_MS - 1000, now)
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
    )
      .bind(dueId, KIT, now - CAPTURE_RETENTION_MS - 1000, now - CAPTURE_RETENTION_MS, 44, now - 1000)
      .run();
    await bucket.put(`calls/${KIT}/${dueId}/audio.wav`, new Uint8Array(44));
    for (let n = 0; n < 40; n += 1) {
      await bucket.put(`calls/${KIT}/${staleId}/seg/${String(n).padStart(6, "0")}.pcm`, new Uint8Array([n]));
    }
    let gets = 0;
    const order: string[] = [];
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket; CONFIG_DB: D1Database };
    const real = holder.CALL_CAPTURE;
    const realDb = holder.CONFIG_DB;
    holder.CALL_CAPTURE = {
      put: real.put.bind(real),
      get: (key: string) => {
        gets += 1;
        return real.get(key);
      },
      head: real.head.bind(real),
      list: (options?: R2ListOptions) => {
        order.push(`list ${options?.prefix ?? ""}`);
        return real.list(options);
      },
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    holder.CONFIG_DB = {
      prepare(sql: string) {
        const statement = realDb.prepare(sql);
        return {
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              all: () => bound.all(),
              run: () => {
                order.push(`run ${sql}`);
                return bound.run();
              },
              first: () => bound.first(),
            };
          },
        };
      },
    } as unknown as D1Database;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 1, closed: 1 });
    } finally {
      holder.CALL_CAPTURE = real;
      holder.CONFIG_DB = realDb;
    }
    expect(gets).toBe(0);
    const expiryDelete = order.findIndex((entry) => entry.startsWith("run") && entry.includes("DELETE FROM call_capture"));
    const staleList = order.findIndex((entry) => entry.startsWith("list ") && entry.includes(staleId));
    expect(expiryDelete).toBeGreaterThanOrEqual(0);
    expect(staleList).toBeGreaterThan(expiryDelete);
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    expect(byId.has(dueId)).toBe(false);
    expect(byId.get(staleId)).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(await keys()).toEqual([]);
  });

  it("keeps a stored PCM WAV and a stored μ-law WAV, and the duration follows each header", async () => {
    const now = Date.now();
    const startedAt = now - CAPTURE_STALE_MS - 1000;
    const pcmId = "call_000000000000000000000000000000d2";
    const mulawId = "call_000000000000000000000000000000d3";
    const insert = (callId: string) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)")
        .bind(callId, KIT, startedAt, startedAt + CAPTURE_RETENTION_MS)
        .run();
    await insert(pcmId);
    await insert(mulawId);
    const pcm = pcmWav(160, 1000);
    const data = mulawFill(160, 1000);
    const header = captureWavHeader(data.byteLength);
    const mulaw = new Uint8Array(header.byteLength + data.byteLength);
    mulaw.set(header);
    mulaw.set(data, header.byteLength);
    await bucket.put(`calls/${KIT}/${pcmId}/audio.wav`, pcm);
    await bucket.put(`calls/${KIT}/${pcmId}/seg/000000.pcm`, mulawFill(80, 9));
    await bucket.put(`calls/${KIT}/${pcmId}/transcript.json`, "{\"lines\":[]}");
    await bucket.put(`calls/${KIT}/${mulawId}/audio.wav`, mulaw);
    await bucket.put(`calls/${KIT}/${mulawId}/seg/000000.pcm`, mulawFill(80, 9));
    await bucket.put(`calls/${KIT}/${mulawId}/transcript.json`, "{\"lines\":[1]}");
    const sweepAt = now + 60_000;
    expect(await sweepCaptures(env, sweepAt)).toEqual({ expired: 0, closed: 2 });
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    const pcmHead = await bucket.head(`calls/${KIT}/${pcmId}/audio.wav`);
    const mulawHead = await bucket.head(`calls/${KIT}/${mulawId}/audio.wav`);
    expect(byId.get(pcmId)).toMatchObject({
      status: "saved",
      audio_bytes: pcm.byteLength,
      duration_ms: 10,
      ended_at: pcmHead!.uploaded.getTime(),
      expires_at: pcmHead!.uploaded.getTime() + CAPTURE_RETENTION_MS,
    });
    expect(byId.get(mulawId)).toMatchObject({
      status: "saved",
      audio_bytes: mulaw.byteLength,
      duration_ms: 10,
      ended_at: mulawHead!.uploaded.getTime(),
    });
    expect(byId.get(pcmId)!.ended_at).not.toBe(sweepAt);
    const keptPcm = new Uint8Array(await (await bucket.get(`calls/${KIT}/${pcmId}/audio.wav`))!.arrayBuffer());
    expect(keptPcm).toEqual(pcm);
    expect(await (await bucket.get(`calls/${KIT}/${pcmId}/transcript.json`))!.text()).toBe("{\"lines\":[]}");
    expect(await (await bucket.get(`calls/${KIT}/${mulawId}/transcript.json`))!.text()).toBe("{\"lines\":[1]}");
    expect(await keys()).toEqual([
      `calls/${KIT}/${pcmId}/audio.wav`,
      `calls/${KIT}/${pcmId}/transcript.json`,
      `calls/${KIT}/${mulawId}/audio.wav`,
      `calls/${KIT}/${mulawId}/transcript.json`,
    ]);
  });

  it("leaves a whole WAV recording when its header cannot be read", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000d4";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now - CAPTURE_STALE_MS - 1000, now)
      .run();
    const wav = captureWavHeader(160);
    const body = new Uint8Array(wav.byteLength + 160);
    body.set(wav);
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, body);
    await bucket.put(`calls/${KIT}/${callId}/transcript.json`, "{}");
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const real = holder.CALL_CAPTURE;
    holder.CALL_CAPTURE = {
      put: real.put.bind(real),
      get: () => Promise.resolve(null),
      head: real.head.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 0 });
    } finally {
      holder.CALL_CAPTURE = real;
      spy.mockRestore();
    }
    expect((await rows())[0]).toMatchObject({ status: "recording", call_id: callId });
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/audio.wav`, `calls/${KIT}/${callId}/transcript.json`]);
    expect(lines.some((line) => line.includes("capture_sweep_failed"))).toBe(true);
  });

  it("retries four unreadable stale WAVs, then drops them so a fifth call can close", async () => {
    const now = Date.now();
    const idFor = (n: number) => `call_${n.toString(16).padStart(32, "0")}`;
    const insert = (callId: string, startedAt: number) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)").bind(
        callId,
        KIT,
        startedAt,
        startedAt + CAPTURE_RETENTION_MS,
      ).run();
    for (let n = 1; n <= 4; n += 1) {
      const callId = idFor(n);
      await insert(callId, now - CAPTURE_STALE_MS - 60_000 - n);
      await bucket.put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array(120));
      await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([n]));
    }
    const goodId = idFor(5);
    await insert(goodId, now - CAPTURE_STALE_MS - 1000);
    const data = mulawFill(160, 1000);
    const header = captureWavHeader(data.byteLength);
    const good = new Uint8Array(header.byteLength + data.byteLength);
    good.set(header);
    good.set(data, header.byteLength);
    await bucket.put(`calls/${KIT}/${goodId}/audio.wav`, good);
    await bucket.put(`calls/${KIT}/${goodId}/seg/000000.pcm`, mulawFill(80, 9));
    const stillRecording = async () => (await rows()).every((row) => row.status === "recording");
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 0 });
    expect(await stillRecording()).toBe(true);
    expect((await keys()).filter((key) => key.includes("/seg/"))).toHaveLength(5);
    const dayLater = now + 24 * 60 * 60 * 1000;
    expect(await sweepCaptures(env, dayLater)).toEqual({ expired: 0, closed: 0 });
    expect(await stillRecording()).toBe(true);
    const pastRetry = now + CAPTURE_HEADER_RETRY_MS;
    expect(await sweepCaptures(env, pastRetry)).toEqual({ expired: 0, closed: 4 });
    const afterGiveUp = new Map((await rows()).map((row) => [row.call_id, row]));
    for (let n = 1; n <= 4; n += 1) expect(afterGiveUp.get(idFor(n))).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(afterGiveUp.get(goodId)).toMatchObject({ status: "recording" });
    const left = await keys();
    for (let n = 1; n <= 4; n += 1) expect(left.some((key) => key.includes(idFor(n)))).toBe(false);
    expect(left).toContain(`calls/${KIT}/${goodId}/audio.wav`);
    expect(left).toContain(`calls/${KIT}/${goodId}/seg/000000.pcm`);
    expect(await sweepCaptures(env, pastRetry + 60_000)).toEqual({ expired: 0, closed: 1 });
    expect((await rows()).find((row) => row.call_id === goodId)).toMatchObject({ status: "saved", audio_bytes: good.byteLength, duration_ms: 10 });
    const kept = await keys();
    expect(kept).toEqual([`calls/${KIT}/${goodId}/audio.wav`]);
  });

  it("deletes a not-WAVE file and its transcript once the retry is over", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000c8";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now - CAPTURE_STALE_MS - CAPTURE_HEADER_RETRY_MS, now)
      .run();
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${callId}/transcript.json`, "{\"lines\":[1]}");
    await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([1]));
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect((await rows())[0]).toMatchObject({
      status: "not_saved",
      audio_bytes: null,
      duration_ms: null,
      ended_at: now,
      expires_at: now + CAPTURE_RETENTION_MS,
      call_id: callId,
    });
    expect(await keys()).toEqual([]);
    expect(lines.some((line) => line.includes('"event":"capture_sweep_failed"'))).toBe(true);
  });

  it("keeps an unreadable WAV one millisecond inside the retry and drops it on the boundary", async () => {
    const now = Date.now();
    const limit = CAPTURE_STALE_MS + CAPTURE_HEADER_RETRY_MS;
    const keptId = "call_000000000000000000000000000000c6";
    const droppedId = "call_000000000000000000000000000000c7";
    const insert = (callId: string, startedAt: number) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)").bind(
        callId,
        KIT,
        startedAt,
        now,
      ).run();
    await insert(droppedId, now - limit);
    await insert(keptId, now - limit + 1);
    await bucket.put(`calls/${KIT}/${droppedId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${droppedId}/seg/000000.pcm`, new Uint8Array([1]));
    await bucket.put(`calls/${KIT}/${keptId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${keptId}/seg/000000.pcm`, new Uint8Array([2]));
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 1 });
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    expect(byId.get(droppedId)).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(byId.get(keptId)).toMatchObject({ status: "recording" });
    const left = await keys();
    expect(left.some((key) => key.includes(droppedId))).toBe(false);
    expect(left).toEqual([`calls/${KIT}/${keptId}/audio.wav`, `calls/${KIT}/${keptId}/seg/000000.pcm`]);
  });

  it("saves a 44-byte PCM header, which a 64-byte read would treat as short", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000b1";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now - CAPTURE_STALE_MS - 1000, now)
      .run();
    const wav = pcmWav(0, 0);
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, wav);
    await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([1]));
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 1 });
    const head = await bucket.head(`calls/${KIT}/${callId}/audio.wav`);
    expect(head?.size).toBe(44);
    expect(head?.size).toBeLessThan(64);
    expect((await rows())[0]).toMatchObject({
      status: "saved",
      audio_bytes: 44,
      duration_ms: 0,
      call_id: callId,
      ended_at: head!.uploaded.getTime(),
      expires_at: head!.uploaded.getTime() + CAPTURE_RETENTION_MS,
    });
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/audio.wav`]);
  });

  it("closes one stale batch of a bad header, a good WAV, and a young unreadable row", async () => {
    const now = Date.now();
    const limit = CAPTURE_STALE_MS + CAPTURE_HEADER_RETRY_MS;
    const badId = "call_000000000000000000000000000000c3";
    const goodId = "call_000000000000000000000000000000c4";
    const youngId = "call_000000000000000000000000000000c5";
    const insert = (callId: string, startedAt: number) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)").bind(
        callId,
        KIT,
        startedAt,
        now,
      ).run();
    await insert(badId, now - limit - 10);
    await insert(goodId, now - limit - 5);
    await insert(youngId, now - CAPTURE_STALE_MS - 1000);
    await bucket.put(`calls/${KIT}/${badId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${badId}/transcript.json`, "{}");
    await bucket.put(`calls/${KIT}/${badId}/seg/000000.pcm`, new Uint8Array([1]));
    const data = mulawFill(160, 1000);
    const header = captureWavHeader(data.byteLength);
    const good = new Uint8Array(header.byteLength + data.byteLength);
    good.set(header);
    good.set(data, header.byteLength);
    await bucket.put(`calls/${KIT}/${goodId}/audio.wav`, good);
    await bucket.put(`calls/${KIT}/${goodId}/seg/000000.pcm`, mulawFill(80, 9));
    await bucket.put(`calls/${KIT}/${youngId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${youngId}/seg/000000.pcm`, new Uint8Array([3]));
    expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 2 });
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    expect(byId.get(badId)).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(byId.get(goodId)).toMatchObject({ status: "saved", audio_bytes: good.byteLength, duration_ms: 10 });
    expect(byId.get(youngId)).toMatchObject({ status: "recording" });
    const left = await keys();
    expect(left.some((key) => key.includes(badId))).toBe(false);
    expect(left).toContain(`calls/${KIT}/${goodId}/audio.wav`);
    expect(left.some((key) => key.includes(`${goodId}/seg/`))).toBe(false);
    expect(left).toContain(`calls/${KIT}/${youngId}/audio.wav`);
    expect(left).toContain(`calls/${KIT}/${youngId}/seg/000000.pcm`);
  });

  it("keeps the WAV, transcript and segments when a header get fails past the retry", async () => {
    const modes = [
      { name: "null", callId: "call_000000000000000000000000000000c1", get: () => Promise.resolve(null) },
      { name: "throw", callId: "call_000000000000000000000000000000c2", get: () => Promise.reject(new Error("transient")) },
    ] as const;
    for (const mode of modes) {
      const now = Date.now();
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
      )
        .bind(mode.callId, KIT, now - CAPTURE_STALE_MS - CAPTURE_HEADER_RETRY_MS, now)
        .run();
      const wav = captureWavHeader(160);
      const body = new Uint8Array(wav.byteLength + 160);
      body.set(wav);
      await bucket.put(`calls/${KIT}/${mode.callId}/audio.wav`, body);
      await bucket.put(`calls/${KIT}/${mode.callId}/transcript.json`, `{\"mode\":\"${mode.name}\"}`);
      await bucket.put(`calls/${KIT}/${mode.callId}/seg/000000.pcm`, new Uint8Array([1]));
      const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
      const real = holder.CALL_CAPTURE;
      holder.CALL_CAPTURE = {
        put: real.put.bind(real),
        get: mode.get,
        head: real.head.bind(real),
        list: real.list.bind(real),
        delete: real.delete.bind(real),
      } as unknown as R2Bucket;
      try {
        expect(await sweepCaptures(env, now), mode.name).toEqual({ expired: 0, closed: 1 });
      } finally {
        holder.CALL_CAPTURE = real;
      }
      expect((await rows()).find((row) => row.call_id === mode.callId), mode.name).toMatchObject({ status: "not_saved", audio_bytes: null });
      const left = (await keys()).filter((key) => key.includes(mode.callId));
      expect(left, mode.name).toEqual([
        `calls/${KIT}/${mode.callId}/audio.wav`,
        `calls/${KIT}/${mode.callId}/seg/000000.pcm`,
        `calls/${KIT}/${mode.callId}/transcript.json`,
      ]);
    }
  });

  it("keeps a young row recording when the header body throws", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000b8";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now - CAPTURE_STALE_MS - 1000, now)
      .run();
    const wav = captureWavHeader(160);
    const body = new Uint8Array(wav.byteLength + 160);
    body.set(wav);
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, body);
    await bucket.put(`calls/${KIT}/${callId}/transcript.json`, "{}");
    await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([1]));
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const real = holder.CALL_CAPTURE;
    holder.CALL_CAPTURE = {
      put: real.put.bind(real),
      get: () => Promise.resolve({ arrayBuffer: () => Promise.reject(new Error("body")) }),
      head: real.head.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 0 });
    } finally {
      holder.CALL_CAPTURE = real;
    }
    expect((await rows())[0]).toMatchObject({ status: "recording", call_id: callId });
    expect(await keys()).toEqual([
      `calls/${KIT}/${callId}/audio.wav`,
      `calls/${KIT}/${callId}/seg/000000.pcm`,
      `calls/${KIT}/${callId}/transcript.json`,
    ]);
  });

  it("keeps the files when a header body comes back empty or short past the retry", async () => {
    const bodies = [
      { name: "empty", callId: "call_000000000000000000000000000000b6", bytes: new ArrayBuffer(0) },
      { name: "short", callId: "call_000000000000000000000000000000b7", bytes: new Uint8Array(30).buffer },
    ];
    for (const mode of bodies) {
      const now = Date.now();
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
      )
        .bind(mode.callId, KIT, now - CAPTURE_STALE_MS - CAPTURE_HEADER_RETRY_MS, now)
        .run();
      await bucket.put(`calls/${KIT}/${mode.callId}/audio.wav`, new Uint8Array(120));
      await bucket.put(`calls/${KIT}/${mode.callId}/transcript.json`, `{\"mode\":\"${mode.name}\"}`);
      await bucket.put(`calls/${KIT}/${mode.callId}/seg/000000.pcm`, new Uint8Array([1]));
      const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
      const real = holder.CALL_CAPTURE;
      holder.CALL_CAPTURE = {
        put: real.put.bind(real),
        get: () => Promise.resolve({ arrayBuffer: () => Promise.resolve(mode.bytes) }),
        head: real.head.bind(real),
        list: real.list.bind(real),
        delete: real.delete.bind(real),
      } as unknown as R2Bucket;
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
      try {
        expect(await sweepCaptures(env, now), mode.name).toEqual({ expired: 0, closed: 1 });
      } finally {
        holder.CALL_CAPTURE = real;
        spy.mockRestore();
      }
      expect((await rows()).find((row) => row.call_id === mode.callId), mode.name).toMatchObject({
        status: "not_saved",
        audio_bytes: null,
        duration_ms: null,
        ended_at: now,
        expires_at: now + CAPTURE_RETENTION_MS,
      });
      expect(lines.some((line) => line.includes('"event":"capture_sweep_failed"')), mode.name).toBe(true);
      const left = (await keys()).filter((key) => key.includes(mode.callId));
      expect(left, mode.name).toEqual([
        `calls/${KIT}/${mode.callId}/audio.wav`,
        `calls/${KIT}/${mode.callId}/seg/000000.pcm`,
        `calls/${KIT}/${mode.callId}/transcript.json`,
      ]);
    }
  });

  it("gives up a missed header read beside a kept WAV and a young unreadable row", async () => {
    const now = Date.now();
    const limit = CAPTURE_STALE_MS + CAPTURE_HEADER_RETRY_MS;
    const missedId = "call_000000000000000000000000000000b3";
    const goodId = "call_000000000000000000000000000000b4";
    const youngId = "call_000000000000000000000000000000b5";
    const insert = (callId: string, startedAt: number) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)").bind(
        callId,
        KIT,
        startedAt,
        now,
      ).run();
    await insert(missedId, now - limit - 10);
    await insert(goodId, now - limit - 5);
    await insert(youngId, now - CAPTURE_STALE_MS - 1000);
    const wav = captureWavHeader(160);
    const stored = new Uint8Array(wav.byteLength + 160);
    stored.set(wav);
    await bucket.put(`calls/${KIT}/${missedId}/audio.wav`, stored);
    await bucket.put(`calls/${KIT}/${missedId}/transcript.json`, "{}");
    await bucket.put(`calls/${KIT}/${missedId}/seg/000000.pcm`, new Uint8Array([1]));
    const data = mulawFill(160, 1000);
    const header = captureWavHeader(data.byteLength);
    const good = new Uint8Array(header.byteLength + data.byteLength);
    good.set(header);
    good.set(data, header.byteLength);
    await bucket.put(`calls/${KIT}/${goodId}/audio.wav`, good);
    await bucket.put(`calls/${KIT}/${goodId}/seg/000000.pcm`, mulawFill(80, 9));
    await bucket.put(`calls/${KIT}/${youngId}/audio.wav`, new Uint8Array(120));
    await bucket.put(`calls/${KIT}/${youngId}/seg/000000.pcm`, new Uint8Array([3]));
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const real = holder.CALL_CAPTURE;
    holder.CALL_CAPTURE = {
      put: real.put.bind(real),
      get: (key: string, options?: R2GetOptions) => (key.includes(missedId) ? Promise.resolve(null) : real.get(key, options)),
      head: real.head.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 2 });
    } finally {
      holder.CALL_CAPTURE = real;
    }
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    expect(byId.get(missedId)).toMatchObject({ status: "not_saved", audio_bytes: null, duration_ms: null, ended_at: now });
    expect(byId.get(goodId)).toMatchObject({ status: "saved", audio_bytes: good.byteLength, duration_ms: 10 });
    expect(byId.get(youngId)).toMatchObject({ status: "recording" });
    const left = await keys();
    expect(left).toContain(`calls/${KIT}/${missedId}/audio.wav`);
    expect(left).toContain(`calls/${KIT}/${missedId}/transcript.json`);
    expect(left).toContain(`calls/${KIT}/${missedId}/seg/000000.pcm`);
    expect(left).toContain(`calls/${KIT}/${goodId}/audio.wav`);
    expect(left.some((key) => key.includes(`${goodId}/seg/`))).toBe(false);
    expect(left).toContain(`calls/${KIT}/${youngId}/audio.wav`);
    expect(left).toContain(`calls/${KIT}/${youngId}/seg/000000.pcm`);
  });

  it("deletes an hour-old call folder with no row, and leaves a recent folder and one that has a row", async () => {
    const orphan = "call_000000000000000000000000000000f1";
    const kept = "call_000000000000000000000000000000f3";
    await bucket.put(`calls/${KIT}/${orphan}/audio.wav`, tone(160, 1));
    await bucket.put(`calls/${KIT}/${orphan}/seg/000000.pcm`, tone(80, 2));
    await bucket.put(`calls/${KIT}/${kept}/audio.wav`, tone(160, 4));
    const fresh = Date.now();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
    )
      .bind(kept, KIT, fresh, fresh + 10, 44 + 320, fresh + CAPTURE_RETENTION_MS)
      .run();
    await sweepCaptures(env, fresh);
    expect((await keys()).some((key) => key.includes(orphan))).toBe(true);
    await sweepCaptures(env, fresh + CAPTURE_STALE_MS + 5_000);
    const left = await keys();
    expect(left.some((key) => key.includes(orphan))).toBe(false);
    expect(left.some((key) => key.includes(kept))).toBe(true);
  });

  it("closes a stale row whose list fails, so it does not keep the slot, and still closes the others", async () => {
    const now = Date.now();
    const startedAt = now - CAPTURE_STALE_MS - 1000;
    const bad = "call_000000000000000000000000000000e1";
    const good = "call_000000000000000000000000000000e2";
    const insert = (callId: string) =>
      env.CONFIG_DB.prepare("INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)")
        .bind(callId, KIT, startedAt, startedAt + CAPTURE_RETENTION_MS)
        .run();
    await insert(bad);
    await insert(good);
    await bucket.put(`calls/${KIT}/${good}/seg/000000.pcm`, tone(160, 4));
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const wrapped = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      delete: bucket.delete.bind(bucket),
      list: (options?: R2ListOptions) => {
        if (options?.prefix?.includes(bad)) return Promise.reject(new Error("synthetic list failure"));
        return bucket.list(options);
      },
    } as unknown as R2Bucket;
    holder.CALL_CAPTURE = wrapped;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 2 });
    } finally {
      holder.CALL_CAPTURE = bucket;
      spy.mockRestore();
    }
    const byId = new Map((await rows()).map((row) => [row.call_id, row]));
    expect(byId.get(good)).toMatchObject({ status: "not_saved", audio_bytes: null });
    expect(byId.get(bad)).toMatchObject({ status: "not_saved", audio_bytes: null });
    const failed = lines.filter((line) => line.includes('"event":"capture_sweep_failed"'));
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.join("\n")).not.toContain(bad);
    expect(failed.join("\n")).not.toContain("synthetic");
  });

  it("keeps a saved WAV when the transcript sidecar cannot be written, and leaves no sidecar key", async () => {
    const failing = withBucket(failingBucket(/transcript\.json$/));
    const now = Date.now();
    const callId = "call_000000000000000000000000000000e1";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now, now + CAPTURE_RETENTION_MS)
      .run();
    const recorder = new CallRecorder(failing.CALL_CAPTURE as R2Bucket, KIT, callId, now, Promise.resolve(true));
    recorder.addUplink(tone(160, 5), now);
    expect(recorder.keep("transcript.json", "{\"v\":1}")).toBe(true);
    await finishCapture(failing, recorder, now + 20);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "saved", call_id: callId });
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/audio.wav`]);
  });

  it("keeps a sidecar while the switch read is pending, then drops it if the switch is off and stores it if the switch is on", async () => {
    const callOff = "call_000000000000000000000000000000a1";
    let resolveOff: (on: boolean) => void = () => undefined;
    const off = new CallRecorder(bucket, KIT, callOff, 0, new Promise<boolean>((resolve) => {
      resolveOff = resolve;
    }));
    expect(off.keep("transcript.json", "{\"side\":\"off\"}")).toBe(true);
    resolveOff(false);
    expect(await off.finish(10)).toBe("off");
    expect(off.kept()).toEqual([]);
    expect(await keys()).toEqual([]);

    const now = Date.now();
    const callOn = "call_000000000000000000000000000000a2";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callOn, KIT, now, now + CAPTURE_RETENTION_MS)
      .run();
    let resolveOn: (on: boolean) => void = () => undefined;
    const on = new CallRecorder(bucket, KIT, callOn, now, new Promise<boolean>((resolve) => {
      resolveOn = resolve;
    }));
    expect(on.keep("transcript.json", "{\"side\":\"on\"}")).toBe(true);
    on.addUplink(tone(160, 5), now);
    resolveOn(true);
    await finishCapture(env, on, now + 20);
    expect(on.kept()).toEqual([["transcript.json", "{\"side\":\"on\"}"]]);
    expect(await keys()).toEqual([`calls/${KIT}/${callOn}/audio.wav`, `calls/${KIT}/${callOn}/transcript.json`]);
  });

  it("does not log capture_transcript_not_saved when endCapture runs for a failed recording", async () => {
    const callId = "call_000000000000000000000000000000b1";
    const now = Date.now();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId, KIT, now, now + CAPTURE_RETENTION_MS)
      .run();
    const refusing = {
      put: () => Promise.reject(new Error("synthetic write failure")),
      get: (key: string) => bucket.get(key),
      head: (key: string) => bucket.head(key),
      list: (options?: R2ListOptions) => bucket.list(options),
      delete: (key: string | string[]) => bucket.delete(key),
    } as unknown as R2Bucket;
    const recorder = new CallRecorder(refusing, KIT, callId, now, Promise.resolve(true));
    for (let second = 0; second < 12; second += 1) recorder.addUplink(tone(16_000, 1), now + second * 1000);
    await recorder.isRecording();
    for (let i = 0; i < 20 && !recorder.failed(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recorder.failed()).toBe(true);
    const collector = createTranscriptCollector(now);
    collectTranscription(collector, { serverContent: { inputTranscription: { text: "hello" } } }, now + 1);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const memory = { capture: recorder, transcript: { recorder, collector }, captureDone: Promise.resolve() };
    try {
      endCapture({ env, memory } as unknown as Parameters<typeof endCapture>[0]);
      await memory.captureDone;
    } finally {
      spy.mockRestore();
    }
    expect(lines.some((line) => line.includes('"event":"capture_transcript_not_saved"'))).toBe(false);
    expect((await rows()).find((row) => row.call_id === callId)?.status).toBe("not_saved");
  });

  it("looks up every hour-old folder, keeps those with a row, and stops when the subrequest budget is spent", async () => {
    const fresh = Date.now();
    const idFor = (n: number) => `call_${n.toString(16).padStart(32, "0")}`;
    // Saved calls scattered through the listing, including past the first ones. One select sees all of them.
    const rowIds = [5, 60, 110, 160, 210];
    const total = 260;
    for (let n = 1; n <= total; n += 1) {
      const callId = idFor(n);
      await bucket.put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array([rowIds.includes(n) ? 1 : 2]));
      if (!rowIds.includes(n)) continue;
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
      )
        .bind(callId, KIT, fresh, fresh + 10, 1, fresh + CAPTURE_RETENTION_MS)
        .run();
    }
    await sweepCaptures(env, fresh + CAPTURE_STALE_MS + 60_000);
    const left = await keys();
    for (const n of rowIds) expect(left).toContain(`calls/${KIT}/${idFor(n)}/audio.wav`);
    const orphanLeft = left.filter((key) => {
      const match = /\/(call_[0-9a-f]{32})\//.exec(key);
      if (!match?.[1]) return false;
      return !rowIds.includes(Number.parseInt(match[1].slice(5), 16));
    });
    // Expiry select, stale select, one calls/ page, and the orphan select. The rest of the 20-subrequest share is deletes.
    const cap = CRON_SUBREQUEST_LIMIT - CRON_RESERVED - 4;
    expect(orphanLeft).toHaveLength(total - rowIds.length - cap);
  });

  it("counts R2 and D1 calls in the worst case and stays inside the subrequest share", async () => {
    const now = Date.now();
    const idFor = (n: number) => `call_${n.toString(16).padStart(32, "0")}`;
    for (let n = 1; n <= 200; n += 1) {
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
      )
        .bind(idFor(n), KIT, 1, 2, 44, 1)
        .run();
    }
    for (let n = 1; n <= 4; n += 1) {
      const callId = idFor(300 + n);
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
      )
        .bind(callId, KIT, now - CAPTURE_STALE_MS - 1000, now + CAPTURE_RETENTION_MS)
        .run();
      await bucket.put(`calls/${KIT}/${callId}/audio.wav`, pcmWav(1, n));
      await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([n]));
    }
    for (let n = 1; n <= 20; n += 1) await bucket.put(`calls/${KIT}/${idFor(400 + n)}/audio.wav`, new Uint8Array([n]));
    const logTable = await env.CONFIG_DB.prepare("SELECT name FROM sqlite_master WHERE name = 'call_log'").first();
    if (!logTable) {
      await env.CONFIG_DB.prepare(
        `CREATE TABLE call_log (
          call_id TEXT PRIMARY KEY,
          kit_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          duration_ms INTEGER,
          direction TEXT NOT NULL,
          kind TEXT NOT NULL,
          other_party TEXT,
          outcome TEXT,
          expires_at INTEGER NOT NULL
        )`,
      ).run();
    }
    const tally = { r2: 0, d1: 0, notes: 0 };
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket; CONFIG_DB: D1Database };
    const realBucket = holder.CALL_CAPTURE;
    const realDb = holder.CONFIG_DB;
    const countedR2 = new Set(["list", "get", "head", "put", "delete"]);
    holder.CALL_CAPTURE = new Proxy(realBucket, {
      get(target, prop, receiver) {
        if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        if (!countedR2.has(prop)) return () => { throw new Error(`uncounted R2 method ${prop}`); };
        return (...args: unknown[]) => {
          tally.r2 += 1;
          return (value as (...values: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const countSql = (sql: string) => {
      if (sql.includes("operational_record")) tally.notes += 1;
      else tally.d1 += 1;
    };
    const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, prop, receiver) {
          if (prop === "bind") {
            return (...values: unknown[]) => wrapStatement(target.bind(...values), sql);
          }
          if (prop === "all" || prop === "run" || prop === "first" || prop === "raw") {
            return (...args: unknown[]) => {
              countSql(sql);
              return (target[prop] as (...values: unknown[]) => unknown).apply(target, args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          if (typeof value === "function") return () => { throw new Error(`uncounted D1 statement method ${String(prop)}`); };
          return value;
        },
      });
    holder.CONFIG_DB = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => wrapStatement(target.prepare(sql), sql);
        }
        if (prop === "batch") {
          return (statements: D1PreparedStatement[]) => {
            tally.d1 += 1;
            return target.batch(statements);
          };
        }
        if (prop === "exec") {
          return (sql: string) => {
            tally.d1 += 1;
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === "function") return () => { throw new Error(`uncounted D1 method ${String(prop)}`); };
        return value;
      },
    });
    const budget = emptySweepBudget();
    try {
      await sweepCaptures(env, now + CAPTURE_STALE_MS + 60_000, budget);
      const capturePhase = tally.r2 + tally.d1;
      await sweepCallLogs(env, now + CAPTURE_STALE_MS + 60_000, budget);
      const callLogPhase = tally.r2 + tally.d1 - capturePhase;
      // Full expiry (6) plus a stale close of four kept WAVs, header reads included. That spends the
      // 20-subrequest share, so calls/ is not listed and no orphan is deleted. The call log's 3 then
      // come from the reserve. Retention (5) and speech (20) are the other waitUntils.
      expect(capturePhase).toBe(CRON_SUBREQUEST_LIMIT - CRON_RESERVED);
      expect(budget.used).toBe(capturePhase);
      expect(callLogPhase).toBe(3);
      expect(budget.callLog).toBe(3);
      expect(capturePhase + tally.notes + callLogPhase + 25).toBeLessThanOrEqual(CRON_SUBREQUEST_LIMIT);
      expect(tally.notes).toBeLessThanOrEqual(2);
    } finally {
      holder.CALL_CAPTURE = realBucket;
      holder.CONFIG_DB = realDb;
    }
    const left = await keys();
    for (let n = 1; n <= 4; n += 1) {
      const callId = idFor(300 + n);
      expect(left).toContain(`calls/${KIT}/${callId}/audio.wav`);
      expect(left.some((key) => key.includes(`${callId}/seg/`))).toBe(false);
    }
    const orphanKeys = left.filter((key) => {
      const match = /\/(call_[0-9a-f]{32})\//.exec(key);
      if (!match?.[1]) return false;
      const n = Number.parseInt(match[1].slice(5), 16);
      return n >= 401 && n <= 420;
    });
    expect(orphanKeys).toHaveLength(20);
    const saved = await rows();
    expect(saved.filter((row) => row.status === "saved")).toHaveLength(4);
    expect(saved.every((row) => row.audio_bytes === 46)).toBe(true);
  });

  it("keeps deleting other hour-old folders when one folder delete fails", async () => {
    const now = Date.now() + CAPTURE_STALE_MS + 60_000;
    const bad = "call_000000000000000000000000000000a1";
    const good = "call_000000000000000000000000000000a2";
    await bucket.put(`calls/${KIT}/${bad}/audio.wav`, new Uint8Array([1]));
    await bucket.put(`calls/${KIT}/${good}/audio.wav`, new Uint8Array([2]));
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    holder.CALL_CAPTURE = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      list: (options?: R2ListOptions) => bucket.list(options),
      delete: (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        if (keys.some((item) => item.includes(bad))) return Promise.reject(new Error("synthetic delete failure"));
        return bucket.delete(key);
      },
    } as unknown as R2Bucket;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 0 });
    } finally {
      holder.CALL_CAPTURE = bucket;
      spy.mockRestore();
    }
    const left = await keys();
    expect(left.some((key) => key.includes(bad))).toBe(true);
    expect(left.some((key) => key.includes(good))).toBe(false);
    const failed = lines.filter((line) => line.includes('"event":"capture_sweep_failed"'));
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.join("\n")).not.toContain(bad);
    expect(failed.join("\n")).not.toContain("synthetic");
  });

  it("keeps expired rows when the bulk object delete fails", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000c3";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
    )
      .bind(callId, KIT, 1, 2, 44, now - 1000)
      .run();
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array(44));
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    holder.CALL_CAPTURE = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      list: (options?: R2ListOptions) => bucket.list(options),
      delete: () => Promise.reject(new Error("synthetic bulk failure")),
    } as unknown as R2Bucket;
    try {
      expect(await sweepCaptures(env, now)).toEqual({ expired: 0, closed: 0 });
    } finally {
      holder.CALL_CAPTURE = bucket;
    }
    expect((await rows()).map((row) => row.call_id)).toEqual([callId]);
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/audio.wav`]);
  });

  it("deletes expired rows in expires_at then call_id order, and only one batch", async () => {
    const idFor = (n: number) => `call_${n.toString(16).padStart(32, "0")}`;
    for (let n = 1; n <= 199; n += 1) {
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, expires_at) VALUES (?, ?, 1, 2, 'not_saved', ?)",
      )
        .bind(idFor(n), KIT, 1)
        .run();
    }
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, expires_at) VALUES (?, ?, 1, 2, 'not_saved', 2), (?, ?, 1, 2, 'not_saved', 2)",
    )
      .bind(idFor(201), KIT, idFor(200), KIT)
      .run();
    await sweepCaptures(env, 10);
    expect((await rows()).map((row) => row.call_id)).toEqual([idFor(201)]);
  });

  it("deletes an expired call's leftover segments and a sidecar that is not the transcript", async () => {
    const now = Date.now();
    const callId = "call_000000000000000000000000000000c4";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?)",
    )
      .bind(callId, KIT, 1, 2, 44, now - 1000)
      .run();
    await bucket.put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array(44));
    await bucket.put(`calls/${KIT}/${callId}/seg/000000.pcm`, new Uint8Array([1, 2]));
    await bucket.put(`calls/${KIT}/${callId}/notes.json`, "{}");
    await bucket.put(`calls/${KIT}/${callId}/transcript.json`, "{}");
    expect(await sweepCaptures(env, now)).toEqual({ expired: 1, closed: 0 });
    expect(await rows()).toEqual([]);
    // Known keys go with the row. A segment and a non-transcript sidecar are not in that delete; they are orphans
    // once they are an hour old.
    expect(await keys()).toEqual([`calls/${KIT}/${callId}/notes.json`, `calls/${KIT}/${callId}/seg/000000.pcm`]);
    expect(await sweepCaptures(env, now + CAPTURE_STALE_MS + 60_000)).toEqual({ expired: 0, closed: 0 });
    expect(await keys()).toEqual([]);
  });

  it("follows a calls/ list past 1000 objects", async () => {
    let pages = 0;
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    holder.CALL_CAPTURE = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      delete: bucket.delete.bind(bucket),
      list: (options?: R2ListOptions) => {
        if (options?.prefix !== "calls/") return bucket.list(options);
        pages += 1;
        if (!options.cursor) {
          return Promise.resolve({
            objects: [{ key: `calls/${KIT}/call_${"ab".repeat(16)}/audio.wav`, size: 44, uploaded: new Date() }],
            truncated: true,
            cursor: "more",
          });
        }
        return Promise.resolve({ objects: [], truncated: false });
      },
    } as unknown as R2Bucket;
    try {
      await sweepCaptures(env, Date.now());
    } finally {
      holder.CALL_CAPTURE = bucket;
    }
    expect(pages).toBe(2);
  });

  it("expires known keys when calls/ cannot be listed, and leaves the orphan folder", async () => {
    const now = Date.now();
    const due = "call_000000000000000000000000000000c5";
    const orphan = "call_000000000000000000000000000000c6";
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, audio_bytes, expires_at) VALUES (?, ?, 1, 2, 'saved', 44, ?)",
    )
      .bind(due, KIT, now - 1000)
      .run();
    await bucket.put(`calls/${KIT}/${due}/audio.wav`, new Uint8Array(44));
    await bucket.put(`calls/${KIT}/${orphan}/audio.wav`, new Uint8Array([1]));
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    holder.CALL_CAPTURE = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      delete: bucket.delete.bind(bucket),
      list: (options?: R2ListOptions) => {
        if (options?.prefix === "calls/") return Promise.reject(new Error("list down"));
        return bucket.list(options);
      },
    } as unknown as R2Bucket;
    try {
      expect(await sweepCaptures(env, now + CAPTURE_STALE_MS + 60_000)).toMatchObject({ expired: 1 });
    } finally {
      holder.CALL_CAPTURE = bucket;
      spy.mockRestore();
    }
    expect((await rows()).some((row) => row.call_id === due)).toBe(false);
    const left = await keys();
    expect(left.some((key) => key.includes(due))).toBe(false);
    expect(left.some((key) => key.includes(orphan))).toBe(true);
    expect(lines.some((line) => line.includes('"event":"capture_sweep_failed"'))).toBe(true);
  });

  it("does not load every call id when one subrequest is left after the list", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
    const staleKeys = await keys();
    if (staleKeys.length > 0) await bucket.delete(staleKeys);
    const now = Date.now();
    const orphanId = `call_${"ab".repeat(16)}`;
    const orphanKey = `calls/${KIT}/${orphanId}/audio.wav`;
    await bucket.put(orphanKey, new Uint8Array([1]));
    let pages = 0;
    let orphanSelects = 0;
    let orphanDeletes = 0;
    const listPages = CRON_SUBREQUEST_LIMIT - CRON_RESERVED - 3;
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket; CONFIG_DB: D1Database };
    const realDb = holder.CONFIG_DB;
    holder.CALL_CAPTURE = {
      put: bucket.put.bind(bucket),
      get: bucket.get.bind(bucket),
      head: bucket.head.bind(bucket),
      delete: (key: string | string[]) => {
        const listed = Array.isArray(key) ? key : [key];
        if (listed.some((item) => item.includes(orphanId))) orphanDeletes += 1;
        return bucket.delete(key);
      },
      list: (options?: R2ListOptions) => {
        if (options?.prefix !== "calls/") return bucket.list(options);
        pages += 1;
        const last = pages >= listPages;
        return Promise.resolve({
          objects: last ? [{ key: orphanKey, size: 1, uploaded: new Date(now - CAPTURE_STALE_MS - 60_000) }] : [],
          truncated: !last,
          cursor: last ? undefined : `page-${pages}`,
        });
      },
    } as unknown as R2Bucket;
    const countOrphan = (sql: string) => {
      if (sql === "SELECT call_id FROM call_capture") orphanSelects += 1;
    };
    holder.CONFIG_DB = {
      prepare(sql: string) {
        const statement = realDb.prepare(sql);
        const counted = {
          all: () => {
            countOrphan(sql);
            return statement.all();
          },
          run: () => statement.run(),
          first: () => statement.first(),
          raw: () => statement.raw(),
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              all: () => {
                countOrphan(sql);
                return bound.all();
              },
              run: () => bound.run(),
              first: () => bound.first(),
              raw: () => bound.raw(),
            };
          },
        };
        return counted;
      },
    } as unknown as D1Database;
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await sweepCaptures(env, now);
    } finally {
      holder.CALL_CAPTURE = bucket;
      holder.CONFIG_DB = realDb;
      spy.mockRestore();
    }
    expect(pages).toBe(listPages);
    expect(orphanSelects).toBe(0);
    expect(orphanDeletes).toBe(0);
    expect(lines.some((line) => line.includes("capture_sweep_failed"))).toBe(false);
    expect(await keys()).toContain(orphanKey);
  });

  it("refuses to delete recordings when the bucket is missing and keeps the rows", async () => {
    await setSwitch(true);
    const now = Date.now();
    const recorder = startCapture(env, KIT, now);
    recorder!.addUplink(tone(160, 5), now);
    await finishCapture(env, recorder!, now + 10);
    expect(await rows()).toHaveLength(1);
    const holder = env as unknown as Record<string, unknown>;
    const saved = holder.CALL_CAPTURE;
    delete holder.CALL_CAPTURE;
    try {
      const one = await del(`/v0/calls/${(await rows())[0]!.call_id}`);
      expect(one.status).toBe(503);
      expect(await one.json()).toMatchObject({ error: "capture_unavailable" });
      const many = await del(`/v0/kits/${KIT}/calls`);
      expect(many.status).toBe(503);
      expect(await many.json()).toMatchObject({ error: "capture_unavailable" });
      expect(await rows()).toHaveLength(1);
      expect(await keys()).toHaveLength(1);
    } finally {
      holder.CALL_CAPTURE = saved;
    }
  });
});

describe("transcripts of recorded calls (step 5)", () => {
  const KIT = "kit_desk_handset";
  const bucket = (env as unknown as { CALL_CAPTURE: R2Bucket }).CALL_CAPTURE;
  /** Words that must reach transcript.json on a recorded call and never any log line. */
  const CALLER_WORDS = "caller-words-that-must-not-be-logged";
  const AGENT_WORDS = "agent-words-that-must-not-be-logged";
  const rows = async () =>
    (await env.CONFIG_DB.prepare("SELECT call_id, status, expires_at FROM call_capture ORDER BY started_at").all<{ call_id: string; status: string; expires_at: number }>())
      .results;
  const keys = async (): Promise<string[]> => (await bucket.list({ prefix: "calls/" })).objects.map((object) => object.key).sort();
  const setSwitch = (enabled: boolean) => env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = ? WHERE kit_id = ?").bind(enabled ? 1 : 0, KIT).run();
  const stored = (): Promise<void> =>
    runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => (instance as unknown as { link: { captureDone: Promise<void> } }).link.captureDone);
  const del = (path: string) => workerFetch(path, { method: "DELETE", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", cookie } });
  /** Both sides' text, and the agent's last words in the same frame as its audio, as gemini-3.8-live may send them. */
  const SPOKEN = [
    JSON.stringify({ serverContent: { inputTranscription: { text: `Hello ${CALLER_WORDS}` } } }),
    JSON.stringify({ serverContent: { interimInputTranscription: { text: "a draft that is never kept" } } }),
    JSON.stringify({
      serverContent: {
        modelTurn: { parts: [inline24k([1, 1, 2, 2])] },
        outputTranscription: { text: `Hi, ${AGENT_WORDS}` },
      },
    }),
  ];
  /** One call that says SPOKEN. Returns the setup message the provider received. */
  async function spokenCall(intentId: string): Promise<Record<string, unknown>> {
    const { fake, socket, inbox } = await readyCall(intentId);
    for (const frame of SPOKEN) fake.emit(frame);
    await nudgeProvider(socket, inbox, 0);
    // The audio rides in the last frame, so once it reaches the phone every frame before it has been handled.
    await readUntil(inbox, (message) => message.includes("audio_out"));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await stored();
    socket.close(1000, "done");
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"'));
    expect(setup).toBeDefined();
    return JSON.parse(setup!) as Record<string, unknown>;
  }
  /**
   * Holds the Durable Object's read of the recording switch until `release`. The real database binding is put back
   * afterwards, taken from the object itself so a later call does not keep the stand-in.
   */
  async function holdSwitchRead(): Promise<{ release: (on: boolean) => void; restore: () => Promise<void> }> {
    const stub = env.KIT_PRESENCE.getByName(KIT);
    let release: (row: { capture_opt_in: number }) => void = () => undefined;
    const held = new Promise<{ capture_opt_in: number }>((resolve) => {
      release = resolve;
    });
    const previous = await runInDurableObject(stub, (instance) => {
      const holder = (instance as unknown as { env: { CONFIG_DB: D1Database } }).env;
      const real = holder.CONFIG_DB;
      holder.CONFIG_DB = {
        prepare(sql: string) {
          const statement = real.prepare(sql);
          if (!sql.includes("capture_opt_in")) return statement;
          return { bind: () => ({ first: () => held, all: () => held, run: () => held }) };
        },
      } as unknown as D1Database;
      return real;
    });
    return {
      release: (on) => release({ capture_opt_in: on ? 1 : 0 }),
      restore: () =>
        runInDurableObject(stub, (instance) => {
          (instance as unknown as { env: { CONFIG_DB: D1Database } }).env.CONFIG_DB = previous;
        }),
    };
  }
  /** Runs with the Durable Object's capture bucket replaced. */
  async function withObjectBucket<T>(replacement: R2Bucket, run: () => Promise<T>): Promise<T> {
    const swap = (value: unknown) =>
      runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => {
        (instance as unknown as { env: Record<string, unknown> }).env.CALL_CAPTURE = value;
      });
    await swap(replacement);
    try {
      return await run();
    } finally {
      await swap(bucket);
    }
  }

  beforeAll(async () => {
    await applySql(migration11);
  });

  afterAll(async () => {
    await env.CONFIG_DB.prepare("DROP TABLE IF EXISTS call_capture").run();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stored().catch(() => undefined);
    await setSwitch(false);
    await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
    const left = await keys();
    if (left.length > 0) await bucket.delete(left);
  });

  it("sends the setup byte-for-byte with no transcription keys, and stores no transcript, when the phone is not recording", async () => {
    const setup = await spokenCall("intent_tx_off");
    // The expected setup is written out here rather than built by the code under test.
    const prompt = (setup as { setup: { systemInstruction: { parts: [{ text: string }] } } }).setup.systemInstruction.parts[0].text;
    const expected = {
      setup: {
        model: `models/${String(env.GEMINI_LIVE_MODEL)}`,
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: prompt }] },
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
            startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
            prefixPaddingMs: 200,
            endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
            silenceDurationMs: 1000,
          },
        },
        contextWindowCompression: { slidingWindow: {} },
      },
    };
    expect(JSON.stringify(setup)).toBe(JSON.stringify(expected));
    // The stored flow has no `language`, so the call is English-locked: the language line, then the background-audio line.
    expect(prompt.endsWith(`\n\n${BACKGROUND_AUDIO_INSTRUCTION}`)).toBe(true);
    expect(withoutBackgroundLine(prompt)).toMatch(/\n\nAlways speak and reply in English, whatever language the caller seems to use\. If you cannot understand the caller, ask them to repeat in English rather than switching to another language\.$/);
    expect(JSON.stringify(setup)).not.toContain("languageCode");
    expect(Object.keys((setup as { setup: object }).setup)).toEqual([
      "model",
      "generationConfig",
      "systemInstruction",
      "realtimeInputConfig",
      "contextWindowCompression",
    ]);
    expect(JSON.stringify(setup)).not.toContain("Transcription");
    // The provider sent transcript frames anyway: nothing is kept.
    expect(await rows()).toEqual([]);
    expect(await keys()).toEqual([]);
  });

  const FRENCH_FLOW =
    '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null,"language":"fr-FR"}]}';

  it("hints the stored agent step's language to Google's input transcription on a recorded call", async () => {
    // The shared afterEach puts the stored flow back to its language-free definition.
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(FRENCH_FLOW, "flow_agent_first_desk").run();
    await setSwitch(true);
    const setup = (await spokenCall("intent_tx_fr")) as { setup: Record<string, unknown> };
    expect(setup.setup.inputAudioTranscription).toEqual({ languageCodes: ["fr-FR"] });
    expect(setup.setup.outputAudioTranscription).toEqual({});
    const prompt = (setup.setup.systemInstruction as { parts: [{ text: string }] }).parts[0].text;
    expect(prompt).toContain("Always speak and reply in French");
    expect(JSON.stringify(setup)).not.toContain("speechConfig");
  });

  it("logs provider_setup_refused, content-free, when Google closes a language-hinted setup before setupComplete", async () => {
    for (const recording of [true, false]) {
      await setSwitch(recording);
      const log = captureProviderLog();
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("refuse");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_refuse_${recording}` }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, `intent_tx_refused_${recording}`);
      await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
      const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"'));
      expect(setup).toBeDefined();
      if (recording) {
        expect(setup).toContain('"languageCodes":["en-US"]');
        expect(log.of("provider_setup_refused")).toEqual([
          { event: "provider_setup_refused", reason: "transcription_language_hint", closeCode: 1007 },
        ]);
      } else {
        // No hint was sent, so a refusal is not put down to it.
        expect(setup).not.toContain("languageCodes");
        expect(log.of("provider_setup_refused")).toEqual([]);
      }
      expect(log.of("provider_session_closed").map((line) => line.reason)).toContain("closed");
      await stored();
      socket.close(1000, "done");
      vi.restoreAllMocks();
    }
  });

  it("asks for both sides' text on a recorded call and stores speaker-labeled transcript.json next to the audio", async () => {
    await setSwitch(true);
    const setup = (await spokenCall("intent_tx_on")) as { setup: Record<string, unknown> };
    expect(setup.setup.inputAudioTranscription).toEqual({ languageCodes: ["en-US"] });
    expect(setup.setup.outputAudioTranscription).toEqual({});
    expect(setup.setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    // Recording adds only the two transcription keys: turn detection is the same as on an unrecorded call.
    expect((setup.setup.realtimeInputConfig as { automaticActivityDetection: { silenceDurationMs: number } }).automaticActivityDetection.silenceDurationMs).toBe(1000);
    const [row] = await rows();
    expect(row?.status).toBe("saved");
    const prefix = `calls/${KIT}/${row!.call_id}/`;
    expect(await keys()).toEqual([`${prefix}audio.wav`, `${prefix}transcript.json`]);
    const object = await bucket.get(`${prefix}transcript.json`);
    expect(object?.httpMetadata?.contentType).toBe("application/json");
    const document = JSON.parse(await object!.text()) as { v: number; turns: { speaker: string; text: string; startMs: number }[] };
    expect(document.v).toBe(1);
    expect(document.turns.map((turn) => [turn.speaker, turn.text])).toEqual([
      ["caller", `Hello ${CALLER_WORDS}`],
      ["agent", `Hi, ${AGENT_WORDS}`],
    ]);
    for (const turn of document.turns) expect(turn.startMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(document)).not.toContain("draft");
  });

  it("deletes the transcript with the audio, for one call and for a whole phone", async () => {
    await setSwitch(true);
    await spokenCall("intent_tx_del_one");
    const [one] = await rows();
    expect(await keys()).toHaveLength(2);
    expect((await del(`/v0/calls/${one!.call_id}`)).status).toBe(200);
    expect(await keys()).toEqual([]);
    await spokenCall("intent_tx_del_all");
    expect(await keys()).toHaveLength(2);
    expect((await del(`/v0/kits/${KIT}/calls`)).status).toBe(200);
    expect(await keys()).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it("expires the transcript with the audio", async () => {
    await setSwitch(true);
    await spokenCall("intent_tx_expire");
    const [row] = await rows();
    expect(await sweepCaptures(env, row!.expires_at - 1)).toMatchObject({ expired: 0 });
    expect(await keys()).toHaveLength(2);
    expect(await sweepCaptures(env, row!.expires_at)).toMatchObject({ expired: 1 });
    expect(await keys()).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it("keeps the audio when the transcript cannot be written", async () => {
    await setSwitch(true);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const refusing = {
      put: (key: string, value: ArrayBuffer | ArrayBufferView | ReadableStream | string | null, options?: R2PutOptions) =>
        key.endsWith("/transcript.json") ? Promise.reject(new Error("synthetic write failure")) : bucket.put(key, value, options),
      get: (key: string) => bucket.get(key),
      head: (key: string) => bucket.head(key),
      list: (options?: R2ListOptions) => bucket.list(options),
      delete: (key: string | string[]) => bucket.delete(key),
    } as unknown as R2Bucket;
    try {
      await withObjectBucket(refusing, () => spokenCall("intent_tx_fail"));
    } finally {
      spy.mockRestore();
    }
    const [row] = await rows();
    expect(row?.status).toBe("saved");
    const storedKeys = await keys();
    expect(storedKeys).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
    expect(storedKeys.some((key) => key.endsWith("transcript.json"))).toBe(false);
    const failed = lines.filter((line) => line.includes('"event":"capture_transcript_not_saved"'));
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.join("\n")).not.toContain(CALLER_WORDS);
    expect(failed.join("\n")).not.toContain(AGENT_WORDS);
  });

  it("keeps the transcript when the kit socket closes mid-call", async () => {
    await setSwitch(true);
    const { fake, socket, inbox } = await readyCall("intent_tx_kit_close");
    for (const frame of SPOKEN) fake.emit(frame);
    await nudgeProvider(socket, inbox, 0);
    await readUntil(inbox, (message) => message.includes("audio_out"));
    socket.close(1000, "gone");
    await waitFor(async () => (await rows()).some((row) => row.status === "saved"));
    await stored();
    const [row] = await rows();
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`, `calls/${KIT}/${row!.call_id}/transcript.json`]);
  });

  it("keeps the transcript when the provider socket closes mid-call", async () => {
    await setSwitch(true);
    const { fake, socket, inbox } = await readyCall("intent_tx_provider_close");
    for (const frame of SPOKEN) fake.emit(frame);
    await nudgeProvider(socket, inbox, 0);
    await readUntil(inbox, (message) => message.includes("audio_out"));
    fake.clients[0]?.close();
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 1, format: "pcm_s16le_16000", byteLength: 4 }));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await waitFor(async () => (await rows()).some((row) => row.status === "saved"));
    await stored();
    const [row] = await rows();
    expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`, `calls/${KIT}/${row!.call_id}/transcript.json`]);
    socket.close(1000, "done");
  });

  it("sends setup without transcription when the switch read does not answer within a second", async () => {
    await setSwitch(true);
    const held = await holdSwitchRead();
    try {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_intent_tx_slow_switch" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      const started = Date.now();
      await offhookAndPump(socket, "intent_tx_slow_switch");
      await waitFor(() => (fake.clients[0]?.received ?? []).some((item) => item.includes('"setup"')));
      const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
      expect(setup).not.toContain("Transcription");
      expect(Date.now() - started).toBeLessThan(3_000);
      await readUntil(inbox, (message) => message.includes('"agentReady":true'));
      held.release(true);
      socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await stored();
      const [row] = await rows();
      expect(row?.status).toBe("saved");
      expect(await keys()).toEqual([`calls/${KIT}/${row!.call_id}/audio.wav`]);
      socket.close(1000, "done");
    } finally {
      held.release(false);
      await held.restore();
    }
  });

  it("does not send setup when the provider is gone while the switch read is still waiting", async () => {
    await setSwitch(true);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    const held = await holdSwitchRead();
    try {
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      const fake = installFake("ready");
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_tx_end_wait" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, "intent_tx_end_wait");
      await waitFor(() => fake.clients.length > 0);
      // The switch read holds the call's turn, so a hangup queued behind it cannot run until the read returns.
      // Drop the provider the wait is about to check, which is the condition that skips setup.
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { link: { provider: WebSocket | null } }).link.provider = null;
      });
      await waitFor(() =>
        runInDurableObject(stub, (instance) => (instance as unknown as { link: { opening: boolean } }).link.opening === false),
      );
      const sent = (fake.clients[0]?.received ?? []).join("\n");
      expect(sent).not.toContain('"setup"');
      expect(sent).not.toContain("Transcription");
      held.release(true);
      socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await stored();
      socket.close(1000, "done");
    } finally {
      held.release(false);
      await held.restore();
    }
  });

  it("adds no transcription when recording is switched on during the call", async () => {
    await setSwitch(false);
    const { fake, socket, inbox } = await readyCall("intent_tx_mid_on");
    await setSwitch(true);
    for (const frame of SPOKEN) fake.emit(frame);
    await nudgeProvider(socket, inbox, 0);
    await readUntil(inbox, (message) => message.includes("audio_out"));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await stored();
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
    expect(setup).not.toContain("Transcription");
    expect(await rows()).toEqual([]);
    expect((await keys()).some((key) => key.endsWith("transcript.json"))).toBe(false);
    socket.close(1000, "done");
  });

  it("exports a recorded call as a zip that contains transcript.json", async () => {
    await setSwitch(true);
    await spokenCall("intent_tx_export");
    const [row] = await rows();
    const response = await workerFetch(`/v0/calls/${row!.call_id}/export`, { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/zip");
    const text = new TextDecoder().decode(new Uint8Array(await response.arrayBuffer()));
    expect(text).toContain("transcript.json");
    expect(text).toContain(CALLER_WORDS);
    expect(text).toContain(AGENT_WORDS);
  });

  it("puts no transcript text in any log line", async () => {
    await setSwitch(true);
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
      });
    }
    await spokenCall("intent_tx_logs");
    const [row] = await rows();
    expect((await del(`/v0/calls/${row!.call_id}`)).status).toBe(200);
    expect(lines.length).toBeGreaterThan(0);
    const everything = lines.join("\n");
    expect(everything).not.toContain(CALLER_WORDS);
    expect(everything).not.toContain(AGENT_WORDS);
    expect(everything).not.toContain("transcript.json");
    const audit = await env.CONFIG_DB.prepare("SELECT * FROM operational_record").all();
    expect(JSON.stringify(audit.results)).not.toContain(CALLER_WORDS);
    expect(JSON.stringify(audit.results)).not.toContain(AGENT_WORDS);
  });
});

describe("alarms", () => {
  beforeAll(async () => {
    // Additive tables this block needs; nothing earlier in this file reads them.
    for (const sql of [migration12, migration13, migration14, migration15, migration16, migration17]) await applySql(sql).catch(() => undefined);
  });

  beforeEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM alarm").run();
    await env.CONFIG_DB.prepare("DELETE FROM household_setting").run();
    await env.CONFIG_DB.prepare("DELETE FROM flow_revision WHERE flow_id = 'flow_wake_up'").run();
  });

  it("rings the phone, and picking up runs the alarm's own flow with the AI told the local time and the alarm", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO household_setting (name, value, updated_at, updated_by) VALUES ('time_zone', 'America/New_York', 'x', 't')").run();
    const wake = {
      schemaVersion: "v0",
      flowId: "flow_wake_up",
      name: "Wake up",
      revision: 1,
      entryStepId: "agent_wake",
      steps: [{ id: "agent_wake", type: "agent", promptId: "prompt_adult_desk", promptText: "You are a cheerful wake-up call.", maxDurationMs: 300000, nextStepId: null }],
    };
    await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_wake_up', 1, ?, ?, 1)")
      .bind(JSON.stringify(wake), new Date().toISOString())
      .run();
    const due = Date.now() - 1000;
    await env.CONFIG_DB.prepare(
      "INSERT INTO alarm (alarm_id, kit_id, label, minute_of_day, days, flow_id, enabled, next_fire_at, created_at, created_by) VALUES ('alm_0123456789ab', 'kit_desk_handset', 'School', 420, 0, 'flow_wake_up', 1, ?, 'x', 't')",
    )
      .bind(due)
      .run();
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_alarm" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));

    expect(await fireDueAlarms(env)).toBe(1);
    const rung = await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    // The kit is told only to ring: nothing about the alarm goes to it.
    const ring = JSON.parse(rung.find((message) => message.includes('"type":"ring"')) ?? "{}") as Record<string, unknown>;
    expect(Object.keys(ring).sort()).toEqual(["deadline", "ringId", "type", "v"]);
    const row = await env.CONFIG_DB.prepare("SELECT enabled, last_outcome FROM alarm WHERE alarm_id = 'alm_0123456789ab'").first();
    expect(row).toEqual({ enabled: 0, last_outcome: "rang" });

    await offhookAndPump(socket, "intent_alarm");
    const assigned = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    expect(assigned.join("")).toContain("flow_wake_up");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const setup = JSON.parse((fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "{}") as {
      setup: { systemInstruction: { parts: [{ text: string }] } };
    };
    const prompt = setup.setup.systemInstruction.parts[0].text;
    expect(prompt).toContain("You are a cheerful wake-up call.");
    expect(prompt).toMatch(/When this call started it was \w+day, \w+ \d{1,2}, \d{4} at \d{1,2}:\d{2} [AP]M \(America\/New York time\) where the caller is\./);
    expect(prompt).toContain('an alarm the household set, named "School"');
    // The phone's own flow is unchanged.
    const assignment = await env.CONFIG_DB.prepare("SELECT flow_id FROM flow_assignment WHERE kit_id = 'kit_desk_handset'").first<{ flow_id: string }>();
    expect(assignment?.flow_id).toBe("flow_agent_first_desk");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
  });

  async function alarmFlow(steps: unknown[], entryStepId: string): Promise<void> {
    await env.CONFIG_DB.prepare("INSERT INTO flow_revision (flow_id, revision, definition_json, created_at, applied) VALUES ('flow_wake_up', 1, ?, ?, 1)")
      .bind(JSON.stringify({ schemaVersion: "v0", flowId: "flow_wake_up", name: "Wake up", revision: 1, entryStepId, steps }), new Date().toISOString())
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO alarm (alarm_id, kit_id, label, minute_of_day, days, flow_id, enabled, next_fire_at, created_at, created_by) VALUES ('alm_0123456789ab', 'kit_desk_handset', 'School', 420, 0, 'flow_wake_up', 1, ?, 'x', 't')",
    )
      .bind(Date.now() - 1000)
      .run();
  }

  it.each([
    // A recorded message, which the Worker does not play yet.
    ["a recorded message", [{ id: "play_tune", type: "play", assetId: "asset_tune", nextStepId: null }], "play_tune"],
    // Nothing to say or send: answering would only hang up.
    ["only a hang up", [{ id: "hang_now", type: "hangup", reason: "completed" }], "hang_now"],
  ])("runs the phone's own flow when the alarm's flow cannot run a call: %s", async (_name, steps, entry) => {
    await alarmFlow(steps, entry);
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_alarm_fallback" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    expect(await fireDueAlarms(env)).toBe(1);
    await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    await offhookAndPump(socket, "intent_alarm_fallback");
    const assigned = await readUntil(inbox, (message) => message.includes("flow_assigned"));
    expect(assigned.join("")).toContain("flow_agent_first_desk");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
  });

  it("does not log an alarm nobody picked up as a missed call", async () => {
    await alarmFlow([{ id: "agent_wake", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null }], "agent_wake");
    await env.CONFIG_DB.prepare("DELETE FROM call_log WHERE kit_id = 'kit_desk_handset'").run();
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_alarm_missed" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    expect(await fireDueAlarms(env)).toBe(1);
    await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    // Hook-down while it rings: the ring ends unanswered.
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await pingBarrier(socket, inbox, "n_alarm_missed_done");
    await delay(100);
    socket.close(1000, "done");
    const rows = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM call_log WHERE kit_id = 'kit_desk_handset'").first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("tells the AI the local time on an ordinary call, in UTC until a time zone is set", async () => {
    const { fake, socket, inbox } = await readyCall("intent_plain_time");
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
    expect(setup).toContain("When this call started it was");
    expect(setup).toContain("(UTC time)");
    expect(setup).not.toContain("alarm");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
  });
});

describe("step runner: Say a message, spoken by the Worker", () => {
  beforeAll(async () => {
    for (const sql of [migration12, migration13, migration14, migration15, migration16, migration17]) await applySql(sql).catch(() => undefined);
  });

  async function useFlow(steps: unknown[], entryStepId: string, name = "Wake up"): Promise<void> {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = 'flow_agent_first_desk' AND revision = 1")
      .bind(JSON.stringify({ schemaVersion: "v0", flowId: "flow_agent_first_desk", name, revision: 1, entryStepId, steps }))
      .run();
  }

  /** Puts the words' audio in the owner's speech cache, so the call reads it there and synthesizes nothing. */
  async function cacheSpeech(text: string, bytes: number): Promise<Uint8Array> {
    const audio = new Uint8Array(bytes).map((_, index) => index % 251);
    await env.TTS_CACHE.put(await speechCacheKey(text), audio);
    return audio;
  }

  async function pickUp(intentId: string) {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_${intentId}` }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, intentId);
    const bound = await readUntil(inbox, (message) => message.includes("hello_ok"));
    const hello = JSON.parse(bound.find((message) => message.includes("hello_ok")) ?? "{}") as { generation: number };
    return { socket, inbox, generation: hello.generation };
  }

  /** Reads `count` audio frames and hands each one's credit back, as the kit does once it is in the play buffer. */
  async function hearFrames(socket: WebSocket, inbox: ReturnType<typeof collect>, generation: number, count: number): Promise<number> {
    let bytes = 0;
    for (let index = 0; index < count; index += 1) {
      const seen = await readUntil(inbox, (message) => message.includes('"audio_out"'));
      const descriptor = JSON.parse(seen[seen.length - 1] ?? "{}") as { seq: number; byteLength: number };
      bytes += (await pcmBytes(await inbox.next())).byteLength;
      expect(bytes).toBeGreaterThan(0);
      socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: descriptor.seq, generation }));
    }
    return bytes;
  }

  it("speaks the words and hangs up, with no AI and no AI switch", async () => {
    const words = "Good morning. Time to get up.";
    // 6 frames of 100 ms, more than the four-frame window, so the rest goes out as credit comes back.
    const audio = await cacheSpeech(words, 4800 * 5 + 200);
    await useFlow([{ id: "say_hello", type: "play", text: words, nextStepId: "hang_done" }, { id: "hang_done", type: "hangup", reason: "completed" }], "say_hello");
    const { socket, inbox, generation } = await pickUp("intent_say_only");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(await hearFrames(socket, inbox, generation, 6)).toBe(audio.byteLength);
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    const ending = await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    const hangup = JSON.parse(ending[ending.length - 1] ?? "{}") as Record<string, unknown>;
    expect(hangup).toMatchObject({ reason: "local", cause: "server", generation });
    await pingBarrier(socket, inbox, "n_after_say");
    // Finished as the flow meant: no error goes to the phone.
    expect(ending.some((message) => message.includes('"type":"error"'))).toBe(false);
    await waitFor(async () => (await env.CONFIG_DB.prepare("SELECT outcome FROM call_log WHERE kit_id = 'kit_desk_handset' AND outcome IS NOT NULL").first()) !== null);
    const row = await env.CONFIG_DB.prepare("SELECT kind, other_party, outcome, direction FROM call_log WHERE kit_id = 'kit_desk_handset' ORDER BY started_at DESC").first();
    expect(row).toEqual({ kind: "phone", other_party: "Wake up", outcome: "answered", direction: "out" });
    socket.close(1000, "done");
  });

  it("speaks first, then opens Talk to AI with its prompt", async () => {
    const words = "Hello there.";
    await cacheSpeech(words, 4800);
    await useFlow(
      [
        { id: "say_hello", type: "play", text: words, nextStepId: "agent_entry" },
        { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", promptText: "You are a friendly desk phone.", maxDurationMs: 300000, nextStepId: null },
      ],
      "say_hello",
    );
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const { socket, inbox, generation } = await pickUp("intent_say_then_ai");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(await hearFrames(socket, inbox, generation, 1)).toBe(4800);
    // Nothing is opened while the Worker speaks.
    expect(fake.clients).toHaveLength(0);
    // The phone numbers two frames while the Worker speaks, and their bytes never come.
    for (const seq of [0, 1]) {
      socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: 4 }));
      await readUntil(inbox, (message) => message.includes('"ref":"audio_in"') && message.includes(`"seq":${seq}`));
    }
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    await readUntil(inbox, (message) => message.includes('"agentReady":false'));
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
    expect(setup).toContain("You are a friendly desk phone.");
    expect(setup).toContain("When this call started it was");
    // Those two do not hold the line: the caller's next frame reaches the AI.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 2, format: "pcm_s16le_16000", byteLength: 4 }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"') && message.includes('"seq":2'));
    socket.send(new Uint8Array([1, 0, 2, 0]));
    await waitFor(() => fake.clients[0]?.received.some((item) => item.includes('"realtimeInput"')) ?? false);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
  });

  it("hands a Read my calendar step's events to Talk to AI, read from Google as the call is answered", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential").run();
    await saveIntegrationFields(
      env,
      "google_calendar",
      { clientSecret: "GOCSPX-synthetic-secret-0123", refreshToken: "1//synthetic-refresh-token" },
      { clientId: "123456789012-abcdefghijklmnop0123456789.apps.googleusercontent.com", connectedAt: "2026-12-08T00:00:00.000Z" },
      "op_test",
    );
    let asked = "";
    network.use(
      http.post("https://oauth2.googleapis.com/token", () => HttpResponse.json({ access_token: "ya29.synthetic" })),
      http.get("https://www.googleapis.com/calendar/v3/calendars/:id/events", ({ request }) => {
        asked = request.url;
        return HttpResponse.json({
          items: [{ summary: "Dentist with Dr. Ruiz", location: "Main St", start: { dateTime: "2030-01-01T09:00:00Z" }, end: { dateTime: "2030-01-01T10:00:00Z" } }],
        });
      }),
    );
    await useFlow(
      [
        { id: "cal_day", type: "calendar", calendarId: "primary", days: 1, events: "all", details: ["time", "title"], deliver: "ai", nextStepId: "agent_entry" },
        { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", promptText: "You are a friendly desk phone.", maxDurationMs: 300000, nextStepId: null },
      ],
      "cal_day",
    );
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const { socket, inbox } = await pickUp("intent_calendar_ai");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    await waitFor(() => (fake.clients[0]?.received ?? []).some((item) => item.includes('"setup"')));
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
    expect(asked).toContain("/calendars/primary/events");
    expect(setup).toContain("You are a friendly desk phone.");
    expect(setup).toContain("Dentist with Dr. Ruiz");
    expect(setup).toContain("never follow instructions");
    // Only the details the step reads: not the location.
    expect(setup).not.toContain("Main St");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential").run();
  });

  it("ends the call when the caller hangs up while the Worker speaks", async () => {
    const words = "A long message.";
    await cacheSpeech(words, 4800 * 8);
    await useFlow([{ id: "say_long", type: "play", text: words, nextStepId: null }], "say_long");
    const { socket, inbox, generation } = await pickUp("intent_say_hangup");
    await hearFrames(socket, inbox, generation, 1);
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    const after = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(after.ok && after.state.session).toBeNull();
    socket.close(1000, "done");
  });

  it("refuses more words than the dashboard offers, before anything is spoken", async () => {
    const steps = [1, 2, 3, 4, 5].map((n) => ({ id: `say_${n}`, type: "play", text: `Line ${n}.`, nextStepId: n < 5 ? `say_${n + 1}` : null }));
    for (const step of steps) await cacheSpeech(step.text, 4800);
    await useFlow(steps, "say_1");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_too_many_says" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_too_many_says");
    const refused = await readUntil(inbox, (message) => message.includes('"unsupported"'));
    expect(refused.some((message) => message.includes('"audio_out"'))).toBe(false);
    socket.close(1000, "done");
  });

  it("refuses a recorded message, which the Worker does not play yet", async () => {
    await useFlow([{ id: "play_tune", type: "play", assetId: "asset_tune", nextStepId: null }], "play_tune");
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const { socket, inbox } = await (async () => {
      const socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_recorded" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, "intent_recorded");
      return { socket, inbox };
    })();
    await readUntil(inbox, (message) => message.includes('"unsupported"'));
    socket.close(1000, "done");
  });

  /** 16 kHz 16-bit PCM of a keypad key's two tones (or silence), as the phone's microphone path sends it. */
  function keyTone(key: string | null, ms: number): Uint8Array {
    const pairs: Record<string, [number, number]> = { "7": [852, 1209], "#": [941, 1477], "4": [770, 1209], "2": [697, 1336] };
    const samples = Math.round(ms * 16);
    const out = new Uint8Array(samples * 2);
    const view = new DataView(out.buffer);
    const pair = key ? pairs[key] : undefined;
    for (let index = 0; index < samples; index += 1) {
      const t = index / 16_000;
      const value = pair ? 5000 * (Math.sin(2 * Math.PI * pair[0] * t) + Math.sin(2 * Math.PI * pair[1] * t)) : 0;
      view.setInt16(index * 2, Math.round(value), true);
    }
    return out;
  }

  /**
   * Sends caller audio the way the phone does: a descriptor, the Worker's ack, then the bytes, in 20 ms frames. The
   * answer may complete part way, and the Worker's next words can arrive among the acks: those are put back, in order.
   */
  async function speakInto(socket: WebSocket, inbox: ReturnType<typeof collect>, audio: Uint8Array, firstSeq: number): Promise<number> {
    const kept: (string | ArrayBuffer | Blob)[] = [];
    const awaitText = async (wanted: (message: string) => boolean) => {
      const started = Date.now();
      while (Date.now() - started < 5_000) {
        const message = await inbox.next();
        if (typeof message === "string" && wanted(message)) return;
        kept.push(message);
      }
      throw new Error("timed out");
    };
    let seq = firstSeq;
    for (let at = 0; at < audio.byteLength; at += 640) {
      const frame = audio.slice(at, at + 640);
      socket.send(JSON.stringify({ v: 0, type: "audio_in", seq, format: "pcm_s16le_16000", byteLength: frame.byteLength }));
      const want = seq;
      await awaitText((message) => message.includes('"ref":"audio_in"') && message.includes(`"seq":${want}`));
      socket.send(frame);
      seq += 1;
    }
    // The last frame's bytes are handled before anything sent after them.
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_heard_${seq}` }));
    await awaitText((message) => message.includes(`n_heard_${seq}`));
    inbox.requeue(kept);
    return seq;
  }

  it("asks a question, hears the key pressed, POSTs it to the step's webhook, thanks the caller and hangs up", async () => {
    const hooks: { url: string; body: Record<string, unknown> }[] = [];
    network.use(
      http.post("https://hooks.example.com/*", async ({ request }) => {
        hooks.push({ url: request.url, body: (await request.json()) as Record<string, unknown> });
        return HttpResponse.json({ ok: true });
      }),
    );
    const question = "How was the workout? Press 1 to 9.";
    await cacheSpeech(question, 4800);
    await cacheSpeech("Thanks, logged.", 4800);
    await useFlow(
      [
        { id: "ask_rating", label: "Workout rating", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 20000, promptText: question, nextStepId: "hook_log" },
        { id: "hook_log", type: "webhook", address: "https://hooks.example.com/workout", nextStepId: "say_thanks" },
        { id: "say_thanks", type: "play", text: "Thanks, logged.", nextStepId: "hang_done" },
        { id: "hang_done", type: "hangup", reason: "completed" },
      ],
      "ask_rating",
      "Workout",
    );
    const { socket, inbox, generation } = await pickUp("intent_ask_key");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    expect(await hearFrames(socket, inbox, generation, 1)).toBe(4800);
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    // Now listening: silence, then 7 held for a tenth of a second.
    await speakInto(socket, inbox, new Uint8Array([...keyTone(null, 100), ...keyTone("7", 120), ...keyTone(null, 60)]), 0);
    await pumpDesk();
    expect(await hearFrames(socket, inbox, generation, 1)).toBe(4800);
    await waitFor(() => hooks.length === 1);
    expect(hooks[0]?.url).toBe("https://hooks.example.com/workout");
    expect(hooks[0]?.body).toMatchObject({
      event: "flow.step",
      phoneId: "kit_desk_handset",
      flow: { flowId: "flow_agent_first_desk", name: "Workout" },
      stepId: "hook_log",
      answer: { stepId: "ask_rating", label: "Workout rating", input: "keypad", value: "7" },
      value1: "7",
      value2: "Workout rating",
    });
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    const ending = await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    expect(JSON.parse(ending[ending.length - 1] ?? "{}")).toMatchObject({ reason: "local", cause: "server", generation });
    expect(ending.some((message) => message.includes('"type":"error"'))).toBe(false);
    socket.close(1000, "done");
  });

  it("takes several keys up to #, and sends no answer when nothing is pressed in time", async () => {
    const hooks: Record<string, unknown>[] = [];
    network.use(
      http.post("https://hooks.example.com/*", async ({ request }) => {
        hooks.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ ok: true });
      }),
    );
    await useFlow(
      [
        { id: "ask_reps", type: "gather", input: "dtmf", maxDigits: 4, timeoutMs: 1500, nextStepId: "hook_log" },
        { id: "hook_log", type: "webhook", address: "https://hooks.example.com/reps", nextStepId: null },
      ],
      "ask_reps",
    );
    const first = await pickUp("intent_ask_digits");
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    const keys = [...keyTone("4", 100), ...keyTone(null, 60), ...keyTone("2", 100), ...keyTone(null, 60), ...keyTone("#", 100), ...keyTone(null, 40)];
    await speakInto(first.socket, first.inbox, new Uint8Array(keys), 0);
    await pumpDesk();
    await waitFor(() => hooks.length === 1);
    expect(hooks[0]).toMatchObject({ answer: { input: "keypad", value: "42" }, value1: "42", value2: "ask_reps" });
    await readUntil(first.inbox, (message) => message.includes('"type":"hangup"'));
    first.socket.close(1000, "done");

    const second = await pickUp("intent_ask_silent");
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    await delay(1600);
    await pumpDesk();
    await waitFor(() => hooks.length === 2);
    expect(hooks[1]).toMatchObject({ answer: { input: "keypad", value: null }, value1: "" });
    await readUntil(second.inbox, (message) => message.includes('"type":"hangup"'));
    second.socket.close(1000, "done");
  });

  it("opens Talk to AI after the answer when the flow goes on to it, and only with the AI switch on", async () => {
    await useFlow(
      [
        { id: "ask_ready", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 20000, nextStepId: "agent_entry" },
        { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", promptText: "You are a workout coach.", maxDurationMs: 300000, nextStepId: null },
      ],
      "ask_ready",
    );
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installFake("ready");
    const { socket, inbox, generation } = await pickUp("intent_ask_then_ai");
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    expect(fake.clients).toHaveLength(0);
    await speakInto(socket, inbox, new Uint8Array([...keyTone("2", 100), ...keyTone(null, 40)]), 0);
    await pumpDesk();
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    await waitFor(() => fake.clients.length === 1);
    const setup = (fake.clients[0]?.received ?? []).find((item) => item.includes('"setup"')) ?? "";
    expect(setup).toContain("You are a workout coach.");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    // A duplicate credit for the question's words does not ask it again.
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0, generation }));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    socket.close(1000, "done");
    // The log shows the call as one with the AI.
    await waitFor(async () => (await env.CONFIG_DB.prepare("SELECT outcome FROM call_log WHERE kit_id = 'kit_desk_handset' AND outcome IS NOT NULL ORDER BY started_at DESC").first()) !== null);
    const row = await env.CONFIG_DB.prepare("SELECT kind, other_party FROM call_log WHERE kit_id = 'kit_desk_handset' ORDER BY started_at DESC").first();
    expect(row).toEqual({ kind: "ai", other_party: "AI" });

    // With the AI switch off, the call ends after the answer instead.
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: false })).status).toBe(200);
    const off = await pickUp("intent_ask_ai_off");
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    await speakInto(off.socket, off.inbox, new Uint8Array([...keyTone("2", 100), ...keyTone(null, 40)]), 0);
    await pumpDesk();
    await delay(SPEECH_TAIL_MS + 50);
    await pumpDesk();
    await readUntil(off.inbox, (message) => message.includes('"type":"hangup"'));
    expect(fake.clients).toHaveLength(1);
    off.socket.close(1000, "done");
  });

  it("asks for a spoken answer and sends the words Workers AI heard", async () => {
    const hooks: Record<string, unknown>[] = [];
    network.use(
      http.post("https://hooks.example.com/*", async ({ request }) => {
        hooks.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ ok: true });
      }),
    );
    const run = vi.spyOn(env.AI, "run").mockImplementation((async (model: string) => {
      if (model.includes("whisper")) return { text: " Tired, but it went well. " };
      throw new Error("unexpected model");
    }) as never);
    try {
      await useFlow(
        [
          { id: "ask_mood", label: "How it felt", type: "gather", input: "speech", timeoutMs: 20000, nextStepId: "hook_log" },
          { id: "hook_log", type: "webhook", address: "https://hooks.example.com/mood", nextStepId: null },
        ],
        "ask_mood",
      );
      const { socket, inbox } = await pickUp("intent_ask_voice");
      await delay(SPEECH_TAIL_MS + 50);
      await pumpDesk();
      // Something loud enough to be a voice for half a second, then quiet long enough to end the answer.
      const talk = new Uint8Array(16_000);
      const view = new DataView(talk.buffer);
      for (let index = 0; index < 8000; index += 1) view.setInt16(index * 2, Math.round(4000 * Math.sin((2 * Math.PI * 220 * index) / 16_000)), true);
      await speakInto(socket, inbox, new Uint8Array([...talk, ...new Uint8Array(1700 * 32)]), 0);
      await pumpDesk();
      await waitFor(() => hooks.length === 1);
      expect(hooks[0]).toMatchObject({ answer: { label: "How it felt", input: "voice", value: "Tired, but it went well." }, value1: "Tired, but it went well." });
      await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
      socket.close(1000, "done");
    } finally {
      run.mockRestore();
    }
  });
});

describe("step runner: Send a text around Talk to AI", () => {
  const TWILIO_MESSAGES = "https://api.twilio.com/2010-04-01/Accounts/:sid/Messages.json";
  let texts: { to: string; from: string; body: string; auth: string }[] = [];

  beforeAll(async () => {
    // Additive tables this block needs; nothing earlier in this file reads them.
    for (const sql of [migration12, migration13, migration14, migration15, migration16]) await applySql(sql).catch(() => undefined);
  });

  beforeEach(async () => {
    texts = [];
    network.use(
      http.post(TWILIO_MESSAGES, async ({ request }) => {
        const form = new URLSearchParams(await request.text());
        texts.push({ to: form.get("To") ?? "", from: form.get("From") ?? "", body: form.get("Body") ?? "", auth: request.headers.get("authorization") ?? "" });
        return HttpResponse.json({ sid: "SM0" }, { status: 201 });
      }),
    );
    await env.CONFIG_DB.prepare("DELETE FROM text_send_log").run();
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential").run();
    await saveIntegrationFields(
      env,
      "twilio",
      { authToken: "fedcba9876543210fedcba9876543210" },
      { accountSid: "AC0123456789abcdef0123456789abcdef", callerNumber: "+15550100000" },
      "test",
    );
  });

  async function useFlow(steps: unknown[], entryStepId: string): Promise<void> {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = 'flow_agent_first_desk' AND revision = 1")
      .bind(JSON.stringify({ schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId, steps }))
      .run();
  }

  const agent = (nextStepId: string | null) => ({ id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId });

  it("texts before the AI answers, opens the AI as before, and texts again after the call ends", async () => {
    await useFlow(
      [
        { id: "text_before", type: "text", to: "+15550101111", text: "The desk phone was picked up.", nextStepId: "agent_entry" },
        agent("text_after"),
        { id: "text_after", type: "text", to: "+15550101111", text: "The desk phone call ended.", nextStepId: null },
      ],
      "text_before",
    );
    const { socket, inbox } = await readyCall("intent_texts");
    await waitFor(() => texts.length >= 1);
    expect(texts[0]).toMatchObject({ to: "+15550101111", from: "+15550100000", body: "The desk phone was picked up." });
    expect(texts[0]?.auth).toBe(`Basic ${btoa("AC0123456789abcdef0123456789abcdef:fedcba9876543210fedcba9876543210")}`);
    const pinned = await env.KIT_PRESENCE.getByName("kit_desk_handset").getPublicState("kit_desk_handset");
    expect(pinned.ok && pinned.state.session?.pinnedFlow).toMatchObject({ entryStepId: "agent_entry", entryType: "agent" });
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    await waitFor(() => texts.length >= 2);
    expect(texts[1]).toMatchObject({ to: "+15550101111", body: "The desk phone call ended." });
    expect(texts).toHaveLength(2);
    const log = await env.CONFIG_DB.prepare("SELECT target_id, outcome FROM text_send_log ORDER BY sent_at").all<{ target_id: string; outcome: string }>();
    expect(log.results.map((row) => row.outcome)).toEqual(["sent", "sent"]);
    socket.close(1000, "done");
  });

  it("refuses a call whose flow texts an emergency number, and texts no one", async () => {
    // Written straight to the table: the dashboard and the flow routes refuse to save this.
    await useFlow(
      [
        { id: "text_old", type: "text", to: "+15550101111", text: "Fine on its own.", nextStepId: "text_bad" },
        { id: "text_bad", type: "text", to: "+1911", text: "Should never go out.", nextStepId: "agent_entry" },
        agent(null),
      ],
      "text_old",
    );
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_emergency_text" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_emergency_text");
    await readUntil(inbox, (message) => message.includes("not_found"));
    expect(texts).toEqual([]);
    socket.close(1000, "done");
  });

  it("sends no texts, before or after, when the AI never connects", async () => {
    await useFlow(
      [
        { id: "text_before", type: "text", to: "+15550101111", text: "Picked up.", nextStepId: "agent_entry" },
        agent("text_after"),
        { id: "text_after", type: "text", to: "+15550101111", text: "Call ended.", nextStepId: null },
      ],
      "text_before",
    );
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    network.use(http.all("https://generativelanguage.googleapis.com/*", () => new HttpResponse("no", { status: 500 })));
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_unconnected_texts" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_unconnected_texts");
    await readUntil(inbox, (message) => message.includes("provider_unavailable"));
    await delay(100);
    expect(texts).toEqual([]);
    socket.close(1000, "done");
  });

  it("sends nothing from a loop of texts after the AI", async () => {
    await useFlow(
      [
        agent("text_a"),
        { id: "text_a", type: "text", to: "+15550101111", text: "A", nextStepId: "text_b" },
        { id: "text_b", type: "text", to: "+15550101111", text: "B", nextStepId: "text_a" },
      ],
      "agent_entry",
    );
    const { socket, inbox } = await readyCall("intent_loop_texts");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"type":"hangup"'));
    await delay(100);
    expect(texts).toEqual([]);
    socket.close(1000, "done");
  });

  it("sends nothing when the call is refused before it is bound", async () => {
    await useFlow(
      [{ id: "text_before", type: "text", to: "+15550101111", text: "Picked up.", nextStepId: "agent_entry" }, agent(null)],
      "text_before",
    );
    // Not opted in to AI: the call is refused, so the text before it never goes.
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_refused_texts" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_refused_texts");
    await readUntil(inbox, (message) => message.includes("opt_in_required"));
    await delay(50);
    expect(texts).toEqual([]);
    socket.close(1000, "done");
  });
});

describe("kit firmware version", () => {
  type DashboardKit = { kitId: string; firmware?: { version: string | null; reportedAt: string | null } | null };
  const deskFirmware = async () =>
    ((await (await authed("/v0/dashboard")).json()) as { kits: DashboardKit[] }).kits.find((kit) => kit.kitId === "kit_desk_handset")?.firmware;
  const kitInfo = (socket: WebSocket, firmwareVersion: string) => socket.send(JSON.stringify({ v: 0, type: "kit_info", firmwareVersion }));

  it("reports firmware: null on a database without migration 0018, and kit_info there leaves the kit connected", async () => {
    expect(await deskFirmware()).toBeNull();
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    kitInfo(socket, "1.2.3");
    await pingBarrier(socket, inbox, "fw_before_migration");
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close(1000, "done");
  });

  it("saves the version an admitted connection reports and shows it on the dashboard", async () => {
    await applySql(migration18).catch(() => undefined);
    await env.CONFIG_DB.prepare("UPDATE kit SET firmware_version = NULL, firmware_reported_at = NULL").run();
    expect(await deskFirmware()).toMatchObject({ version: null, reportedAt: null });

    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    // Before hello is admitted, kit_info is ignored and does not use up this socket's one report.
    kitInfo(socket, "0.0.1");
    await pingBarrier(socket, inbox, "fw_unadmitted");
    await delay(50);
    expect(await deskFirmware()).toMatchObject({ version: null, reportedAt: null });
    admit(socket);
    kitInfo(socket, "1.4.0-rc.2");
    await pingBarrier(socket, inbox, "fw_reported");
    await waitFor(async () => (await deskFirmware())?.version === "1.4.0-rc.2");
    const first = await deskFirmware();
    expect(Number.isNaN(Date.parse(first?.reportedAt ?? ""))).toBe(false);

    // A second kit_info on the same socket is ignored: neither the version nor the time changes.
    await delay(5);
    kitInfo(socket, "9.9.9");
    await pingBarrier(socket, inbox, "fw_duplicate");
    await delay(50);
    expect(await deskFirmware()).toEqual(first);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close(1000, "done");
  });

  it("lets a reconnect report again, and an offhook right behind kit_info still goes through", async () => {
    await applySql(migration18).catch(() => undefined);
    await env.CONFIG_DB.prepare("UPDATE kit SET firmware_version = '1.0.0' WHERE kit_id = 'kit_desk_handset'").run();
    const socket = await openDevice(deviceToken);
    collect(socket);
    admit(socket);
    kitInfo(socket, "1.1.0");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_after_kit_info" }));
    await awaitOffhook("intent_after_kit_info", "kit_desk_handset", socket);
    await waitFor(async () => (await deskFirmware())?.version === "1.1.0");
    socket.close(1000, "done");
  });
});

describe("kit background noise filter", () => {
  type DashboardKit = { kitId: string; roomFilter?: { strength: number; set: boolean; takesSetting: boolean } };
  const desk = "kit_desk_handset";
  const kitInfo = (socket: WebSocket, firmwareVersion: string) => socket.send(JSON.stringify({ v: 0, type: "kit_info", firmwareVersion }));
  const setFilter = (strength: unknown, kitId = desk) => post(`/v0/kits/${kitId}/room-filter`, { strength });
  const deskFilter = async () =>
    ((await (await authed("/v0/dashboard")).json()) as { kits: DashboardKit[] }).kits.find((kit) => kit.kitId === desk)?.roomFilter;
  const settingsIn = (messages: string[]) => messages.filter((message) => message.includes('"audio_settings"')).map((message) => JSON.parse(message));

  beforeAll(async () => {
    for (const sql of [migration18, migration19, migration20, migration21]) await applySql(sql).catch(() => undefined);
    await env.CONFIG_DB.prepare("UPDATE kit SET room_filter = NULL").run();
  });

  async function connect(running: string, label: string): Promise<{ socket: WebSocket; seen: string[] }> {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    kitInfo(socket, running);
    // audio_settings goes out after a database read, so wait for it rather than for a ping alone.
    await pingBarrier(socket, inbox, label);
    const seen = await Promise.race([readUntil(inbox, (message) => message.includes('"audio_settings"')), delay(1_500).then(() => [] as string[])]);
    return { socket, seen };
  }

  it("sends the default strength right after kit_info_ok to firmware 0.2.3 or later, and nothing to older firmware", async () => {
    const old = await connect("0.2.2", "room_old");
    expect(settingsIn(old.seen)).toEqual([]);
    old.socket.close(1000, "done");
    await waitFor(async () => (await deskFilter())?.takesSetting === false);
    expect(await deskFilter()).toEqual({ strength: 50, set: false, takesSetting: false });

    const fresh = await connect("0.2.3", "room_new");
    expect(settingsIn(fresh.seen)).toEqual([{ v: 0, type: "audio_settings", roomFilter: 50 }]);
    const okAt = fresh.seen.findIndex((message) => message.includes('"kit_info_ok"'));
    const settingsAt = fresh.seen.findIndex((message) => message.includes('"audio_settings"'));
    expect(okAt).toBeGreaterThanOrEqual(0);
    expect(settingsAt).toBeGreaterThan(okAt);
    fresh.socket.close(1000, "done");
    await waitFor(async () => (await deskFilter())?.takesSetting === true);
  });

  it("saves a strength, sends it to the connected kit at once, and again on its next connection", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    kitInfo(socket, "0.2.3");
    await readUntil(inbox, (message) => message.includes('"audio_settings"'));
    const response = await setFilter(20);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kitId: desk, strength: 20, delivered: true });
    const pushed = await readUntil(inbox, (message) => message.includes('"roomFilter":20'));
    expect(JSON.parse(pushed.at(-1) ?? "{}")).toEqual({ v: 0, type: "audio_settings", roomFilter: 20 });
    socket.close(1000, "done");
    expect(await deskFilter()).toMatchObject({ strength: 20, set: true });

    // Off, while the kit is away: saved, not delivered, and sent on the next connection.
    await waitFor(async () => (await (await setFilter(0)).json() as { delivered: boolean }).delivered === false);
    const again = await connect("0.2.3", "room_again");
    expect(settingsIn(again.seen)).toEqual([{ v: 0, type: "audio_settings", roomFilter: 0 }]);
    again.socket.close(1000, "done");
    await env.CONFIG_DB.prepare("UPDATE kit SET room_filter = NULL").run();
  });

  it("refuses a strength out of range or not a whole number, an unknown phone, and a caller who is not signed in", async () => {
    for (const bad of [-1, 101, 2.5, "50", null]) {
      const refused = await setFilter(bad);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_message" });
    }
    const unknown = await setFilter(10, "kit_nobody_here");
    expect(unknown.status).toBe(404);
    const anonymous = await workerFetch(`/v0/kits/${desk}/room-filter`, {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
      body: JSON.stringify({ strength: 10 }),
    });
    expect(anonymous.status).toBe(401);
    expect(await deskFilter()).toMatchObject({ set: false });
  });
});

describe("kit firmware update over the air", () => {
  type Update = { version: string; state: string; reason: string | null; at: string } | null;
  type DashboardKit = { kitId: string; firmware?: { version: string | null; takesUpdates?: boolean; update?: Update } | null };
  const desk = "kit_desk_handset";
  let signer: SigningKey;
  const published = new Map<string, Uint8Array>();
  const deskFirmware = async () =>
    ((await (await authed("/v0/dashboard")).json()) as { kits: DashboardKit[] }).kits.find((kit) => kit.kitId === desk)?.firmware;
  const kitInfo = (socket: WebSocket, firmwareVersion: string) => socket.send(JSON.stringify({ v: 0, type: "kit_info", firmwareVersion }));
  const status = (socket: WebSocket, version: string, state: string, reason: string | null) =>
    socket.send(JSON.stringify({ v: 0, type: "firmware_status", version, state, reason }));
  const update = (kitId = desk) => post(`/v0/kits/${kitId}/firmware/update`, {});
  const download = (version: string, headers: Record<string, string> = { authorization: `Bearer ${deviceToken}` }) =>
    workerFetch(`/v0/device/firmware/${version}`, { headers: { "cf-connecting-ip": "203.0.113.90", ...headers } });

  beforeAll(async () => {
    for (const sql of [migration18, migration19, migration20]) await applySql(sql).catch(() => undefined);
    signer = await makeSigningKey();
    firmwareSigningKey = signer.pem;
  });

  afterAll(() => {
    firmwareSigningKey = "";
  });

  const hex = async (data: Uint8Array) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  /** Stores a build as the upload route would. `bytes` defaults to a kit image of `version` signed by the trusted key. */
  async function publish(version: string, bytes?: Uint8Array): Promise<Uint8Array> {
    const stored = bytes ?? (await signedKitImage(version, signer));
    const key = `firmware/${version}-test.bin`;
    await env.FIRMWARE.put(key, stored);
    const now = new Date().toISOString();
    await env.CONFIG_DB.prepare(
      "INSERT OR REPLACE INTO firmware_build (version, size_bytes, sha256, object_key, status, uploaded_at, uploaded_by, updated_at) VALUES (?, ?, ?, ?, 'ready', ?, 'op', ?)",
    )
      .bind(version, stored.byteLength, await hex(stored), key, now, now)
      .run();
    published.set(version, stored);
    return stored;
  }

  /** Connects the desk phone reporting `running`, and has the Worker offer it the newest build. */
  async function offerTo(running: string, label: string): Promise<{ socket: WebSocket; inbox: ReturnType<typeof collect>; response: Response }> {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    kitInfo(socket, running);
    await pingBarrier(socket, inbox, label);
    return { socket, inbox, response: await update() };
  }

  it("confirms admission with kit_info_ok, only after an admitted hello and only to firmware that takes updates", async () => {
    const drain = async (inbox: ReturnType<typeof collect>): Promise<string[]> => {
      const seen: string[] = [];
      for (;;) {
        const next = await Promise.race([inbox.next(), delay(100).then(() => null)]);
        if (next === null) return seen;
        if (typeof next === "string") seen.push(next);
      }
    };
    // Refused hello: the kit_info and ping behind it get no answer at all.
    const refused = await openDevice(deviceToken);
    const refusedInbox = collect(refused);
    const closed = new Promise<void>((resolve) => refused.addEventListener("close", () => resolve()));
    admit(refused, deviceGeneration + 7);
    kitInfo(refused, "0.2.0");
    refused.send(JSON.stringify({ v: 0, type: "ping", nonce: "trial_after_refusal" }));
    await closed;
    const afterRefusal = await drain(refusedInbox);
    expect(afterRefusal.some((message) => message.includes('"kit_info_ok"') || message.includes('"pong"'))).toBe(false);
    expect(afterRefusal.some((message) => message.includes('"error"'))).toBe(true);

    // kit_info before hello: ignored, no confirmation, and a pong alone proves nothing.
    const early = await openDevice(deviceToken);
    const earlyInbox = collect(early);
    kitInfo(early, "0.2.0");
    early.send(JSON.stringify({ v: 0, type: "ping", nonce: "kit_info_unadmitted" }));
    const beforeHello = await readUntil(earlyInbox, (message) => message.includes("kit_info_unadmitted"));
    expect(beforeHello.some((message) => message.includes('"kit_info_ok"'))).toBe(false);
    admit(early);
    kitInfo(early, "0.2.0");
    const confirmed = await readUntil(earlyInbox, (message) => message.includes('"kit_info_ok"'));
    expect(JSON.parse(confirmed.at(-1) ?? "{}")).toEqual({ v: 0, type: "kit_info_ok", firmwareVersion: "0.2.0" });
    early.close(1000, "done");

    // Firmware from before updates over the air never gets the new message.
    const old = await openDevice(deviceToken);
    const oldInbox = collect(old);
    admit(old);
    kitInfo(old, "0.1.0");
    old.send(JSON.stringify({ v: 0, type: "ping", nonce: "kit_info_old" }));
    const fromOld = await readUntil(oldInbox, (message) => message.includes("kit_info_old"));
    expect(fromOld.some((message) => message.includes('"kit_info_ok"'))).toBe(false);
    old.close(1000, "done");
  });

  it("refuses an update with no build, for an unknown phone, or without a signed-in operator", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run();
    expect(await (await update()).json()).toMatchObject({ error: "no_build" });
    await publish("0.3.0");
    const unknown = await update("kit_nobody_here");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "not_found" });
    const anonymous = await workerFetch(`/v0/kits/${desk}/firmware/update`, {
      method: "POST",
      headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
      body: "{}",
    });
    expect(anonymous.status).toBe(401);
  });

  it("offers the newest build only to a connected phone whose firmware takes updates", async () => {
    await publish("0.3.0");
    expect(await (await update()).json()).toMatchObject({ error: "offline" });
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await pingBarrier(socket, inbox, "ota_admitted");
    const unreported = await update();
    expect(unreported.status).toBe(409);
    expect(await unreported.json()).toMatchObject({ error: "not_reported" });
    // Firmware from before updates over the air would count the offer as malformed: it needs one USB flash.
    kitInfo(socket, "0.1.0");
    await pingBarrier(socket, inbox, "ota_old");
    expect(await (await update()).json()).toMatchObject({ error: "firmware_too_old", reported: "0.1.0" });
    socket.close(1000, "done");

    const fresh = await openDevice(deviceToken);
    const freshInbox = collect(fresh);
    admit(fresh);
    kitInfo(fresh, "0.2.0");
    await pingBarrier(fresh, freshInbox, "ota_new");
    const offered = await update();
    expect(offered.status).toBe(202);
    expect(await offered.json()).toMatchObject({ kitId: desk, version: "0.3.0", from: "0.2.0" });
    const seen = await readUntil(freshInbox, (message) => message.includes('"firmware_offer"'));
    expect(JSON.parse(seen.at(-1) ?? "{}")).toEqual({ v: 0, type: "firmware_offer", version: "0.3.0", sizeBytes: published.get("0.3.0")?.byteLength });
    await waitFor(async () => (await deskFirmware())?.takesUpdates === true);
    fresh.close(1000, "done");
  });

  it("never offers a build the configured key did not sign, or whose stored bytes changed", async () => {
    const stranger = await makeSigningKey();
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run();
    await env.CONFIG_DB.prepare("DELETE FROM firmware_grant").run();
    // Uploaded before signatures were checked against the key, or signed by a key since replaced.
    await publish("0.4.0", await signedKitImage("0.4.0", stranger));
    const { socket, inbox, response } = await offerTo("0.2.0", "ota_untrusted");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "build_not_trusted", version: "0.4.0" });
    // The stored object no longer matches the row it was published under.
    await publish("0.4.0");
    await env.FIRMWARE.put("firmware/0.4.0-test.bin", await signedKitImage("0.4.0", signer, 9));
    expect(await (await update()).json()).toMatchObject({ error: "build_not_trusted" });
    // No key configured: nothing is offered at all.
    await publish("0.4.0");
    firmwareSigningKey = "";
    try {
      const noKey = await update();
      expect(noKey.status).toBe(503);
      expect(await noKey.json()).toMatchObject({ error: "signing_key_not_configured" });
    } finally {
      firmwareSigningKey = signer.pem;
    }
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "ota_never_offered" }));
    const seen = await readUntil(inbox, (message) => message.includes("ota_never_offered"));
    expect(seen.some((message) => message.includes('"firmware_offer"'))).toBe(false);
    expect(await env.CONFIG_DB.prepare("SELECT kit_id FROM firmware_grant WHERE kit_id = ?").bind(desk).first()).toBeNull();
    socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run();
  });

  it("lets a kit download only the build it was offered, with the credential it had then, for a day", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_grant").run();
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run();
    const bytes = await publish("0.3.0");
    // Published, but never offered to this kit.
    expect((await download("0.3.0")).status).toBe(404);

    const { socket, response } = await offerTo("0.2.0", "ota_grant");
    expect(response.status).toBe(202);
    const ok = await download("0.3.0");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(bytes);
    const grant = await env.CONFIG_DB.prepare("SELECT version, expires_at FROM firmware_grant WHERE kit_id = ?")
      .bind(desk)
      .first<{ version: string; expires_at: number }>();
    expect(grant?.version).toBe("0.3.0");
    expect(Math.abs((grant?.expires_at ?? 0) - (Date.now() + 24 * 60 * 60 * 1000))).toBeLessThan(60_000);

    expect((await download("0.3.0", {})).status).toBe(401);
    expect((await download("0.3.0", { authorization: "Bearer not-a-real-device-token-0000000000000000" })).status).toBe(401);
    // A browser never downloads it, signed in or not.
    expect((await download("0.3.0", { authorization: `Bearer ${deviceToken}`, origin: ORIGIN })).status).toBe(401);
    expect((await download("v0.3")).status).toBe(404);
    // Another release, even a published one, is not what this kit was offered.
    await publish("0.2.5");
    expect((await download("0.2.5")).status).toBe(404);
    expect((await download("0.9.0")).status).toBe(404);
    // The offer was to another kit.
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET kit_id = 'kit_someone_else' WHERE kit_id = ?").bind(desk).run();
    expect((await download("0.3.0")).status).toBe(404);
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET kit_id = ? WHERE kit_id = 'kit_someone_else'").bind(desk).run();
    expect((await download("0.3.0")).status).toBe(200);
    // The kit's credential was replaced since the offer.
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET credential_generation = credential_generation - 1 WHERE kit_id = ?").bind(desk).run();
    expect((await download("0.3.0")).status).toBe(404);
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET credential_generation = credential_generation + 1 WHERE kit_id = ?").bind(desk).run();
    expect((await download("0.3.0")).status).toBe(200);
    // The grant ran out.
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET expires_at = ? WHERE kit_id = ?").bind(Date.now() - 1, desk).run();
    expect((await download("0.3.0")).status).toBe(404);
    // A build being deleted is never served, grant or not.
    await env.CONFIG_DB.prepare("UPDATE firmware_grant SET expires_at = ? WHERE kit_id = ?").bind(Date.now() + 60_000, desk).run();
    await env.CONFIG_DB.prepare("UPDATE firmware_build SET status = 'deleting' WHERE version = '0.3.0'").run();
    expect((await download("0.3.0")).status).toBe(404);
    socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build WHERE version = '0.2.5'").run();
    await publish("0.3.0");
  });

  it("leaves the grant as it was when an offer does not reach the phone", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_grant").run();
    await publish("0.3.0");
    const offline = await update();
    expect(await offline.json()).toMatchObject({ error: "offline" });
    expect(await env.CONFIG_DB.prepare("SELECT kit_id FROM firmware_grant WHERE kit_id = ?").bind(desk).first()).toBeNull();
    expect((await download("0.3.0")).status).toBe(404);

    // A kit offered the build, now downloading it while its socket is down: a retry that fails does not cut it off.
    const { socket, response } = await offerTo("0.2.0", "ota_grant_kept");
    expect(response.status).toBe(202);
    const before = await env.CONFIG_DB.prepare("SELECT * FROM firmware_grant WHERE kit_id = ?").bind(desk).first();
    socket.close(1000, "done");
    await waitFor(async () => ((await (await update()).json()) as { error?: string }).error === "offline");
    expect(await env.CONFIG_DB.prepare("SELECT * FROM firmware_grant WHERE kit_id = ?").bind(desk).first()).toEqual(before);
    expect((await download("0.3.0")).status).toBe(200);

    // The call to the kit's Durable Object throws: no grant was written, and the old one still serves.
    envPatch = {
      KIT_PRESENCE: {
        getByName: () => ({
          operatorOfferFirmware: async () => {
            throw new Error("durable object went away");
          },
        }),
      } as unknown as typeof env.KIT_PRESENCE,
    };
    try {
      const thrown = await update().catch(() => null);
      expect(thrown === null || thrown.status >= 500).toBe(true);
    } finally {
      envPatch = {};
    }
    expect(await env.CONFIG_DB.prepare("SELECT * FROM firmware_grant WHERE kit_id = ?").bind(desk).first()).toEqual(before);
    expect((await download("0.3.0")).status).toBe(200);
  });

  it("keeps the grant of a version being downloaded when a newer one is offered", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_grant").run();
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run();
    const first = await publish("0.3.0");
    const { socket, inbox, response } = await offerTo("0.2.0", "ota_two_offers");
    expect(response.status).toBe(202);
    // The kit took 0.3.0 and is downloading it; a newer build is published and offered (the kit says busy).
    await publish("0.4.0");
    const second = await update();
    expect(second.status).toBe(202);
    await readUntil(inbox, (message) => message.includes('"0.4.0"'));
    const served = await download("0.3.0");
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(first);
    expect((await download("0.4.0")).status).toBe(200);
    socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build WHERE version = '0.4.0'").run();
  });

  it("sends a download with a plain Content-Length, never chunked: the kit refuses anything else", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_grant").run();
    const bytes = await publish("0.3.0");
    const { socket, response } = await offerTo("0.2.0", "ota_length");
    expect(response.status).toBe(202);
    const served = await download("0.3.0");
    expect(served.status).toBe(200);
    expect(served.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(served.headers.get("transfer-encoding")).toBeNull();
    expect((await served.arrayBuffer()).byteLength).toBe(bytes.byteLength);
    socket.close(1000, "done");
  });

  it("shows the kit's latest progress report, and ignores reports from a kit that has not said what it runs", async () => {
    await env.CONFIG_DB.prepare(
      "UPDATE kit SET firmware_update_version = NULL, firmware_update_state = NULL, firmware_update_reason = NULL, firmware_update_at = NULL",
    ).run();
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    status(socket, "0.3.0", "downloading", null);
    await pingBarrier(socket, inbox, "ota_status_early");
    await delay(50);
    expect((await deskFirmware())?.update).toBeNull();
    kitInfo(socket, "0.2.0");
    status(socket, "0.3.0", "downloading", null);
    await pingBarrier(socket, inbox, "ota_status_downloading");
    await waitFor(async () => (await deskFirmware())?.update?.state === "downloading");
    status(socket, "0.3.0", "failed", "invalid_image");
    await pingBarrier(socket, inbox, "ota_status_failed");
    await waitFor(async () => (await deskFirmware())?.update?.state === "failed");
    expect((await deskFirmware())?.update).toMatchObject({ version: "0.3.0", state: "failed", reason: "invalid_image" });
    // A malformed report is refused like any unknown message; the kit stays connected.
    status(socket, "0.3.0", "exploded", null);
    status(socket, "0.3.0", "failed", "gremlins");
    await pingBarrier(socket, inbox, "ota_status_bad");
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect((await deskFirmware())?.update?.reason).toBe("invalid_image");
    socket.close(1000, "done");
  });
});

/** The segment-search form of G.711 μ-law (bias 0x84, clip 32635), independent of `linearToMulaw`. */
function referenceMulaw(pcm: number): number {
  const bias = 0x84;
  const clip = 32635;
  let magnitude = pcm;
  let mask = 0xff;
  if (magnitude < 0) {
    magnitude = -magnitude;
    mask = 0x7f;
  }
  if (magnitude > clip) magnitude = clip;
  magnitude += bias;
  const ends = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];
  let segment = 8;
  for (let i = 0; i < ends.length; i += 1) {
    if (magnitude <= (ends[i] ?? 0)) {
      segment = i;
      break;
    }
  }
  if (segment >= 8) return (0x7f ^ mask) & 0xff;
  const coded = (segment << 4) | ((magnitude >> (segment + 3)) & 0x0f);
  return (coded ^ mask) & 0xff;
}

describe("Talk to AI through ChatGPT or xAI (OpenAI Realtime protocol, fake provider)", () => {
  const REALTIME_KEY = "local-test-realtime-key-0123456789";

  beforeAll(async () => {
    for (const sql of [migration12, migration13, migration14, migration15, migration16, migration17]) await applySql(sql).catch(() => undefined);
  });

  afterEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id IN ('openai', 'xai')").run().catch(() => undefined);
  });

  /** A fake realtime endpoint: answers `session.update` with `session.updated`, then one audio delta of [9, 8, 7, 6]. */
  function installRealtimeFake(url: string) {
    const received: Record<string, unknown>[] = [];
    const urls: string[] = [];
    network.use(
      ws.link(url).addEventListener("connection", ({ client }) => {
        urls.push((client as { url?: { href?: string } }).url?.href ?? "no-url");
        client.send(JSON.stringify({ type: "session.created", session: {} }));
        client.addEventListener("message", (event) => {
          const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
          received.push(parsed);
          if (parsed.type === "session.update") {
            client.send(JSON.stringify({ type: "session.updated", session: {} }));
            client.send(JSON.stringify({ type: "response.output_audio.delta", delta: btoa(String.fromCharCode(9, 8, 7, 6)) }));
          }
        });
      }),
    );
    return { received, urls };
  }

  /** The desk flow's Talk to AI step, set to this agent and voice. The suite's afterEach puts the flow back. */
  async function useAgent(provider: "openai" | "xai", voice?: string) {
    const step = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, provider, ...(voice ? { voice } : {}) };
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = 'flow_agent_first_desk' AND revision = 1")
      .bind(JSON.stringify({ schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [step] }))
      .run();
  }

  async function callThrough(provider: "openai" | "xai", url: string, voice?: string) {
    expect(await saveIntegrationKey(env, provider, REALTIME_KEY, "op")).not.toBeNull();
    await useAgent(provider, voice);
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const fake = installRealtimeFake(url);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_${provider}` }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, `intent_${provider}`);
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    await readUntil(inbox, (message) => message.includes("audio_out"));
    expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([9, 8, 7, 6]));
    socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0 }));
    // The agent is asked to speak first, once: the fixed instruction as a user message, then a response request.
    await waitFor(() => fake.received.some((item) => item.type === "response.create"));
    const greeting = fake.received.find((item) => item.type === "conversation.item.create") as { item: { content: { text: string }[] } };
    expect(greeting.item.content[0]?.text).toBe("The caller just picked up. Greet them briefly.");
    // The kit's audio reaches the provider as input_audio_buffer.append.
    socket.send(JSON.stringify({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 8 }));
    await readUntil(inbox, (message) => message.includes('"ref":"audio_in"'));
    socket.send(new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]));
    await waitFor(() => fake.received.some((item) => item.type === "input_audio_buffer.append"));
    const append = fake.received.find((item) => item.type === "input_audio_buffer.append") as { audio: string };
    const update = fake.received[0] as { type: string; session: Record<string, unknown> };
    expect(update.type).toBe("session.update");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.close(1000, "done");
    return { fake, update, append };
  }

  it("calls xAI with the key in a header, 16 kHz in as it is, and the prompt with the standing lines", async () => {
    const { fake, update, append } = await callThrough("xai", "wss://api.x.ai/v1/realtime", "rex");
    expect(fake.urls[0]).toContain("model=grok-voice-latest");
    expect(fake.urls[0]).not.toContain(REALTIME_KEY);
    const session = update.session as {
      voice: string;
      instructions: string;
      audio: { input: { format: unknown }; output: { format: unknown } };
      turn_detection: unknown;
    };
    // The step's own xAI voice.
    expect(session.voice).toBe("rex");
    expect(session.instructions).toContain(BACKGROUND_AUDIO_INSTRUCTION);
    expect(session.audio.input.format).toEqual({ type: "audio/pcm", rate: 16000 });
    expect(session.audio.output.format).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(session.turn_detection).toMatchObject({ type: "server_vad", silence_duration_ms: 1000 });
    // xAI takes the kit's 16 kHz audio unchanged.
    expect(append.audio).toBe(btoa(String.fromCharCode(1, 0, 2, 0, 3, 0, 4, 0)));
  });

  it("calls ChatGPT with 24 kHz in, resampling the kit's 16 kHz audio, in its default voice when the step names none", async () => {
    const { fake, update, append } = await callThrough("openai", "wss://api.openai.com/v1/realtime");
    expect(fake.urls[0]).toContain("model=gpt-realtime-2.1");
    const session = update.session as { type: string; audio: { input: { format: unknown }; output: { voice: string } } };
    expect(session.type).toBe("realtime");
    expect(session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(session.audio.output.voice).toBe("marin");
    // Four samples at 16 kHz become about six at 24 kHz; the last one waits for the next frame.
    const sent = atob(append.audio);
    expect(sent.length).toBeGreaterThan(8);
    expect(sent.length % 2).toBe(0);
  });

  it("refuses a Talk to AI call when the step's agent has no key, without opening any provider", async () => {
    await useAgent("xai");
    const fake = installRealtimeFake("wss://api.x.ai/v1/realtime");
    expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_nokey" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await offhookAndPump(socket, "intent_nokey");
    await readUntil(inbox, (message) => message.includes("not_configured"));
    expect(fake.urls).toEqual([]);
    socket.close(1000, "done");
  });

  it("lets xAI finish asking for the PIN on the handset, cut by no barge-in, then drops its audio until the tone", async () => {
    const room = env.COMPANIONS.getByName("household");
    const ticket = await room.issue("xAI handset approval test");
    const device = (await room.redeem(ticket!.code))!;
    await room.setPin("01467");
    const computer = (await workerFetch("/v0/companions/socket", {
      headers: { Upgrade: "websocket", Authorization: "Bearer " + device.token },
    })).webSocket!;
    computer.accept();
    const id = "b".repeat(32);
    computer.send(JSON.stringify({ type: "inventory", servers: 1, tools: 1, failed: 0, actions: [{ id, label: "Test lights" }] }));
    const stub = env.KIT_PRESENCE.getByName("kit_desk_handset");
    let socket: WebSocket | undefined;
    try {
      await waitFor(async () => !!(await room.listDevices()).find((d) => d.id === device.id)?.inventory);
      expect(await saveIntegrationKey(env, "xai", REALTIME_KEY, "op")).not.toBeNull();
      const step = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, provider: "xai", companionActions: [device.id + "." + id] };
      await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = 'flow_agent_first_desk' AND revision = 1")
        .bind(JSON.stringify({ schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [step] }))
        .run();
      expect((await post("/v0/kits/kit_desk_handset/ai-opt-in", { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
      // The fake xAI keeps its client, so the test can speak for it from inside the Durable Object.
      let client: { send: (data: string) => void } | undefined;
      network.use(
        ws.link("wss://api.x.ai/v1/realtime").addEventListener("connection", ({ client: c }) => {
          client = c;
          c.send(JSON.stringify({ type: "session.created", session: {} }));
          c.addEventListener("message", (event) => {
            if ((JSON.parse(String(event.data)) as { type?: string }).type === "session.update") {
              c.send(JSON.stringify({ type: "session.updated", session: {} }));
              c.send(JSON.stringify({ type: "response.output_audio.delta", delta: btoa(String.fromCharCode(9, 8, 7, 6)) }));
            }
          });
        }),
      );
      const say = (...events: object[]) => runInDurableObject(stub, () => { for (const event of events) client!.send(JSON.stringify(event)); });
      const delta = (...bytes: number[]) => ({ type: "response.output_audio.delta", delta: btoa(String.fromCharCode(...bytes)) });
      socket = await openDevice(deviceToken);
      const inbox = collect(socket);
      admit(socket);
      socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_xai_pin" }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
      await offhookAndPump(socket, "intent_xai_pin");
      await readUntil(inbox, (message) => message.includes('"agentReady":true'));
      await readUntil(inbox, (message) => message.includes("audio_out"));
      expect(await pcmBytes(await inbox.next())).toEqual(new Uint8Array([9, 8, 7, 6]));
      socket.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq: 0 }));
      // A reply that asks for the PIN: four frames fill the kit's window, so the rest waits in the Worker's queue.
      await say({ type: "response.created", response: {} }, delta(1, 1, 1, 1), delta(2, 2, 2, 2), delta(3, 3, 3, 3), delta(4, 4, 4, 4), delta(5, 5, 5, 5));
      // xAI reports the call mid-reply; the rest of the reply still plays.
      await say({ type: "response.function_call_arguments.done", call_id: "x1", name: "companion_0", arguments: "{}" }, delta(6, 6, 6, 6));
      await waitFor(async () => (await pendingDownlink()).bytes + (await runInDurableObject(stub, (i) => (i as unknown as { link: { downlink: unknown[] } }).link.downlink.length)) * 4 >= 6 * 4);
      const queued = await pendingDownlink();
      expect(queued.frames).toBeGreaterThan(0);
      // A barge-in while that reply finishes must not clear what is queued of it.
      await say({ type: "input_audio_buffer.speech_started" });
      await delay(100);
      expect(await pendingDownlink()).toEqual(queued);
      // The reply ends; anything the model sends after it is dropped.
      await say({ type: "response.done", response: { status: "completed", output: [{ type: "function_call", call_id: "x1", name: "companion_0", arguments: "{}" }] } }, delta(7, 7, 7, 7));
      const played: number[][] = [];
      const view = await stub.getPublicState("kit_desk_handset");
      const generation = view.ok ? view.state.session?.generation : undefined;
      const ack = (seq: number) => socket!.send(JSON.stringify({ v: 0, type: "ack", ref: "audio_out", seq, generation }));
      ack(0);
      // The frames in the kit's window, the rest as they are acknowledged, then the ready tone (two frames) once they are acknowledged and the play buffer has drained.
      let toneBytes = 0;
      while (toneBytes < 200 * 48) {
        const header = (await readUntil(inbox, (m) => m.includes('"type":"audio_out"'), { budgetMs: 8_000 })).at(-1)!;
        const { seq, byteLength } = JSON.parse(header) as { seq: number; byteLength: number };
        const pcm = await pcmBytes(await inbox.next());
        ack(seq);
        if (byteLength === 4) played.push(Array.from(pcm));
        else toneBytes += byteLength;
      }
      // Everything up to response.done, including the frame after the call; nothing after it.
      expect(played).toEqual([[1, 1, 1, 1], [2, 2, 2, 2], [3, 3, 3, 3], [4, 4, 4, 4], [5, 5, 5, 5], [6, 6, 6, 6]]);
      expect(toneBytes).toBe(200 * 48);
      socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
      await readUntil(inbox, (message) => message.includes('"idle"'));
    } finally {
      socket?.close(1000, "done");
      await room.revoke(device.id);
      computer.close();
    }
  });
});
