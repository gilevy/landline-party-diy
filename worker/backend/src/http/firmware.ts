import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../../shared/contracts/version";
import {
  FIRMWARE_LIMITS,
  compareFirmwareVersions,
  isOrderableFirmwareVersion,
  latestFirmwareVersion,
  type FirmwareBuildView,
} from "../../../shared/contracts/firmware";
import { checkFirmwareImage, verifyFirmwareSignature } from "../firmware-image";

/** How long a kit may download the build it was offered. It may wait hours for its line to be idle. */
export const FIRMWARE_GRANT_MS = 24 * 60 * 60 * 1000;

function signingKey(env: Env): string {
  const value = (env as { FIRMWARE_SIGNING_KEY?: unknown }).FIRMWARE_SIGNING_KEY;
  return typeof value === "string" ? value : "";
}

/**
 * Firmware builds for OTA updates (Nov 28 2026, steps 2 and 3). Operator session required for every operator route;
 * uploads, deletes and update requests also need the browser mutation check. Any signed-in operator may upload and delete (every operator can
 * already change everything on this Worker).
 *
 * - `GET /v0/firmware` → `{ builds, latest, uploads }`. `builds` newest first; `latest` the newest or null;
 *   `uploads` false when no FIRMWARE bucket is bound.
 * - `POST /v0/firmware` with the raw ESP-IDF app image as the body (`application/octet-stream`). The version comes
 *   from the image's own app description; an optional `?version=` must match it. The image must be a whole,
 *   uncorrupted ESP32-S3 image of the kit's project, signed (espsecure.py sign_data --version 2), and its version
 *   newer than every build here. 201 `{ build, latest }`.
 * - `POST /v0/firmware/:version/delete` → `{ deleted, latest, cleanupPending }`. Unpublished first; the bytes are
 *   removed after, and retried later if that fails.
 *
 * - `POST /v0/kits/:kitId/firmware/update` sends the newest build to that one phone (`firmware_offer` on its
 *   socket). 202 `{ kitId, version, from }`. The phone decides when it is safe to install, and reports with
 *   `firmware_status`, which the dashboard shows. 404 `not_found` (no such phone), `no_build`; 409
 *   `offline` (also: no live credential), `not_reported` (connected but has not said what it runs),
 *   `firmware_too_old` (with `reported`: its firmware predates updates over the air and needs one USB flash),
 *   `build_not_trusted` (the stored build no longer checks out against FIRMWARE_SIGNING_KEY); 503
 *   `signing_key_not_configured`, `not_migrated`.
 * - `GET /v0/device/firmware/:version` is the kit's own download, with its device credential as a bearer token (no
 *   operator session, no browser origin). Only the build it was last offered, with the credential generation it had
 *   then, for FIRMWARE_GRANT_MS; 404 `not_found` for anything else.
 *
 * Refusals: 400 `invalid_version`, `version_mismatch`, `not_esp_image`, `wrong_chip`, `firmware_truncated`,
 * `firmware_corrupt`, `not_kit_firmware`, `no_version`, `bad_signature`, `firmware_unsigned`, `untrusted_signature` (not signed by FIRMWARE_SIGNING_KEY),
 * `firmware_too_small`;
 * 413 `firmware_too_large`; 409 `version_not_newer` (with `latest`), `version_reused`, `too_many_builds`, `busy`;
 * 404 `not_found`; 503 `not_configured` (no FIRMWARE bucket), `signing_key_not_configured`, `not_migrated` (no migration 0019),
 * `store_failed`.
 */

export interface FirmwareDeps {
  operatorSession(request: Request, env: Env): Promise<{ operatorId: string } | null>;
  mutationAllowed(request: Request, env: Env): boolean;
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  note(env: Env, name: string): Promise<void>;
}

export interface DeviceFirmwareDeps {
  kitForBearer(env: Env, request: Request): Promise<{ kitId: string; generation: number } | null>;
  deviceLookupAllowed(ip: string): boolean;
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
}

