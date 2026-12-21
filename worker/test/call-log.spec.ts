import { createExecutionContext, createScheduledController, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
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
import { CALL_LOG_CATCHUP_MS, CALL_LOG_RETENTION_MS, CALL_LOG_STALE_MS, maskOtherParty, openCallLog, recordCallLog, sweepCallLogs } from "../backend/src/call-log";
import { CALL_LOG_SWEEP_COST, CRON_RESERVED, CRON_SUBREQUEST_LIMIT, emptySweepBudget, takeCallLog } from "../backend/src/capture";
import { emptyLinkMemory, recoverFailedAlarm } from "../backend/src/do/device-link";
import type { KitMachineState } from "../shared/contracts/presence";
import worker from "../backend/src/index";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { SERVER_MESSAGE_KEYS } from "../shared/contracts/realtime";
import { CONTRACT_REVISION } from "../shared/contracts/version";
import { network } from "./network";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const KIT = "kit_desk_handset";
const FLOW = "flow_agent_first_desk";
const AGENT_FLOW =
  '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}';
const PHONE_FLOW =
  '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"tune","steps":[{"id":"tune","type":"play","assetId":"asset_tune","nextStepId":null}]}';
const EMERGENCY_FLOW =
  '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"out","steps":[{"id":"out","type":"dial","targetId":"emergency_line","timeoutMs":5000,"onAnswerStepId":null,"onNoAnswerStepId":null}]}';
const EMERGENCY_NUMBER = /911|112|999/;
const GEMINI_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const GEMINI_KEYED_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

interface LogRow {
  call_id: string;
  kit_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  direction: string;
  kind: string;
  other_party: string | null;
  outcome: string | null;
}

let cookie = "";
let deviceToken = "";
let deviceGeneration = 1;

beforeAll(async () => {
  for (const sql of [
    migration1,
    migration2,
    migration3,
    migration4,
    migration5,
    migration6,
    migration7,
    migration8,
    migration9,
    migration10,
    migration11,
    migration12,
  ]) {
    await applySql(sql);
  }
  expect((await setupOperator()).status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
  expect(logged.status).toBe(200);
  cookie = (logged.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const minted = await post(`/v0/kits/${KIT}/device-credential`, {});
  expect(minted.status).toBe(201);
  const body = (await minted.json()) as { token: string; generation: number };
  deviceToken = body.token;
  deviceGeneration = body.generation;
});

afterEach(async () => {
  vi.restoreAllMocks();
  network.resetHandlers();
  await env.CONFIG_DB.prepare("DELETE FROM call_log").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM call_capture").run().catch(() => undefined);
  await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0, capture_opt_in = 0 WHERE kit_id = ?").bind(KIT).run().catch(() => undefined);
  await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(AGENT_FLOW, FLOW).run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id != ?").bind(KIT).run().catch(() => undefined);
  await resetKit(KIT);
});

describe("masking", () => {
  it("keeps a contact name, keeps the last 4 digits of a number, and drops a short emergency number", () => {
    expect(maskOtherParty("Mom")).toBe("Mom");
    expect(maskOtherParty("  Front Room  ")).toBe("Front Room");
    expect(maskOtherParty("+1 (415) 555-0199")).toBe("0199");
    expect(maskOtherParty("5551234")).toBe("1234");
    expect(maskOtherParty("Mom 5551234")).toBe("1234");
    expect(maskOtherParty("911")).toBeNull();
    expect(maskOtherParty("emergency_line")).toBeNull();
    expect(maskOtherParty("")).toBeNull();
    expect(maskOtherParty("+1 911")).toBeNull();
    expect(maskOtherParty("tel:112")).toBeNull();
    expect(maskOtherParty("sip:alice@host.example")).toBeNull();
    expect(maskOtherParty("sip:+15551212@host.example")).toBe("1212");
    expect(maskOtherParty("1-800-FLOWERS")).toBe("1800");
    expect(maskOtherParty("12")).toBeNull();
    expect(maskOtherParty("Dad 555123")).toBe("5123");
    expect(maskOtherParty("０１９９")).toBe("0199");
    expect(maskOtherParty("\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u0660")).toBe("7890");
    expect(maskOtherParty("\u096f\u096e\u096d\u096c\u096b")).toBe("8765");
    expect(maskOtherParty("Mom\u202e")).toBe("Mom");
    expect(maskOtherParty("Apt 1000")).toBe("Apt 1000");
    expect(maskOtherParty("Rossos")).toBe("Rossos");
    expect(maskOtherParty("alice@example.com")).toBeNull();
    expect(maskOtherParty("police")).toBeNull();
    expect(maskOtherParty(`${"A".repeat(41)}`)).toHaveLength(40);
  });

  it("stores the last 4 digits and never the rest of the number", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const full = "+1 (415) 555-0199";
    await recordCallLog(env, {
      kitId: KIT,
      startedAt: 1_000,
      endedAt: 2_000,
      direction: "out",
      kind: "phone",
      otherParty: full,
      outcome: "answered",
    });
    const row = await env.CONFIG_DB.prepare("SELECT * FROM call_log").first<LogRow>();
    expect(row?.other_party).toBe("0199");
    const { call_id: storedId, ...withoutId } = row ?? {};
    expect(storedId).toMatch(/^call_[0-9a-f]{32}$/);
    expect(JSON.stringify(withoutId)).not.toContain("415");
    expect(JSON.stringify(row)).not.toContain("555-0199");
    expect(lines.join("\n")).not.toContain("415");
    expect(lines.join("\n")).not.toContain(full);
    const arabic = "\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u0660";
    await recordCallLog(env, {
      kitId: KIT,
      startedAt: 3_000,
      endedAt: 4_000,
      direction: "out",
      kind: "phone",
      otherParty: arabic,
      outcome: "missed",
    });
    const masked = await env.CONFIG_DB.prepare("SELECT other_party FROM call_log WHERE started_at = 3000").first<{ other_party: string }>();
    expect(masked?.other_party).toBe("7890");
    expect(JSON.stringify(masked)).not.toContain(arabic);
    const emergencyParties = [
      "1414",
      "pstn_15551234567",
      "sos-12345",
      "  PSTN_15551234567  ",
      "tel:+15551234567",
      "sip:+15551234567@x",
      "\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u0660",
      " \u096f\u096e\u096d\u096c\u096b ",
    ];
    for (const otherParty of emergencyParties) {
      await recordCallLog(env, {
        kitId: KIT,
        startedAt: 5_000,
        endedAt: 6_000,
        direction: "out",
        kind: "emergency",
        otherParty,
        outcome: "rejected",
      });
      const emergency = await env.CONFIG_DB.prepare("SELECT other_party FROM call_log WHERE started_at = 5000").first<{ other_party: string | null }>();
      expect(emergency?.other_party).toBeNull();
      await env.CONFIG_DB.prepare("DELETE FROM call_log WHERE started_at = 5000").run();
      await openCallLog(env, {
        callId: callId(90),
        kitId: KIT,
        startedAt: 7_000,
        direction: "out",
        kind: "emergency",
        otherParty,
      });
      const opened = await env.CONFIG_DB.prepare("SELECT other_party FROM call_log WHERE call_id = ?").bind(callId(90)).first<{ other_party: string | null }>();
      expect(opened?.other_party).toBeNull();
      await env.CONFIG_DB.prepare("DELETE FROM call_log WHERE call_id = ?").bind(callId(90)).run();
    }
  });
});

describe("call paths", () => {
  it("writes one answered AI row when the handset hangs up, and links it to the recording by call id", async () => {
    await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 1, capture_notice_confirmed_at = ? WHERE kit_id = ?")
      .bind(Date.now(), KIT)
      .run();
    const { socket, inbox } = await readyCall("intent_log_ai");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kit_id: KIT, direction: "out", kind: "ai", other_party: "AI", outcome: "answered" });
    expect(rows[0]!.duration_ms).toBeGreaterThan(0);
    expect(rows[0]!.ended_at).toBeGreaterThan(rows[0]!.started_at);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (instance) => {
      const link = (instance as unknown as { link: { captureDone?: Promise<void> } }).link;
      await link.captureDone;
    });
    const capture = await env.CONFIG_DB.prepare("SELECT call_id, status FROM call_capture").first<{ call_id: string; status: string }>();
    expect(capture).toMatchObject({ call_id: rows[0]!.call_id, status: "saved" });
    const listed = (await (await authed(`/v0/kits/${KIT}/call-log`)).json()) as { calls: { callId: string; recording: boolean }[] };
    expect(listed.calls).toEqual([expect.objectContaining({ callId: rows[0]!.call_id, recording: true })]);
    socket.close(1000, "done");
  });

  it("logs a policy block as rejected and does not open the provider", async () => {
    const fake = installFake("ready");
    const { socket, inbox } = await place("intent_log_opt");
    const messages = await readUntil(inbox, (message) => message.includes("opt_in_required"));
    expect(messages.join("")).not.toContain('"agentReady":true');
    expect(fake.clients).toHaveLength(0);
    await flushLogs();
    const rows = await finished();
    expect(rows).toEqual([
      expect.objectContaining({ direction: "out", kind: "ai", other_party: "AI", outcome: "rejected", duration_ms: 0 }),
    ]);
    socket.close(1000, "done");
  });

  it("logs a provider failure as failed", async () => {
    await optIn();
    const fake = installFake("auth");
    const { socket, inbox } = await place("intent_log_auth");
    await readUntil(inbox, (message) => message.includes("provider_auth_failed"));
    expect(fake.clients).toHaveLength(1);
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ai", direction: "out", outcome: "failed" });
    socket.close(1000, "done");
  });

  it("logs a non-agent off-hook as a rejected phone call", async () => {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(PHONE_FLOW, FLOW).run();
    await optIn();
    const fake = installFake("ready");
    const { socket, inbox } = await place("intent_log_phone");
    await readUntil(inbox, (message) => message.includes("unsupported"));
    expect(fake.clients).toHaveLength(0);
    await flushLogs();
    expect(await finished()).toEqual([
      expect.objectContaining({ kind: "phone", direction: "out", outcome: "rejected", other_party: null }),
    ]);
    socket.close(1000, "done");
  });

  it("logs an unanswered ring as a missed in-network call, named by the group", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    const deadline = Date.now() + 30;
    const offered = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_log_miss", deadline);
    expect(offered.ok).toBe(true);
    await readUntil(inbox, (message) => message.includes("ring_log_miss"));
    await delay(40);
    await runDurableObjectAlarm(env.KIT_PRESENCE.getByName(KIT));
    await readUntil(inbox, (message) => message.includes("ring_cancel"));
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "in_network", direction: "in", outcome: "missed", other_party: "Front Room" });
    socket.close(1000, "done");
  });

  it("logs an answered ring as one inbound in-network call", async () => {
    await optIn();
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    const offered = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_log_answer", Date.now() + 30_000);
    expect(offered.ok).toBe(true);
    await readUntil(inbox, (message) => message.includes('"type":"ring"'));
    await offhookAndPump(socket, "intent_log_ring");
    await readUntil(inbox, (message) => message.includes('"agentReady":true'));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "in_network", direction: "in", outcome: "answered", other_party: "Front Room" });
    socket.close(1000, "done");
  });

  it("logs an emergency refusal without storing the target, and a failed log write leaves the refusal unchanged", async () => {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(EMERGENCY_FLOW, FLOW).run();
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const fake = installFake("ready");
    const first = await place("intent_log_emergency");
    const refused = await readUntil(first.inbox, (message) => message.includes("not_found"));
    expect(refused.join("")).not.toContain("emergency_line");
    expect(fake.clients).toHaveLength(0);
    await flushLogs();
    const rows = await finished();
    expect(rows).toEqual([
      expect.objectContaining({ kind: "emergency", direction: "out", outcome: "rejected", other_party: null }),
    ]);
    expect(JSON.stringify(rows)).not.toContain("emergency_line");
    expect(rows[0]!.other_party ?? "").not.toMatch(EMERGENCY_NUMBER);
    expect(lines.join("\n")).not.toContain("emergency_line");
    first.socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();

    const pstn = EMERGENCY_FLOW.replace("emergency_line", "pstn_15551234567");
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(pstn, FLOW).run();
    const pstnCall = await place("intent_log_emergency_pstn");
    await readUntil(pstnCall.inbox, (message) => message.includes("not_found"));
    await flushLogs();
    const pstnRow = (await finished())[0];
    expect(pstnRow).toMatchObject({ kind: "emergency", direction: "out", outcome: "rejected", other_party: null });
    expect(JSON.stringify(pstnRow)).not.toContain("15551234567");
    expect(JSON.stringify(pstnRow)).not.toContain("4567");
    pstnCall.socket.close(1000, "done");
    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();

    const extra = env as unknown as { EMERGENCY_EXTRA_NUMBERS: string };
    const previousExtra = extra.EMERGENCY_EXTRA_NUMBERS;
    extra.EMERGENCY_EXTRA_NUMBERS = "1414";
    try {
      await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => {
        (instance as unknown as { env: { EMERGENCY_EXTRA_NUMBERS: string } }).env.EMERGENCY_EXTRA_NUMBERS = "1414";
      });
      const short = EMERGENCY_FLOW.replace("emergency_line", "1414");
      await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(short, FLOW).run();
      const shortCall = await place("intent_log_emergency_1414");
      await readUntil(shortCall.inbox, (message) => message.includes("not_found"));
      await flushLogs();
      const shortRow = (await finished())[0];
      expect(shortRow).toMatchObject({ kind: "emergency", direction: "out", outcome: "rejected", other_party: null });
      expect(JSON.stringify(shortRow)).not.toContain("1414");
      shortCall.socket.close(1000, "done");
    } finally {
      extra.EMERGENCY_EXTRA_NUMBERS = previousExtra;
      await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => {
        (instance as unknown as { env: { EMERGENCY_EXTRA_NUMBERS: string } }).env.EMERGENCY_EXTRA_NUMBERS = previousExtra;
      });
    }
    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();

    await env.CONFIG_DB.prepare("DROP TABLE call_log").run();
    const again = installFake("ready");
    const second = await place("intent_log_emergency_down");
    const still = await readUntil(second.inbox, (message) => message.includes("not_found"));
    expect(still.join("")).toContain("not_found");
    expect(again.clients).toHaveLength(0);
    const ready = (await (await authed("/v0/readiness")).json()) as { emergency: { ready: boolean } };
    expect(ready.emergency.ready).toBe(false);
    second.socket.close(1000, "done");
    await restoreLogTable();
  });

  it("still completes an AI call when the log table is missing", async () => {
    await env.CONFIG_DB.prepare("DROP TABLE call_log").run();
    try {
      await optIn();
      const { socket, inbox } = await readyCall("intent_log_down");
      socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
      const ended = await readUntil(inbox, (message) => message.includes('"idle"'));
      expect(ended.join("")).toContain('"type":"hangup"');
      const kit = (await (await authed(`/v0/kits/${KIT}`)).json()) as { presence: { status: string; session: unknown } };
      expect(kit.presence.status).toBe("idle");
      expect(kit.presence.session).toBeNull();
      socket.close(1000, "done");
    } finally {
      await restoreLogTable();
    }
  });

  it("logs an answered call as answered when a policy ends it, and keeps the duration", async () => {
    const { socket } = await readyCall("intent_log_connected");
    const before = Date.now();
    expect((await post(`/v0/kits/${KIT}/ai-opt-in`, { optedIn: false })).status).toBe(200);
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ai", direction: "out", outcome: "answered" });
    expect(rows[0]!.duration_ms).toBeGreaterThan(0);
    expect(rows[0]!.duration_ms).toBeLessThan(60_000);
    socket.close(1000, "done");
  });

  it("does not write a second row when the handset goes off-hook again during the call", async () => {
    const { socket, inbox } = await readyCall("intent_log_second");
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_log_second_again" }));
    await readUntil(inbox, (message) => message.includes('"busy"'));
    await flushLogs();
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ai", direction: "out", outcome: "answered" });
    socket.close(1000, "done");
  });

  it("logs an outgoing attempt that is hung up while the bind is still pending", async () => {
    await optIn();
    installFake("silent");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_pending" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_log_pending" }));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes("attempt_closed"));
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ai", direction: "out", outcome: "failed", other_party: "AI" });
    socket.close(1000, "done");
  });

  it("finishes the open row when a phone reconnects onto a stored session with no provider", async () => {
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      if (!rows[0]) return;
      const parsed = JSON.parse(String(rows[0].state_json)) as { providerOpenTimes?: number[] };
      parsed.providerOpenTimes = [];
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    const { socket } = await readyCall("intent_log_reconnect");
    await flushLogs();
    const opened = await env.CONFIG_DB.prepare("SELECT outcome FROM call_log").all<{ outcome: string | null }>();
    expect(opened.results).toEqual([{ outcome: null }]);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, (instance, state) => {
      const link = (instance as unknown as { link: { provider: WebSocket | null; call: unknown; capture: unknown } }).link;
      link.provider = null;
      link.call = null;
      link.capture = null;
      for (const open of state.getWebSockets()) {
        try {
          open.serializeAttachment({});
        } catch {
          // The attachment is only cleared so the close does not finish the row itself.
        }
        try {
          open.close(1000, "drop");
        } catch {
          // Already closed.
        }
      }
    });
    await delay(30);
    const storedSession = await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = JSON.parse(String(rows[0]?.state_json)) as { session?: unknown };
      return parsed.session != null;
    });
    expect(storedSession).toBe(true);
    const stillOpen = await env.CONFIG_DB.prepare("SELECT outcome FROM call_log").all<{ outcome: string | null }>();
    expect(stillOpen.results).toEqual([{ outcome: null }]);
    const again = await openDevice(deviceToken);
    await flushLogs();
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "ai", direction: "out", outcome: "answered" });
    expect(rows[0]!.duration_ms).toBeGreaterThan(0);
    expect(rows[0]!.duration_ms).toBeLessThan(60 * 60 * 1000);
    socket.close(1000, "done");
    again.close(1000, "done");
  });

  it("logs an owner cancel and an answered-elsewhere ring as missed, and one row when the socket drops", async () => {
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await readUntil(inbox, (message) => message.includes("socket_ready"));
    const cancelled = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_log_cancel", Date.now() + 30_000);
    expect(cancelled.ok).toBe(true);
    await readUntil(inbox, (message) => message.includes("ring_log_cancel"));
    expect((await env.KIT_PRESENCE.getByName(KIT).operatorCancelRing(KIT, "cancelled", "ring_log_cancel")).ok).toBe(true);
    await flushLogs();
    expect(await finished()).toEqual([expect.objectContaining({ kind: "in_network", direction: "in", outcome: "missed" })]);
    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();

    const elsewhere = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_log_else", Date.now() + 30_000);
    expect(elsewhere.ok).toBe(true);
    await readUntil(inbox, (message) => message.includes("ring_log_else"));
    expect((await env.KIT_PRESENCE.getByName(KIT).operatorCancelRing(KIT, "answered_elsewhere", "ring_log_else")).ok).toBe(true);
    await flushLogs();
    const missed = await finished();
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({ outcome: "missed" });
    expect(missed[0]!.duration_ms).toBeGreaterThanOrEqual(0);
    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();
    socket.close(1000, "done");

    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      if (!rows[0]) return;
      const parsed = JSON.parse(String(rows[0].state_json)) as { providerOpenTimes?: number[] };
      parsed.providerOpenTimes = [];
      state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    });
    await optIn();
    const live = await readyCall("intent_log_drop");
    live.socket.close(1000, "drop");
    await delay(50);
    await flushLogs();
    const dropped = await finished();
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ outcome: "answered", kind: "ai" });
  });

  it("writes one row when the handset hangs up twice", async () => {
    const { socket, inbox } = await readyCall("intent_log_twice");
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 1 }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    socket.send(JSON.stringify({ v: 0, type: "hangup", socketEpoch: 2 }));
    await readUntil(inbox, (message) => message.includes('"ack"'));
    await flushLogs();
    expect(await finished()).toHaveLength(1);
    socket.close(1000, "done");
  });

  it("refuses an emergency target without waiting on a log write that never finishes", async () => {
    await env.CONFIG_DB.prepare("UPDATE flow_revision SET definition_json = ? WHERE flow_id = ?").bind(EMERGENCY_FLOW, FLOW).run();
    const stub = env.KIT_PRESENCE.getByName(KIT);
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "n_nodelay" }));
    await readUntil(inbox, (message) => message.includes('"idle"'));
    const db = env.CONFIG_DB;
    const original = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes("call_log")) {
        const pending = {
          run: () => new Promise(() => undefined),
          first: () => new Promise(() => undefined),
          all: () => new Promise(() => undefined),
        };
        return { bind: () => pending };
      }
      return original(sql);
    }) as typeof db.prepare;
    try {
      const started = Date.now();
      socket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_log_nodelay" }));
      await runDurableObjectAlarm(stub);
      await readUntil(inbox, (message) => message.includes("not_found"));
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      db.prepare = original as typeof db.prepare;
      socket.close(1000, "done");
    }
  });
});

