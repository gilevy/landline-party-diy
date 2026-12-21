// Host kit link. Connects the host-built firmware core (build/host_kit) to the device socket of a Worker running on
// THIS machine, so the kit core's real frames meet the real server. Loopback by default. With `--remote` and a
// credential file whose workerUrl is https (written by worker/scripts/kit-credential.mjs), it connects to the
// owner's deployed Worker over wss: for a smoke test; the token then leaves this machine, to that URL only.
// It carries no audio and rings nothing; "ringing" is the core's ringer adapter stand-in reporting state.
//
//   make -C firmware tools
//   node firmware/tools/kit_link.mjs                 interactive: offhook | onhook | cancel | ping | quit
//   node firmware/tools/kit_link.mjs --script "wait:1000,offhook,wait:1500,onhook,wait:500,quit"
//
// The device credential is read from worker/.dev.kit.json (gitignored; written by `npm run dev:operator` or
// `npm run dev:kit-credential` in worker/). It is sent only as the socket's bearer token and is never printed.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BRIDGE = fileURLToPath(new URL("../build/host_kit", import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const credentialPath = flag("--credential") ?? fileURLToPath(new URL("../../worker/.dev.kit.json", import.meta.url));
const script = flag("--script");

if (!existsSync(BRIDGE)) {
  console.error("build/host_kit is missing. Run `make -C firmware tools` first.");
  process.exit(1);
}
if (!existsSync(credentialPath)) {
  console.error(`${credentialPath} is missing. Run \`npm run dev:operator\` in worker/ with the local Worker running.`);
  process.exit(1);
}
const kit = JSON.parse(readFileSync(credentialPath, "utf8"));
const base = new URL(kit.workerUrl);
const loopback = base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
const remote = args.includes("--remote") && base.protocol === "https:";
if (!loopback && !remote) {
  console.error("This link talks to a Worker on this machine (http://127.0.0.1 or localhost).");
  console.error("To reach your own deployed Worker, use an https credential file and pass --remote.");
  process.exit(1);
}

const bridge = spawn(BRIDGE, [String(kit.credentialGeneration)], { stdio: ["pipe", "pipe", "inherit"] });
const toBridge = (line) => bridge.stdin.write(`${line}\n`);
let socket = null;
let intents = 0;
let lastState = "";

createInterface({ input: bridge.stdout }).on("line", (line) => {
  if (line.startsWith("TX ")) {
    const frame = line.slice(3);
    console.log(`kit  -> ${frame}`);
    if (socket?.readyState === WebSocket.OPEN) socket.send(frame);
  } else if (line.startsWith("ST ")) {
    if (line !== lastState) console.log(`     state ${line.slice(3)}`);
    lastState = line;
  } else if (line.startsWith("EV ") && !line.endsWith(" 0")) {
    console.log(`     core ${line.slice(3)}`);
  }
});

function connect() {
  const url = `${base.protocol === "http:" ? "ws:" : "wss:"}//${base.host}/v0/device/socket`;
  socket = new WebSocket(url, { headers: { authorization: `Bearer ${kit.token}` } });
  socket.addEventListener("open", () => {
    console.log(`link up: ${kit.kitId} at ${base.host}`);
    toBridge("U");
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      // Downlink PCM. This host link has no audio path, so the bytes are counted and dropped, never played.
      console.log("kit <-  <binary frame ignored: no audio path on the host link>");
      return;
    }
    console.log(`kit <-  ${event.data}`);
    toBridge(`S ${event.data}`);
  });
  socket.addEventListener("close", (event) => {
    console.log(`link down (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
    toBridge("D");
    socket = null;
  });
  socket.addEventListener("error", () => {
    console.log("link error: is the Worker reachable and the credential current?");
  });
}

function quit() {
  socket?.close(1000, "done");
  bridge.stdin.end();
  setTimeout(() => process.exit(0), 200);
}

function command(text) {
  const [word, value] = text.trim().split(/[\s:]+/);
  switch (word) {
    case "offhook":
      intents += 1;
      toBridge(`O ${value ?? `intent_host_${Date.now().toString(36)}_${intents}`}`);
      return true;
    case "onhook":
    case "hangup":
      toBridge("H");
      return true;
    case "cancel":
      toBridge("C");
      return true;
    case "ping":
      toBridge(`P ${value ?? `n${Date.now().toString(36)}`}`);
      return true;
    case "quit":
    case "exit":
      quit();
      return true;
    case "":
    case undefined:
      return true;
    default:
      console.log("commands: offhook | onhook | cancel | ping | quit");
      return false;
  }
}

connect();
// The core has no clock. The transport reports elapsed time so the link can bound its wait for a hook-down answer.
const TICK_MS = 250;
setInterval(() => toBridge(`T ${TICK_MS}`), TICK_MS).unref();

if (script) {
  for (const step of script.split(",")) {
    const wait = /^wait:(\d+)$/.exec(step.trim());
    if (wait) await new Promise((resolve) => setTimeout(resolve, Number(wait[1])));
    else command(step);
  }
} else {
  console.log("commands: offhook | onhook | cancel | ping | quit");
  createInterface({ input: process.stdin }).on("line", command).on("close", quit);
}
