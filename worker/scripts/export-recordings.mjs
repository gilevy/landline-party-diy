#!/usr/bin/env node
// Operator bulk export of DIY call recordings. See docs/EXPORT-RECORDINGS.md.
// Spawns wrangler and rclone with shell: false. Credentials are not arguments and are not printed.
import { spawn } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ExportError,
  RCLONE_TIMEOUT_MS,
  WORKER_ROOT,
  WRANGLER_TIMEOUT_MS,
  assertSupportedPlatform,
  childEnv,
  ensurePrivateDir,
  listAudioFiles,
  materializeCommand,
  parseArgs,
  resolveOptions,
  runExport,
  scrub,
  usage,
  writeFileNoFollow,
} from "./export-recordings-lib.mjs";

const MAX_OUTPUT = 64 * 1024 * 1024;
const liveChildren = new Set();

function killGroup(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The process group is already gone. Do not signal the pid: it may have been reused.
  }
}

// rclone 1.62 writes the final filename. 1.63–1.67 append eight characters
// (consonant, vowel, consonant, vowel, consonant, vowel, consonant, digit),
// such as audio.wav.bukeqiz7.partial. 1.68–1.71.0 append an unpadded CRC in hex
// (1–8 digits). 1.71.1 and later append exactly eight hex digits.
const RCLONE_PARTIAL = /^(?:audio\.wav|transcript\.json)\.(?:[0-9a-f]{1,8}|[b-df-hj-np-tv-z][aeiou][b-df-hj-np-tv-z][aeiou][b-df-hj-np-tv-z][aeiou][b-df-hj-np-tv-z][0-9])\.partial$/;

function descend(dir) {
  let listed;
  try {
    listed = lstatSync(dir);
  } catch {
    return false;
  }
  if (listed.isSymbolicLink()) return false;
  let followed;
  try {
    followed = statSync(dir);
  } catch {
    return false;
  }
  return followed.isDirectory();
}

function collectPartials(dir, into) {
  if (!dir || !descend(path.join(dir, "calls"))) return;
  const calls = path.join(dir, "calls");
  let kits;
  try {
    kits = readdirSync(calls);
  } catch {
    return;
  }
  for (const kit of kits) {
    const kitPath = path.join(calls, kit);
    if (!descend(kitPath)) continue;
    let callNames;
    try {
      callNames = readdirSync(kitPath);
    } catch {
      continue;
    }
    for (const call of callNames) {
      const callPath = path.join(kitPath, call);
      if (!descend(callPath)) continue;
      let files;
      try {
        files = readdirSync(callPath);
      } catch {
        continue;
      }
      for (const file of files) {
        const full = path.join(callPath, file);
        if (!RCLONE_PARTIAL.test(file)) continue;
        let listed;
        try {
          listed = lstatSync(full);
        } catch {
          continue;
        }
        if (listed.isSymbolicLink()) continue;
        let followed;
        try {
          followed = statSync(full);
        } catch {
          continue;
        }
        if (followed.isFile()) into.add(full);
      }
    }
  }
}

let partialsAtStart = new Set();

export function removePartialFiles(dir, preserve = partialsAtStart) {
  const found = new Set();
  collectPartials(dir, found);
  for (const full of found) {
    if (preserve.has(full)) continue;
    try {
      unlinkSync(full);
    } catch {
      // The partial file is already gone.
    }
  }
}

let interruptOut = null;
let interruptedSignal = null;

export function setInterruptOutput(dir) {
  interruptOut = dir;
  partialsAtStart = new Set();
  collectPartials(dir, partialsAtStart);
}

export function isInterrupted() {
  return interruptedSignal != null;
}

export function childTimeoutMs(spec, override) {
  if (override != null) return override;
  return spec.role === "rclone" || spec.command === "rclone" ? RCLONE_TIMEOUT_MS : WRANGLER_TIMEOUT_MS;
}

export function killLiveChildren() {
  for (const pid of liveChildren) killGroup(pid);
}

let signalsInstalled = false;
const defaultSignalStop = () => {};
let signalStop = defaultSignalStop;

export function signalStopInstalled() {
  return signalStop !== defaultSignalStop;
}

export function onUncaughtException(error) {
  handleUncaught(error);
}

export function reportFailure(error, fallback) {
  const message = error instanceof Error ? error.message : fallback;
  if (error instanceof ExportError) {
    if (message.startsWith("unknown flag ")) return `unknown flag ${scrub(message.slice("unknown flag ".length))}`;
    return message;
  }
  return scrub(message);
}

export function handleUncaught(error, steps = crashSteps(), hooks = {}) {
  const stop = hooks.stop ?? signalStop;
  const write = hooks.write ?? ((text) => safeWrite(process.stderr, text));
  const exit = hooks.exit ?? ((code) => process.exit(code));
  const interrupted = hooks.interrupted ?? (() => interruptedSignal != null);
  if (error && (error.code === "EPIPE" || error.code === "EIO")) {
    stop(error.code === "EPIPE" ? 13 : 1);
    return;
  }
  write(`export failed: ${scrub(String(error?.message ?? error))}\n`);
  if (interrupted()) return;
  crashCleanup(steps);
  exit(1);
}

function safeWrite(stream, text) {
  try {
    stream.write(text);
  } catch {
    // A hangup or a closed pipe must not skip cleanup.
  }
}

