// Refuses to go further when the private test Worker is not ready to deploy. It reads files only: it does not
// contact Cloudflare, does not deploy, and is not an authorization to deploy.
//
//   node scripts/predeploy-check.mjs        (also `npm run predeploy:check`)
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkEventFeatures } from "../../dashboard/dashboard/scripts/check-event-features.mjs";

/** Removes // and block comments outside strings, then trailing commas. Enough for the wrangler JSONC files here. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index += 1;
      } else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Every reason the test Worker config is not deployable yet. An empty list means the files are ready. */
export function deployProblems(config, { assetsIndexExists, assetsHeadersExist }) {
  const problems = [];
  if (config.name !== "yada-diy-test") problems.push("name is not yada-diy-test: only the private test Worker config is deployable");
  if (config.workers_dev !== true) problems.push("workers_dev must be true");
  for (const key of ["route", "routes", "custom_domain", "zone_id", "zone_name"]) {
    if (key in config) problems.push(`${key} is set: the test Worker is reachable only at its workers.dev URL`);
  }
  const db = config.d1_databases?.[0];
  if (!db || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(db.database_id ?? "")) {
    problems.push("d1_databases[0].database_id is still a placeholder: create the test database and paste its id");
  } else if (db.database_id === "00000000-0000-0000-0000-000000000000") {
    problems.push("d1_databases[0].database_id is the local placeholder id");
  }
  const origin = config.vars?.OPERATOR_ORIGIN ?? "";
  let parsed = null;
  try {
    parsed = new URL(origin);
  } catch {
    parsed = null;
  }
  if (!parsed || origin.includes("<") || parsed.protocol !== "https:" || parsed.origin !== origin) {
    problems.push("vars.OPERATOR_ORIGIN must be the Worker's own https origin with no path: replace <subdomain>");
  } else if (!parsed.hostname.startsWith(`${config.name}.`) || !parsed.hostname.endsWith(".workers.dev")) {
    problems.push("vars.OPERATOR_ORIGIN is not this Worker's workers.dev origin, so the dashboard it serves could not sign in");
  }
  if (!config.assets?.directory) problems.push("assets.directory is missing: the Worker would not serve the dashboard");
  if (!Array.isArray(config.assets?.run_worker_first) || !config.assets.run_worker_first.includes("/v0/*")) {
    problems.push("assets.run_worker_first must include /v0/* so an API path never falls through to a file");
  }
  if (Array.isArray(config.assets?.run_worker_first) && !["/mcp", "/.well-known/*", "/oauth/*"].every((path) => config.assets.run_worker_first.includes(path))) {
    problems.push("assets.run_worker_first must include /mcp, /.well-known/* and /oauth/* so a personal agent reaches the Worker and not the dashboard page");
  }
  if (!assetsIndexExists) problems.push("the dashboard is not built: run `npm run build:dashboard:test`");
  else if (!assetsHeadersExist) problems.push("the dashboard build has no _headers file: rerun `npm run build:dashboard:test`");
  if (JSON.stringify(config).includes("YY_TEST_HOOKS")) problems.push("YY_TEST_HOOKS must never be in a deployable config");
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const configUrl = new URL("../wrangler.test.jsonc", import.meta.url);
  const config = parseJsonc(readFileSync(configUrl, "utf8"));
  const assets = new URL(`${config.assets?.directory ?? "missing"}/`, configUrl);
  const problems = deployProblems(config, {
    assetsIndexExists: existsSync(new URL("index.html", assets)),
    assetsHeadersExist: existsSync(new URL("_headers", assets)),
  });
  if (problems.length > 0) {
    process.stderr.write(`not ready to deploy wrangler.test.jsonc:\n${problems.map((item) => `  - ${item}`).join("\n")}\n`);
    process.exit(1);
  }
  await checkEventFeatures(fileURLToPath(assets), "on");
  process.stdout.write(
    "wrangler.test.jsonc and the dashboard build are ready. This check is not an authorization to deploy.\n" +
      "Still required and not checked here: the OPERATOR_BOOTSTRAP_TOKEN secret, migrations applied to the test D1,\n" +
      "the yada-diy-test-tts and yada-diy-test-calls buckets, and the owner's recorded go-ahead (docs/SETUP.md).\n",
  );
}
