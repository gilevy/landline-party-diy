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
import { CSRF_HEADER, sha256Hex } from "../shared/contracts/auth";
import { initialKitState, type KitMachineState } from "../shared/contracts/presence";
import { CONTRACT_REVISION } from "../shared/contracts/version";
import {
  acceptDeviceSocket,
  deviceCloseEvent,
  emptyLinkMemory,
  onDeviceClose,
  SOCKET_REPLACED_CODE,
  type DeviceHost,
  type LinkMemory,
  type SocketAttachment,
} from "../backend/src/do/device-link";
import worker from "../backend/src/index";
import { kitLinkEvent } from "../backend/src/security/redact";
import { network } from "./network";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const KIT = "kit_desk_handset";
const OTHER = "kit_side_handset";
const GEMINI_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const GEMINI_KEYED_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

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
  await env.CONFIG_DB.prepare("UPDATE kit_credential SET revoked_at = NULL WHERE kit_id = ?").bind(KIT).run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM kit_credential WHERE kit_id != ?").bind(KIT).run().catch(() => undefined);
  await env.CONFIG_DB.prepare("DELETE FROM kit WHERE kit_id != ?").bind(KIT).run().catch(() => undefined);
  await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = 0 WHERE kit_id = ?").bind(KIT).run().catch(() => undefined);
  await resetKit(KIT);
  await resetKit(OTHER);
});

