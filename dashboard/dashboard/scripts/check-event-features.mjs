// Proves a dashboard build folded the event flag the way that build asked.
// `off` (public `npm run build` and `build:live`): Ring and the other event-only controls are absent,
// the marker is off, and Calls, the call log, recordings and transcript.json are still present.
// `on` (`npm run build:test`): those event-only controls are present, and Calls stays present too.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ON = "yy-event-features:on";
const OFF = "yy-event-features:off";
/** Controls that exist only when VITE_DIY_EVENT_FEATURES is on. */
export const EVENT_ONLY = [
  "Ring group",
  "Cancel ring",
  "Use for every phone in this group",
  "Retry phones that did not change",
  "Does nothing when picked up until you pick a flow.",
];
/**
 * Each phone's call log, its recordings and the recording zip. DIY is not for kids, so these ship
 * in both builds.
 */
export const CALLS_ALWAYS = ["Show older calls", "Download selected", "No recording", "transcript.json"];

/** Returns the problems with a built bundle. An empty list means the bundle matches `mode`. */
export function eventFeatureProblems(source, mode) {
  const hasOn = source.includes(ON);
  const hasOff = source.includes(OFF);
  const missingEvents = EVENT_ONLY.filter((text) => !source.includes(text));
  const presentEvents = EVENT_ONLY.filter((text) => source.includes(text));
  const missingCalls = CALLS_ALWAYS.filter((text) => !source.includes(text));
  if (mode === "off") {
    const problems = [];
    if (!hasOff) problems.push("missing yy-event-features:off");
    if (hasOn) problems.push("has yy-event-features:on");
    if (presentEvents.length > 0) problems.push(`event-only text present: ${presentEvents.join(", ")}`);
    if (missingCalls.length > 0) problems.push(`calls text missing: ${missingCalls.join(", ")}`);
    return problems;
  }
  if (mode === "on") {
    const problems = [];
    if (!hasOn) problems.push("missing yy-event-features:on");
    if (hasOff) problems.push("has yy-event-features:off");
    if (missingEvents.length > 0) problems.push(`event-only text missing: ${missingEvents.join(", ")}`);
    if (missingCalls.length > 0) problems.push(`calls text missing: ${missingCalls.join(", ")}`);
    return problems;
  }
  return ["expected on or off"];
}

export async function checkEventFeatures(distDir, mode) {
  const dist = resolve(distDir);
  try {
    await stat(dist);
  } catch {
    console.error(`event-features check: ${dist} is missing`);
    process.exit(1);
  }
  const files = (await walk(dist)).filter((file) => file.endsWith(".js"));
  let combined = "";
  for (const file of files) combined += `${await readFile(file, "utf8")}\n`;
  const problems = eventFeatureProblems(combined, mode);
  if (problems.length > 0) {
    console.error(`event-features check: ${mode} bundle is wrong`, problems);
    process.exit(1);
  }
  console.log(`event-features check: ${mode} (${files.length} js files)`);
}

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else files.push(path);
  }
  return files;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const dist = process.argv[2];
  const mode = process.argv[3];
  if (!dist || (mode !== "on" && mode !== "off")) {
    console.error("usage: node scripts/check-event-features.mjs <dist-dir> <on|off>");
    process.exit(1);
  }
  await checkEventFeatures(dist, mode);
}
