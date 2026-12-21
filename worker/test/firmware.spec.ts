import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";
import migration6 from "../backend/migrations/0006_flow_publication.sql?raw";
import migration7 from "../backend/migrations/0007_r7_login_and_flow_storage.sql?raw";
import migration8 from "../backend/migrations/0008_group_settings.sql?raw";
import migration9 from "../backend/migrations/0009_capture_switch.sql?raw";
import migration10 from "../backend/migrations/0010_ai_opt_in_needs_provider_terms.sql?raw";
import migration18 from "../backend/migrations/0018_kit_firmware_version.sql?raw";
import migration19 from "../backend/migrations/0019_firmware_builds.sql?raw";
import worker from "../backend/src/index";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { FIRMWARE_LIMITS, compareFirmwareVersions, firmwareBehind, isOrderableFirmwareVersion, latestFirmwareVersion } from "../shared/contracts/firmware";
import { checkFirmwareImage, crc32, signatureBlockKey, verifyFirmwareSignature } from "../backend/src/firmware-image";
import { publicKeyA, signedByA, signedByB } from "./firmware-espsecure-fixture";
import { makeSigningKey, signImage, type SignatureFault, type SigningKey } from "./firmware-signing";
import { STAGED_STALE_MS } from "../backend/src/http/firmware";

/* OTA step 2: uploading firmware builds, and "update available" on the dashboard read. */

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
let cookie = "";
let signer: SigningKey;
let stranger: SigningKey;

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function fromBase64Url(value: string): Uint8Array {
  return fromBase64(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4));
}

function pemToDer(pem: string): Uint8Array {
  return fromBase64(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""));
}

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements: string[] = [];
  let current = "";
  let trigger = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!current && !trimmed) continue;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) trigger = true;
    current = current ? `${current}\n${line}` : line;
    if (trigger) {
      if (/^END\s*;?$/i.test(trimmed)) {
        statements.push(current.trim().replace(/;\s*$/, ""));
        current = "";
        trigger = false;
      }
      continue;
    }
    if (trimmed.endsWith(";")) {
      statements.push(current.trim().replace(/;\s*$/, ""));
      current = "";
    }
  }
  if (current.trim()) statements.push(current.trim().replace(/;\s*$/, ""));
  for (const statement of statements) if (statement.trim()) await env.CONFIG_DB.prepare(statement).run();
}

async function workerFetch(path: string, init?: RequestInit, envOverride: Partial<typeof env> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const configured = { ...env, FIRMWARE_SIGNING_KEY: signer.pem, ...envOverride } as typeof env;
  const response = await worker.fetch(new Request(`https://operators.invalid${path}`, init), configured, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function post(path: string, body: unknown, headers: Record<string, string | null> = {}): Promise<Response> {
  const sent: Record<string, string> = { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie };
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) delete sent[name];
    else sent[name] = value;
  }
  return workerFetch(path, { method: "POST", headers: sent, body: JSON.stringify(body) });
}

/**
 * A synthetic ESP-IDF app image: header, a first segment holding `esp_app_desc_t`, a second data segment, the
 * checksum, (by default) the appended SHA-256, and (by default) a real RSA-PSS signature sector by this file's test
 * key, laid out as espsecure.py sign_data --version 2 writes it. Options break one thing at a time.
 */
async function image(
  version: string,
  options: {
    chip?: number;
    project?: string;
    descMagic?: number;
    filler?: number;
    size?: number;
    hash?: boolean;
    signature?: SignatureFault | "none";
    key?: SigningKey;
  } = {},
): Promise<Uint8Array> {
  const desc = new Uint8Array(256);
  const view = new DataView(desc.buffer);
  view.setUint32(0, options.descMagic ?? 0xabcd5432, true);
  desc.set(new TextEncoder().encode(version), 16);
  desc.set(new TextEncoder().encode(options.project ?? "yada_yada_kit"), 48);
  const data = new Uint8Array(options.size ?? 4096);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 31 + (options.filler ?? 7)) & 0xff;
  const segments = [desc, data];
  const parts: number[] = [];
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = segments.length;
  new DataView(header.buffer).setUint16(12, options.chip ?? 9, true);
  header[23] = options.hash === false ? 0 : 1;
  parts.push(...header);
  let checksum = 0xef;
  for (const segment of segments) {
    const segmentHeader = new Uint8Array(8);
    new DataView(segmentHeader.buffer).setUint32(0, 0x3c000020, true);
    new DataView(segmentHeader.buffer).setUint32(4, segment.length, true);
    parts.push(...segmentHeader, ...segment);
    for (const byte of segment) checksum ^= byte;
  }
  while ((parts.length + 1) % 16 !== 0) parts.push(0);
  parts.push(checksum);
  let bytes = new Uint8Array(parts);
  if (options.hash !== false) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const whole = new Uint8Array(bytes.length + 32);
    whole.set(bytes);
    whole.set(digest, bytes.length);
    bytes = whole;
  }
  const signature = options.signature ?? "good";
  if (signature === "none") return bytes;
  return signImage(bytes, options.key ?? signer, signature);
}

