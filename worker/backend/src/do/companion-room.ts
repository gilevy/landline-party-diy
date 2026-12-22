import { signingKey } from "../integrations/key-store";
import { DurableObject } from "cloudflare:workers";
import { sha256Hex, timingSafeEqualString } from "../../../shared/contracts/auth";
import { randomHex } from "../http/passwords";

type Ticket = { name: string; hash: string; expires: number };
type Device = { name: string; hash: string };
type Inventory = { actions?: {id: string; label: string; requirePin?: boolean}[]; servers: number; failed: number; tools: number };

const ACTION_PIN = "action-pin:";
// Twelve actions can be offered at once. Leave room for PINs kept from actions that were edited or switched off.
const MAX_ACTION_PINS = 32;
const FAILURE_WINDOW_MS = 15 * 60_000;
type Attempts = { count: number; until: number; failures?: number[] };

// One room per Worker, like the operator dashboard. Only the Worker can call
// these RPCs. Tickets and permanent credentials have separate hash domains.
export class CompanionRoom extends DurableObject<Env> {
  private pending = new Map<string, { socket: WebSocket; finish: (output: string | null | false) => void }>();

  private disconnect(ws: WebSocket) {
    for (const job of this.pending.values()) if (job.socket === ws) job.finish(null);
  }

