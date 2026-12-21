// Prepares local `wrangler dev`: writes the gitignored .dev.vars if missing and applies the D1 migrations to the
// local (miniflare) database under .wrangler/. It never passes --remote and never deploys.
import { spawnSync } from "node:child_process";
import { DEV_VARS_PATH, WORKER_ROOT, ensureDevVars } from "./dev-lib.mjs";

if (ensureDevVars()) process.stdout.write(`created ${DEV_VARS_PATH} (local only, gitignored)\n`);

// `--test-config` prepares the local copy of the test Worker's database, for `npm run preview:deploy`.
const testConfig = process.argv.includes("--test-config");
const applied = spawnSync(
  "npx",
  testConfig
    ? ["wrangler", "d1", "migrations", "apply", "yada-diy-test-config", "--local", "-c", "wrangler.test.jsonc"]
    : ["wrangler", "d1", "migrations", "apply", "yada-yada-diy-local", "--local", "-c", "wrangler.jsonc"],
  { cwd: WORKER_ROOT, stdio: "inherit", env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } },
);
process.exit(applied.status ?? 1);
