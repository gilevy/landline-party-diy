import { readIntegrationFields } from "./key-store";

export const SIP_INTEGRATION_ID = "sip";

/** The WebSocket subprotocol a SIP gateway speaks with this Worker. See docs/sip-gateway-protocol.md. */
export const SIP_GATEWAY_PROTOCOL = "yada-sip-gateway.v0";
const CHECK_TIMEOUT_MS = 8_000;

export interface SipLine {
  gatewayUrl: string;
  gatewayToken: string;
  sipServer: string;
  sipPort: string;
  transport: string;
  sipUsername: string;
  sipPassword: string;
  callerId?: string;
}

export type SipCheck =
  | { ok: true }
  | { ok: false; problem: "token_refused" | "not_a_gateway" | "gateway_silent" | "not_registered" | "unreachable" };

/** The one message the gateway answers a check with. Anything else is treated as no answer. */
interface GatewayStatus {
  type: "status";
  registered: boolean;
}

/** The part of a client WebSocket a check uses, so tests can stand in for a gateway. */
export interface GatewaySocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

export type GatewayConnect = (url: string, token: string) => Promise<{ socket: GatewaySocket } | { status: number } | { failed: true }>;

/**
 * Opens a WebSocket to the gateway the Workers way: an https request with `Upgrade: websocket`. The token goes in the
 * Authorization header, only to the saved address, and redirects are not followed.
 */
const workerConnect: GatewayConnect = async (url, token) => {
  // In Workers, aborting the upgrade fetch also closes the socket it returned, so the timer bounds only the upgrade
  // and is cleared once it finishes; the reply timer in checkSipLine bounds the rest (as in device-link.ts).
  const opening = new AbortController();
  const openTimer = setTimeout(() => opening.abort(), CHECK_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url.replace(/^wss:/, "https:"), {
      headers: { upgrade: "websocket", authorization: `Bearer ${token}`, "sec-websocket-protocol": SIP_GATEWAY_PROTOCOL },
      redirect: "manual",
      signal: opening.signal,
    });
  } catch {
    return { failed: true };
  } finally {
    clearTimeout(openTimer);
  }
  const socket = response.webSocket;
  if (!socket) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status };
  }
  // Only a server that speaks this kit's protocol, and says so, is sent the SIP password.
  if (response.headers.get("sec-websocket-protocol") !== SIP_GATEWAY_PROTOCOL) {
    try {
      socket.accept();
      socket.close(1002, "protocol not agreed");
    } catch {
      // Already closed.
    }
    return { status: 400 };
  }
  socket.accept();
  return { socket: socket as unknown as GatewaySocket };
};

let connectForTests: GatewayConnect | null = null;

/** Tests only: answer the gateway connection with a fake. Pass null to go back to the network. */
export function setGatewayConnectForTests(connect: GatewayConnect | null): void {
  connectForTests = connect;
}

function statusOf(data: unknown): GatewayStatus | null {
  if (typeof data !== "string" || data.length > 4096) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as { type?: unknown; registered?: unknown };
    return record.type === "status" && typeof record.registered === "boolean" ? { type: "status", registered: record.registered } : null;
  } catch {
    return null;
  }
}

/**
 * Connects to the gateway, sends one `hello` carrying the SIP line's details (the password goes only here, over
 * wss), and waits for one `status` reply saying whether the gateway signed in to the SIP server. Then closes. No call is
 * placed. Working means the gateway answered, accepted the token, and says it is registered.
 */
export async function checkSipLine(line: SipLine, connect: GatewayConnect = connectForTests ?? workerConnect): Promise<SipCheck> {
  const opened = await connect(line.gatewayUrl, line.gatewayToken);
  if ("failed" in opened) return { ok: false, problem: "unreachable" };
  if ("status" in opened) {
    if (opened.status === 401 || opened.status === 403) return { ok: false, problem: "token_refused" };
    return { ok: false, problem: opened.status >= 500 || opened.status === 0 ? "unreachable" : "not_a_gateway" };
  }
  const { socket } = opened;
  let settle: (value: GatewayStatus | null) => void = () => undefined;
  const reply = new Promise<GatewayStatus | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), CHECK_TIMEOUT_MS);
    settle = (value: GatewayStatus | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    // Anything that is not a status (a greeting, a keepalive) is ignored; the check waits for the status itself.
    socket.addEventListener("message", (event) => {
      const status = statusOf(event.data);
      if (status) settle(status);
    });
    socket.addEventListener("close", () => settle(null));
    socket.addEventListener("error", () => settle(null));
  });
  try {
    socket.send(
      JSON.stringify({
        type: "hello",
        protocol: SIP_GATEWAY_PROTOCOL,
        purpose: "check",
        sip: {
          server: line.sipServer,
          port: Number(line.sipPort),
          transport: line.transport,
          username: line.sipUsername,
          password: line.sipPassword,
          callerId: line.callerId ?? null,
        },
      }),
    );
  } catch {
    settle(null);
    try {
      socket.close(1000, "check done");
    } catch {
      // Already closed.
    }
    return { ok: false, problem: "unreachable" };
  }
  const status = await reply;
  try {
    socket.close(1000, "check done");
  } catch {
    // Already closed.
  }
  if (!status) return { ok: false, problem: "gateway_silent" };
  return status.registered ? { ok: true } : { ok: false, problem: "not_registered" };
}

type SipEnv = { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string };

/** One saved SIP line: the first one set up (`sip`), or one added after it (`sip_<8 hex>`). */
export async function savedSipLine(env: SipEnv, lineId: string = SIP_INTEGRATION_ID): Promise<SipLine | null> {
  const saved = await readIntegrationFields(env, lineId);
  if (saved.kind !== "fields") return null;
  const { gatewayUrl, sipServer, sipPort, transport, sipUsername, callerId } = saved.settings;
  const { gatewayToken, sipPassword } = saved.secrets;
  if (!gatewayUrl || !sipServer || !sipPort || !transport || !sipUsername || !gatewayToken || !sipPassword) return null;
  return { gatewayUrl, gatewayToken, sipServer, sipPort, transport, sipUsername, sipPassword, ...(callerId ? { callerId } : {}) };
}
