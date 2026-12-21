import { DurableObject } from "cloudflare:workers";
import { snapshotFlow, type FlowSnapshot } from "../../../shared/contracts/flow";
import {
  acknowledgeRing,
  expirePresence,
  hangup,
  initialKitState,
  observePresence,
  offhook,
  offerRing,
  proposeSave,
  providerFrame,
  providerSetupObserved,
  reconnect,
  retryRingCandidate,
  type KitMachineState,
} from "../../../shared/contracts/presence";
import { PRODUCT_PROPOSALS } from "../../../shared/contracts/proposals";
import { validateFlow } from "../../../shared/schema/flow";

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
}

export type KitRpc =
  | { ok: true; state: PublicKitState; ignored?: boolean; proposal?: typeof PRODUCT_PROPOSALS.saveApply }
  | { ok: false; error: string; state: PublicKitState };

interface StoredRow {
  bound_kit_id: string | null;
  state_json: string;
}

export class KitPresence extends DurableObject<Env> {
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
    return this.transition(actingKitId, (state) => observePresence(state));
  }

  async expirePresence(actingKitId: string): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => expirePresence(state));
  }

  async offerRing(actingKitId: string, ringId: string): Promise<KitRpc> {
    if (!ID.test(ringId)) return this.invalid(actingKitId);
    return this.transition(actingKitId, (state) => offerRing(state, ringId));
  }

  async acknowledgeRing(actingKitId: string, ringId: string): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => acknowledgeRing(state, ringId));
  }

  async retryRing(actingKitId: string): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => retryRingCandidate(state));
  }

  async serverOffhook(
    actingKitId: string,
    input: { intentId: string; flow: unknown; optedIn: boolean },
  ): Promise<KitRpc> {
    const gate = this.gate(actingKitId);
    if (!gate.ok) return unauthorized();
    const validated = validateFlow(input.flow);
    if (!validated.ok) return { ok: false, error: "invalid_flow", state: publicView(gate.state) };
    const snapshot = snapshotFlow(validated.flow);
    if (!snapshot) return { ok: false, error: "invalid_flow", state: publicView(gate.state) };
    let sessionId = crypto.randomUUID();
    if (sessionId === input.intentId) sessionId = crypto.randomUUID();
    const generation = Math.max(gate.state.generation, gate.state.lastClosedGeneration) + 1;
    const result = offhook(gate.state, {
      sessionId,
      generation,
      flow: snapshot,
      optedIn: input.optedIn,
    });
    this.write(actingKitId, result.state);
    return toRpc(result);
  }

  async hangup(actingKitId: string, generation: number): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => hangup(state, generation));
  }

  async providerSetupObserved(actingKitId: string, generation: number): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => providerSetupObserved(state, generation));
  }

  async providerFrame(actingKitId: string, generation: number): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => providerFrame(state, generation));
  }

  async reconnect(actingKitId: string, generation: number): Promise<KitRpc> {
    return this.transition(actingKitId, (state) => reconnect(state, generation));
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
    return parsed;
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

function unauthorized(): KitRpc {
  return { ok: false, error: "unauthorized", state: publicView(initialKitState()) };
}
