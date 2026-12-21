// Lists, adds, or removes operator accounts on the owner's own Worker. Signs in as an existing operator, does one
// thing, and signs out. There is no public sign-up: only a signed-in operator can add another.
//
//   WORKER_URL=https://yada-diy-test.<subdomain>.workers.dev OPERATOR_USERNAME=operator OPERATOR_PASSWORD=... \
//     node scripts/manage-operators.mjs list
//   WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... NEW_OPERATOR_USERNAME=second_op NEW_OPERATOR_PASSWORD=... \
//     node scripts/manage-operators.mjs add
//   WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... node scripts/manage-operators.mjs remove <username>
//
// Passwords come from the environment only (set them from a password manager or an environment file, not by typing
// them into shell history), and this script never prints one. A new operator's password needs 12 to 128 characters.
// You cannot remove the operator you signed in as, and the last operator cannot be removed: sign in as another
// operator to remove an account. A removed operator is signed out everywhere at once. https: is required (plain http:
// only for loopback) and a redirect is never followed. OPERATOR_ORIGIN defaults to WORKER_URL.
import { addOperator, listOperators, OPERATOR_PASSWORD_LENGTH, removeOperator } from "./operator-client.mjs";

const USAGE = "usage: WORKER_URL=... OPERATOR_USERNAME=... OPERATOR_PASSWORD=... node scripts/manage-operators.mjs list | add | remove <username>\n";

const HINTS = {
  sign_in_refused: "check OPERATOR_USERNAME and OPERATOR_PASSWORD, and that OPERATOR_ORIGIN matches the Worker's",
  refused: "the Worker refused the session or origin: check OPERATOR_ORIGIN",
  not_supported: "this Worker is older and has no operator routes: deploy the current Worker first",
  username_taken: "another operator already has that username; nothing was changed",
  operator_limit: "the Worker already has as many operators as it allows",
  invalid_username: "a username matches ^[a-z][a-z0-9_]{1,63}$",
  invalid_password: `NEW_OPERATOR_PASSWORD needs ${OPERATOR_PASSWORD_LENGTH.min} to ${OPERATOR_PASSWORD_LENGTH.max} characters`,
  invalid_username_or_password: `the Worker refused the username or password (username ^[a-z][a-z0-9_]{1,63}$, password ${OPERATOR_PASSWORD_LENGTH.min} to ${OPERATOR_PASSWORD_LENGTH.max} characters)`,
  cannot_delete_self: "you cannot remove the operator you are signed in as; sign in as a different operator to remove it",
  last_operator: "this is the last operator, and the Worker always keeps one",
  unknown_operator: "no operator has that username",
  rate_limited: "too many attempts; wait a few minutes",
};

function fail(error) {
  const hint = HINTS[error];
  process.stderr.write(`failed: ${error}${hint ? ` (${hint})` : ""}\n`);
  process.exit(1);
}

const command = process.argv[2] ?? "";
const workerUrl = process.env.WORKER_URL ?? "";
const username = process.env.OPERATOR_USERNAME ?? "";
const password = process.env.OPERATOR_PASSWORD ?? "";
const origin = process.env.OPERATOR_ORIGIN || undefined;
if (!workerUrl || !username || !password || !["list", "add", "remove"].includes(command)) {
  process.stderr.write(USAGE);
  process.exit(1);
}
const signedIn = { workerUrl, origin, username, password };

if (command === "list") {
  const result = await listOperators(signedIn);
  if (!result.ok) fail(result.error);
  for (const operator of result.operators) {
    process.stdout.write(`${operator.username}\t${operator.createdAt ?? "-"}${operator.self ? "\t(you)" : ""}\n`);
  }
} else if (command === "add") {
  const newUsername = process.env.NEW_OPERATOR_USERNAME ?? "";
  const newPassword = process.env.NEW_OPERATOR_PASSWORD ?? "";
  if (!newUsername || !newPassword) {
    process.stderr.write("add needs NEW_OPERATOR_USERNAME and NEW_OPERATOR_PASSWORD in the environment\n");
    process.exit(1);
  }
  const result = await addOperator({ ...signedIn, newUsername, newPassword });
  if (!result.ok) fail(result.error);
  // The new password is not printed: whoever chose it already has it.
  process.stdout.write(`operator added\nusername: ${result.operator.username}\n`);
} else {
  const targetUsername = process.argv[3] ?? "";
  if (!targetUsername) {
    process.stderr.write("remove needs the username to remove: node scripts/manage-operators.mjs remove <username>\n");
    process.exit(1);
  }
  const result = await removeOperator({ ...signedIn, targetUsername });
  if (!result.ok) fail(result.error);
  process.stdout.write(`operator removed\nusername: ${result.username}\nits sessions and trusted devices were ended\n`);
}