function upload(bytes: Uint8Array, query = "", headers: Record<string, string | null> = {}, envOverride: Partial<typeof env> = {}): Promise<Response> {
  const sent: Record<string, string> = { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/octet-stream", cookie };
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) delete sent[name];
    else sent[name] = value;
  }
  return workerFetch(`/v0/firmware${query}`, { method: "POST", headers: sent, body: bytes }, envOverride);
}

async function uploadVersion(version: string, options: Parameters<typeof image>[1] = {}): Promise<Response> {
  return upload(await image(version, options));
}

type Build = { version: string; sizeBytes: number; sha256: string; uploadedAt: string };
type DashboardKit = { kitId: string; firmware: { version: string | null; reportedAt: string | null; updateAvailable: boolean } | null };

async function builds(envOverride: Partial<typeof env> = {}): Promise<{ builds: Build[]; latest: Build | null; uploads: boolean }> {
  return (await (await workerFetch("/v0/firmware", { headers: { cookie } }, envOverride)).json()) as { builds: Build[]; latest: Build | null; uploads: boolean };
}

async function dashboard(): Promise<{ firmwareBuilds?: boolean; firmwareLatest?: Build | null; kits: DashboardKit[] }> {
  return (await (await workerFetch("/v0/dashboard", { headers: { cookie } })).json()) as { firmwareBuilds?: boolean; firmwareLatest?: Build | null; kits: DashboardKit[] };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function rowOf(version: string): Promise<{ status: string; object_key: string; sha256: string } | null> {
  return env.CONFIG_DB.prepare("SELECT status, object_key, sha256 FROM firmware_build WHERE version = ?").bind(version).first();
}

const bucket = () => (env as unknown as { FIRMWARE: R2Bucket }).FIRMWARE;

/** The real bucket, except the named operation throws. */
function failing(operation: "put" | "delete"): Partial<typeof env> {
  const real = bucket();
  return {
    FIRMWARE: {
      put: operation === "put" ? async () => Promise.reject(new Error("r2 down")) : real.put.bind(real),
      delete: operation === "delete" ? async () => Promise.reject(new Error("r2 down")) : real.delete.bind(real),
      get: real.get.bind(real),
    } as unknown as R2Bucket,
  } as Partial<typeof env>;
}

beforeAll(async () => {
  signer = await makeSigningKey();
  stranger = await makeSigningKey();
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration18]) {
    await applySql(sql);
  }
  const setup = await workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(setup.status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
  expect(logged.status).toBe(200);
  cookie = (logged.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit_group (group_id, display_name, ring_policy) VALUES ('group_fw', 'Firmware room', 'all_idle_kits')").run();
  for (const kitId of ["kit_old", "kit_current", "kit_silent", "kit_odd"]) {
    await env.CONFIG_DB.prepare("INSERT OR IGNORE INTO kit (kit_id, display_name, group_id) VALUES (?, ?, 'group_fw')").bind(kitId, kitId).run();
  }
  const report = (kitId: string, version: string) =>
    env.CONFIG_DB.prepare("UPDATE kit SET firmware_version = ?, firmware_reported_at = '2026-11-28T00:00:00.000Z' WHERE kit_id = ?").bind(version, kitId).run();
  await report("kit_old", "1.0.0");
  await report("kit_current", "1.2.0");
  // Passes kit_info, but a leading-zero tag part cannot be ordered: never "behind".
  await report("kit_odd", "1.0.0-rc.01");
});

describe("firmware version order", () => {
  it("orders versions the semantic-versioning way, exactly", () => {
    const ordered = [
      // 9007199254740992 and …993 are the same JavaScript number; compared as numbers they would tie.
      "0.1.0", "0.1.1", "0.9.0", "0.10.0", "1.0.0-9007199254740992", "1.0.0-9007199254740993", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11",
      "1.0.0-rc.1", "1.0.0", "2.0.0",
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compareFirmwareVersions(ordered[i] ?? "", ordered[i + 1] ?? ""), `${ordered[i]} < ${ordered[i + 1]}`).toBeLessThan(0);
      expect(compareFirmwareVersions(ordered[i + 1] ?? "", ordered[i] ?? "")).toBeGreaterThan(0);
    }
    expect(compareFirmwareVersions("1.2.3", "1.2.3")).toBe(0);
    for (const odd of ["1.0.0-rc.01", "1.0.0-rc..1", "1.0.0-.rc", "1.0.0-rc."]) {
      expect(isOrderableFirmwareVersion(odd), odd).toBe(false);
      expect(compareFirmwareVersions(odd, "1.0.0")).toBeNull();
    }
    expect(latestFirmwareVersion(["1.0.0", "1.10.0", "1.9.9", "9.0.0-rc.01"])).toBe("1.10.0");
    expect(latestFirmwareVersion([])).toBeNull();
    expect(firmwareBehind("1.0.0", "1.1.0")).toBe(true);
    expect(firmwareBehind("1.1.0", "1.1.0")).toBe(false);
    expect(firmwareBehind("1.2.0", "1.1.0")).toBe(false);
    expect(firmwareBehind(null, "1.1.0")).toBe(false);
    expect(firmwareBehind("1.0.0", null)).toBe(false);
    expect(firmwareBehind("1.0.0-rc.01", "1.1.0")).toBe(false);
  });
});