function dbRejecting(real: D1Database, match: (sql: string) => boolean, message: string): D1Database {
  const rejectReads = (statement: ReturnType<D1Database["prepare"]>): ReturnType<D1Database["prepare"]> =>
    new Proxy(statement, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => rejectReads(target.bind(...(values as never[])));
        }
        if (prop === "run" || prop === "all" || prop === "first") return () => Promise.reject(new Error(message));
        return Reflect.get(target, prop, receiver);
      },
    });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return match(sql) ? rejectReads(statement) : statement;
      };
    },
  });
}

describe("retention, deletion and the list", () => {
  it("closes a crashed call and deletes a row once it is 30 days old, including from the daily sweep", async () => {
    const now = Date.now();
    await insertLog({ callId: callId(1), startedAt: now - CALL_LOG_STALE_MS - 5_000, endedAt: null, outcome: null, expiresAt: now });
    await insertLog({
      callId: callId(2),
      startedAt: now - CALL_LOG_RETENTION_MS - 10_000,
      endedAt: now - CALL_LOG_RETENTION_MS - 5_000,
      outcome: "answered",
      expiresAt: now - 1,
    });
    await insertLog({ callId: callId(3), startedAt: now - 1_000, endedAt: now, outcome: "missed", expiresAt: now + CALL_LOG_RETENTION_MS });
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, status, expires_at) VALUES (?, ?, ?, 'recording', ?)",
    )
      .bind(callId(4), KIT, now - CALL_LOG_STALE_MS - 5_000, now + CALL_LOG_RETENTION_MS)
      .run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', ?, ?, ?)",
    )
      .bind(callId(7), KIT, now - CALL_LOG_STALE_MS - 8_000, now - CALL_LOG_STALE_MS - 7_000, 1_000, 80, now + CALL_LOG_RETENTION_MS)
      .run();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    const rows = await env.CONFIG_DB.prepare("SELECT call_id, outcome, ended_at FROM call_log ORDER BY call_id").all<{
      call_id: string;
      outcome: string | null;
      ended_at: number | null;
    }>();
    const byId = new Map(rows.results.map((row) => [row.call_id, row]));
    expect(byId.get(callId(1))).toMatchObject({ outcome: "failed" });
    expect(byId.get(callId(1))!.ended_at).not.toBeNull();
    expect(byId.has(callId(2))).toBe(false);
    expect(byId.get(callId(3))).toMatchObject({ outcome: "missed" });
    expect(byId.get(callId(4))).toMatchObject({ outcome: "failed" });
    expect(byId.get(callId(7))).toMatchObject({ outcome: "answered" });
  });

  it("deletes a phone's log rows when the phone is deleted", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id) VALUES ('kit_log_temp', 'Log Temp', 'group_front_room')").run();
    await insertLog({ callId: callId(5), kitId: "kit_log_temp", startedAt: 10, endedAt: 20, outcome: "answered", expiresAt: 30 });
    await insertLog({ callId: callId(6), startedAt: 10, endedAt: 20, outcome: "answered", expiresAt: 30 });
    await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id = 'kit_log_temp'").run();
    const left = await env.CONFIG_DB.prepare("SELECT kit_id FROM call_log ORDER BY kit_id").all<{ kit_id: string }>();
    expect(left.results.map((row) => row.kit_id)).toEqual([KIT]);
  });

  it("lists newest first, one page at a time, and only for the signed-in owner", async () => {
    const base = Date.UTC(2026, 10, 18, 12, 0);
    for (let n = 0; n < 3; n += 1) {
      await insertLog({
        callId: callId(10 + n),
        startedAt: base + n * 1_000,
        endedAt: base + n * 1_000 + 50,
        outcome: "answered",
        expiresAt: base + CALL_LOG_RETENTION_MS,
      });
    }
    expect((await workerFetch(`/v0/kits/${KIT}/call-log`)).status).toBe(401);
    expect((await authed("/v0/kits/kit_no_such_phone/call-log")).status).toBe(404);
    expect((await authed(`/v0/kits/${KIT}/call-log?cursor=nope`)).status).toBe(400);
    expect((await authed(`/v0/kits/${KIT}/call-log?limit=0`)).status).toBe(400);
    const first = (await (await authed(`/v0/kits/${KIT}/call-log?limit=2`)).json()) as {
      calls: { callId: string; startedAt: number }[];
      nextCursor: string | null;
    };
    expect(first.calls.map((call) => call.callId)).toEqual([callId(12), callId(11)]);
    expect(first.calls[0]!.startedAt).toBeGreaterThan(first.calls[1]!.startedAt);
    expect(first.nextCursor).toBe(`${base + 1_000}|${callId(11)}`);
    const second = (await (await authed(`/v0/kits/${KIT}/call-log?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`)).json()) as {
      calls: { callId: string }[];
      nextCursor: string | null;
    };
    expect(second.calls.map((call) => call.callId)).toEqual([callId(10)]);
    expect(second.nextCursor).toBeNull();

    const tied = base + 50_000;
    await insertLog({ callId: callId(20), startedAt: tied, endedAt: tied + 10, outcome: "answered", expiresAt: tied + CALL_LOG_RETENTION_MS });
    await insertLog({ callId: callId(21), startedAt: tied, endedAt: tied + 10, outcome: "missed", expiresAt: tied + CALL_LOG_RETENTION_MS });
    const tiePage = (await (await authed(`/v0/kits/${KIT}/call-log?limit=1&cursor=${encodeURIComponent(`${tied}|${callId(21)}`)}`)).json()) as {
      calls: { callId: string }[];
    };
    expect(tiePage.calls.map((call) => call.callId)).toEqual([callId(20)]);

    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id) VALUES ('kit_log_other', 'Other Phone', 'group_front_room')").run();
    await insertLog({ callId: callId(30), kitId: "kit_log_other", startedAt: tied + 5, endedAt: tied + 15, outcome: "failed", expiresAt: tied + CALL_LOG_RETENTION_MS });
    const desk = (await (await authed(`/v0/kits/${KIT}/call-log?limit=100`)).json()) as { calls: { callId: string }[] };
    expect(desk.calls.map((call) => call.callId)).not.toContain(callId(30));
    const other = (await (await authed("/v0/kits/kit_log_other/call-log")).json()) as { calls: { callId: string }[] };
    expect(other.calls.map((call) => call.callId)).toEqual([callId(30)]);
  });

  it("keeps the call log's 3 statements inside the reserve after the capture sweep has spent its 20", () => {
    const full = emptySweepBudget();
    full.used = CRON_SUBREQUEST_LIMIT - CRON_RESERVED;
    expect(takeCallLog(full)).toBe(true);
    expect(takeCallLog(full)).toBe(true);
    expect(takeCallLog(full)).toBe(true);
    expect(takeCallLog(full)).toBe(false);
    expect(full.used).toBe(CRON_SUBREQUEST_LIMIT - CRON_RESERVED);
    expect(full.callLog).toBe(CALL_LOG_SWEEP_COST);
  });

  it("does not backfill an expired recording or one older than the catch-up window", async () => {
    const now = Date.now();
    await insertLog({
      callId: callId(40),
      startedAt: now - CALL_LOG_STALE_MS - 5_000,
      endedAt: null,
      outcome: null,
      expiresAt: now,
    });
    await insertLog({
      callId: callId(41),
      startedAt: now - CALL_LOG_RETENTION_MS,
      endedAt: now - CALL_LOG_RETENTION_MS,
      outcome: "answered",
      expiresAt: now - 1,
    });
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', 1000, 80, ?), (?, ?, ?, ?, 'saved', 1000, 80, ?)",
    )
      .bind(
        callId(42),
        KIT,
        now - CALL_LOG_STALE_MS - 8_000,
        now - CALL_LOG_STALE_MS - 7_000,
        now + CALL_LOG_RETENTION_MS,
        callId(43),
        KIT,
        now - CALL_LOG_STALE_MS - 9_000,
        now - CALL_LOG_STALE_MS - 8_000,
        now - 1,
      )
      .run();
    const open = emptySweepBudget();
    await sweepCallLogs(env, now, open);
    const kept = await env.CONFIG_DB.prepare("SELECT call_id, kind, outcome FROM call_log ORDER BY call_id").all<{
      call_id: string;
      kind: string;
      outcome: string | null;
    }>();
    const byId = new Map(kept.results.map((row) => [row.call_id, row]));
    expect(byId.has(callId(41))).toBe(false);
    expect(byId.get(callId(40))).toMatchObject({ outcome: "failed" });
    expect(byId.get(callId(42))).toMatchObject({ kind: "ai", outcome: "answered" });
    expect(byId.has(callId(43))).toBe(false);
    expect(open.callLog).toBe(CALL_LOG_SWEEP_COST);

    await env.CONFIG_DB.prepare("DELETE FROM call_log").run();
    await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
    const oldStart = now - CALL_LOG_CATCHUP_MS - 24 * 60 * 60 * 1000;
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, ?, ?, ?, 'saved', 1000, 80, ?)",
    )
      .bind(callId(46), KIT, oldStart, oldStart + 1_000, now + CALL_LOG_RETENTION_MS)
      .run();
    await insertLog({
      callId: callId(46),
      startedAt: oldStart,
      endedAt: oldStart + 1_000,
      outcome: "answered",
      expiresAt: now - 1,
    });
    await sweepCallLogs(env, now, emptySweepBudget());
    const aged = await env.CONFIG_DB.prepare("SELECT call_id FROM call_log WHERE call_id = ?").bind(callId(46)).first();
    expect(aged).toBeNull();
  });

  it("does not recreate a deleted phone's log from a leftover recording", async () => {
    const now = Date.now();
    const started = now - CALL_LOG_STALE_MS - 5_000;
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id) VALUES ('kit_log_gone', 'Gone', 'group_front_room')").run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, 'kit_log_gone', ?, ?, 'saved', 1000, 80, ?)",
    )
      .bind(callId(70), started, started + 1_000, now + CALL_LOG_RETENTION_MS)
      .run();
    await sweepCallLogs(env, now, emptySweepBudget());
    const before = await env.CONFIG_DB.prepare("SELECT kit_id FROM call_log WHERE call_id = ?").bind(callId(70)).all<{ kit_id: string }>();
    expect(before.results).toEqual([{ kit_id: "kit_log_gone" }]);
    await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id = 'kit_log_gone'").run();
    expect((await env.CONFIG_DB.prepare("SELECT call_id FROM call_log WHERE call_id = ?").bind(callId(70)).all()).results).toEqual([]);
    await sweepCallLogs(env, now, emptySweepBudget());
    expect((await env.CONFIG_DB.prepare("SELECT call_id FROM call_log").all()).results).toEqual([]);
  });

  it("logs a content-free event when catch-up insert fails, with no kit id or number", async () => {
    const now = Date.now();
    const started = now - CALL_LOG_STALE_MS - 5_000;
    const secret = "5551234567";
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id) VALUES ('kit_log_fail', ?, 'group_front_room')").bind(secret).run();
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, 'kit_log_fail', ?, ?, 'saved', 1000, 80, ?)",
    )
      .bind(callId(91), started, started + 1_000, now + CALL_LOG_RETENTION_MS)
      .run();
    const holder = env as unknown as { CONFIG_DB: D1Database };
    const real = holder.CONFIG_DB;
    holder.CONFIG_DB = dbRejecting(
      real,
      (sql) => sql.startsWith("INSERT INTO call_log") && sql.includes("FROM call_capture"),
      `nope ${secret} kit_log_fail`,
    );
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await sweepCallLogs(env, now, emptySweepBudget());
    } finally {
      holder.CONFIG_DB = real;
      spy.mockRestore();
    }
    const logged = lines.filter((line) => line.includes("call_log_sweep_failed"));
    expect(logged).toHaveLength(1);
    expect(Object.keys(JSON.parse(logged[0] ?? "{}")).sort()).toEqual(["at", "event"]);
    expect(JSON.parse(logged[0] ?? "{}")).toMatchObject({ event: "call_log_sweep_failed" });
    expect(logged[0]).not.toContain(secret);
    expect(logged[0]).not.toContain("kit_log_fail");
    expect((await env.CONFIG_DB.prepare("SELECT call_id FROM call_log WHERE call_id = ?").bind(callId(91)).all()).results).toEqual([]);
  });

  it("logs the same event once when the retention delete fails", async () => {
    const now = Date.now();
    const secret = "5550001111";
    const holder = env as unknown as { CONFIG_DB: D1Database };
    const real = holder.CONFIG_DB;
    holder.CONFIG_DB = dbRejecting(real, (sql) => sql.startsWith("DELETE FROM call_log"), `delete ${secret}`);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await sweepCallLogs(env, now, emptySweepBudget());
    } finally {
      holder.CONFIG_DB = real;
      spy.mockRestore();
    }
    const logged = lines.filter((line) => line.includes("call_log_sweep_failed"));
    expect(logged).toHaveLength(1);
    expect(Object.keys(JSON.parse(logged[0] ?? "{}")).sort()).toEqual(["at", "event"]);
    expect(JSON.parse(logged[0] ?? "{}")).toMatchObject({ event: "call_log_sweep_failed" });
    expect(logged[0]).not.toContain(secret);
  });

  it("logs the same event when only the close of open rows fails", async () => {
    const now = Date.now();
    const secret = "5550002222";
    const holder = env as unknown as { CONFIG_DB: D1Database };
    const real = holder.CONFIG_DB;
    holder.CONFIG_DB = dbRejecting(real, (sql) => sql.startsWith("UPDATE call_log"), `close ${secret}`);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await sweepCallLogs(env, now, emptySweepBudget());
    } finally {
      holder.CONFIG_DB = real;
      spy.mockRestore();
    }
    const logged = lines.filter((line) => line.includes("call_log_sweep_failed"));
    expect(logged).toHaveLength(1);
    expect(Object.keys(JSON.parse(logged[0] ?? "{}")).sort()).toEqual(["at", "event"]);
    expect(logged[0]).not.toContain(secret);
  });

  it("logs one event when the retention delete and the close both fail", async () => {
    const now = Date.now();
    const secret = "5550003333";
    const holder = env as unknown as { CONFIG_DB: D1Database };
    const real = holder.CONFIG_DB;
    holder.CONFIG_DB = dbRejecting(
      real,
      (sql) => sql.startsWith("DELETE FROM call_log") || sql.startsWith("UPDATE call_log"),
      `both ${secret}`,
    );
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await sweepCallLogs(env, now, emptySweepBudget());
    } finally {
      holder.CONFIG_DB = real;
      spy.mockRestore();
    }
    const logged = lines.filter((line) => line.includes("call_log_sweep_failed"));
    expect(logged).toHaveLength(1);
    expect(Object.keys(JSON.parse(logged[0] ?? "{}")).sort()).toEqual(["at", "event"]);
    expect(logged[0]).not.toContain(secret);
  });

  it("leaves out a call id that is already stored and still writes the other catch-up rows", async () => {
    const now = Date.now();
    const started = now - CALL_LOG_STALE_MS - 5_000;
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id) VALUES ('kit_log_peer', 'Peer', 'group_front_room')").run();
    await insertLog({
      callId: callId(80),
      startedAt: started,
      endedAt: started + 500,
      outcome: "answered",
      expiresAt: now + CALL_LOG_RETENTION_MS,
    });
    await env.CONFIG_DB.prepare(
      "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at) VALUES (?, 'kit_log_peer', ?, ?, 'saved', 1000, 80, ?), (?, 'kit_log_peer', ?, ?, 'saved', 1000, 80, ?)",
    )
      .bind(
        callId(80),
        started,
        started + 500,
        now + CALL_LOG_RETENTION_MS,
        callId(81),
        started + 10,
        started + 800,
        now + CALL_LOG_RETENTION_MS,
      )
      .run();
    await sweepCallLogs(env, now, emptySweepBudget());
    // Without the NOT EXISTS on call_id, the primary key rejects this insert, including the other row.
    const rows = await env.CONFIG_DB.prepare("SELECT call_id, kit_id, other_party FROM call_log ORDER BY call_id").all<{
      call_id: string;
      kit_id: string;
      other_party: string | null;
    }>();
    expect(rows.results).toEqual([
      { call_id: callId(80), kit_id: KIT, other_party: "AI" },
      { call_id: callId(81), kit_id: "kit_log_peer", other_party: null },
    ]);
  });

  it("lists an emergency row with no other party even when the stored value has digits", async () => {
    const now = Date.now();
    await env.CONFIG_DB.prepare(
      `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
       VALUES (?, ?, ?, ?, 0, 'out', 'emergency', '1414', 'rejected', ?)`,
    )
      .bind(callId(85), KIT, now - 1_000, now, now + CALL_LOG_RETENTION_MS)
      .run();
    const listed = (await (await authed(`/v0/kits/${KIT}/call-log`)).json()) as { calls: { otherParty: string | null; kind: string }[] };
    expect(listed.calls).toEqual([expect.objectContaining({ kind: "emergency", otherParty: null })]);
  });

  it("marks a call whose recording was not saved apart from one that was never recorded", async () => {
    const now = Date.now();
    await insertLog({ callId: callId(86), startedAt: now - 3_000, endedAt: now - 2_500, outcome: "answered", expiresAt: now + CALL_LOG_RETENTION_MS });
    await insertLog({ callId: callId(87), startedAt: now - 2_000, endedAt: now - 1_500, outcome: "answered", expiresAt: now + CALL_LOG_RETENTION_MS });
    await insertLog({ callId: callId(88), startedAt: now - 1_000, endedAt: now - 500, outcome: "answered", expiresAt: now + CALL_LOG_RETENTION_MS });
    await env.CONFIG_DB.prepare(
      `INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, duration_ms, audio_bytes, expires_at)
       VALUES (?, ?, ?, ?, 'not_saved', NULL, NULL, ?), (?, ?, ?, ?, 'saved', 500, 40, ?)`,
    )
      .bind(callId(87), KIT, now - 2_000, now - 1_500, now + CALL_LOG_RETENTION_MS, callId(88), KIT, now - 1_000, now - 500, now + CALL_LOG_RETENTION_MS)
      .run();
    const listed = (await (await authed(`/v0/kits/${KIT}/call-log`)).json()) as { calls: { callId: string; recording: boolean; notSaved: boolean }[] };
    expect(listed.calls.map(({ callId: id, recording, notSaved }) => ({ id, recording, notSaved }))).toEqual([
      { id: callId(88), recording: true, notSaved: false },
      { id: callId(87), recording: false, notSaved: true },
      { id: callId(86), recording: false, notSaved: false },
    ]);
  });

  it("settles the open row when the alarm throws after the call started and before the session is stored", async () => {
    const call = callId(50);
    const state = {
      status: "idle",
      presence: "stale",
      generation: 1,
      lastClosedGeneration: 0,
      session: null,
      ring: null,
      ignoredLateProviderFrames: 0,
      serverEpoch: 1,
      minCredentialGeneration: 1,
      providerOpenTimes: [],
      droppedProviderAudio: 0,
      pendingAttempt: null,
      callLog: null,
    } as KitMachineState;
    const ws = { send() {}, close() {} } as unknown as WebSocket;
    const ticket = {
      ticket: 7,
      intentId: "intent_alarm_throw",
      socketEpoch: 1,
      serverEpoch: 1,
      credentialGeneration: 1,
      connectionId: "conn_alarm",
      ws,
    };
    const memory = emptyLinkMemory();
    memory.kitId = KIT;
    memory.call = { callId: call, kitId: KIT, startedAt: 1_000, direction: "out", kind: "ai", otherParty: "AI", ready: false };
    memory.alarmTicket = ticket;
    memory.pendingBind = ticket;
    memory.inbound = false;
    const host = {
      env,
      memory,
      gate: () => ({ ok: true as const, state }),
      write: () => undefined,
      sockets: () => [ws],
      acceptWebSocket: () => undefined,
      serialize: () => undefined,
      attachment: () => null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
      getAlarm: async () => null,
      waitUntil: (promise: Promise<unknown>) => {
        memory.logDone = memory.logDone.then(() => promise).then(() => undefined);
      },
    };
    await recoverFailedAlarm(host, KIT);
    await memory.logDone;
    const rows = await finished();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ call_id: call, kind: "ai", direction: "out", outcome: "failed", other_party: "AI" });
    expect(memory.call).toBeNull();
  });
});

