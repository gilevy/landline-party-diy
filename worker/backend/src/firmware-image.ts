/**
 * Checks an uploaded ESP-IDF app image before the Worker stores it, and reads the version from inside it.
 *
 * Layout (ESP-IDF `esp_image_format.h`, `esp_app_format.h`):
 * - 24-byte image header: magic 0xE9, segment count, …, `chip_id` (u16 LE at 12), …, `hash_appended` (byte 23).
 * - `segment_count` segments, each an 8-byte header (load address, data length, both u32 LE) and its data.
 * - Padding so the image so far plus one byte is a multiple of 16, then a checksum byte: 0xEF XOR every byte of
 *   segment data.
 * - With `hash_appended`, a 32-byte SHA-256 of everything before it.
 * - The first segment of an app starts with `esp_app_desc_t`: magic 0xABCD5432 (u32 LE), then `version[32]` at 16
 *   and `project_name[32]` at 48, both NUL-terminated.
 *
 * A signed build (espsecure.py sign_data --version 2, RSA-3072) is followed by a 4096-byte signature sector at the
 * next 4 KiB boundary: up to three 1216-byte blocks, each magic 0xE7, version 0x02, the SHA-256 of everything
 * before the sector at 4, and a CRC-32 of the block's first 1196 bytes at 1196. The Worker checks that structure
 * and the digest. `verifyFirmwareSignature` then checks the RSA-PSS signature (SHA-256, MGF1-SHA-256, 32-byte salt)
 * against the Worker's configured public key: block layout at 36 the modulus (384 bytes, little-endian), at 420
 * the exponent (u32), at 812 the signature (384 bytes, little-endian). The kit checks it again before it installs,
 * against the key its running image was signed with.
 */

export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_APP_DESC_MAGIC = 0xabcd5432;
/** `ESP_CHIP_ID_ESP32S3`. The kit's board is an ESP32-S3 (firmware/esp/sdkconfig.defaults). */
export const ESP32S3_CHIP_ID = 0x0009;
/** `project(...)` in firmware/esp/CMakeLists.txt. */
export const KIT_PROJECT_NAME = "yada_yada_kit";

const HEADER_BYTES = 24;
const SEGMENT_HEADER_BYTES = 8;
const SEGMENT_MAX = 16;
const CHECKSUM_SEED = 0xef;
const HASH_BYTES = 32;
const SECTOR_BYTES = 4096;
const SIG_MAGIC = 0xe7;
const SIG_VERSION_RSA = 0x02;
const SIG_BLOCK_BYTES = 1216;
const SIG_CRC_AT = 1196;
const SIG_DIGEST_AT = 4;
const SIG_BLOCKS = 3;
const RSA_BYTES = 384;
const SIG_N_AT = 36;
const SIG_E_AT = 420;
const SIG_SIGNATURE_AT = 812;

export type FirmwareImageError =
  | "not_esp_image"
  | "wrong_chip"
  | "firmware_truncated"
  | "firmware_corrupt"
  | "not_kit_firmware"
  | "no_version"
  | "bad_signature";

export type FirmwareImageCheck =
  | { ok: true; version: string; projectName: string; signed: boolean }
  | { ok: false; error: FirmwareImageError };

let crcTable: Uint32Array | null = null;

/** CRC-32 as zlib computes it (what espsecure.py writes, and what the kit's ROM checks). */
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * What follows the image: nothing (unsigned), or exactly one signature sector whose first block is well formed and
 * covers these bytes. Anything else is refused.
 */
async function signatureAfter(image: Uint8Array, end: number): Promise<"unsigned" | "signed" | "bad"> {
  if (image.byteLength === end) return "unsigned";
  const at = Math.ceil(end / SECTOR_BYTES) * SECTOR_BYTES;
  if (image.byteLength !== at + SECTOR_BYTES) return "bad";
  const block = image.subarray(at, at + SIG_BLOCK_BYTES);
  if (block[0] !== SIG_MAGIC || block[1] !== SIG_VERSION_RSA) return "bad";
  if (crc32(block.subarray(0, SIG_CRC_AT)) !== u32(block, SIG_CRC_AT)) return "bad";
  // One key only: kits check block 0 and nothing else, so a second signature would only mislead.
  for (let index = 1; index < SIG_BLOCKS; index += 1) if (image[at + index * SIG_BLOCK_BYTES] === SIG_MAGIC) return "bad";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", image.subarray(0, at)));
  for (let i = 0; i < HASH_BYTES; i += 1) if (digest[i] !== block[SIG_DIGEST_AT + i]) return "bad";
  return "signed";
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0;
}

