import { DurableObject } from "cloudflare:workers";

interface CallRecord {
  sessionId: string | null;
  generation: number;
  closed: boolean;
  ignoredLateFrames: number;
  agentReady: false;
  answered: false;
}

export type CallRpc =
  | { ok: true; phase: "none" | "open" | "closed"; generation: number; agentReady: false; answered: false; ignored?: boolean }
  | { ok: false; error: "client_session_id_rejected" | "already_open" | "no_resurrection" | "stale_generation" | "provider_runtime_not_in_bootstrap"; agentReady: false; answered: false };

function phaseOf(record: CallRecord): "none" | "open" | "closed" {
  if (!record.sessionId) return "none";
  return record.closed ? "closed" : "open";
}

function emptyRecord(): CallRecord {
  return { sessionId: null, generation: 0, closed: false, ignoredLateFrames: 0, agentReady: false, answered: false };
}

export class CallSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS call_record (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          record_json TEXT NOT NULL
        )
      `);
      const existing = this.ctx.storage.sql.exec("SELECT id FROM call_record WHERE id = 1").toArray();
      if (existing.length === 0) {
        this.ctx.storage.sql.exec(
          "INSERT INTO call_record (id, record_json) VALUES (1, ?)",
          JSON.stringify(emptyRecord()),
        );
      }
    });
  }

  async open(input: { sessionId: string; generation: number; clientSuppliedSessionId?: string }): Promise<CallRpc> {
    if (input.clientSuppliedSessionId) {
      return { ok: false, error: "client_session_id_rejected", agentReady: false, answered: false };
    }
    const current = this.read();
    if (current.sessionId && !current.closed) {
      return { ok: false, error: "already_open", agentReady: false, answered: false };
    }
    if (current.closed && input.generation <= current.generation) {
      return { ok: false, error: "no_resurrection", agentReady: false, answered: false };
    }
    const next: CallRecord = {
      sessionId: input.sessionId,
      generation: input.generation,
      closed: false,
      ignoredLateFrames: current.ignoredLateFrames,
      agentReady: false,
      answered: false,
    };
    this.write(next);
    return { ok: true, phase: "open", generation: next.generation, agentReady: false, answered: false };
  }

  async hangup(generation: number): Promise<CallRpc> {
    const current = this.read();
    if (!current.sessionId || current.closed || current.generation !== generation) {
      return { ok: false, error: "stale_generation", agentReady: false, answered: false };
    }
    this.write({ ...current, closed: true, agentReady: false, answered: false });
    return { ok: true, phase: "closed", generation, agentReady: false, answered: false };
  }

  async providerFrame(generation: number): Promise<CallRpc> {
    const current = this.read();
    if (!current.sessionId || current.closed || current.generation !== generation) {
      this.write({ ...current, ignoredLateFrames: current.ignoredLateFrames + 1 });
      return {
        ok: true,
        phase: phaseOf(current),
        generation: current.generation,
        agentReady: false,
        answered: false,
        ignored: true,
      };
    }
    return { ok: false, error: "provider_runtime_not_in_bootstrap", agentReady: false, answered: false };
  }

  async reconnect(generation: number): Promise<CallRpc> {
    const current = this.read();
    return {
      ok: false,
      error: current.generation === generation || current.closed ? "no_resurrection" : "stale_generation",
      agentReady: false,
      answered: false,
    };
  }

  private read(): CallRecord {
    const rows = this.ctx.storage.sql.exec("SELECT record_json FROM call_record WHERE id = 1").toArray();
    const raw = rows[0]?.record_json;
    if (typeof raw !== "string") return emptyRecord();
    try {
      const parsed = JSON.parse(raw) as CallRecord;
      return { ...parsed, agentReady: false, answered: false };
    } catch {
      return emptyRecord();
    }
  }

  private write(record: CallRecord): void {
    this.ctx.storage.sql.exec("UPDATE call_record SET record_json = ? WHERE id = 1", JSON.stringify(record));
  }
}