describe("device socket replace", () => {
  it("gives the same kit 101 and closes the old socket with 4001", async () => {
    const first = await openDevice(deviceToken);
    const closed = closeOf(first);
    const second = await openDevice(deviceToken);
    const event = await closed;
    expect(event.code).toBe(SOCKET_REPLACED_CODE);
    expect(event.reason).toBe("replaced");
    expect(second.readyState).toBe(WebSocket.OPEN);
    const view = await presenceOf(KIT);
    expect(view.presence).toBe("fresh");
    expect(view.deadline).toBeGreaterThan(Date.now());
    expect(view.sockets).toBe(1);
    expect(view.connectionId).toBe(view.attachmentConnectionId);
    second.close(1000, "done");
  });

  it("returns 401 for a wrong or revoked credential and leaves the live socket up", async () => {
    const live = await openDevice(deviceToken);
    const wrong = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${"b".repeat(40)}` },
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: "unauthorized" });
    expect(live.readyState).toBe(WebSocket.OPEN);
    await ping(live);

    await env.CONFIG_DB.prepare("UPDATE kit_credential SET revoked_at = ? WHERE kit_id = ?")
      .bind(new Date().toISOString(), KIT)
      .run();
    const revoked = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toMatchObject({ error: "unauthorized" });
    expect(live.readyState).toBe(WebSocket.OPEN);
    expect((await presenceOf(KIT)).sockets).toBe(1);
    live.close(1000, "done");
  });

  it("returns 401 for a stale generation and leaves the live socket up", async () => {
    const live = await openDevice(deviceToken);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (_instance, state) => {
      const parsed = readMachine(state);
      parsed.minCredentialGeneration = deviceGeneration + 1;
      writeMachine(state, parsed);
    });
    const stale = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: "unauthorized" });
    expect(JSON.stringify(await presenceOf(KIT))).not.toContain("busy");
    expect(live.readyState).toBe(WebSocket.OPEN);
    expect((await presenceOf(KIT)).sockets).toBe(1);
    live.close(1000, "done");
  });

  it("returns 401, never 409, for an unauthenticated client", async () => {
    const live = await openDevice(deviceToken);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => {
      const link = (instance as unknown as { link: LinkMemory }).link;
      link.replaceMarks = Array.from({ length: 10 }, () => Date.now());
    });
    const missing = await workerFetch("/v0/device/socket", { headers: { Upgrade: "websocket" } });
    expect(missing.status).toBe(401);
    const missingBody = await missing.json();
    expect(missingBody).toMatchObject({ error: "unauthorized" });
    expect(JSON.stringify(missingBody)).not.toContain("busy");
    const direct = await env.KIT_PRESENCE.getByName(KIT).fetch(
      new Request(`${ORIGIN}/socket`, {
        headers: {
          Upgrade: "websocket",
          "x-yy-verified-kit": KIT,
          "x-yy-credential-generation": String(deviceGeneration),
        },
      }),
    );
    expect(direct.status).toBe(401);
    expect(await direct.json()).toMatchObject({ error: "unauthorized" });
    expect(live.readyState).toBe(WebSocket.OPEN);
    await ping(live);
    live.close(1000, "done");
  });

  it("ends an active call once when the kit reconnects", async () => {
    expect((await post(`/v0/kits/${KIT}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const socket = await openDevice(deviceToken);
    const inbox = collect(socket);
    admit(socket);
    await offhookAndPump(socket, "intent_replace_call");
    await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_replace_call"));
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (_instance, state) => {
      await state.storage.deleteAlarm();
    });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const closed = closeOf(socket);
    const next = await openDevice(deviceToken);
    expect((await closed).code).toBe(4001);
    await flushLogs();
    const rows = (
      await env.CONFIG_DB.prepare("SELECT call_id, outcome, ended_at FROM call_log").all<{
        call_id: string;
        outcome: string | null;
        ended_at: number | null;
      }>()
    ).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ended_at).not.toBeNull();
    const closedLines = lines
      .map((line) => {
        try {
          return JSON.parse(line) as { event?: string; reason?: string };
        } catch {
          return null;
        }
      })
      .filter((line) => line?.event === "provider_session_closed");
    expect(closedLines).toEqual([{ event: "provider_session_closed", reason: "device_reconnected" }]);
    expect(lines.join("\n")).not.toContain(deviceToken);
    const view = await env.KIT_PRESENCE.getByName(KIT).getPublicState(KIT);
    expect(view.ok && view.state.session).toBeNull();
    expect(view.ok && view.state.presence).toBe("fresh");
    next.close(1000, "done");
  });

  it("keeps one consistent connection when two reconnects race", async () => {
    const first = await openDevice(deviceToken);
    const closed = closeOf(first);
    const [left, right] = await Promise.all([upgrade(deviceToken), upgrade(deviceToken)]);
    const statuses = [left.status, right.status].sort();
    expect(statuses.every((status) => status === 101 || status === 429)).toBe(true);
    expect(statuses).toContain(101);
    expect(statuses).not.toContain(409);
    for (const response of [left, right]) {
      if (response.webSocket) response.webSocket.accept();
    }
    await closed;
    const view = await presenceOf(KIT);
    expect(view.sockets).toBe(1);
    expect(view.presence).toBe("fresh");
    expect(view.deadline).toBeGreaterThan(Date.now());
    expect(view.connectionId).toBe(view.attachmentConnectionId);
    expect(view.connectionId.length).toBeGreaterThan(0);
    const late = await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (instance) => {
      const link = (instance as unknown as { link: LinkMemory }).link;
      const before = link.connectionId;
      await instance.webSocketClose(
        {
          deserializeAttachment: () => ({
            kitId: KIT,
            credentialGeneration: deviceGeneration,
            connectionId: "replaced_connection",
            socketEpoch: 1,
            admitted: true,
          }),
        } as unknown as WebSocket,
        1000,
        "",
        true,
      );
      return { before, after: link.connectionId };
    });
    const afterLate = await presenceOf(KIT);
    expect(afterLate.presence).toBe("fresh");
    expect(afterLate.sockets).toBe(1);
    expect(afterLate.connectionId).toBe(view.connectionId);
    expect(late.before).toBe(view.connectionId);
    expect(late.after).toBe(view.connectionId);
  });

  it("leaves another kit's socket up when this kit replaces its own", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES (?, ?, ?, 0)")
      .bind(OTHER, "Side Handset", "group_front_room")
      .run();
    const minted = await post(`/v0/kits/${OTHER}/device-credential`, {});
    expect(minted.status).toBe(201);
    const otherToken = ((await minted.json()) as { token: string }).token;
    const desk = await openDevice(deviceToken);
    const other = await openDevice(otherToken);
    const replaced = closeOf(desk);
    const next = await openDevice(deviceToken);
    expect((await replaced).code).toBe(4001);
    expect(other.readyState).toBe(WebSocket.OPEN);
    await ping(other);
    expect((await presenceOf(OTHER)).sockets).toBe(1);
    expect((await presenceOf(KIT)).sockets).toBe(1);
    next.close(1000, "done");
    other.close(1000, "done");
  });

  it("warns when one kit's sockets keep replacing each other, and then stays quiet", async () => {
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      try {
        const parsed = JSON.parse(String(line)) as Record<string, unknown>;
        if (parsed.event === "duplicate_credential") warnings.push(parsed);
      } catch {
        // Not this warning.
      }
    });
    let current = await openDevice(deviceToken);
    for (let index = 0; index < 2; index += 1) current = await openDevice(deviceToken);
    expect(warnings).toEqual([]);
    current = await openDevice(deviceToken);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ event: "duplicate_credential", level: "warn", kitId: KIT, replaces: 3, windowMs: 60_000 });
    expect(JSON.stringify(warnings)).not.toContain(deviceToken);
    current = await openDevice(deviceToken);
    expect(warnings).toHaveLength(1);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance, state) => {
      (instance as unknown as { link: LinkMemory }).link.duplicateWarnedAt = 0;
      const parsed = readMachine(state);
      parsed.duplicateWarnedAt = 0;
      writeMachine(state, parsed);
    });
    current = await openDevice(deviceToken);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toMatchObject({ kitId: KIT, replaces: 5 });
    expect(warnings[1]?.lingering).toEqual(expect.any(Number));
    expect(Object.keys(warnings[1] ?? {}).sort()).toEqual(["event", "kitId", "level", "lingering", "replaces", "windowMs"]);
    current.close(1000, "done");
  });

  it("returns 429, not 409, once replaces pass the window limit and keeps the current socket", async () => {
    const live = await openDevice(deviceToken);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance, state) => {
      const marks = Array.from({ length: 10 }, () => Date.now());
      (instance as unknown as { link: LinkMemory }).link.replaceMarks = marks;
      const parsed = readMachine(state);
      parsed.replaceMarks = marks;
      writeMachine(state, parsed);
    });
    const limited = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    expect(live.readyState).toBe(WebSocket.OPEN);
    expect((await presenceOf(KIT)).sockets).toBe(1);
    live.close(1000, "done");
  });

  it("ends the call when the live socket closes while the replaced socket is still CLOSING", async () => {
    expect((await post(`/v0/kits/${KIT}/ai-opt-in`, { optedIn: true, providerTermsConfirmed: true })).status).toBe(200);
    installFake("ready");
    const lingering = await upgrade(deviceToken);
    expect(lingering.webSocket).toBeDefined();
    const live = await openDevice(deviceToken);
    const census = await socketCensus(KIT);
    expect(census.sockets.some((socket) => socket.replaced && socket.readyState === WebSocket.CLOSING)).toBe(true);
    const inbox = collect(live);
    admit(live);
    await offhookAndPump(live, "intent_lingering_close");
    await readUntil(inbox, (message) => message.includes("hello_ok") && message.includes("intent_lingering_close"));
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (_instance, state) => {
      await state.storage.deleteAlarm();
    });
    live.close(1000, "done");
    let after = await socketCensus(KIT);
    const started = Date.now();
    while (after.presence !== "stale" && Date.now() - started < 2_000) {
      await delay(20);
      after = await socketCensus(KIT);
    }
    await flushLogs();
    after = await socketCensus(KIT);
    expect(after.session).toBe(false);
    expect(after.provider).toBe(false);
    expect(after.presence).toBe("stale");
    const rows = (
      await env.CONFIG_DB.prepare("SELECT outcome, ended_at FROM call_log").all<{ outcome: string | null; ended_at: number | null }>()
    ).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ended_at).not.toBeNull();
    expect(rows[0]?.outcome).not.toBeNull();
  });

  it("drops a frame on the replaced socket instead of pointing memory at the old connection", async () => {
    const lingering = await upgrade(deviceToken);
    expect(lingering.webSocket).toBeDefined();
    const live = await openDevice(deviceToken);
    const before = await socketCensus(KIT);
    const afterFrame = await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (instance, state) => {
      const stale = state.getWebSockets().find((socket) => {
        const attached = socket.deserializeAttachment() as { replaced?: boolean } | null;
        return attached?.replaced === true;
      });
      if (!stale) return "missing";
      await instance.webSocketMessage(stale, JSON.stringify({ v: 0, type: "ping", nonce: "from_old" }));
      const link = (instance as unknown as { link: LinkMemory }).link;
      return link.connectionId ?? "";
    });
    expect(afterFrame).toBe(before.memoryConnectionId);
    expect(afterFrame).not.toBe("");
    live.close(1000, "done");
    const started = Date.now();
    let presence = (await socketCensus(KIT)).presence;
    while (presence !== "stale" && Date.now() - started < 2_000) {
      await delay(20);
      presence = (await socketCensus(KIT)).presence;
    }
    expect(presence).toBe("stale");
  });

  it("ends an outstanding ring on replace, and the new socket can be offered another", async () => {
    const first = await openDevice(deviceToken);
    const firstInbox = collect(first);
    admit(first);
    await readUntil(firstInbox, (message) => message.includes("socket_ready"));
    const offered = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_before_replace", Date.now() + 30_000);
    expect(offered.ok).toBe(true);
    await readUntil(firstInbox, (message) => message.includes("ring_before_replace"));
    const next = await openDevice(deviceToken);
    const nextInbox = collect(next);
    admit(next);
    await readUntil(nextInbox, (message) => message.includes("socket_ready"));
    const view = await env.KIT_PRESENCE.getByName(KIT).getPublicState(KIT);
    expect(view.ok && view.state.ring).toBe("none");
    const again = await env.KIT_PRESENCE.getByName(KIT).operatorOfferRing(KIT, "ring_after_replace", Date.now() + 30_000);
    expect(again.ok).toBe(true);
    await readUntil(nextInbox, (message) => message.includes("ring_after_replace"));
    next.close(1000, "done");
  });

  it("ignores the replaced socket's close after memory is wiped, then the new close marks the kit offline", async () => {
    const lingering = await upgrade(deviceToken);
    expect(lingering.webSocket).toBeDefined();
    const live = await openDevice(deviceToken);
    const before = await socketCensus(KIT);
    expect(before.sockets.some((socket) => socket.replaced)).toBe(true);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance) => {
      const link = (instance as unknown as { link: Record<string, unknown> }).link;
      const turn = link.turn;
      const captureDone = link.captureDone;
      Object.assign(link, emptyLinkMemory(), { turn, captureDone, kitId: KIT });
    });
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (instance, state) => {
      const stale = state.getWebSockets().find((socket) => {
        const attached = socket.deserializeAttachment() as { replaced?: boolean } | null;
        return attached?.replaced === true;
      });
      if (!stale) throw new Error("replaced socket left the list");
      await instance.webSocketMessage(stale, JSON.stringify({ v: 0, type: "ping", nonce: "after_wipe" }));
      await instance.webSocketClose(stale, 1000, "", true);
    });
    const mid = await socketCensus(KIT);
    expect(mid.presence).toBe("fresh");
    expect(mid.stateConnectionId).toBe(before.stateConnectionId);
    expect(mid.memoryConnectionId).not.toBe(before.sockets.find((socket) => socket.replaced)?.connectionId);
    live.close(1000, "done");
    const startedClose = Date.now();
    let presence = (await socketCensus(KIT)).presence;
    while (presence !== "stale" && Date.now() - startedClose < 2_000) {
      await delay(20);
      presence = (await socketCensus(KIT)).presence;
    }
    expect(presence).toBe("stale");
  });

  it("allows the 10th live replace, refuses the 11th, and forgets the marks after 60 seconds", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let current = await openDevice(deviceToken);
    for (let index = 0; index < 10; index += 1) current = await openDevice(deviceToken);
    expect(current.readyState).toBe(WebSocket.OPEN);
    const limited = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    expect(current.readyState).toBe(WebSocket.OPEN);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance, state) => {
      const expired = Date.now() - 61_000;
      const link = (instance as unknown as { link: LinkMemory }).link;
      link.replaceMarks = Array.from({ length: 10 }, () => expired);
      const parsed = readMachine(state);
      parsed.replaceMarks = link.replaceMarks;
      writeMachine(state, parsed);
    });
    now += 61_000;
    const again = await openDevice(deviceToken);
    expect(again.readyState).toBe(WebSocket.OPEN);
    again.close(1000, "done");
  });

  it("returns 503 when the kit object cannot read the credential, and leaves the live socket up", async () => {
    const live = await openDevice(deviceToken);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, (instance) => {
      const raw = instance as unknown as { env: { CONFIG_DB: D1Database }; __restoreDirectory?: () => void };
      const original = raw.env.CONFIG_DB.prepare.bind(raw.env.CONFIG_DB);
      let reads = 0;
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, prop, receiver) {
            if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...(args as [string])));
            if (prop === "first") {
              return async () => {
                reads += 1;
                if (reads > 1) throw new Error("directory down");
                return target.first();
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      raw.env.CONFIG_DB.prepare = ((sql: string) => {
        const statement = original(sql);
        return sql.includes("secret_hash") ? wrap(statement) : statement;
      }) as D1Database["prepare"];
      raw.__restoreDirectory = () => {
        raw.env.CONFIG_DB.prepare = original;
      };
    });
    try {
      const failed = await workerFetch("/v0/device/socket", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
      });
      expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({ error: "directory_unavailable" });
      expect(live.readyState).toBe(WebSocket.OPEN);
      expect((await socketCensus(KIT)).sockets.filter((socket) => !socket.replaced)).toHaveLength(1);
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { __restoreDirectory?: () => void }).__restoreDirectory?.();
      });
    }
    live.close(1000, "done");
  });

  it("returns 401 for a generation below 1 without calling the kit object", async () => {
    const live = await openDevice(deviceToken);
    const real = env.KIT_PRESENCE;
    let reached = false;
    const holder = env as unknown as { KIT_PRESENCE: DurableObjectNamespace<import("../backend/src/index").KitPresence> };
    holder.KIT_PRESENCE = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "getByName") {
          return () => {
            reached = true;
            throw new Error("kit object reached");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await env.CONFIG_DB.prepare("UPDATE kit_credential SET generation = 0 WHERE kit_id = ?").bind(KIT).run();
    try {
      const stale = await workerFetch("/v0/device/socket", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
      });
      expect(stale.status).toBe(401);
      expect(await stale.json()).toMatchObject({ error: "unauthorized" });
      expect(reached).toBe(false);
      expect(live.readyState).toBe(WebSocket.OPEN);
    } finally {
      holder.KIT_PRESENCE = real;
      await env.CONFIG_DB.prepare("UPDATE kit_credential SET generation = ? WHERE kit_id = ?").bind(deviceGeneration, KIT).run();
    }
    live.close(1000, "done");
  });

  it("does not attach a socket when a revoke raises the floor during the credential read", async () => {
    const lingering = await upgrade(deviceToken);
    expect(lingering.webSocket).toBeDefined();
    const before = await socketCensus(KIT);
    const mine = before.sockets.filter((socket) => !socket.replaced).map((socket) => socket.connectionId);
    expect(mine.length).toBeGreaterThan(0);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, (instance) => {
      const raw = instance as unknown as {
        env: { CONFIG_DB: D1Database };
        endLiveAccess: (kitId: string, generation: number) => Promise<unknown>;
        __restoreDirectory?: () => void;
      };
      const original = raw.env.CONFIG_DB.prepare.bind(raw.env.CONFIG_DB);
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, prop, receiver) {
            if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...(args as [string])));
            if (prop === "first") {
              return async () => {
                await raw.endLiveAccess(KIT, deviceGeneration + 1);
                return target.first();
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      raw.env.CONFIG_DB.prepare = ((sql: string) => {
        const statement = original(sql);
        return sql.includes("secret_hash") ? wrap(statement) : statement;
      }) as D1Database["prepare"];
      raw.__restoreDirectory = () => {
        raw.env.CONFIG_DB.prepare = original;
      };
    });
    try {
      const raced = await workerFetch("/v0/device/socket", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
      });
      expect(raced.status).toBe(401);
      expect(await raced.json()).toMatchObject({ error: "unauthorized" });
      const census = await socketCensus(KIT);
      for (const id of mine) {
        expect(census.sockets.find((socket) => socket.connectionId === id)?.replaced).toBe(false);
      }
      expect(census.sockets.filter((socket) => socket.readyState === WebSocket.OPEN && !socket.replaced)).toHaveLength(0);
    } finally {
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { __restoreDirectory?: () => void }).__restoreDirectory?.();
      });
    }
  });

  it("refuses a reconnect from flap marks stored on the row after memory is wiped", async () => {
    const live = await openDevice(deviceToken);
    await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), (instance, state) => {
      const marks = Array.from({ length: 10 }, () => Date.now());
      const parsed = readMachine(state);
      parsed.replaceMarks = marks;
      writeMachine(state, parsed);
      const link = (instance as unknown as { link: LinkMemory }).link;
      link.replaceMarks = [];
      link.duplicateWarnedAt = 0;
    });
    const limited = await workerFetch("/v0/device/socket", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${deviceToken}` },
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "rate_limited" });
    expect(live.readyState).toBe(WebSocket.OPEN);
    live.close(1000, "done");
  });

  it("stops an in-flight offhook after a replace so the new socket still gets socket_ready", async () => {
    const oldSocket = await openDevice(deviceToken);
    const oldInbox = collect(oldSocket);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, (instance) => {
      const raw = instance as unknown as {
        env: { CONFIG_DB: D1Database };
        __restoreDirectory?: () => void;
        __releaseRead?: () => void;
        __readHeld?: boolean;
      };
      let releaseRead: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      raw.__releaseRead = releaseRead;
      let reads = 0;
      const original = raw.env.CONFIG_DB.prepare.bind(raw.env.CONFIG_DB);
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, prop, receiver) {
            if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...(args as [string])));
            if (prop === "first") {
              return async () => {
                reads += 1;
                if (reads === 2) {
                  raw.__readHeld = true;
                  await released;
                }
                return target.first();
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      raw.env.CONFIG_DB.prepare = ((sql: string) => {
        const statement = original(sql);
        const credentialByKit = sql.includes("FROM kit_credential") && sql.includes("WHERE kit_id = ?");
        return credentialByKit ? wrap(statement) : statement;
      }) as D1Database["prepare"];
      raw.__restoreDirectory = () => {
        raw.env.CONFIG_DB.prepare = original;
      };
    });
    try {
      admit(oldSocket);
      await readUntil(oldInbox, (message) => message.includes("socket_ready"));
      oldSocket.send(JSON.stringify({ v: 0, type: "offhook", intentId: "intent_inflight_replace" }));
      const started = Date.now();
      let held = false;
      while (!held && Date.now() - started < 2_000) {
        held = await runInDurableObject(stub, (instance) => (instance as unknown as { __readHeld?: boolean }).__readHeld === true);
        if (!held) await delay(10);
      }
      expect(held).toBe(true);
      const next = await openDevice(deviceToken);
      const nextInbox = collect(next);
      await runInDurableObject(stub, (instance) => {
        (instance as unknown as { __releaseRead?: () => void }).__releaseRead?.();
      });
      admit(next);
      await readUntil(nextInbox, (message) => message.includes("socket_ready"));
      const census = await socketCensus(KIT);
      expect(census.memoryConnectionId).toBe(census.stateConnectionId);
      expect(census.memoryConnectionId).not.toBe("");
      expect(census.session).toBe(false);
      const pending = await runInDurableObject(stub, (instance) => (instance as unknown as { link: LinkMemory }).link.pendingBind);
      expect(pending).toBeNull();
      next.close(1000, "done");
    } finally {
      await runInDurableObject(stub, (instance) => {
        const raw = instance as unknown as { __releaseRead?: () => void; __restoreDirectory?: () => void };
        raw.__releaseRead?.();
        raw.__restoreDirectory?.();
      });
    }
  });

  it("counts sockets that are still listed when a flap warning is logged", async () => {
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES (?, ?, ?, 0)")
      .bind("kit_flap_lingering", "Flap Lingering", "group_front_room")
      .run();
    const minted = await post("/v0/kits/kit_flap_lingering/device-credential", {});
    expect(minted.status).toBe(201);
    const token = ((await minted.json()) as { token: string }).token;
    const warnings: Record<string, unknown>[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      try {
        const parsed = JSON.parse(String(line)) as Record<string, unknown>;
        if (parsed.event === "duplicate_credential") warnings.push(parsed);
      } catch {
        // Not this warning.
      }
    });
    const held = [await upgrade(token)];
    expect(held[0]?.webSocket).toBeDefined();
    for (let index = 0; index < 3; index += 1) {
      const next = await upgrade(token);
      expect(next.webSocket).toBeDefined();
      held.push(next);
    }
    expect(warnings[0]).toMatchObject({ kitId: "kit_flap_lingering", lingering: 2 });
    expect(held).toHaveLength(4);
  });
});

describe("kit link logging", () => {
  async function linkEvents(): Promise<Record<string, number>> {
    const rows = (
      await env.CONFIG_DB.prepare(
        "SELECT event_name, COUNT(*) AS count FROM operational_record WHERE event_name LIKE 'kit_link_%' GROUP BY event_name",
      ).all<{ event_name: string; count: number }>()
    ).results;
    return Object.fromEntries(rows.map((row) => [row.event_name, row.count]));
  }

  async function waitForEvent(name: string): Promise<Record<string, number>> {
    const started = Date.now();
    let events = await linkEvents();
    while (!events[name] && Date.now() - started < 2_000) {
      await delay(20);
      events = await linkEvents();
    }
    return events;
  }

  async function waitForNoSockets(): Promise<void> {
    const started = Date.now();
    while ((await socketCensus(KIT)).sockets.length > 0 && Date.now() - started < 2_000) await delay(20);
  }

  it("names a clean close from the kit, and a replace", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    const first = await openDevice(deviceToken);
    const replaced = closeOf(first);
    const second = await openDevice(deviceToken);
    expect((await replaced).code).toBe(SOCKET_REPLACED_CODE);
    second.close(1000, "done");
    await waitForEvent("kit_link_replaced");
    const events = await waitForEvent("kit_link_closed");
    expect(events).toEqual({ kit_link_replaced: 1, kit_link_closed: 1 });
  });

  it("names a presence expiry once, not again when the kit answers the Worker's close", async () => {
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    const socket = await openDevice(deviceToken);
    const closed = closeOf(socket);
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, (_instance, state) => {
      const parsed = readMachine(state);
      parsed.presenceDeadline = Date.now() - 1;
      writeMachine(state, parsed);
    });
    await runDurableObjectAlarm(stub);
    await closed;
    await waitForNoSockets();
    await delay(50);
    expect(await linkEvents()).toEqual({ kit_link_expired: 1 });
  });

  it("names a reconnect after a drop the Worker never saw close", async () => {
    // A previous test may still have a closing WebSocket listed by the runtime.
    // Use a fresh object so we can actually arrange fresh presence with no sockets.
    const kit = "kit_reconnect_without_close";
    await env.CONFIG_DB.prepare("INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES (?, ?, ?, 0)")
      .bind(kit, "Reconnect", "group_front_room")
      .run();
    const minted = await post(`/v0/kits/${kit}/device-credential`, {});
    expect(minted.status).toBe(201);
    const token = ((await minted.json()) as { token: string }).token;
    const socket = await openDevice(token);
    socket.close(1000, "done");
    await waitForEvent("kit_link_closed");
    await expect.poll(async () => (await socketCensus(kit)).sockets.length).toBe(0);
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    // What a restarted object finds: presence still fresh from before, and no socket.
    await runInDurableObject(env.KIT_PRESENCE.getByName(kit), (_instance, state) => {
      const parsed = readMachine(state);
      parsed.presence = "fresh";
      writeMachine(state, parsed);
    });
    const again = await openDevice(token);
    expect(await waitForEvent("kit_link_unrecorded_drop")).toEqual({ kit_link_unrecorded_drop: 1 });
    again.close(1000, "done");
    expect(await waitForEvent("kit_link_closed")).toEqual({ kit_link_unrecorded_drop: 1, kit_link_closed: 1 });
  });

  it("names a drop the Worker never saw close when the window runs out with no socket", async () => {
    const socket = await openDevice(deviceToken);
    socket.close(1000, "done");
    await waitForEvent("kit_link_closed");
    await waitForNoSockets();
    await env.CONFIG_DB.prepare("DELETE FROM operational_record").run();
    const stub = env.KIT_PRESENCE.getByName(KIT);
    await runInDurableObject(stub, async (_instance, state) => {
      const parsed = readMachine(state);
      parsed.presence = "fresh";
      parsed.presenceDeadline = Date.now() - 1;
      writeMachine(state, parsed);
      // Far enough out that the runtime does not fire it on its own before the test runs it.
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await waitForEvent("kit_link_unrecorded_drop")).toEqual({ kit_link_unrecorded_drop: 1 });
  });

  it("writes a log line with only the kit id, the event and a close code", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    kitLinkEvent(KIT, "kit_link_lost", 1006);
    kitLinkEvent("Bearer secret-token", "kit_link_closed", 1000);
    kitLinkEvent(KIT, "kit_link_expired", 99999);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((line) => Object.keys(line).sort())).toEqual([
      ["at", "code", "event", "kitId"],
      ["at", "code", "event", "kitId"],
      ["at", "event", "kitId"],
    ]);
    expect(parsed[0]).toMatchObject({ event: "kit_link_lost", kitId: KIT, code: 1006 });
    expect(parsed[1]).toMatchObject({ kitId: "unknown" });
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("tells a clean close from a lost link", () => {
    expect(deviceCloseEvent({ code: 1000, wasClean: true })).toBe("kit_link_closed");
    expect(deviceCloseEvent({ code: 1001, wasClean: true })).toBe("kit_link_closed");
    expect(deviceCloseEvent({ code: 1006, wasClean: false })).toBe("kit_link_lost");
    expect(deviceCloseEvent({ code: 1000, wasClean: false })).toBe("kit_link_lost");
    expect(deviceCloseEvent({ code: 1011, wasClean: true })).toBe("kit_link_lost");
    expect(deviceCloseEvent({ error: true })).toBe("kit_link_lost");
    expect(deviceCloseEvent({ code: 1008, wasClean: true })).toBe("kit_link_refused");
    expect(deviceCloseEvent({ code: SOCKET_REPLACED_CODE, wasClean: true })).toBe("kit_link_refused");
  });
});

describe("acceptDeviceSocket lost race", () => {
  it("lets one of two overlapping upgrades attach, and ignores the old close", async () => {
    const token = "d".repeat(40);
    const hash = await sha256Hex(token);
    const box = { state: initialKitState() };
    box.state.presence = "fresh";
    box.state.minCredentialGeneration = 1;
    const sockets: WebSocket[] = [];
    const attachments = new WeakMap<WebSocket, SocketAttachment>();
    const closes: { code?: number; reason?: string }[] = [];
    const memory = emptyLinkMemory();
    memory.connectionId = "old_connection";
    memory.kitId = "kit_desk";
    const host = {
      env: {
        CONFIG_DB: {
          prepare: (sql: string) => ({
            bind: (...args: unknown[]) => ({
              first: async () => {
                if (!sql.includes("secret_hash") || args[0] !== hash) return null;
                return { kit_id: "kit_desk", revoked_at: null, generation: 1 };
              },
            }),
          }),
        },
      },
      memory,
      gate: (kitId: string) => (kitId === "kit_desk" ? { ok: true as const, state: box.state } : { ok: false as const }),
      write: (_kitId: string, next: KitMachineState) => {
        box.state = next;
      },
      sockets: () => sockets,
      acceptWebSocket: (ws: WebSocket) => {
        sockets.push(ws);
      },
      serialize: (ws: WebSocket, attachment: SocketAttachment) => {
        attachments.set(ws, attachment);
      },
      attachment: (ws: WebSocket) => attachments.get(ws) ?? null,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
      getAlarm: async () => null,
    } as unknown as DeviceHost;
    const oldPair = new WebSocketPair();
    const oldServer = oldPair[1];
    if (!oldServer) throw new Error("missing socket");
    attachments.set(oldServer, {
      kitId: "kit_desk",
      credentialGeneration: 1,
      connectionId: "old_connection",
      socketEpoch: 1,
      admitted: true,
    });
    let readyState = WebSocket.OPEN;
    Object.defineProperty(oldServer, "readyState", { configurable: true, get: () => readyState });
    oldServer.close = ((code?: number, reason?: string) => {
      closes.push({ code, reason });
      readyState = WebSocket.CLOSING;
    }) as WebSocket["close"];
    sockets.push(oldServer);

    const request = () =>
      acceptDeviceSocket(
        new Request("https://kit/socket", {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${token}`,
            "x-yy-verified-kit": "kit_desk",
            "x-yy-credential-generation": "1",
          },
        }),
        host,
      );
    const [left, right] = await Promise.all([request(), request()]);
    await memory.turn;
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual([101, 429]);
    const live = sockets.filter((socket) => attachments.get(socket)?.replaced !== true);
    expect(live).toHaveLength(1);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(oldServer.readyState).toBe(WebSocket.CLOSING);
    expect(closes[0]).toEqual({ code: 4001, reason: "replaced" });
    expect(box.state.presence).toBe("fresh");
    expect(box.state.status).not.toBe("offline");
    const winner = live[0];
    expect(winner).toBeDefined();
    expect(attachments.get(winner!)?.connectionId).toBe(memory.connectionId);
    expect(memory.connectionId).not.toBe("old_connection");
    await onDeviceClose(host, oldServer);
    expect(box.state.presence).toBe("fresh");
    expect(memory.connectionId).toBe(attachments.get(winner!)?.connectionId);
  });

  it("refuses a bad credential before it closes the socket that is already there", async () => {
    const { host, sockets, closes, request } = await fakeHost();
    const missing = await request(host, { bearer: "", generation: "" });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ error: "unauthorized" });
    const wrong = await request(host, { bearer: "e".repeat(40) });
    expect(wrong.status).toBe(401);
    const revoked = await request(host, { revoked: true });
    expect(revoked.status).toBe(401);
    const stale = await request(host, { generation: "1", floor: 2 });
    expect(stale.status).toBe(401);
    const other = await request(host, { kitId: "kit_other" });
    expect(other.status).toBe(401);
    expect(sockets).toHaveLength(1);
    expect(closes).toEqual([]);
    const ok = await request(host, {});
    expect(ok.status).toBe(101);
    expect(closes).toEqual([{ code: 4001, reason: "replaced" }]);
  });

  it("does not expire presence when the closed socket is not the current connection", async () => {
    const { host, state, old } = await fakeHost();
    host.memory.connectionId = "new_connection";
    state().presence = "fresh";
    state().status = "idle";
    await onDeviceClose(host, old);
    expect(state().presence).toBe("fresh");
    expect(state().status).not.toBe("offline");

    host.memory.connectionId = "old_connection";
    await onDeviceClose(host, old);
    expect(state().presence).toBe("stale");
    expect(state().status).toBe("offline");
  });
});