/** A NUL-terminated printable-ASCII field, or null when it is empty, unterminated, or holds anything else. */
function cString(bytes: Uint8Array, at: number, size: number): string | null {
  let text = "";
  for (let i = 0; i < size; i += 1) {
    const byte = bytes[at + i];
    if (byte === undefined) return null;
    if (byte === 0) return text.length > 0 ? text : null;
    if (byte < 0x20 || byte > 0x7e) return null;
    text += String.fromCharCode(byte);
  }
  return null;
}

export async function checkFirmwareImage(image: Uint8Array): Promise<FirmwareImageCheck> {
  if (image.byteLength < HEADER_BYTES || image[0] !== ESP_IMAGE_MAGIC) return { ok: false, error: "not_esp_image" };
  const segments = image[1] ?? 0;
  if (segments < 1 || segments > SEGMENT_MAX) return { ok: false, error: "not_esp_image" };
  if (u16(image, 12) !== ESP32S3_CHIP_ID) return { ok: false, error: "wrong_chip" };
  const hashAppended = image[23] === 1;

  let offset = HEADER_BYTES;
  let checksum = CHECKSUM_SEED;
  let firstSegment: { start: number; length: number } | null = null;
  for (let index = 0; index < segments; index += 1) {
    if (offset + SEGMENT_HEADER_BYTES > image.byteLength) return { ok: false, error: "firmware_truncated" };
    const length = u32(image, offset + 4);
    const start = offset + SEGMENT_HEADER_BYTES;
    if (length > image.byteLength - start) return { ok: false, error: "firmware_truncated" };
    for (let i = start; i < start + length; i += 1) checksum ^= image[i] ?? 0;
    if (!firstSegment) firstSegment = { start, length };
    offset = start + length;
  }
  // Pad so the checksum byte is the last of a 16-byte block.
  const checksumAt = offset + (15 - (offset % 16));
  if (checksumAt >= image.byteLength) return { ok: false, error: "firmware_truncated" };
  if (image[checksumAt] !== checksum) return { ok: false, error: "firmware_corrupt" };
  let end = checksumAt + 1;
  if (hashAppended) {
    if (end + HASH_BYTES > image.byteLength) return { ok: false, error: "firmware_truncated" };
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", image.subarray(0, end)));
    for (let i = 0; i < HASH_BYTES; i += 1) if (digest[i] !== image[end + i]) return { ok: false, error: "firmware_corrupt" };
    end += HASH_BYTES;
  }
  const signature = await signatureAfter(image, end);
  if (signature === "bad") return { ok: false, error: "bad_signature" };

  // The app description at the start of the first segment.
  if (!firstSegment || firstSegment.length < 80 || u32(image, firstSegment.start) !== ESP_APP_DESC_MAGIC) {
    return { ok: false, error: "not_kit_firmware" };
  }
  const projectName = cString(image, firstSegment.start + 48, 32);
  if (projectName !== KIT_PROJECT_NAME) return { ok: false, error: "not_kit_firmware" };
  const version = cString(image, firstSegment.start + 16, 32);
  if (!version) return { ok: false, error: "no_version" };
  return { ok: true, version, projectName, signed: signature === "signed" };
}

export type FirmwareTrust = "trusted" | "untrusted" | "no_key";