describe("firmware image check", () => {
  it("accepts a whole ESP32-S3 kit image and reads its version", async () => {
    expect(await checkFirmwareImage(await image("1.2.0"))).toEqual({ ok: true, version: "1.2.0", projectName: "yada_yada_kit", signed: true });
    expect(await checkFirmwareImage(await image("1.2.0", { hash: false }))).toMatchObject({ ok: true, signed: true });
    expect(await checkFirmwareImage(await image("1.2.0", { signature: "none" }))).toEqual({ ok: true, version: "1.2.0", projectName: "yada_yada_kit", signed: false });
  });

  it("computes CRC-32 the way zlib does", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  it("refuses a signature sector that is malformed, does not cover the image, or has bytes after it", async () => {
    for (const kind of ["bad_crc", "bad_digest", "bad_magic", "extra_bytes"] as const) {
      expect(await checkFirmwareImage(await image("1.2.0", { signature: kind })), kind).toEqual({ ok: false, error: "bad_signature" });
    }
    // A good sector over other bytes: the image was changed after it was signed.
    const tampered = await image("1.2.0");
    tampered[tampered.length - 4096 - 1] = 0x00;
    expect(await checkFirmwareImage(tampered)).toEqual({ ok: false, error: "bad_signature" });
    // Trailing bytes that are not a signature sector.
    const unsigned = await image("1.2.0", { signature: "none" });
    const junk = new Uint8Array(unsigned.length + 100);
    junk.set(unsigned);
    expect(await checkFirmwareImage(junk)).toEqual({ ok: false, error: "bad_signature" });
  });

  it("trusts only a signature by the configured key, over exactly these bytes", async () => {
    const good = await image("1.2.0");
    expect(await verifyFirmwareSignature(good, signer.pem)).toBe("trusted");
    // Well-formed sector, wrong RSA signature: the image check cannot tell, the key check can.
    const forged = await image("1.2.0", { signature: "bad_signature" });
    expect(await checkFirmwareImage(forged)).toMatchObject({ ok: true, signed: true });
    expect(await verifyFirmwareSignature(forged, signer.pem)).toBe("untrusted");
    // Signed properly, by someone else's key.
    const theirs = await image("1.2.0", { key: stranger });
    expect(await checkFirmwareImage(theirs)).toMatchObject({ ok: true, signed: true });
    expect(await verifyFirmwareSignature(theirs, signer.pem)).toBe("untrusted");
    expect(await verifyFirmwareSignature(theirs, stranger.pem)).toBe("trusted");
    // A stranger's well-formed block carrying our whole public key, but their signature.
    const swapped = theirs.slice();
    const at = swapped.length - 4096;
    swapped.set(signer.blockKey, at + 36);
    new DataView(swapped.buffer).setUint32(at + 1196, crc32(swapped.subarray(at, at + 1196)), true);
    expect(await checkFirmwareImage(swapped)).toMatchObject({ ok: true, signed: true });
    expect(await verifyFirmwareSignature(swapped, signer.pem)).toBe("untrusted");
    // Our modulus and exponent with a different rinv: the key part's digest differs, as it does on the kit.
    const halfKey = (await image("1.2.0")).slice();
    const block = halfKey.length - 4096;
    halfKey[block + 424] = (halfKey[block + 424] ?? 0) ^ 0x01;
    new DataView(halfKey.buffer).setUint32(block + 1196, crc32(halfKey.subarray(block, block + 1196)), true);
    expect(await verifyFirmwareSignature(halfKey, signer.pem)).toBe("untrusted");
    // Only block 0 counts, as on the kit: a good signature in block 1 is refused outright.
    const second = (await image("1.2.0")).slice();
    const sector = second.length - 4096;
    second.copyWithin(sector + 1216, sector, sector + 1216);
    second.fill(0xff, sector, sector + 1216);
    expect(await checkFirmwareImage(second)).toEqual({ ok: false, error: "bad_signature" });
    expect(await verifyFirmwareSignature(second, signer.pem)).toBe("untrusted");
    for (const missing of ["", undefined, "not a key", "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"]) {
      expect(await verifyFirmwareSignature(good, missing), String(missing)).toBe("no_key");
    }
  });

  it("reads espsecure.py's own output the way a kit does", async () => {
    const byA = fromBase64(signedByA);
    const byB = fromBase64(signedByB);
    expect(await checkFirmwareImage(byA)).toEqual({ ok: true, version: "1.9.0", projectName: "yada_yada_kit", signed: true });
    expect(await verifyFirmwareSignature(byA, publicKeyA)).toBe("trusted");
    expect(await verifyFirmwareSignature(byB, publicKeyA)).toBe("untrusted");
    // The key part this Worker computes from the PEM is byte for byte the one espsecure.py wrote.
    const key = await crypto.subtle.importKey("spki", pemToDer(publicKeyA), { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]);
    const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    const at = byA.length - 4096;
    expect(signatureBlockKey(fromBase64Url(jwk.n ?? ""), 65537)).toEqual(byA.slice(at + 36, at + 812));
    const flipped = byA.slice();
    flipped[100] = (flipped[100] ?? 0) ^ 0x01;
    expect(await verifyFirmwareSignature(flipped, publicKeyA)).toBe("untrusted");
  });

  it("refuses another chip, another project, a bootloader, and truncated or corrupt images", async () => {
    const good = await image("1.2.0", { signature: "none" });
    expect(await checkFirmwareImage(await image("1.2.0", { chip: 0 }))).toEqual({ ok: false, error: "wrong_chip" });
    expect(await checkFirmwareImage(await image("1.2.0", { chip: 5 }))).toEqual({ ok: false, error: "wrong_chip" });
    expect(await checkFirmwareImage(await image("1.2.0", { project: "someone_else" }))).toEqual({ ok: false, error: "not_kit_firmware" });
    // A bootloader image has the same header but no app description.
    expect(await checkFirmwareImage(await image("1.2.0", { descMagic: 0 }))).toEqual({ ok: false, error: "not_kit_firmware" });
    expect(await checkFirmwareImage(good.subarray(0, good.length - 40))).toEqual({ ok: false, error: "firmware_truncated" });
    expect(await checkFirmwareImage(good.subarray(0, 2000))).toEqual({ ok: false, error: "firmware_truncated" });
    const flipped = good.slice();
    flipped[600] = (flipped[600] ?? 0) ^ 0xff;
    expect(await checkFirmwareImage(flipped)).toEqual({ ok: false, error: "firmware_corrupt" });
    const badHash = good.slice();
    badHash[badHash.length - 1] = (badHash[badHash.length - 1] ?? 0) ^ 0x01;
    expect(await checkFirmwareImage(badHash)).toEqual({ ok: false, error: "firmware_corrupt" });
    const notImage = good.slice();
    notImage[0] = 0x7f;
    expect(await checkFirmwareImage(notImage)).toEqual({ ok: false, error: "not_esp_image" });
    expect(await checkFirmwareImage(await image(""))).toEqual({ ok: false, error: "no_version" });
  });
});

describe("firmware builds", () => {
  it("reports no builds and says nothing about updates before migration 0019", async () => {
    const before = await dashboard();
    expect(before.firmwareBuilds).toBe(false);
    expect(before).not.toHaveProperty("firmwareLatest");
    expect(before.kits.find((kit) => kit.kitId === "kit_old")?.firmware).toEqual({
      version: "1.0.0",
      reportedAt: "2026-11-28T00:00:00.000Z",
      updateAvailable: false,
      takesUpdates: true,
      update: null,
    });
    expect((await uploadVersion("1.1.0")).status).toBe(503);
    await applySql(migration19);
  });

  beforeEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM firmware_build").run().catch(() => undefined);
  });

  it("needs a signed-in operator and the browser mutation check", async () => {
    const bytes = await image("1.1.0");
    expect((await workerFetch("/v0/firmware")).status).toBe(401);
    expect((await upload(bytes, "", { cookie: null })).status).toBe(401);
    expect((await upload(bytes, "", { [CSRF_HEADER]: null })).status).toBe(401);
    expect((await upload(bytes, "", { origin: "https://evil.invalid" })).status).toBe(401);
    expect((await builds()).builds).toEqual([]);
  });

  it("stores an upload with its checksum, takes the version from the image, and marks the newest one latest", async () => {
    const bytes = await image("1.1.0", { size: 8192 });
    const response = await upload(bytes);
    expect(response.status).toBe(201);
    const body = (await response.json()) as { build: Build; latest: Build };
    expect(body.build).toMatchObject({ version: "1.1.0", sizeBytes: bytes.length, sha256: await sha256Hex(bytes) });
    expect(body.latest.version).toBe("1.1.0");
    const row = await rowOf("1.1.0");
    expect(row?.status).toBe("ready");
    const stored = await bucket().get(row?.object_key ?? "");
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);
    expect(stored!.customMetadata).toEqual({ version: "1.1.0", sha256: body.build.sha256 });

    expect((await uploadVersion("1.3.0-rc.1")).status).toBe(201);
    const listed = await builds();
    expect(listed.uploads).toBe(true);
    expect(listed.builds.map((build) => build.version)).toEqual(["1.3.0-rc.1", "1.1.0"]);
    expect(listed.latest?.version).toBe("1.3.0-rc.1");
  });

  it("refuses a version label that does not match the image, an older or equal version, and a bad image", async () => {
    const mislabeled = await upload(await image("1.4.0"), "?version=1.5.0");
    expect(mislabeled.status).toBe(400);
    expect(await mislabeled.json()).toMatchObject({ error: "version_mismatch", version: "1.4.0" });
    expect((await upload(await image("1.4.0"), "?version=1.4.0")).status).toBe(201);
    for (const version of ["1.4.0", "1.3.9", "1.4.0-rc.9"]) {
      const refused = await uploadVersion(version);
      expect(refused.status, version).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "version_not_newer", latest: "1.4.0" });
    }
    expect(await (await uploadVersion("v1.5.0")).json()).toMatchObject({ error: "invalid_version" });
    expect(await (await uploadVersion("1.5.0-rc.01")).json()).toMatchObject({ error: "invalid_version" });
    expect(await (await uploadVersion("1.5.0", { chip: 0 })).json()).toMatchObject({ error: "wrong_chip" });
    expect(await (await uploadVersion("1.5.0", { project: "other" })).json()).toMatchObject({ error: "not_kit_firmware" });
    // Every kit refuses an unsigned update, so the Worker refuses to publish one.
    const unsigned = await uploadVersion("1.5.0", { signature: "none" });
    expect(unsigned.status).toBe(400);
    expect(await unsigned.json()).toMatchObject({ error: "firmware_unsigned", version: "1.5.0" });
    expect(await (await uploadVersion("1.5.0", { signature: "bad_digest" })).json()).toMatchObject({ error: "bad_signature" });
    const forged = await uploadVersion("1.5.0", { signature: "bad_signature" });
    expect(forged.status).toBe(400);
    expect(await forged.json()).toMatchObject({ error: "untrusted_signature", version: "1.5.0" });
    expect(await (await uploadVersion("1.5.0", { key: stranger })).json()).toMatchObject({ error: "untrusted_signature" });
    const noKey = await upload(await image("1.5.0"), "", {}, { FIRMWARE_SIGNING_KEY: "" } as Partial<typeof env>);
    expect(noKey.status).toBe(503);
    expect(await noKey.json()).toMatchObject({ error: "signing_key_not_configured" });
    expect(await (await upload(new Uint8Array(FIRMWARE_LIMITS.minBytes - 1))).json()).toMatchObject({ error: "firmware_too_small" });
    const big = await upload(new Uint8Array(FIRMWARE_LIMITS.maxBytes + 1));
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: "firmware_too_large" });
    expect((await builds()).builds.map((build) => build.version)).toEqual(["1.4.0"]);
  });

  it("marks only kits that reported an older, orderable version as having an update", async () => {
    let read = await dashboard();
    expect(read.firmwareBuilds).toBe(true);
    expect(read.firmwareLatest).toBeNull();
    expect(read.kits.every((kit) => kit.firmware?.updateAvailable === false)).toBe(true);

    expect((await uploadVersion("1.2.0")).status).toBe(201);
    read = await dashboard();
    expect(read.firmwareLatest?.version).toBe("1.2.0");
    const flags = Object.fromEntries(read.kits.map((kit) => [kit.kitId, kit.firmware?.updateAvailable]));
    expect(flags).toMatchObject({ kit_old: true, kit_current: false, kit_silent: false, kit_odd: false });
  });

  it("lets exactly one of two uploads of the same version through", async () => {
    const [a, b] = await Promise.all([uploadVersion("2.0.0", { filler: 1 }), uploadVersion("2.0.0", { filler: 2 })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await builds()).builds.map((build) => build.version)).toEqual(["2.0.0"]);
  });

  it("never lets a version come back with different bytes", async () => {
    const first = await image("2.1.0", { filler: 1 });
    expect((await upload(first)).status).toBe(201);
    expect((await post("/v0/firmware/2.1.0/delete", {})).status).toBe(200);
    expect((await rowOf("2.1.0"))?.status).toBe("deleted");
    const reused = await uploadVersion("2.1.0", { filler: 2 });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: "version_reused" });
    // The same bytes may be published again.
    expect((await upload(first)).status).toBe(201);
  });

  it("unpublishes before removing bytes, and finishes a delete whose bytes could not be removed", async () => {
    expect((await uploadVersion("1.1.0")).status).toBe(201);
    expect((await uploadVersion("1.2.0")).status).toBe(201);
    const key = (await rowOf("1.2.0"))?.object_key ?? "";
    const stuck = await workerFetch("/v0/firmware/1.2.0/delete", { method: "POST", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie }, body: "{}" }, failing("delete"));
    expect(stuck.status).toBe(200);
    expect(await stuck.json()).toMatchObject({ deleted: "1.2.0", latest: { version: "1.1.0" }, cleanupPending: true });
    // Already off the list and the dashboard, though the bytes are still there.
    expect((await rowOf("1.2.0"))?.status).toBe("deleting");
    expect((await dashboard()).firmwareLatest?.version).toBe("1.1.0");
    expect(await bucket().get(key)).not.toBeNull();
    // The next request with a working bucket finishes it.
    expect((await builds()).builds.map((build) => build.version)).toEqual(["1.1.0"]);
    expect((await rowOf("1.2.0"))?.status).toBe("deleted");
    expect(await bucket().get(key)).toBeNull();
    expect((await post("/v0/firmware/1.2.0/delete", {})).status).toBe(404);
    expect((await post("/v0/firmware/1.1.0/delete", {}, { [CSRF_HEADER]: null })).status).toBe(401);
  });

  it("publishes nothing when the bytes cannot be stored, and the same build can be retried", async () => {
    const bytes = await image("3.0.0");
    const failed = await upload(bytes, "", {}, failing("put"));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: "store_failed" });
    expect((await builds()).builds).toEqual([]);
    expect((await dashboard()).firmwareLatest).toBeNull();
    expect((await upload(bytes)).status).toBe(201);
    expect((await builds()).latest?.version).toBe("3.0.0");
  });

  it("cleans up an upload left staged, and leaves a fresh one alone", async () => {
    const old = new Date(Date.now() - STAGED_STALE_MS - 60_000).toISOString();
    const fresh = new Date().toISOString();
    for (const [version, at] of [["4.0.0", old], ["4.1.0", fresh]] as const) {
      const key = `firmware/${version}-staged.bin`;
      await bucket().put(key, new Uint8Array([1, 2, 3]));
      await env.CONFIG_DB.prepare(
        "INSERT INTO firmware_build (version, size_bytes, sha256, object_key, status, uploaded_at, uploaded_by, updated_at) VALUES (?, 3, 'x', ?, 'staged', ?, 'op', ?)",
      ).bind(version, key, at, at).run();
    }
    expect((await builds()).builds).toEqual([]);
    expect((await rowOf("4.0.0"))?.status).toBe("deleted");
    expect(await bucket().get("firmware/4.0.0-staged.bin")).toBeNull();
    expect((await rowOf("4.1.0"))?.status).toBe("staged");
    expect(await bucket().get("firmware/4.1.0-staged.bin")).not.toBeNull();
  });
});
