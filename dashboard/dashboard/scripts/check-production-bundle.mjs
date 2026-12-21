import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const banned = [
  "__YY_DASHBOARD_PROBE__",
  "Sample preview. Local contract fixtures only.",
  "Synthetic adult desk assistant",
  "localStorage",
  "indexedDB",
  "GEMINI_API_KEY",
  "Workers AI",
  "Llama 3.3",
  "gpt-4o",
  "Claude Haiku",
  "Claude Sonnet",
  "Landline Party",
  'type="password"',
  "type='password'",
  "sample-adapter",
  // The Worker-connected entry (live/) must never reach the production bundle.
  "/v0/dashboard",
  "/v0/session",
  "x-yy-request",
  "live.html",
  "preview.html",
  "prompt-desk.json",
];

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else files.push(path);
  }
  return files;
}

try {
  await stat(dist);
} catch {
  console.error("production bundle check: dist/ is missing");
  process.exit(1);
}

const files = (await walk(dist)).filter((file) => /\.(html|js|css|svg)$/.test(file));
const html = files.filter((file) => file.endsWith(".html"));
if (html.length !== 1 || !html[0].endsWith(`${join("dist", "index.html")}`)) {
  console.error("production bundle check: expected only dist/index.html", html);
  process.exit(1);
}

let combined = "";
for (const file of files) {
  combined += await readFile(file, "utf8");
  combined += "\n";
}

const hits = banned.filter((needle) => combined.includes(needle));
if (hits.length > 0) {
  console.error("production bundle check: forbidden text in dist/", hits);
  process.exit(1);
}

const { checkEventFeatures } = await import("./check-event-features.mjs");
await checkEventFeatures(dist, "off");

console.log(`production bundle check: ok (${files.length} files, test-only preview text absent)`);