function pemBody(pem: string): Uint8Array | null {
  const match = /-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----/.exec(pem);
  if (!match) return null;
  try {
    const text = atob((match[1] ?? "").replace(/\s+/g, ""));
    return Uint8Array.from(text, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function base64UrlBytes(value: string): Uint8Array {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Big-endian bytes to a BigInt. */
function bigIntOf(bigEndian: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bigEndian) value = (value << 8n) | BigInt(byte);
  return value;
}

function littleEndianOf(value: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let rest = value;
  for (let i = 0; i < size; i += 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/** a^-1 mod m, for odd m and a coprime to it. */
function modInverse(a: bigint, m: bigint): bigint {
  let [oldR, r] = [((a % m) + m) % m, m];
  let [oldS, sCoef] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, sCoef] = [sCoef, oldS - q * sCoef];
  }
  return ((oldS % m) + m) % m;
}

/**
 * The public-key part of a signature block (n, e, rinv, mdash: 776 bytes from offset 36), exactly as espsecure.py
 * sign_data --version 2 writes it for this key. Kits trust an update when the SHA-256 of this part of its block 0
 * equals that of their running image's block 0 (ESP-IDF esp_secure_boot_verify_sbv2_signature_block).
 */
export function signatureBlockKey(modulusBigEndian: Uint8Array, exponent: number): Uint8Array {
  const n = bigIntOf(modulusBigEndian);
  const out = new Uint8Array(SIG_SIGNATURE_AT - SIG_N_AT);
  out.set(littleEndianOf(n, RSA_BYTES), 0);
  new DataView(out.buffer).setUint32(RSA_BYTES, exponent, true);
  out.set(littleEndianOf((1n << BigInt(RSA_BYTES * 16)) % n, RSA_BYTES), RSA_BYTES + 4);
  const mdash = (-modInverse(n, 1n << 32n)) & 0xffffffffn;
  new DataView(out.buffer).setUint32(RSA_BYTES * 2 + 4, Number(mdash), true);
  return out;
}

/**
 * Whether the image's signature block 0, the only one a kit checks, is an RSA-3072 signature over the image by
 * `publicKeyPem`, with the whole public-key part of the block (n, e, rinv, mdash) the one that key gives. Call only
 * on an image `checkFirmwareImage` passed as signed. `no_key` when no usable key is configured.
 */
export async function verifyFirmwareSignature(image: Uint8Array, publicKeyPem: string | undefined): Promise<FirmwareTrust> {
  const spki = pemBody(publicKeyPem ?? "");
  if (!spki) return "no_key";
  let key: CryptoKey;
  let expected: Uint8Array;
  try {
    key = await crypto.subtle.importKey("spki", spki, { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]);
    const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    const modulus = base64UrlBytes(jwk.n ?? "");
    let start = 0;
    while (start < modulus.length && modulus[start] === 0) start += 1;
    if (modulus.length - start !== RSA_BYTES || ((modulus[start] ?? 0) & 0x80) === 0) return "no_key";
    expected = signatureBlockKey(modulus.subarray(start), base64UrlBytes(jwk.e ?? "").reduce((value, byte) => value * 256 + byte, 0));
  } catch {
    return "no_key";
  }
  const at = image.byteLength - SECTOR_BYTES;
  if (at <= 0 || at % SECTOR_BYTES !== 0) return "untrusted";
  const block = image.subarray(at, at + SIG_BLOCK_BYTES);
  if (block[0] !== SIG_MAGIC || block[1] !== SIG_VERSION_RSA) return "untrusted";
  if (crc32(block.subarray(0, SIG_CRC_AT)) !== u32(block, SIG_CRC_AT)) return "untrusted";
  const signed = image.subarray(0, at);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", signed));
  if (!sameBytes(block.subarray(SIG_DIGEST_AT, SIG_DIGEST_AT + HASH_BYTES), digest)) return "untrusted";
  const keyDigest = (bytes: Uint8Array) => crypto.subtle.digest("SHA-256", bytes).then((value) => new Uint8Array(value));
  if (!sameBytes(await keyDigest(block.subarray(SIG_N_AT, SIG_SIGNATURE_AT)), await keyDigest(expected))) return "untrusted";
  const signature = block.slice(SIG_SIGNATURE_AT, SIG_SIGNATURE_AT + RSA_BYTES).reverse();
  try {
    return (await crypto.subtle.verify({ name: "RSA-PSS", saltLength: 32 }, key, signature, signed)) ? "trusted" : "untrusted";
  } catch {
    // A malformed signature is simply not a trusted one.
    return "untrusted";
  }
}
