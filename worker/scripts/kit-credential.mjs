// Mints (rotates) the device credential for one kit on the owner's own Worker and writes it to a 0600 file for the
// kit's provisioning step, with a setup code (the host, generation and token as one value to paste into the kit's
// setup page). The token and the code are never printed. Minting replaces that kit's previous credential.
//
//   WORKER_URL=https://yada-diy-test.<subdomain>.workers.dev OPERATOR_USERNAME=operator OPERATOR_PASSWORD=... \
//     node scripts/kit-credential.mjs kit_desk_handset [output.json]
//
// Set OPERATOR_PASSWORD from a password manager or an environment file, not by typing it into shell history.
// The default output is worker/.kit-credential.<kit_id>.json wherever the script is run from, and worker/.gitignore
// covers it. A path given as the second argument is the caller's to keep out of git. Do not commit or share the file.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EARLIER_CONNECTION_WARNING, kitSetupCode, mintKitCredential } from "./operator-client.mjs";
import { writeSecretFile } from "./secret-file.mjs";

const workerUrl = process.env.WORKER_URL ?? "";
const password = process.env.OPERATOR_PASSWORD ?? "";
const username = process.env.OPERATOR_USERNAME ?? "operator";
const kitId = process.argv[2] ?? "";
if (!workerUrl || !password || !/^[a-z][a-z0-9_]{1,63}$/.test(kitId)) {
  process.stderr.write("usage: WORKER_URL=... OPERATOR_PASSWORD=... node scripts/kit-credential.mjs <kit_id> [output.json]\n");
  process.exit(1);
}
const out = process.argv[3] ? resolve(process.argv[3]) : fileURLToPath(new URL(`../.kit-credential.${kitId}.json`, import.meta.url));
const result = await mintKitCredential({ workerUrl, origin: process.env.OPERATOR_ORIGIN || undefined, username, password, kitId });
if (!result.ok) {
  process.stderr.write(`no credential was minted: ${result.error}\n`);
  process.exit(1);
}
const { ok: _ok, earlierConnectionEnded, ...credential } = result;
// The same three values as one piece of text for the kit's setup page. Left out if the kit could not take them.
const code = kitSetupCode(result);
if (code.ok) credential.setupCode = code.setupCode;
try {
  writeSecretFile(out, `${JSON.stringify(credential, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`the credential was minted but could not be written to ${out}: ${error?.code ?? "write_failed"}\nmint again with a path that can be written\n`);
  process.exit(1);
}
process.stdout.write(`device credential for ${kitId} (generation ${result.credentialGeneration}) written to ${out}\n`);
process.stdout.write(code.ok ? "that file's setupCode is the one value to paste into the kit's setup page\n" : `no setup code: ${code.error}; enter the host, token and generation separately\n`);
if (!earlierConnectionEnded) process.stderr.write(`${EARLIER_CONNECTION_WARNING}\n`);