  async setPin(pin: string) {
    const key = await signingKey(this.env, "companion-pin");
    if (!key || !/^[0-9]{5}$/.test(pin)) return false;
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(pin));
    return this.ctx.storage.transactionSync(() => {
      const kv = this.ctx.storage.kv;
      for (const [, own] of kv.list<ArrayBuffer>({ prefix: ACTION_PIN })) {
        if (crypto.subtle.timingSafeEqual(signature, own)) return false;
      }
      kv.put("pin", signature);
      kv.delete("attempts");
      return true;
    });
  }

  pinConfigured() {
    return !!this.ctx.storage.kv.get("pin");
  }

  /**
   * An action's own PIN, stored like the household PIN (HMAC under the same Worker key, never the digits) under
   * "action-pin:<device>.<action>". The companion never sees it. Only a PIN-protected action that the paired computer
   * offers now can get one, and only once the household PIN is set, so every protected action keeps a PIN.
   * Setting or clearing it leaves the household PIN and the failed-check count alone. `null` clears it.
   */
  async setActionPin(ref: string, pin: string | null): Promise<"ok" | "invalid_pin" | "unavailable" | "no_household_pin" | "full"> {
    const kv = this.ctx.storage.kv;
    const [device, id] = ref.split(".");
    if (!device || !id || !kv.get("device:" + device)) return "unavailable";
    if (pin === null) { kv.delete(ACTION_PIN + ref); return "ok"; }
    const key = await signingKey(this.env, "companion-pin");
    if (!key || !/^[0-9]{5}$/.test(pin)) return "invalid_pin";
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(pin));
    return this.ctx.storage.transactionSync(() => {
      // Recheck after signing in case the computer was unpaired.
      if (!kv.get("device:" + device)) return "unavailable";
      const household = kv.get<ArrayBuffer>("pin");
      if (!household) return "no_household_pin";
      if (crypto.subtle.timingSafeEqual(signature, household)) return "invalid_pin";
      const offered = this.ctx.getWebSockets(device).some(ws => ws.readyState === WebSocket.OPEN &&
        (ws.deserializeAttachment() as Inventory | null)?.actions?.some(a => a.id === id && a.requirePin !== false));
      if (!offered) return "unavailable";
      if (!kv.get(ACTION_PIN + ref) && Array.from(kv.list({ prefix: ACTION_PIN + device + "." })).length >= MAX_ACTION_PINS) return "full";
      kv.put(ACTION_PIN + ref, signature);
      return "ok";
    });
  }

  private signature(ref: string) {
    const own = this.ctx.storage.kv.get<ArrayBuffer>(ACTION_PIN + ref);
    const household = this.ctx.storage.kv.get<ArrayBuffer>("pin");
    return own ?? household;
  }

  // PIN checks run one at a time, so overlapping requests cannot all read the same failed-check count before any of
  // them records a failure (each check awaits the signing key and the HMAC).
  private pinQueue: Promise<unknown> = Promise.resolve();

  private verifyPin(pin: string, ref: string): Promise<{ status: string; signature?: ArrayBuffer }> {
    const run = this.pinQueue.then(() => this.verifyPinNow(pin, ref));
    this.pinQueue = run.catch(() => undefined);
    return run;
  }

  // An action's own PIN replaces the household PIN for that action: the household PIN does not open it. Both paths
  // do the same single HMAC verification and share the household failed-check count and lockout.
  private async verifyPinNow(pin: string, ref: string): Promise<{ status: string; signature?: ArrayBuffer }> {
    const key = await signingKey(this.env, "companion-pin");
    const kv = this.ctx.storage.kv;
    const signature = this.signature(ref);
    if (!key || !signature || !/^[0-9]{5}$/.test(pin)) return { status: "denied" };
    const valid = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(pin));
    const attempts = kv.get<Attempts>("attempts");
    const now = Date.now();
    if (attempts && attempts.count >= 5 && attempts.until > now) return { status: "locked" };
    if (!valid) {
      // Old records only know the last failure time. Keep their remaining budget until expiry.
      const previous = attempts && attempts.until > now
        ? attempts.failures ?? Array<number>(attempts.count).fill(attempts.until - FAILURE_WINDOW_MS)
        : [];
      const failures = previous.filter(time => time > now - FAILURE_WINDOW_MS);
      failures.push(now);
      kv.put("attempts", { failures, count: failures.length, until: now + FAILURE_WINDOW_MS });
      return { status: failures.length >= 5 ? "locked" : "denied" };
    }
    // No success clears failures, even if it used the same credential.
    return { status: "verified", signature };
  }

  /** Checks the household PIN for something other than a computer action. Shares the failed-check count and lockout. */
  async checkPin(pin: string): Promise<string> {
    return (await this.verifyPin(pin, "")).status;
  }

  async invoke(ref: string, label: string, pin: string | null) {
    if (pin !== null) {
      const verification = await this.verifyPin(pin, ref);
      if (!verification.signature) return { status: verification.status };
      // No further await until socket.send. A setter can run during either await above.
      const current = this.signature(ref);
      if (!current || !crypto.subtle.timingSafeEqual(current, verification.signature)) return { status: "unavailable" };
    }
    // Resolve against the current socket after verification. Only an explicit
    // local opt-out permits a request with no PIN, including after reconnect.
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const [device, id] = ref.split(".");
    if (!device || !id || !kv.get("device:" + device)) return { status: "unavailable" };
    const socket = this.ctx.getWebSockets(device).find(ws => ws.readyState === WebSocket.OPEN);
    const inventory = socket?.deserializeAttachment() as Inventory | null;
    if (!socket || !inventory?.actions?.some(a => a.id === id && a.label === label && (pin !== null || a.requirePin === false)) ||
        Array.from(this.pending.values()).some(job => job.socket === socket)) return { status: "unavailable" };
    const request = randomHex(16);
    const output = await new Promise<string | null | false>(resolve => {
      const finish = (text: string | null | false) => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(text);
      };
      const timer = setTimeout(() => finish(null), 15000);
      this.pending.set(request, { socket, finish });
      try { socket.send(JSON.stringify({ type: "invoke", request, id, expires: now + 15000 })); }
      catch { finish(null); }
    });
    if (output === false) return { status: "not_started" };
    return output === null ? { status: "unknown" } : { status: "ok", output };
  }

  private devices() {
    return Array.from(this.ctx.storage.kv.list<Device>({ prefix: "device:" }));
  }

  listDevices() {
    return this.devices().map(([key, { name }]) => {
      const id = key.slice("device:".length);
      const socket = this.ctx.getWebSockets(id).find((ws) => ws.readyState === WebSocket.OPEN);
      const stored: Inventory | null = socket?.deserializeAttachment() ?? null;
      // Only whether an action has its own PIN, never the PIN or its hash.
      const inventory = stored?.actions ? {
        ...stored, actions: stored.actions.map(a => ({ ...a, hasOwnPin: !!this.ctx.storage.kv.get(ACTION_PIN + id + "." + a.id) })),
      } : stored;
      return { id, name, online: !!socket, inventory };
    });
  }

  async issue(name: string) {
    const code = randomHex(16);
    const hash = await sha256Hex("ticket:" + code);
    const devices = this.devices();
    if (devices.length >= 8 || devices.some(([, d]) => d.name.toLowerCase() === name.toLowerCase())) return null;
    const expires = Date.now() + 300_000;
    this.ctx.storage.kv.put<Ticket>("pending", { name, hash, expires });
    return { code, expires, ttlMs: 300_000 };
  }

  cancelPairing() {
    this.ctx.storage.kv.delete("pending");
  }

  async redeem(code: string) {
    const token = randomHex(32);
    const hash = await sha256Hex("device:" + token);
    const ticketHash = await sha256Hex("ticket:" + code);
    // Synchronous read/consume keeps simultaneous redemptions single-use.
    const kv = this.ctx.storage.kv;
    const ticket = kv.get<Ticket>("pending");
    if (!ticket || ticket.expires <= Date.now() || !(await timingSafeEqualString(ticket.hash, ticketHash))) return null;
    // The await above can let another redemption in first: read the ticket again before consuming it.
    if (kv.get<Ticket>("pending")?.hash !== ticket.hash) return null;
    const id = randomHex(16);
    this.ctx.storage.transactionSync(() => {
      kv.delete("pending");
      kv.put<Device>("device:" + id, { name: ticket.name, hash });
    });
    return { id, token };
  }

  revoke(id: string) {
    const kv = this.ctx.storage.kv;
    // Unpairing removes the computer's action PINs with it.
    this.ctx.storage.transactionSync(() => {
      kv.delete("device:" + id);
      for (const [key] of kv.list({ prefix: ACTION_PIN + id + "." })) kv.delete(key);
    });
    for (const ws of this.ctx.getWebSockets(id)) { this.disconnect(ws); ws.close(4001, "Unpaired"); }
  }

  async fetch(request: Request) {
    const hash = await sha256Hex("device:" + request.headers.get("authorization")?.slice(7));
    const match = this.devices().find(([, d]) => d.hash === hash);
    if (!match) return new Response(null, { status: 401 });
    const id = match[0].slice("device:".length);
    for (const old of this.ctx.getWebSockets(id)) { this.disconnect(old); old.close(4002, "Replaced"); }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [id]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    // No tool names, arguments, output, or credentials belong in presence.
    if (typeof data === "string" && data.length <= 16384) {
      try {
        const { type, servers, failed, tools, actions, request, output, clockSync, refused } = JSON.parse(data);
        if (type === "result") {
          const job = this.pending.get(request);
          if (job?.socket === socket) job.finish(refused === true ? false : typeof output === "string" && output.length <= 2048 ? output : null);
          return;
        }
        if (type === "inventory" && [servers, failed, tools].every(n => Number.isInteger(n) && n >= 0 && n <= 100000)) {
          if (actions !== undefined && (!Array.isArray(actions) || actions.length > 12 ||
              new Set(actions.map(a => a.id)).size !== actions.length ||
              !actions.every(a => a && (a.requirePin === undefined || typeof a.requirePin === "boolean") && typeof a.id === "string" && /^[a-f0-9]{32}$/.test(a.id) &&
                typeof a.label === "string" && /^[A-Za-z0-9][A-Za-z0-9 ,.'-]{2,95}$/.test(a.label)))) throw Error();
          if (clockSync === true) socket.send(JSON.stringify({type: "clock", now: Date.now()}));
          socket.serializeAttachment({ servers, failed, tools, ...(actions ? { actions: actions.map(({id,label,requirePin}: {id:string;label:string;requirePin?:boolean}) => ({id,label,requirePin:requirePin !== false})) } : {}) });
          return;
        }
      } catch { /* Refuse malformed messages without logging their contents. */ }
    }
    socket.close(1008, "Invalid inventory");
  }

  webSocketClose(socket: WebSocket) {
    this.disconnect(socket);
    socket.close(1000);
  }
}