type Status = "staged" | "ready" | "deleting" | "deleted";

interface BuildRow {
  version: string;
  size_bytes: number;
  sha256: string;
  object_key: string;
  status: Status;
  uploaded_at: string;
  updated_at: string;
}

/** A staged upload older than this is a failed one: its bytes are removed and its row marked deleted. */
export const STAGED_STALE_MS = 10 * 60 * 1000;
/** Compare-and-retry attempts for a publish or unpublish that lost a race. */
const CATALOG_ATTEMPTS = 3;

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  return { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...body };
}

function viewOf(row: BuildRow): FirmwareBuildView {
  return { version: row.version, sizeBytes: row.size_bytes, sha256: row.sha256, uploadedAt: row.uploaded_at };
}

export function firmwareBucket(env: unknown): R2Bucket | null {
  const bucket = (env as { FIRMWARE?: Partial<R2Bucket> } | null)?.FIRMWARE;
  return bucket && typeof bucket.put === "function" && typeof bucket.delete === "function" ? (bucket as R2Bucket) : null;
}

function missingTable(error: unknown): boolean {
  return /no such table: firmware_(build|catalog)/i.test(String(error));
}

function newestFirst(rows: BuildRow[]): BuildRow[] {
  return rows.sort((a, b) => compareFirmwareVersions(b.version, a.version) ?? 0);
}

async function allRows(env: Env): Promise<BuildRow[]> {
  const rows = await env.CONFIG_DB.prepare(
    "SELECT version, size_bytes, sha256, object_key, status, uploaded_at, updated_at FROM firmware_build",
  ).all<BuildRow>();
  return rows.results;
}

/** Published builds, newest first. Throws when migration 0019 is missing. */
async function listBuilds(env: Env): Promise<FirmwareBuildView[]> {
  return newestFirst((await allRows(env)).filter((row) => row.status === "ready")).map(viewOf);
}

/**
 * The newest published build for the dashboard read, or `undefined` when this Worker cannot hold builds yet (no
 * migration 0019). Never throws for a missing table.
 */
export async function readLatestFirmware(env: Env): Promise<FirmwareBuildView | null | undefined> {
  try {
    return (await listBuilds(env))[0] ?? null;
  } catch (error) {
    if (missingTable(error)) return undefined;
    throw error;
  }
}

async function catalogRevision(env: Env): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT revision FROM firmware_catalog WHERE id = 1").first<{ revision: number }>();
  return row?.revision ?? 0;
}

/**
 * Finishes what an earlier request left half done: bytes of a `deleting` build, and a `staged` upload older than
 * STAGED_STALE_MS. Each ends `deleted` only after its bytes are gone. Safe to run any number of times.
 */
export async function reconcileFirmware(env: Env, bucket: R2Bucket | null, now = Date.now()): Promise<void> {
  if (!bucket) return;
  for (const row of await allRows(env)) {
    const stale = row.status === "staged" && now - Date.parse(row.updated_at) > STAGED_STALE_MS;
    if (row.status !== "deleting" && !stale) continue;
    try {
      await bucket.delete(row.object_key);
    } catch {
      continue;
    }
    await env.CONFIG_DB.prepare("UPDATE firmware_build SET status = 'deleted', updated_at = ? WHERE version = ? AND status = ? AND object_key = ?")
      .bind(new Date(now).toISOString(), row.version, row.status, row.object_key)
      .run();
  }
}

