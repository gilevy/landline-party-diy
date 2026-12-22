import { DurableObject } from "cloudflare:workers";
import { type FlowSnapshot } from "../../../shared/contracts/flow";
import {
  initialKitState,
  normalizeKitState,
  proposeSave,
  reconnect,
  type KitMachineState,
} from "../../../shared/contracts/presence";
import { GROUP_LIMITS } from "../../../shared/contracts/group";
import { FIRMWARE_LIMITS, isOrderableFirmwareVersion, isRoomFilter } from "../../../shared/contracts/firmware";
import type { LiveReply, LiveRequest } from "../agents/live";
import { PRODUCT_PROPOSALS } from "../../../shared/contracts/proposals";
import {
  acceptDeviceSocket,
  cancelAgentCall,
  cancelDeviceRing,
  emptyLinkMemory,
  endBoundSession,
  liveCallRequest,
  offerDeviceFirmware,
  sendDeviceRoomFilter,
  offerDeviceRing,
  onDeviceClose,
  onDeviceMessage,
  onSetupAlarm,
  withdrawConsent,
  type DeviceHost,
  type SocketAttachment,
} from "./device-link";

const ID = /^[a-z][a-z0-9_]{1,63}$/;

export interface PublicKitState {
  status: KitMachineState["status"];
  presence: KitMachineState["presence"];
  generation: number;
  session: null | {
    sessionId: string;
    generation: number;
    agentReady: boolean;
    providerReady: boolean;
    optedIn: boolean;
    pinnedFlow: FlowSnapshot;
    execution: "not_run" | "unsupported_step";
  };
  ring: "none" | "offered" | "acknowledged";
  ignoredLateProviderFrames: number;
  lastClosedGeneration: number;
  serverEpoch: number;
  autoRedial: false;
  idleMeansHandsetAvailable: false;
}

export type KitRpc =
  | { ok: true; state: PublicKitState; ignored?: boolean; proposal?: typeof PRODUCT_PROPOSALS.saveApply; withdrawn?: { ringId: string; peers: string[]; groupId?: string } }
  | { ok: false; error: string; state: PublicKitState };

interface StoredRow {
  bound_kit_id: string | null;
  state_json: string;
}