function callId(n: number): string {
  return `call_${n.toString(16).padStart(32, "0")}`;
}

async function insertLog(row: {
  callId: string;
  kitId?: string;
  startedAt: number;
  endedAt: number | null;
  outcome: string | null;
  expiresAt: number;
}): Promise<void> {
  await env.CONFIG_DB.prepare(
    `INSERT INTO call_log (call_id, kit_id, started_at, ended_at, duration_ms, direction, kind, other_party, outcome, expires_at)
     VALUES (?, ?, ?, ?, ?, 'out', 'ai', 'AI', ?, ?)`,
  )
    .bind(row.callId, row.kitId ?? KIT, row.startedAt, row.endedAt, row.endedAt === null ? null : row.endedAt - row.startedAt, row.outcome, row.expiresAt)
    .run();
}

async function finished(): Promise<LogRow[]> {
  return (await env.CONFIG_DB.prepare("SELECT * FROM call_log WHERE ended_at IS NOT NULL ORDER BY started_at, call_id").all<LogRow>()).results;
}

async function flushLogs(kitId = KIT): Promise<void> {
  await runInDurableObject(env.KIT_PRESENCE.getByName(kitId), async (instance) => {
    const link = (instance as unknown as { link: { logDone?: Promise<void> } }).link;
    await link.logDone;
  });
}