async function readImage(request: Request): Promise<Uint8Array | "too_large"> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > FIRMWARE_LIMITS.maxBytes) return "too_large";
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  // Sized from the declared length when there is one, so a small upload does not reserve the whole cap.
  let image = new Uint8Array(Number.isFinite(declared) && declared > 0 ? declared : 64 * 1024);
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    if (total + next.value.byteLength > FIRMWARE_LIMITS.maxBytes) {
      await reader.cancel();
      return "too_large";
    }
    if (total + next.value.byteLength > image.byteLength) {
      const grown = new Uint8Array(Math.min(FIRMWARE_LIMITS.maxBytes, Math.max(image.byteLength * 2, total + next.value.byteLength)));
      grown.set(image.subarray(0, total));
      image = grown;
    }
    image.set(next.value, total);
    total += next.value.byteLength;
  }
  return image.subarray(0, total);
}

async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Moves the catalog on only if it is still at `expected`, and in the same transaction runs `statement`, which must
 * guard itself with `changes() = 1` (true only right after that bump changed the row).
 */
async function underCatalog(env: Env, expected: number, statement: D1PreparedStatement): Promise<boolean> {
  const [bumped, applied] = await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare("UPDATE firmware_catalog SET revision = revision + 1 WHERE id = 1 AND revision = ?").bind(expected),
    statement,
  ]);
  return (bumped?.meta.changes ?? 0) === 1 && (applied?.meta.changes ?? 0) >= 1;
}

export async function firmwareRoute(request: Request, env: Env, pathname: string, deps: FirmwareDeps): Promise<Response> {
  const caller = await deps.operatorSession(request, env);
  if (!caller) return deps.unauthorized();
  try {
    return await firmwareRouteBody(request, env, pathname, deps, caller.operatorId);
  } catch (error) {
    if (missingTable(error)) return deps.json(envelope({ error: "not_migrated" }), 503);
    throw error;
  }
}

async function firmwareRouteBody(request: Request, env: Env, pathname: string, deps: FirmwareDeps, operatorId: string): Promise<Response> {
  const bucket = firmwareBucket(env);
  if (pathname === "/v0/firmware" && request.method === "GET") {
    await reconcileFirmware(env, bucket);
    const builds = await listBuilds(env);
    return deps.json(envelope({ builds, latest: builds[0] ?? null, uploads: bucket !== null }), 200);
  }
  if (request.method !== "POST") return deps.json(envelope({ error: "not_found" }), 404);
  if (!deps.mutationAllowed(request, env)) return deps.unauthorized();

  const remove = pathname.match(/^\/v0\/firmware\/([^/]{1,48})\/delete$/);
  if (remove) return await deleteBuild(env, bucket, decodeURIComponent(remove[1] ?? ""), deps);
  if (pathname !== "/v0/firmware") return deps.json(envelope({ error: "not_found" }), 404);
  return await uploadBuild(request, env, bucket, operatorId, deps);
}