async function fakeHost(): Promise<{
  host: DeviceHost;
  sockets: WebSocket[];
  closes: { code?: number; reason?: string }[];
  old: WebSocket;
  state: () => KitMachineState;
  request: (
    host: DeviceHost,
    options: { bearer?: string; generation?: string; kitId?: string; revoked?: boolean; floor?: number },
  ) => Promise<Response>;
}> {
  const token = "f".repeat(40);
  const hash = await sha256Hex(token);
  const box = { state: initialKitState(), revoked: false };
  box.state.minCredentialGeneration = 1;
  const sockets: WebSocket[] = [];
  const attachments = new WeakMap<WebSocket, SocketAttachment>();
  const closes: { code?: number; reason?: string }[] = [];
  const memory = emptyLinkMemory();
  memory.kitId = "kit_desk";
  memory.connectionId = "old_connection";
  const host = {
    env: {
      CONFIG_DB: {
        prepare: (sql: string) => ({
          bind: (...args: unknown[]) => ({
            first: async () => {
              if (!sql.includes("secret_hash") || args[0] !== hash) return null;
              if (box.revoked) return { kit_id: "kit_desk", revoked_at: "now", generation: 1 };
              return { kit_id: "kit_desk", revoked_at: null, generation: 1 };
            },
          }),
        }),
      },
    },
    memory,
    gate: (kitId: string) => (kitId === "kit_desk" ? { ok: true as const, state: box.state } : { ok: false as const }),
    write: (_kitId: string, next: KitMachineState) => {
      box.state = next;
    },
    sockets: () => sockets,
    acceptWebSocket: (ws: WebSocket) => {
      sockets.push(ws);
    },
    serialize: (ws: WebSocket, attachment: SocketAttachment) => {
      attachments.set(ws, attachment);
    },
    attachment: (ws: WebSocket) => attachments.get(ws) ?? null,
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
    getAlarm: async () => null,
  } as unknown as DeviceHost;
  const old = new WebSocketPair()[1];
  if (!old) throw new Error("missing socket");
  attachments.set(old, {
    kitId: "kit_desk",
    credentialGeneration: 1,
    connectionId: "old_connection",
    socketEpoch: 1,
    admitted: true,
  });
  let readyState = WebSocket.OPEN;
  Object.defineProperty(old, "readyState", { configurable: true, get: () => readyState });
  old.close = ((code?: number, reason?: string) => {
    closes.push({ code, reason });
    readyState = WebSocket.CLOSING;
  }) as WebSocket["close"];
  sockets.push(old);
  return {
    host,
    sockets,
    closes,
    old,
    state: () => box.state,
    request: (current, options) => {
      box.state.minCredentialGeneration = options.floor ?? 1;
      box.revoked = options.revoked === true;
      const headers = new Headers({ Upgrade: "websocket" });
      const bearer = options.bearer === undefined ? token : options.bearer;
      if (bearer) headers.set("Authorization", `Bearer ${bearer}`);
      headers.set("x-yy-verified-kit", options.kitId ?? "kit_desk");
      headers.set("x-yy-credential-generation", options.generation === undefined ? "1" : options.generation);
      return acceptDeviceSocket(new Request("https://kit/socket", { headers }), current);
    },
  };
}