async function restoreLogTable(): Promise<void> {
  const triggerAt = migration12.indexOf("CREATE TRIGGER");
  await applySql(triggerAt === -1 ? migration12 : migration12.slice(0, triggerAt));
}

async function optIn(): Promise<void> {
  expect((await post(`/v0/kits/${KIT}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
}

async function readyCall(intentId: string): Promise<{ socket: WebSocket; inbox: ReturnType<typeof collect> }> {
  await optIn();
  installFake("ready");
  const placed = await place(intentId);
  await readUntil(placed.inbox, (message) => message.includes('"agentReady":true'));
  await readUntil(placed.inbox, (message) => message.includes("audio_out"));
  return placed;
}

async function place(intentId: string): Promise<{ socket: WebSocket; inbox: ReturnType<typeof collect> }> {
  const socket = await openDevice(deviceToken);
  const inbox = collect(socket);
  admit(socket);
  socket.send(JSON.stringify({ v: 0, type: "ping", nonce: `n_${intentId}` }));
  await readUntil(inbox, (message) => message.includes('"idle"'));
  await offhookAndPump(socket, intentId);
  return { socket, inbox };
}

function installFake(mode: "ready" | "auth" | "silent") {
  const clients: { received: string[] }[] = [];
  const connect = (url: string) =>
    ws.link(url).addEventListener("connection", ({ client }) => {
      const received: string[] = [];
      clients.push({ received });
      client.addEventListener("message", (event) => {
        const text = String(event.data);
        received.push(text);
        let parsed: { setup?: unknown };
        try {
          parsed = JSON.parse(text) as { setup?: unknown };
        } catch {
          received.push("parse-failed");
          return;
        }
        if (!parsed.setup || mode === "silent") return;
        if (mode === "auth") {
          client.send(JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED", message: "nope" } }));
          return;
        }
        client.send(JSON.stringify({ setupComplete: {} }));
        const pcm = new Uint8Array([9, 8, 7, 6]);
        let binary = "";
        for (const byte of pcm) binary += String.fromCharCode(byte);
        client.send(
          JSON.stringify({
            serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } }] } },
          }),
        );
      });
      client.send("{\"ignored\":true}");
    });
  network.use(connect(GEMINI_WSS), connect(GEMINI_KEYED_WSS));
  return { clients };
}

async function openDevice(token: string): Promise<WebSocket> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}/v0/device/socket`, { headers: { upgrade: "websocket", authorization: `Bearer ${token}` } }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  if (!response.webSocket) throw new Error(`socket status ${response.status}`);
  response.webSocket.accept();
  return response.webSocket;
}

function admit(socket: WebSocket): void {
  socket.send(JSON.stringify({ v: 0, type: "hello", credentialGeneration: deviceGeneration, contractRevision: CONTRACT_REVISION }));
}

function collect(ws: WebSocket) {
  const queue: (string | ArrayBuffer)[] = [];
  const waiters: ((value: string | ArrayBuffer) => void)[] = [];
  ws.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer;
    if (typeof data === "string") checkServerMessage(data);
    const waiter = waiters.shift();
    if (waiter) waiter(data);
    else queue.push(data);
  });
  return {
    next: () => {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise<string | ArrayBuffer>((resolve) => waiters.push(resolve));
    },
  };
}

function checkServerMessage(data: string): void {
  const parsed = JSON.parse(data) as Record<string, unknown>;
  const type = String(parsed.type) as keyof typeof SERVER_MESSAGE_KEYS;
  const allowed = SERVER_MESSAGE_KEYS[type];
  if (!allowed) throw new Error(`unknown server message ${type}`);
  for (const key of Object.keys(parsed)) {
    if (!(allowed as readonly string[]).includes(key)) throw new Error(`unlisted key ${key}`);
  }
}

async function readUntil(inbox: ReturnType<typeof collect>, predicate: (message: string) => boolean): Promise<string[]> {
  const seen: string[] = [];
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const next = await Promise.race([
      inbox.next().then((value) => ({ ready: true as const, value })),
      delay(150).then(() => ({ ready: false as const })),
    ]);
    if (!next.ready) continue;
    if (typeof next.value !== "string") {
      seen.push("binary");
      if (predicate("binary")) return seen;
      continue;
    }
    seen.push(next.value);
    if (predicate(next.value)) return seen;
  }
  throw new Error(`timed out: ${seen.map((message) => message.slice(0, 180)).join(" || ")}`);
}

