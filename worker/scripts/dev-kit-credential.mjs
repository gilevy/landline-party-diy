// Mints a device credential for one kit on the LOCAL Worker and stores it in the gitignored `.dev.kit.json`, where
// the host kit link (firmware/tools/kit_link.mjs) reads it. Loopback only. Minting rotates that kit's credential.
//
//   YY_OPERATOR_PASSWORD=... node scripts/dev-kit-credential.mjs [kit_id] [username]
import { fileURLToPath } from "node:url";
import { DEV_OPERATOR_ORIGIN, DEV_WORKER_URL, readDevVars } from "./dev-lib.mjs";
import { EARLIER_CONNECTION_WARNING, mintKitCredential } from "./operator-client.mjs";
import { writeSecretFile } from "./secret-file.mjs";

export const DEV_KIT_PATH = fileURLToPath(new URL("../.dev.kit.json", import.meta.url));

export async function mintDevKitCredential({ username, password, kitId = "kit_desk_handset" }) {
  const origin = readDevVars().OPERATOR_ORIGIN ?? DEV_OPERATOR_ORIGIN;
  const result = await mintKitCredential({ workerUrl: DEV_WORKER_URL, origin, username, password, kitId });
  if (!result.ok) return result;
  const { ok: _ok, earlierConnectionEnded, ...credential } = result;
  try {
    writeSecretFile(DEV_KIT_PATH, `${JSON.stringify(credential, null, 2)}\n`);
  } catch (error) {
    // The kit's credential was already replaced, so this is not "nothing minted".
    return { ok: false, error: `minted but not written to ${DEV_KIT_PATH}: ${error?.code ?? "write_failed"}` };
  }
  return { ok: true, kitId, generation: result.credentialGeneration, earlierConnectionEnded };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const password = process.env.YY_OPERATOR_PASSWORD ?? "";
  if (!password) {
    process.stderr.write("Set YY_OPERATOR_PASSWORD (the local operator password) in the environment.\n");
    process.exit(1);
  }
  const result = await mintDevKitCredential({ username: process.argv[3] ?? "operator", password, kitId: process.argv[2] });
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`);
    process.exit(1);
  }
  process.stdout.write(`device credential for ${result.kitId} (generation ${result.generation}) written to ${DEV_KIT_PATH}\n`);
  if (!result.earlierConnectionEnded) process.stderr.write(`${EARLIER_CONNECTION_WARNING}\n`);
}