/** SIGINT, SIGTERM, SIGHUP, and a closed pipe share one cleanup path, then exit 128+signal. */
export function installSignalHandlers() {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const stop = (code) => {
    if (interruptedSignal != null) return;
    interruptedSignal = code;
    const out = interruptOut;
    safeWrite(process.stderr, `interrupted; ${out ?? "output"} is incomplete\n`);
    for (const pid of liveChildren) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // The process group is already gone.
      }
    }
    setTimeout(() => {
      killLiveChildren();
      removePartialFiles(out);
      process.exit(128 + interruptedSignal);
    }, 200);
  };
  signalStop = stop;
  const onClosedStream = (error) => {
    if (!error) return;
    if (error.code === "EPIPE") stop(13);
    else if (error.code === "EIO") stop(1);
  };
  process.on("SIGINT", () => stop(2));
  process.on("SIGTERM", () => stop(15));
  process.on("SIGHUP", () => stop(1));
  process.stdout.on("error", onClosedStream);
  process.stderr.on("error", onClosedStream);
  process.on("uncaughtException", onUncaughtException);
  process.on("exit", () => killLiveChildren());
}

export function crashSteps(deps = {}) {
  const kill = deps.kill ?? killLiveChildren;
  const remove = deps.remove ?? removePartialFiles;
  return {
    kill,
    remove: () => remove(interruptOut),
  };
}

export function crashCleanup({ kill, remove }) {
  kill();
  remove();
}

export function spawnCaptured(spec, options = {}) {
  if (interruptedSignal != null) return Promise.resolve({ code: 130, stdout: "", stderr: "interrupted", pid: 0 });
  const timeoutMs = childTimeoutMs(spec, options.timeoutMs);
  const maxOutput = options.maxOutput ?? MAX_OUTPUT;
  const env = options.env ?? childEnv(process.env, { role: spec.role ?? (spec.command === "rclone" ? "rclone" : "wrangler") });
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      cwd: WORKER_ROOT,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const stdout = [];
    const stderr = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    if (child.pid) liveChildren.add(child.pid);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) liveChildren.delete(child.pid);
      resolve({ ...result, pid: child.pid });
    };
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish({ code: 124, stdout: "", stderr: "command timed out", pid: child.pid });
    }, timeoutMs);
    child.on("exit", () => {
      clearTimeout(timer);
      if (child.pid) {
        killGroup(child.pid);
        liveChildren.delete(child.pid);
      }
    });
    const take = (chunk, sink) => {
      size += chunk.length;
      if (size > maxOutput) {
        overflow = true;
        killGroup(child.pid);
        return;
      }
      sink.push(chunk);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => take(chunk, stdout));
    child.stderr.on("data", (chunk) => take(chunk, stderr));
    child.on("error", (error) => {
      const message = error && error.code === "ENOENT" ? `${spec.command} was not found on PATH` : "a command failed to start";
      finish({ code: 127, stdout: "", stderr: message });
    });
    child.on("close", (code) => {
      if (overflow) finish({ code: 1, stdout: "", stderr: "command output was too large to keep" });
      else finish({ code: code ?? 1, stdout: stdout.join(""), stderr: stderr.join("") });
    });
  });
}

export async function main(argv = process.argv.slice(2), hooks = {}) {
  try {
    assertSupportedPlatform(hooks.platform);
  } catch (error) {
    safeWrite(process.stderr, `${error instanceof Error ? error.message : "unsupported"}\n`);
    return 2;
  }
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    safeWrite(process.stderr, `${reportFailure(error, "unrecognized argument")}\n`);
    return 2;
  }
  if (parsed.help) {
    safeWrite(process.stdout, `${usage()}\n`);
    return 0;
  }
  let options;
  try {
    options = resolveOptions(parsed);
  } catch (error) {
    safeWrite(process.stderr, `${reportFailure(error, "arguments were not accepted")}\n`);
    return error instanceof ExportError ? error.exitCode : 2;
  }
  setInterruptOutput(options.out);
  const previous = process.umask(0o077);
  try {
    const result = await runExport(options, {
      log: (line) => safeWrite(process.stdout, line),
      isInterrupted,
      spawn:
        hooks.spawn ??
        ((spec) => {
          const launched = materializeCommand(spec, { allowGlobal: options.allowGlobalWrangler });
          return spawnCaptured(launched, {
            env: childEnv(process.env, { role: launched.role }),
            timeoutMs: hooks.timeoutMs,
          });
        }),
      mkdir: (dir) => ensurePrivateDir(dir),
      chmod: (dir) => ensurePrivateDir(dir),
      writeFile: writeFileNoFollow,
      listAudio: listAudioFiles,
    });
    safeWrite(process.stdout, result.text);
    return result.exitCode;
  } catch (error) {
    if (error?.code !== "interrupted") {
      safeWrite(process.stderr, `${reportFailure(error, "export failed")}\n`);
    }
    return error instanceof ExportError ? error.exitCode : 1;
  } finally {
    process.umask(previous);
  }
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  installSignalHandlers();
  main().then(
    (code) => {
      if (!isInterrupted()) process.exit(code);
    },
    () => {
      if (!isInterrupted()) process.exit(1);
    },
  );
}