async function offhookAndPump(socket: WebSocket, intentId: string): Promise<void> {
  socket.send(JSON.stringify({ v: 0, type: "offhook", intentId }));
  const stub = env.KIT_PRESENCE.getByName(KIT);
  const started = Date.now();
  while (true) {
    const recorded = await runInDurableObject(stub, (instance, state) => {
      const link = (instance as unknown as { link: { pendingBind: { intentId: string } | null; boundIntentId: string | null } }).link;
      if (link.pendingBind?.intentId === intentId || link.boundIntentId === intentId) return true;
      const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
      const parsed = (rows[0] ? JSON.parse(String(rows[0].state_json)) : {}) as { closedIntentIds?: string[] };
      return (parsed.closedIntentIds ?? []).includes(intentId);
    });
    if (recorded) break;
    if (Date.now() - started > 8_000) throw new Error(`offhook ${intentId} was not recorded`);
    await delay(10);
  }
  await runDurableObjectAlarm(stub);
}

async function resetKit(kitId: string): Promise<void> {
  await runInDurableObject(env.KIT_PRESENCE.getByName(kitId), async (instance, state) => {
    const link = (instance as unknown as { link?: { call?: unknown; inbound?: boolean } }).link;
    if (link) {
      link.call = null;
      link.inbound = false;
    }
    for (const socket of state.getWebSockets()) {
      try {
        socket.close(1000, "reset");
      } catch {
        // Already closed.
      }
    }
    const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
    if (!rows[0]) return;
    const parsed = JSON.parse(String(rows[0].state_json)) as { session?: unknown; ring?: unknown; callLog?: unknown; status?: string };
    parsed.session = null;
    parsed.ring = null;
    parsed.callLog = null;
    parsed.status = "unknown";
    state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
    await state.storage.deleteAlarm();
  }).catch(() => undefined);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx).then(async (response) => {
    await waitOnExecutionContext(ctx);
    return response;
  });
}

function authed(path: string): Promise<Response> {
  return workerFetch(path, { headers: { cookie } });
}

function post(path: string, body: unknown): Promise<Response> {
  return workerFetch(path, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      [CSRF_HEADER]: "1",
      "content-type": "application/json",
      cookie,
    },
    body: JSON.stringify(body),
  });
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

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  // A trigger's body has its own semicolon. Keep it together until END, as wrangler does.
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
  for (const statement of statements) {
    if (!statement.trim()) continue;
    await env.CONFIG_DB.prepare(statement).run();
  }
}
