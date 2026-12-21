import { chmod, lstat, mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { connect, redeem, workerOrigin } from "./link.ts";
import { discover, list, parseServers } from "./discovery.ts";

const dir = join(homedir(), ".yadayada-companion");
const credentials = join(dir, "connection.json");

class UnsafeConfig extends Error {}

// The companion runs the commands in servers.json, so refuse a folder or file that another local user could have
// written or swapped: it must be a real directory or file (not a link), owned by this user, writable by no one else.
async function checkPrivate(path: string, kind: "dir" | "file", secret = false) {
  const info = await lstat(path);
  const uid = process.getuid?.();
  if ((kind === "dir" ? !info.isDirectory() : !info.isFile()) || info.isSymbolicLink() ||
      (uid !== undefined && info.uid !== uid) || (info.mode & (secret ? 0o077 : 0o022)) !== 0) {
    throw new UnsafeConfig(path + " must be a " + (kind === "dir" ? "folder" : "file") + " you own that no other user can write to (try chmod 700 on the folder and chmod 600 on the file)." + (secret ? " It holds a credential, so no other user may read it either." : ""));
  }
}

async function main() {
  const [, , mode, url] = process.argv;
  if (mode === "pair" && url) {
    const origin = workerOrigin(url);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir does not tighten a folder that already exists. Check it is a real folder this user owns before changing it.
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) await checkPrivate(dir, "dir");
    await chmod(dir, 0o700);
    await checkPrivate(dir, "dir");
    const input = createInterface({ input: process.stdin, output: process.stdout });
    const code = await input.question("Paste the pairing code for " + origin + " > ").finally(() => input.close());
    const token = await redeem(origin, code.trim());
    const temp = credentials + "." + process.pid;
    await writeFile(temp, JSON.stringify({ origin, token }), { mode: 0o600, flag: "wx" });
    await rename(temp, credentials);
    console.log("Paired. Run npm start -- demo for a simulation or npm start for your configured servers.");
    return;
  }
  if (mode && mode !== "demo" && mode !== "inspect") {
    console.log("Use npm start -- pair https://your-worker, npm start -- inspect, npm start -- demo or npm start");
    return;
  }
  const serversFile = join(dir, "servers.json");
  const config = mode === "demo" ? "" : await checkPrivate(dir, "dir")
    .then(() => checkPrivate(serversFile, "file"))
    .then(() => readFile(serversFile, "utf8"))
    .catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
  const servers = mode === "demo" ? (await import("../demo/config.ts")).default : JSON.parse(config);
  const parsed = parseServers(servers);
  if (mode === "inspect") {
    if (!parsed.length) console.log("Add a trusted local command in ~/.yadayada-companion/servers.json first.");
    for (const [index,server] of parsed.entries()) {
      const tools = await list(server);
      console.log("Server", index + 1, "tools", JSON.stringify([...tools]));
      for (const action of server.actions) {
        console.log(action.label, tools.has(action.tool) ? action.requirePin === false ? "No PIN" : "PIN required" : "Missing tool");
      }
    }
    return;
  }
  // The credential is checked like servers.json, and must not be readable by anyone else either.
  await checkPrivate(dir, "dir");
  await checkPrivate(credentials, "file", true);
  const { origin, token } = JSON.parse(await readFile(credentials, "utf8"));
  workerOrigin(origin);
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) throw Error();
  const {inventory, invoke} = await discover(parsed, token);
  console.log("MCP discovery", inventory.servers, "servers,", inventory.failed, "failed,", inventory.actions?.length ?? 0, "enabled actions");
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());
  let backoff = 1000;
  while (!controller.signal.aborted) {
    const started = Date.now();
    const result = await connect(origin, token, inventory, controller.signal, invoke);
    if (result === "stop") return;
    if (result !== "retry") {
      console.error(result === "revoked" ? "Access refused. Pair again." : "Another instance connected.");
      process.exitCode = 1;
      return;
    }
    if (Date.now() - started > 60_000) backoff = 1000;
    console.warn("Connection lost. Retrying.");
    await delay(backoff, undefined, { signal: controller.signal }).catch(() => {});
    backoff = Math.min(30_000, backoff * 2);
  }
}

main().catch(error => {
  if (error instanceof UnsafeConfig) console.error(error.message);
  console.error("Could not start. Check pairing, Worker address and local configuration. See companion/README.md.");
  process.exitCode = 1;
});
