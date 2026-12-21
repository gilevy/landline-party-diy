// Writes a file that holds a secret so that it is never readable by anyone but its owner, not even for a moment.
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The text goes into a new 0600 file beside the target, which then takes the target's place. Writing into a file
 * that was already there would leave the secret readable under that file's old mode, and would write through a
 * symlink; "wx" refuses to open anything that already exists. The temp name matches `.yy-secret.*.tmp` in
 * worker/.gitignore, in case the process is killed between the two steps. Throws what the file system throws.
 */
export function writeSecretFile(path, text) {
  const temp = join(dirname(path), `.yy-secret.${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