function installFake(mode: "ready"): void {
  const connect = (url: string) =>
    ws.link(url).addEventListener("connection", ({ client }) => {
      client.addEventListener("message", (event) => {
        let parsed: { setup?: unknown };
        try {
          parsed = JSON.parse(String(event.data)) as { setup?: unknown };
        } catch {
          return;
        }
        if (!parsed.setup || mode !== "ready") return;
        client.send(JSON.stringify({ setupComplete: {} }));
      });
    });
  network.use(connect(GEMINI_WSS), connect(GEMINI_KEYED_WSS));
}

async function socketCensus(kitId: string): Promise<{
  presence: string;
  stateConnectionId: string;
  memoryConnectionId: string;
  provider: boolean;
  session: boolean;
  sockets: { readyState: number; replaced: boolean; connectionId: string }[];
}> {
  return runInDurableObject(env.KIT_PRESENCE.getByName(kitId), (instance, state) => {
    const link = (instance as unknown as { link: LinkMemory }).link;
    const parsed = readMachine(state);
    return {
      presence: parsed.presence,
      stateConnectionId: parsed.connectionId ?? "",
      memoryConnectionId: link.connectionId ?? "",
      provider: link.provider !== null,
      session: Boolean(parsed.session),
      sockets: state.getWebSockets().map((socket) => {
        const attached = socket.deserializeAttachment() as { replaced?: boolean; connectionId?: string } | null;
        return {
          readyState: socket.readyState,
          replaced: attached?.replaced === true,
          connectionId: attached?.connectionId ?? "",
        };
      }),
    };
  });
}

