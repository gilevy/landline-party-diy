// Finishes `npm run build:live`: the Worker-connected dashboard as static files for the Worker's assets binding.
// Renames the entry to index.html (the Worker serves it for every dashboard route), writes the response headers
// file, and refuses a bundle that carries sample fixtures, browser storage, or anything that names a secret.
import { readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist-live/", import.meta.url));

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else files.push(path);
  }
  return files;
}

try {
  await stat(join(dist, "live.html"));
} catch {
  console.error("live build check: dist-live/live.html is missing. Run the vite build first.");
  process.exit(1);
}
await rename(join(dist, "live.html"), join(dist, "index.html"));

// Same-origin only: scripts, styles, fonts, and API calls all come from this Worker. Inline style attributes are
// used by the component library, so style-src allows them; no inline script is allowed.
const csp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // The bundler inlines the smallest font subsets as data: URIs.
  "font-src 'self' data:",
  "img-src 'self' data:",
  // The call player streams recordings from this Worker (GET /v0/calls/:callId/audio). Without this, media-src falls
  // back to default-src 'none' and every recording is refused as unplayable.
  "media-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
await writeFile(
  join(dist, "_headers"),
  [
    "/*",
    `  Content-Security-Policy: ${csp}`,
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: no-referrer",
    // The microphone is for "Try it" only (live/test-call.ts), on this page's own origin.
    "  Permissions-Policy: camera=(), microphone=(self), geolocation=()",
    "",
    "/index.html",
    "  Cache-Control: no-store",
    "",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n"),
);

const banned = [
  "__YY_DASHBOARD_PROBE__",
  "Sample preview. Local contract fixtures only.",
  "Synthetic adult desk assistant",
  "sample-adapter",
  "prompt-desk.json",
  // react-router names sessionStorage for scroll restoration, as in the unconfigured build; this app never calls it.
  "localStorage",
  "indexedDB",
  "GEMINI_API_KEY",
  "OPERATOR_BOOTSTRAP_TOKEN",
  "x-yy-bootstrap",
  "Landline Party",
];
const files = (await walk(dist)).filter((file) => /\.(html|js|css|svg)$/.test(file));
let combined = "";
for (const file of files) combined += `${await readFile(file, "utf8")}\n`;
const hits = banned.filter((needle) => combined.includes(needle));
if (hits.length > 0) {
  console.error("live build check: forbidden text in dist-live/", hits);
  process.exit(1);
}
if (/<script(?![^>]*\bsrc=)[^>]*>/.test(await readFile(join(dist, "index.html"), "utf8"))) {
  console.error("live build check: index.html has an inline script, which the Content-Security-Policy would block");
  process.exit(1);
}
console.log(`live build check: ok (${files.length} files, index.html + _headers written)`);