export class KitPresence extends DurableObject<Env> {
  private readonly link = emptyLinkMemory();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS machine (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          bound_kit_id TEXT,
          state_json TEXT NOT NULL
        )
      `);
      const existing = this.ctx.storage.sql.exec("SELECT id FROM machine WHERE id = 1").toArray();
      if (existing.length === 0) {
        this.ctx.storage.sql.exec(
          "INSERT INTO machine (id, bound_kit_id, state_json) VALUES (1, NULL, ?)",
          JSON.stringify(initialKitState()),
        );
      }
    });
  }

  async getPublicState(actingKitId: string): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    return { ok: true, state: publicView(gate.state) };
  }

  async observePresence(actingKitId: string): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    return this.devicePathOnly(actingKitId);
  }

  async expirePresence(actingKitId: string): Promise<KitRpc> {
    return this.refuseDevicePath(actingKitId);
  }

  async offerRing(actingKitId: string, ringId: string): Promise<KitRpc> {
    if (!ID.test(ringId)) return this.invalid(actingKitId);
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    return this.devicePathOnly(actingKitId);
  }

  async acknowledgeRing(actingKitId: string, _ringId: string): Promise<KitRpc> {
    return this.refuseDevicePath(actingKitId);
  }

  async retryRing(actingKitId: string): Promise<KitRpc> {
    return this.refuseDevicePath(actingKitId);
  }

  async serverOffhook(actingKitId: string, _input: { intentId: string; flow: unknown; optedIn?: boolean }): Promise<KitRpc> {
    return this.devicePathOnly(actingKitId);
  }

  private refuseDevicePath(actingKitId: string): KitRpc {
    if (!ID.test(actingKitId)) return unauthorized();
    const row = this.readRow();
    if (row.bound_kit_id && row.bound_kit_id !== actingKitId) return unauthorized();
    return { ok: false, error: "device_path_required", state: publicView(parseState(row.state_json)) };
  }

  private devicePathOnly(actingKitId: string): KitRpc {
    const gate = this.gate(actingKitId);
    const state = gate.ok ? publicView(gate.state) : publicView(initialKitState());
    return { ok: false, error: "device_path_required", state };
  }

  async endLiveAccess(actingKitId: string, minGeneration: number): Promise<KitRpc> {
    try {
      return await this.endLiveAccessBody(actingKitId, minGeneration);
    } catch {
      return { ok: false, error: "revocation_bookkeeping_failed", state: publicView(initialKitState()) };
    }
  }

  private async endLiveAccessBody(actingKitId: string, minGeneration: number): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const host = this.linkHost();
    const socket = firstLiveSocket(this.ctx.getWebSockets());
    if (socket) {
      host.memory.device = socket;
      const attached = host.attachment(socket);
      if (attached && typeof attached === "object") {
        const record = attached as { kitId?: string; connectionId?: string; socketEpoch?: number };
        if (typeof record.kitId === "string") host.memory.kitId = record.kitId;
        if (typeof record.connectionId === "string") host.memory.connectionId = record.connectionId;
        if (typeof record.socketEpoch === "number") host.memory.socketEpoch = Math.max(host.memory.socketEpoch, record.socketEpoch);
      }
    }
    this.link.notifyFailed = false;
    this.link.pendingBind = null;
    if (gate.state.session) {
      await endBoundSession(host, actingKitId, gate.state.session.generation, "policy", "unauthorized");
    }
    const fresh = this.gate(actingKitId);
    if (fresh.ok) {
      fresh.state.pendingAttempt = null;
      fresh.state.minCredentialGeneration = Math.max(fresh.state.minCredentialGeneration, minGeneration);
      fresh.state.serverEpoch += 1;
      this.link.minCredentialGeneration = fresh.state.minCredentialGeneration;
      this.write(actingKitId, fresh.state);
    }
    await this.ctx.storage.deleteAlarm();
    this.link.provider = null;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(1008, "revoked");
      } catch {
        this.link.notifyFailed = true;
      }
    }
    const published = await this.getPublicState(actingKitId);
    if (this.link.notifyFailed && published.ok) return { ok: false, error: "revocation_pending", state: published.state };
    return published;
  }

  async withdrawAiConsent(actingKitId: string): Promise<KitRpc> {
    try {
      return await this.withdrawAiConsentBody(actingKitId);
    } catch {
      return { ok: false, error: "revocation_bookkeeping_failed", state: publicView(initialKitState()) };
    }
  }

  private async withdrawAiConsentBody(actingKitId: string): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const host = this.linkHost();
    const socket = firstLiveSocket(this.ctx.getWebSockets());
    if (socket) {
      host.memory.device = socket;
      const attached = host.attachment(socket);
      if (attached && typeof attached === "object") {
        const record = attached as { kitId?: string; connectionId?: string; socketEpoch?: number };
        if (typeof record.kitId === "string") host.memory.kitId = record.kitId;
        if (typeof record.connectionId === "string") host.memory.connectionId = record.connectionId;
        if (typeof record.socketEpoch === "number") host.memory.socketEpoch = Math.max(host.memory.socketEpoch, record.socketEpoch);
      }
    }
    this.link.notifyFailed = false;
    await withdrawConsent(host, actingKitId);
    if (this.link.notifyFailed) {
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.close(1008, "revoked");
        } catch {
          // Already closed.
        }
      }
    }
    const published = await this.getPublicState(actingKitId);
    if (this.link.notifyFailed && published.ok) return { ok: false, error: "revocation_pending", state: published.state };
    return published;
  }

  async hangup(actingKitId: string, _generation: number): Promise<KitRpc> {
    return this.devicePathOnly(actingKitId);
  }

  async providerSetupObserved(actingKitId: string, _generation: number): Promise<KitRpc> {
    return this.devicePathOnly(actingKitId);
  }

  async providerFrame(actingKitId: string, _generation: number): Promise<KitRpc> {
    return this.devicePathOnly(actingKitId);
  }

  async reconnect(actingKitId: string, generation: number): Promise<KitRpc> {
    if (!ID.test(actingKitId)) return unauthorized();
    const row = this.readRow();
    if (row.bound_kit_id && row.bound_kit_id !== actingKitId) return unauthorized();
    if (!row.bound_kit_id) return toRpc(reconnect(parseState(row.state_json), generation));
    return this.transition(actingKitId, (state) => reconnect(state, generation));
  }

  async fetch(request: Request): Promise<Response> {
    return acceptDeviceSocket(request, this.linkHost());
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await onDeviceMessage(ws, message, this.linkHost());
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, wasClean: boolean): Promise<void> {
    await onDeviceClose(this.linkHost(), ws, { code, wasClean });
  }

  /** A transport error is a close for this kit: same teardown path, so a ring or session cannot be left behind. */
  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await onDeviceClose(this.linkHost(), ws, { error: true });
  }

  async alarm(): Promise<void> {
    const kitId = this.readRow().bound_kit_id ?? this.link.kitId;
    if (!kitId) return;
    this.link.kitId = kitId;
    await onSetupAlarm(this.linkHost(), kitId);
  }

  /** Operator Group Ring: stores the ring, sends `ring` on the kit socket, and arms the ring-timeout alarm. */
  async operatorOfferRing(
    actingKitId: string,
    ringId: string,
    deadline: number,
    peers?: string[],
    groupId?: string,
    alarm?: { alarmId: string; label: string },
    agentCallId?: string,
  ): Promise<KitRpc> {
    if (!ID.test(ringId) || !Number.isFinite(deadline)) return this.invalid(actingKitId);
    if (agentCallId !== undefined && (typeof agentCallId !== "string" || !/^acall_[0-9a-f]{32}$/.test(agentCallId))) return this.invalid(actingKitId);
    if (alarm !== undefined && (typeof alarm?.alarmId !== "string" || !/^alm_[0-9a-f]{12}$/.test(alarm.alarmId) || typeof alarm.label !== "string" || alarm.label.length > 160)) {
      return this.invalid(actingKitId);
    }
    if (groupId !== undefined && (typeof groupId !== "string" || !ID.test(groupId))) return this.invalid(actingKitId);
    if (peers !== undefined && (!Array.isArray(peers) || peers.length > GROUP_LIMITS.maxPhones || peers.some((peer) => typeof peer !== "string" || !ID.test(peer)))) {
      return this.invalid(actingKitId);
    }
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const offered = await offerDeviceRing(this.linkHost(), actingKitId, ringId, deadline, peers, groupId, alarm ? { alarmId: alarm.alarmId, label: alarm.label } : undefined, agentCallId);
    if (!offered.ok) return { ok: false, error: offered.error, state: publicView(offered.state ?? gate.state) };
    return { ok: true, state: publicView(offered.state) };
  }

  /** Ends one personal agent's call on this phone: its ring, a pick-up in progress, or the live call. Any other call stays. */
  async agentCancelCall(actingKitId: string, callId: string): Promise<{ ok: boolean }> {
    if (typeof callId !== "string" || !this.gate(actingKitId).ok) return { ok: false };
    await cancelAgentCall(this.linkHost(), actingKitId, callId);
    return { ok: true };
  }

  /** A personal agent on the live call it was started for: joins it, waits for the caller, or answers. */
  async liveCall(actingKitId: string, callId: string, request: LiveRequest): Promise<LiveReply> {
    if (!this.gate(actingKitId).ok) return { ok: false };
    return liveCallRequest(this.linkHost(), actingKitId, callId, request);
  }

  /**
   * Operator firmware update: sends `firmware_offer` for `version` to this kit's socket, if its firmware takes
   * updates. Nothing about presence or calls changes; the kit decides when to install.
   */
  async operatorOfferFirmware(
    actingKitId: string,
    version: string,
    sizeBytes: number,
    grant: { credentialGeneration: number; expiresAt: number },
  ): Promise<{ ok: true; reported: string } | { ok: false; error: "unauthorized" | "invalid_message" | "offline" | "not_reported" | "firmware_too_old"; reported?: string }> {
    if (
      !isOrderableFirmwareVersion(version) ||
      !Number.isInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > FIRMWARE_LIMITS.maxBytes ||
      !Number.isInteger(grant?.credentialGeneration) ||
      !Number.isFinite(grant?.expiresAt)
    ) {
      return { ok: false, error: "invalid_message" };
    }
    const gate = this.gate(actingKitId);
    if (!gate.ok) return { ok: false, error: "unauthorized" };
    return await offerDeviceFirmware(this.linkHost(), actingKitId, version, sizeBytes, grant);
  }

  /**
   * Operator change of the background noise filter strength (0 to 100), already saved to the kit row: sent to the
   * kit now if it is connected on firmware that takes it, and on its later connections.
   */
  async operatorSetRoomFilter(actingKitId: string, roomFilter: number): Promise<{ ok: true; delivered: boolean } | { ok: false; error: "unauthorized" | "invalid_message" }> {
    if (!isRoomFilter(roomFilter)) return { ok: false, error: "invalid_message" };
    const gate = this.gate(actingKitId);
    if (!gate.ok) return { ok: false, error: "unauthorized" };
    return await sendDeviceRoomFilter(this.linkHost(), actingKitId, roomFilter);
  }

  /**
   * Withdraws an outstanding ring (operator cancel, or another kit in the group answered first). With `ringId`,
   * only that ring is withdrawn: a kit that has since been offered a different ring keeps it.
   */
  async operatorCancelRing(actingKitId: string, reason: "answered_elsewhere" | "cancelled", ringId?: string): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const withdrawn = await cancelDeviceRing(this.linkHost(), actingKitId, reason, ringId);
    const after = this.gate(actingKitId);
    const state = publicView(after.ok ? after.state : gate.state);
    return withdrawn ? { ok: true, state, withdrawn } : { ok: false, error: "ring_not_offered", state };
  }

  async proposeSave(actingKitId: string): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const proposed = proposeSave(gate.state);
    return { ok: true, state: publicView(proposed.state), proposal: proposed.proposal };
  }

  private transition(
    actingKitId: string,
    apply: (state: KitMachineState) => { ok: boolean; error?: string; state: KitMachineState; ignored?: boolean },
  ): KitRpc {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const result = apply(gate.state);
    if (JSON.stringify(result.state) !== JSON.stringify(gate.state)) this.write(actingKitId, result.state);
    return toRpc(result);
  }

  private invalid(actingKitId: string): KitRpc {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    return { ok: false, error: "invalid_message", state: publicView(gate.state) };
  }

  private gate(actingKitId: string): { ok: true; state: KitMachineState } | { ok: false } {
    if (!ID.test(actingKitId)) return { ok: false };
    const row = this.readRow();
    if (row.bound_kit_id && row.bound_kit_id !== actingKitId) return { ok: false };
    if (!row.bound_kit_id) this.write(actingKitId, parseState(row.state_json));
    return { ok: true, state: parseState(this.readRow().state_json) };
  }

  private readRow(): StoredRow {
    const rows = this.ctx.storage.sql.exec("SELECT bound_kit_id, state_json FROM machine WHERE id = 1").toArray();
    const row = rows[0];
    if (!row) return { bound_kit_id: null, state_json: JSON.stringify(initialKitState()) };
    return {
      bound_kit_id: typeof row.bound_kit_id === "string" ? row.bound_kit_id : null,
      state_json: typeof row.state_json === "string" ? row.state_json : JSON.stringify(initialKitState()),
    };
  }

  private linkHost(): DeviceHost {
    return {
      env: this.env,
      memory: this.link,
      gate: (kitId) => this.gate(kitId),
      write: (kitId, state) => this.write(kitId, state),
      sockets: () => this.ctx.getWebSockets(),
      acceptWebSocket: (ws) => {
        this.ctx.acceptWebSocket(ws);
      },
      serialize: (ws, attachment: SocketAttachment) => {
        ws.serializeAttachment(attachment);
      },
      attachment: (ws) => ws.deserializeAttachment(),
      setAlarm: (when) => this.ctx.storage.setAlarm(when),
      deleteAlarm: () => this.ctx.storage.deleteAlarm(),
      getAlarm: () => this.ctx.storage.getAlarm(),
      waitUntil: (promise) => {
        this.ctx.waitUntil(promise);
      },
    };
  }

  private write(kitId: string, state: KitMachineState): void {
    this.ctx.storage.sql.exec(
      "UPDATE machine SET bound_kit_id = ?, state_json = ? WHERE id = 1",
      kitId,
      JSON.stringify(state),
    );
  }
}

function parseState(raw: string): KitMachineState {
  try {
    const parsed = JSON.parse(raw) as KitMachineState;
    if (!parsed || typeof parsed !== "object" || parsed.status === undefined) return initialKitState();
    return normalizeKitState(parsed);
  } catch {
    return initialKitState();
  }
}

function publicView(state: KitMachineState): PublicKitState {
  return {
    status: state.status,
    presence: state.presence,
    generation: state.generation,
    session: state.session
      ? {
          sessionId: state.session.sessionId,
          generation: state.session.generation,
          agentReady: state.session.agentReady,
          providerReady: state.session.providerReady,
          optedIn: state.session.optedIn,
          pinnedFlow: state.session.pinnedFlow,
          execution: state.session.execution,
        }
      : null,
    ring: !state.ring ? "none" : state.ring.acknowledged ? "acknowledged" : "offered",
    ignoredLateProviderFrames: state.ignoredLateProviderFrames,
    lastClosedGeneration: state.lastClosedGeneration,
    serverEpoch: state.serverEpoch,
    autoRedial: false,
    idleMeansHandsetAvailable: false,
  };
}

function toRpc(result: { ok: boolean; error?: string; state: KitMachineState; ignored?: boolean }): KitRpc {
  if (result.ok) {
    return result.ignored
      ? { ok: true, ignored: true, state: publicView(result.state) }
      : { ok: true, state: publicView(result.state) };
  }
  return { ok: false, error: result.error ?? "unsupported", state: publicView(result.state) };
}

/** A listed socket that has not been replaced. One that is still CLOSING after close(4001) is not this. */
function firstLiveSocket(sockets: WebSocket[]): WebSocket | undefined {
  return sockets.find((socket) => {
    let attached: unknown;
    try {
      attached = socket.deserializeAttachment();
    } catch {
      return false;
    }
    if (!attached || typeof attached !== "object") return false;
    return (attached as { replaced?: boolean }).replaced !== true;
  });
}

function unauthorized(): KitRpc {
  return { ok: false, error: "unauthorized", state: publicView(initialKitState()) };
}
