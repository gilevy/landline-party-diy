// One-time operator setup against the owner's own Worker. Creates the first operator account with the bootstrap
// secret and prints one generated password. It works once, while the Worker has no operator: after that, add more
// operators while signed in (scripts/manage-operators.mjs add, or the dashboard's Operators page), and recover a
// locked-out password with scripts/reset-operator.mjs.
//
//   WORKER_URL=https://yada-diy-test.<subdomain>.workers.dev OPERATOR_BOOTSTRAP_TOKEN=... \
//     node scripts/setup-operator.mjs operator_name
//
// Set OPERATOR_BOOTSTRAP_TOKEN from a password manager or an environment file, not by typing it into shell history.
// https: is required (plain http: only for loopback) and a redirect is never followed. OPERATOR_ORIGIN defaults to
// WORKER_URL, which is right when the Worker serves the dashboard itself.
import { randomBytes } from "node:crypto";
import { createOperator } from "./operator-client.mjs";

const token = process.env.OPERATOR_BOOTSTRAP_TOKEN ?? "";
const workerUrl = process.env.WORKER_URL ?? "";
const username = process.argv[2] ?? "operator";
if (!token || !workerUrl) {
  process.stderr.write("OPERATOR_BOOTSTRAP_TOKEN and WORKER_URL are required\n");
  process.exit(1);
}

const password = randomBytes(18).toString("hex");
const result = await createOperator({ workerUrl, origin: process.env.OPERATOR_ORIGIN || undefined, token, username, password });
if (!result.ok) {
  const hint =
    result.error === "refused"
      ? " (wrong bootstrap secret, OPERATOR_ORIGIN does not match the Worker's, or an operator already exists: add more with manage-operators.mjs, reset a password with reset-operator.mjs)"
      : "";
  process.stderr.write(`setup failed: ${result.error}${hint}\n`);
  process.exit(1);
}
process.stdout.write(`operator created\nusername: ${username}\npassword: ${password}\n`);