async function uploadBuild(request: Request, env: Env, bucket: R2Bucket | null, operatorId: string, deps: FirmwareDeps): Promise<Response> {
  const claimed = new URL(request.url).searchParams.get("version");
  if (claimed !== null && !isOrderableFirmwareVersion(claimed)) return deps.json(envelope({ error: "invalid_version" }), 400);
  if (!bucket) return deps.json(envelope({ error: "not_configured" }), 503);
  const image = await readImage(request);
  if (image === "too_large") return deps.json(envelope({ error: "firmware_too_large", maxBytes: FIRMWARE_LIMITS.maxBytes }), 413);
  if (image.byteLength < FIRMWARE_LIMITS.minBytes) return deps.json(envelope({ error: "firmware_too_small" }), 400);
  const checked = await checkFirmwareImage(image);
  if (!checked.ok) return deps.json(envelope({ error: checked.error }), 400);
  // Every kit refuses an unsigned update, so the Worker does not publish one, nor one its signer did not sign.
  if (!checked.signed) return deps.json(envelope({ error: "firmware_unsigned", version: checked.version }), 400);
  const trust = await verifyFirmwareSignature(image, signingKey(env));
  if (trust === "no_key") return deps.json(envelope({ error: "signing_key_not_configured" }), 503);
  if (trust !== "trusted") return deps.json(envelope({ error: "untrusted_signature", version: checked.version }), 400);
  const version = checked.version;
  if (!isOrderableFirmwareVersion(version)) return deps.json(envelope({ error: "invalid_version", version }), 400);
  if (claimed !== null && claimed !== version) return deps.json(envelope({ error: "version_mismatch", version }), 400);
  const sha256 = await sha256Of(image);

  await reconcileFirmware(env, bucket);
  const nonce = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  // A random part, so a refused or cleaned-up upload can never remove the bytes of one that won.
  const objectKey = `firmware/${version}-${nonce}.bin`;
  const uploadedAt = new Date().toISOString();

  let staged = false;
  for (let attempt = 0; attempt < CATALOG_ATTEMPTS && !staged; attempt += 1) {
    const revision = await catalogRevision(env);
    const rows = await allRows(env);
    const same = rows.find((row) => row.version === version);
    if (same && same.status !== "deleted") return deps.json(envelope({ error: "version_not_newer", latest: version }), 409);
    // A version once uploaded keeps its bytes: it may come back only with the same SHA-256.
    if (same && same.sha256 !== sha256) return deps.json(envelope({ error: "version_reused", version }), 409);
    // Staged uploads count, so two uploads at once cannot both be "newest".
    const live = rows.filter((row) => row.status === "staged" || row.status === "ready");
    const latest = latestFirmwareVersion(live.map((row) => row.version));
    if (latest !== null && (compareFirmwareVersions(version, latest) ?? 0) <= 0) {
      return deps.json(envelope({ error: "version_not_newer", latest }), 409);
    }
    if (rows.filter((row) => row.status !== "deleted").length >= FIRMWARE_LIMITS.maxBuilds) {
      return deps.json(envelope({ error: "too_many_builds" }), 409);
    }
    staged = await underCatalog(
      env,
      revision,
      env.CONFIG_DB.prepare(
        `INSERT INTO firmware_build (version, size_bytes, sha256, object_key, status, uploaded_at, uploaded_by, updated_at)
         SELECT ?, ?, ?, ?, 'staged', ?, ?, ? WHERE changes() = 1
         ON CONFLICT (version) DO UPDATE SET size_bytes = excluded.size_bytes, object_key = excluded.object_key,
           status = 'staged', uploaded_at = excluded.uploaded_at, uploaded_by = excluded.uploaded_by, updated_at = excluded.updated_at
         WHERE firmware_build.status = 'deleted' AND firmware_build.sha256 = excluded.sha256`,
      ).bind(version, image.byteLength, sha256, objectKey, uploadedAt, operatorId, uploadedAt),
    );
  }
  if (!staged) return deps.json(envelope({ error: "busy" }), 409);

  try {
    await bucket.put(objectKey, image, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { version, sha256 },
    });
  } catch {
    // Nothing was published. The staged row is retired now, or by the next cleanup if this write fails too.
    await env.CONFIG_DB.prepare("UPDATE firmware_build SET status = 'deleting', updated_at = ? WHERE version = ? AND object_key = ? AND status = 'staged'")
      .bind(new Date().toISOString(), version, objectKey)
      .run()
      .catch(() => undefined);
    await reconcileFirmware(env, bucket).catch(() => undefined);
    return deps.json(envelope({ error: "store_failed" }), 503);
  }
  const published = await env.CONFIG_DB.prepare(
    "UPDATE firmware_build SET status = 'ready', updated_at = ? WHERE version = ? AND object_key = ? AND status = 'staged'",
  )
    .bind(new Date().toISOString(), version, objectKey)
    .run();
  if ((published.meta.changes ?? 0) !== 1) return deps.json(envelope({ error: "store_failed" }), 503);
  await deps.note(env, "firmware_uploaded");
  const build: FirmwareBuildView = { version, sizeBytes: image.byteLength, sha256, uploadedAt };
  return deps.json(envelope({ build, latest: (await listBuilds(env))[0] ?? build }), 201);
}