async function presenceOf(kitId: string): Promise<{
  presence: string;
  deadline?: number;
  sockets: number;
  connectionId: string;
  attachmentConnectionId: string;
}> {
  return runInDurableObject(env.KIT_PRESENCE.getByName(kitId), (instance, state) => {
    const link = (instance as unknown as { link: LinkMemory }).link;
    const parsed = readMachine(state);
    const sockets = state.getWebSockets();
    const attachment = sockets[0] ? (sockets[0].deserializeAttachment() as { connectionId?: string } | null) : null;
    return {
      presence: parsed.presence,
      deadline: parsed.presenceDeadline,
      sockets: sockets.length,
      connectionId: link.connectionId ?? "",
      attachmentConnectionId: attachment?.connectionId ?? "",
    };
  });
}

function readMachine(state: { storage: { sql: { exec: (query: string) => { toArray: () => { state_json?: unknown }[] } } } }): KitMachineState & {
  presenceDeadline?: number;
} {
  const rows = state.storage.sql.exec("SELECT state_json FROM machine WHERE id = 1").toArray();
  return JSON.parse(String(rows[0]?.state_json)) as KitMachineState & { presenceDeadline?: number };
}

function writeMachine(
  state: { storage: { sql: { exec: (query: string, ...args: unknown[]) => unknown } } },
  parsed: KitMachineState,
): void {
  state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(parsed));
}

