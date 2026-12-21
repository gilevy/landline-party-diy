import WebSocket from "ws";
import type { Inventory, InvocationResult } from "./discovery.ts";

export function workerOrigin(input: string) {
  const url = new URL(input);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw Error("Invalid origin");
  return url.origin;
}

export async function redeem(origin: string, code: string) {
  if (!/^[a-f0-9]{32}$/.test(code)) throw Error("Invalid pairing code");
  const response = await fetch(workerOrigin(origin) + "/v0/companions/redeem", {
    method: "POST", headers: { Authorization: "Bearer " + code },
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw Error("Pairing refused");
  const { token } = await response.json() as { token: string };
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid credential");
  return token;
}

export function connect(origin: string, token: string, inventory: Inventory, signal: AbortSignal, invoke?: (message: unknown) => Promise<InvocationResult>) {
  const address = workerOrigin(origin).replace(/^http/, "ws") + "/v0/companions/socket";
  return new Promise<"retry" | "stop" | "revoked" | "replaced">((resolve) => {
    const socket = new WebSocket(address, {
      headers: { Authorization: "Bearer " + token }, handshakeTimeout: 10_000,
      maxPayload: 1024, followRedirects: false, perMessageDeflate: false,
    });
    let received = true;
    let denied = false;
    const stop = () => socket.terminate();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setInterval(() => {
      if (!received) return stop();
      received = false;
      socket.ping();
    }, 30_000);
    socket.on("pong", () => { received = true; });
    socket.on("unexpected-response", (_, response) => {
      denied = response.statusCode === 401 || response.statusCode === 403;
      response.destroy();
      stop();
    });
    socket.on("error", () => { /* close below determines whether to retry */ });
    // Measure from send so the round trip can only shorten the deadline.
    let sentAt = 0;
    let sentWall = 0;
    let workerTime: number | undefined;
    let refreshing: ReturnType<typeof setTimeout> | undefined;
    type Request = { type: "invoke"; request: string; expires: number };
    let waiting: Request | undefined;

    function advertise() {
      sentAt = performance.now();
      sentWall = Date.now();
      socket.send(JSON.stringify({ type: "inventory", ...inventory, ...(invoke ? {clockSync:true} : {}) }));
    }

    function reply(request: string, output: InvocationResult) {
      if (socket.readyState !== WebSocket.OPEN) return;
      const result = output === false ? {output:null, refused:true} : {output};
      socket.send(JSON.stringify({type:"result", request, ...result}));
    }

    async function handle(message: Request) {
      if (!invoke || signal.aborted || socket.readyState !== WebSocket.OPEN) return;
      const wall = Date.now();
      const elapsed = performance.now() - sentAt;
      const wallElapsed = wall - sentWall;
      if (!Number.isSafeInteger(message.expires) || waiting) return reply(message.request, false);
      if (workerTime !== undefined && Math.abs(elapsed - wallElapsed) > 2000) {
        // A clock correction or sleep can invalidate the sample. Keep only
        // the original request, with its original absolute Worker deadline.
        waiting = message;
        refreshing = setTimeout(() => {
          waiting = undefined;
          reply(message.request, false);
          stop();
        }, 3000);
        advertise();
        return;
      }

      // Older Workers never send a clock frame. They require synchronized
      // wall clocks and the same bounded, absolute expiry as before.
      const now = workerTime === undefined ? wall : workerTime + Math.max(elapsed, wallElapsed);
      const remaining = Math.floor(message.expires - now);
      // Allow modest clock drift, but never grant more than the original
      // 15-second execution window or accept an implausible future deadline.
      if (remaining <= 0 || remaining > 30_000) return reply(message.request, false);
      reply(message.request, await invoke({...message, expires: wall + Math.min(remaining, 15_000)}));
    }

    socket.once("open", () => {
      advertise();
      console.log("Companion connected.");
    });
    socket.on("message", async (data, binary) => {
      if (binary || !invoke) return;
      try {
        const message = JSON.parse(data.toString());
        if (message?.type === "clock" && Number.isSafeInteger(message.now) && (workerTime === undefined || waiting)) {
          workerTime = message.now;
          clearTimeout(refreshing);
          const held = waiting;
          waiting = undefined;
          if (held) await handle(held);
        } else if (message?.type === "invoke" && typeof message.request === "string") {
          await handle(message);
        }
      } catch { /* Never log tool input or output. */ }
    });
    socket.once("close", code => {
      clearTimeout(refreshing);
      clearInterval(timer);
      signal.removeEventListener("abort", stop);
      resolve(signal.aborted ? "stop" : denied || code === 4001 ? "revoked" : code === 4002 ? "replaced" : "retry");
    });
  });
}