async function deleteBuild(env: Env, bucket: R2Bucket | null, version: string, deps: FirmwareDeps): Promise<Response> {
  if (!isOrderableFirmwareVersion(version)) return deps.json(envelope({ error: "invalid_version" }), 400);
  let row: BuildRow | undefined;
  let unpublished = false;
  for (let attempt = 0; attempt < CATALOG_ATTEMPTS && !unpublished; attempt += 1) {
    const revision = await catalogRevision(env);
    row = (await allRows(env)).find((item) => item.version === version && item.status === "ready");
    if (!row) return deps.json(envelope({ error: "not_found" }), 404);
    // Unpublished first: the dashboard never offers a build whose bytes are being removed.
    unpublished = await underCatalog(
      env,
      revision,
      env.CONFIG_DB.prepare("UPDATE firmware_build SET status = 'deleting', updated_at = ? WHERE version = ? AND status = 'ready' AND changes() = 1").bind(
        new Date().toISOString(),
        version,
      ),
    );
  }
  if (!unpublished) return deps.json(envelope({ error: "busy" }), 409);
  await reconcileFirmware(env, bucket);
  const left = await env.CONFIG_DB.prepare("SELECT status FROM firmware_build WHERE version = ?").bind(version).first<{ status: Status }>();
  await deps.note(env, "firmware_deleted");
  const builds = await listBuilds(env);
  return deps.json(envelope({ deleted: version, latest: builds[0] ?? null, cleanupPending: left?.status !== "deleted" }), 200);
}

/**
 * `POST /v0/kits/:kitId/firmware/update`: offers the newest published build to one phone. The phone, not the Worker,
 * decides when it is safe (on-hook and idle) and whether the build's signature is one it trusts.
 */
export async function kitFirmwareUpdateRoute(request: Request, env: Env, kitId: string, deps: FirmwareDeps): Promise<Response> {
  if (request.method !== "POST") return deps.json(envelope({ error: "not_found" }), 404);
  const caller = await deps.operatorSession(request, env);
  if (!caller) return deps.unauthorized();
  if (!deps.mutationAllowed(request, env)) return deps.unauthorized();
  let latest: BuildRow | null;
  try {
    latest = newestFirst((await allRows(env)).filter((row) => row.status === "ready"))[0] ?? null;
    await env.CONFIG_DB.prepare("SELECT kit_id FROM firmware_grant LIMIT 1").first();
  } catch (error) {
    if (missingTable(error) || /no such table: firmware_grant/i.test(String(error))) return deps.json(envelope({ error: "not_migrated" }), 503);
    throw error;
  }
  const kit = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind(kitId).first<{ kit_id: string }>();
  if (!kit) return deps.json(envelope({ error: "not_found" }), 404);
  if (!latest) return deps.json(envelope({ error: "no_build" }), 404);
  // Grants that ran out are of no use to anyone.
  await env.CONFIG_DB.prepare("DELETE FROM firmware_grant WHERE expires_at <= ?").bind(Date.now()).run();

  // The stored bytes are checked again, against today's signing key: a build uploaded before signatures were
  // checked, or signed by a key since replaced, is never sent.
  const bucket = firmwareBucket(env);
  if (!bucket) return deps.json(envelope({ error: "not_configured" }), 503);
  const object = await bucket.get(latest.object_key);
  if (!object) return deps.json(envelope({ error: "build_not_trusted", version: latest.version }), 409);
  const bytes = new Uint8Array(await object.arrayBuffer());
  const checked = await checkFirmwareImage(bytes);
  const trust = checked.ok && checked.signed && checked.version === latest.version ? await verifyFirmwareSignature(bytes, signingKey(env)) : "untrusted";
  if (trust === "no_key") return deps.json(envelope({ error: "signing_key_not_configured" }), 503);
  if (trust !== "trusted" || bytes.byteLength !== latest.size_bytes || (await sha256Of(bytes)) !== latest.sha256) {
    return deps.json(envelope({ error: "build_not_trusted", version: latest.version }), 409);
  }

  // The download grant first: the kit may ask for the bytes the moment the offer reaches it.
  const credential = await env.CONFIG_DB.prepare(
    "SELECT generation FROM kit_credential WHERE kit_id = ? AND revoked_at IS NULL ORDER BY generation DESC LIMIT 1",
  )
    .bind(kitId)
    .first<{ generation: number }>();
  if (!credential) return deps.json(envelope({ error: "offline", kitId }), 409);
  // The kit's turn writes the download grant just before it sends the offer (offerDeviceFirmware), so offers for
  // one kit never interleave and one that is not sent leaves the grant as it was.
  const offered = await env.KIT_PRESENCE.getByName(kitId).operatorOfferFirmware(kitId, latest.version, latest.size_bytes, {
    credentialGeneration: credential.generation,
    expiresAt: Date.now() + FIRMWARE_GRANT_MS,
  });
  if (!offered.ok) {
    if (offered.error === "unauthorized") return deps.unauthorized();
    return deps.json(envelope({ error: offered.error, kitId, ...(offered.reported ? { reported: offered.reported } : {}) }), 409);
  }
  return deps.json(envelope({ kitId, version: latest.version, from: offered.reported }), 202);
}