function closeOf(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve) => {
    socket.addEventListener("close", (event) => resolve(event));
  });
}

async function ping(socket: WebSocket): Promise<void> {
  const inbox = collect(socket);
  socket.send(JSON.stringify({ v: 0, type: "ping", nonce: "still_here" }));
  await readUntil(inbox, (message) => message.includes("still_here"));
}

async function openDevice(token: string): Promise<WebSocket> {
  const response = await upgrade(token);
  if (!response.webSocket) throw new Error(`socket status ${response.status} ${await response.clone().text()}`);
  response.webSocket.accept();
  return response.webSocket;
}

function upgrade(token: string): Promise<Response> {
  return workerFetch("/v0/device/socket", {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
  });
}

function admit(socket: WebSocket): void {
  socket.send(
    JSON.stringify({ v: 0, type: "hello", credentialGeneration: deviceGeneration, contractRevision: CONTRACT_REVISION }),
  );
}

function collect(socket: WebSocket): { next: () => Promise<string | ArrayBuffer> } {
  const queue: (string | ArrayBuffer)[] = [];
  const waiters: ((value: string | ArrayBuffer) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer;
    const waiter = waiters.shift();
    if (waiter) waiter(data);
    else queue.push(data);
  });
  return {
    next: () => {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

async function readUntil(
  inbox: { next: () => Promise<string | ArrayBuffer> },
  predicate: (message: string) => boolean,
): Promise<string[]> {
  const seen: string[] = [];
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const next = await Promise.race([
      inbox.next().then((value) => ({ ready: true as const, value })),
      delay(150).then(() => ({ ready: false as const })),
    ]);
    if (!next.ready) continue;
    if (typeof next.value !== "string") continue;
    seen.push(next.value);
    if (predicate(next.value)) return seen;
  }
  throw new Error(`timed out: ${seen.map((message) => message.slice(0, 160)).join(" || ")}`);
}

async function offhookAndPump(socket: WebSocket, intentId: string): Promise<void> {
  socket.send(JSON.stringify({ v: 0, type: "offhook", intentId }));
  const stub = env.KIT_PRESENCE.getByName(KIT);
  const started = Date.now();
  while (true) {
    const recorded = await runInDurableObject(stub, (instance, state) => {
      const link = (instance as unknown as { link: { pendingBind: { intentId: string } | null; boundIntentId: string | null } }).link;
      if (link.pendingBind?.intentId === intentId || link.boundIntentId === intentId) return true;
      const parsed = readMachine(state);
      return (parsed.closedIntentIds ?? []).includes(intentId);
    });
    if (recorded) break;
    if (Date.now() - started > 8_000) throw new Error(`offhook ${intentId} was not recorded`);
    await delay(10);
  }
  await runDurableObjectAlarm(stub);
}

async function flushLogs(): Promise<void> {
  await runInDurableObject(env.KIT_PRESENCE.getByName(KIT), async (instance) => {
    await (instance as unknown as { link: { logDone?: Promise<void> } }).link.logDone;
  });
}

async function resetKit(kitId: string): Promise<void> {
  await runInDurableObject(env.KIT_PRESENCE.getByName(kitId), async (instance, state) => {
    const link = (instance as unknown as { link?: Record<string, unknown> }).link;
    if (link) {
      const turn = link.turn;
      const captureDone = link.captureDone;
      Object.assign(link, emptyLinkMemory(), { turn, captureDone, kitId });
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
    const parsed = JSON.parse(String(rows[0].state_json)) as KitMachineState;
    const fresh = initialKitState();
    fresh.serverEpoch = parsed.serverEpoch;
    state.storage.sql.exec("UPDATE machine SET state_json = ? WHERE id = 1", JSON.stringify(fresh));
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
