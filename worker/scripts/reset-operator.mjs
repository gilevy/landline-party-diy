// Owner lockout recovery: resets one operator's password on the owner's own Worker with the bootstrap secret and
// prints the new password once. The Worker stores only its hash and does not log it.
//
//   OPERATOR_RESET_URL=https://yada-diy-test.YOUR-SUBDOMAIN.workers.dev/v0/setup/operator-reset \
//   OPERATOR_BOOTSTRAP_TOKEN=... node scripts/reset-operator.mjs operator_name   # also set OPERATOR_ORIGIN to the Worker URL
//
// `username` names the operator to reset. It may be left out only while the Worker has exactly one operator; with
// more than one the Worker refuses (username_required) rather than pick one. Only that operator is signed out and
// loses its trusted devices; other operators stay signed in. Set OPERATOR_BOOTSTRAP_TOKEN from a password manager or
// an environment file, not by typing it into shell history.
import { requestOperatorReset } from "./reset-operator-lib.mjs";

const token = process.env.OPERATOR_BOOTSTRAP_TOKEN ?? "";
const url = process.env.OPERATOR_RESET_URL ?? "";
const origin = process.env.OPERATOR_ORIGIN ?? "https://operators.invalid";
const username = process.argv[2] ?? "";

if (!token || !url) {
  process.stderr.write("OPERATOR_BOOTSTRAP_TOKEN and OPERATOR_RESET_URL are required\n");
  process.exit(1);
}

// redirect: "manual" inside requestOperatorReset. Any 3xx fails; the secret is never re-sent to another host.
const result = await requestOperatorReset({ token, url, origin, ...(username ? { username } : {}) });

if (!result.ok) {
  const hint =
    result.error === "username_required"
      ? " (this Worker has more than one operator: name the one to reset, e.g. node scripts/reset-operator.mjs <username>)"
      : result.error === "unknown_operator"
        ? username
          ? ` (no operator named ${username})`
          : " (this Worker has no operator yet: use setup-operator.mjs)"
        : result.error === "invalid_username"
          ? " (a username matches ^[a-z][a-z0-9_]{1,63}$)"
          : result.error === "reset_wrong_account"
            ? ` (the Worker reset a different account than ${username}; it likely predates targeted reset and ignores the name. That account was signed out: run this command again without a username to get its new password, then update the Worker)`
            : "";
  process.stderr.write(`reset failed: ${result.error}${hint}\n`);
  process.exit(1);
}

// The account that was reset, as the Worker reported it, next to its new password (setup-operator.mjs's format).
const resetUsername = result.username ?? username;
process.stdout.write(`${resetUsername ? `username: ${resetUsername}\n` : ""}password: ${result.password}\n`);