/** Lets a pipe run on with the response; its failure ends the response short, which the kit sees as a failed download. */
function ctxless(piping: Promise<void>): void {
  piping.catch(() => undefined);
}

/**
 * `GET /v0/device/firmware/:version`: a kit downloading a published build with its device credential. Same checks
 * as the device socket before any lookup: no browser origin, the per-address lookup budget, a live credential.
 */
export async function deviceFirmwareRoute(request: Request, env: Env, version: string, deps: DeviceFirmwareDeps): Promise<Response> {
  const notFound = () => deps.json(envelope({ error: "not_found" }), 404);
  if (request.method !== "GET") return notFound();
  if (request.headers.get("origin")) return deps.unauthorized();
  if (!deps.deviceLookupAllowed(request.headers.get("cf-connecting-ip") ?? "local")) {
    return deps.json(envelope({ error: "rate_limited" }), 429);
  }
  const credential = await deps.kitForBearer(env, request);
  if (!credential) return deps.unauthorized();
  if (!isOrderableFirmwareVersion(version)) return notFound();
  // Only the build this kit was offered, to the credential it had then, until the grant runs out.
  let grant: { version: string; credential_generation: number; expires_at: number } | null;
  try {
    grant = await env.CONFIG_DB.prepare(
      "SELECT version, credential_generation, expires_at FROM firmware_grant WHERE kit_id = ? AND version = ?",
    )
      .bind(credential.kitId, version)
      .first<{ version: string; credential_generation: number; expires_at: number }>();
  } catch (error) {
    if (/no such table: firmware_grant/i.test(String(error))) return notFound();
    throw error;
  }
  if (!grant || grant.version !== version || grant.credential_generation !== credential.generation || grant.expires_at <= Date.now()) {
    return notFound();
  }
  const bucket = firmwareBucket(env);
  if (!bucket) return deps.json(envelope({ error: "not_configured" }), 503);
  let row: BuildRow | undefined;
  try {
    row = (await allRows(env)).find((item) => item.version === version && item.status === "ready");
  } catch (error) {
    if (missingTable(error)) return notFound();
    throw error;
  }
  if (!row) return notFound();
  const object = await bucket.get(row.object_key);
  if (!object || object.size !== row.size_bytes) return notFound();
  // A body of known length goes out with Content-Length, never chunked: the kit reads exactly the offered size and
  // refuses a chunked answer.
  const sized = new FixedLengthStream(row.size_bytes);
  ctxless(object.body.pipeTo(sized.writable));
  return new Response(sized.readable, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(row.size_bytes),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
