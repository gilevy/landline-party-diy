// Creates the first operator on the LOCAL Worker (`npm run dev`), or resets the named operator's password when one
// already exists. Loopback only. Prints the username and one new password; the Worker stores only a hash. The Worker
// can hold more than one operator (add them with manage-operators.mjs or the dashboard's Operators page); once it
// does, pass the username to reset: `npm run dev:operator -- <username>`.
import { randomBytes } from "node:crypto";
import { DEV_OPERATOR_ORIGIN, DEV_WORKER_URL, readDevVars } from "./dev-lib.mjs";
import { DEV_KIT_PATH, mintDevKitCredential } from "./dev-kit-credential.mjs";
import { EARLIER_CONNECTION_WARNING } from "./operator-client.mjs";
import { requestOperatorReset } from "./reset-operator-lib.mjs";

/** Also mints a device credential for the seeded kit, so the host kit link can connect without another step. */
async function mintKit(name, secret) {
  const minted = await mintDevKitCredential({ username: name, password: secret }).catch(() => ({ ok: false, error: "request failed" }));
  process.stdout.write(
    minted.ok
      ? `device credential for ${minted.kitId} written to ${DEV_KIT_PATH} (gitignored)\n`
      : `device credential not ready: ${minted.error}\n`,
  );
  if (minted.ok && !minted.earlierConnectionEnded) process.stderr.write(`${EARLIER_CONNECTION_WARNING}\n`);
}

const vars = readDevVars();
const token = vars.OPERATOR_BOOTSTRAP_TOKEN ?? "";
const origin = vars.OPERATOR_ORIGIN ?? DEV_OPERATOR_ORIGIN;
const username = process.argv[2] ?? "operator";
if (!token) {
  process.stderr.write("No .dev.vars yet. Run `npm run dev` first.\n");
  process.exit(1);
}

const password = randomBytes(12).toString("hex");
let created;
try {
  created = await fetch(`${DEV_WORKER_URL}/v0/setup/operator`, {
    method: "POST",
    redirect: "manual",
    headers: { origin, "X-YY-Request": "1", "x-yy-bootstrap": token, "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
} catch {
  process.stderr.write(`The local Worker is not answering at ${DEV_WORKER_URL}. Start it with \`npm run dev\`.\n`);
  process.exit(1);
}

if (created.status === 201) {
  process.stdout.write(`operator created\nusername: ${username}\npassword: ${password}\n`);
  await mintKit(username, password);
  process.exit(0);
}
if (created.status === 400) {
  process.stderr.write("username must match ^[a-z][a-z0-9_]{1,63}$\n");
  process.exit(1);
}

// An operator already exists (setup answers 401 then). Reset a password with the same local bootstrap secret: the
// named one when a username was given, else the only one (the Worker refuses an unnamed reset when there are several).
const reset = await requestOperatorReset({
  token,
  url: `${DEV_WORKER_URL}/v0/setup/operator-reset`,
  origin,
  ...(process.argv[2] ? { username: process.argv[2] } : {}),
});
if (!reset.ok) {
  const hint = reset.error === "username_required" ? " (this Worker has several operators: npm run dev:operator -- <username>)" : "";
  process.stderr.write(`setup refused (${created.status}) and reset failed: ${reset.error}${hint}\n`);
  process.exit(1);
}
const existing = typeof reset.username === "string" ? reset.username : username;
process.stdout.write(`operator password reset\nusername: ${existing}\npassword: ${reset.password}\n`);
await mintKit(existing, reset.password);
