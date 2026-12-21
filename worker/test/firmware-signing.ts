/**
 * Test-only firmware signing, in the layout espsecure.py sign_data --version 2 writes (RSA-3072, PSS, SHA-256,
 * 32-byte salt). Keys are made fresh for each test file and never stored: no kit trusts them.
 */
import { crc32, signatureBlockKey } from "../backend/src/firmware-image";

export interface SigningKey {
  privateKey: CryptoKey;
  /** The public key as FIRMWARE_SIGNING_KEY takes it. */
  pem: string;
  /** n, little-endian, as it sits in a signature block. */
  modulus: Uint8Array;
  exponent: number;
  /** n, e, rinv and mdash as espsecure.py writes them (signature block bytes 36 to 812). */
  blockKey: Uint8Array;
}

function fromBase64Url(value: string): Uint8Array {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

export async function makeSigningKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSA-PSS", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer);
  const body = btoa(String.fromCharCode(...spki)).replace(/(.{64})/g, "$1\n");
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const n = fromBase64Url(jwk.n ?? "");
  const exponent = fromBase64Url(jwk.e ?? "").reduce((value, byte) => value * 256 + byte, 0);
  return {
    privateKey: pair.privateKey,
    pem: `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----\n`,
    modulus: n.slice().reverse(),
    exponent,
    blockKey: signatureBlockKey(n, exponent),
  };
}

export type SignatureFault = "good" | "bad_crc" | "bad_digest" | "bad_magic" | "extra_bytes" | "bad_signature";

/** Pads to 4 KiB with 0xFF and appends one signature sector over everything before it. */
export async function signImage(bytes: Uint8Array, key: SigningKey, fault: SignatureFault = "good"): Promise<Uint8Array> {
  const at = Math.ceil(bytes.length / 4096) * 4096;
  const out = new Uint8Array(at + 4096 + (fault === "extra_bytes" ? 16 : 0)).fill(0xff);
  out.set(bytes);
  const signed = out.subarray(0, at);
  const block = new Uint8Array(1216);
  block[0] = fault === "bad_magic" ? 0xe8 : 0xe7;
  block[1] = 0x02;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", signed));
  if (fault === "bad_digest") digest[0] = (digest[0] ?? 0) ^ 0x01;
  block.set(digest, 4);
  block.set(key.blockKey, 36);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, key.privateKey, signed));
  if (fault === "bad_signature") signature[10] = (signature[10] ?? 0) ^ 0x01;
  block.set(signature.slice().reverse(), 812);
  new DataView(block.buffer).setUint32(1196, crc32(block.subarray(0, 1196)) ^ (fault === "bad_crc" ? 1 : 0), true);
  out.set(block, at);
  return out;
}

/** A minimal whole ESP32-S3 kit image carrying `version`, hashed, and not signed. */
export async function kitImage(version: string, filler = 7): Promise<Uint8Array> {
  const desc = new Uint8Array(256);
  new DataView(desc.buffer).setUint32(0, 0xabcd5432, true);
  desc.set(new TextEncoder().encode(version), 16);
  desc.set(new TextEncoder().encode("yada_yada_kit"), 48);
  const data = new Uint8Array(4096).map((_, i) => (i * 31 + filler) & 0xff);
  const parts: number[] = [];
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = 2;
  new DataView(header.buffer).setUint16(12, 9, true);
  header[23] = 1;
  parts.push(...header);
  let checksum = 0xef;
  for (const segment of [desc, data]) {
    const segmentHeader = new Uint8Array(8);
    new DataView(segmentHeader.buffer).setUint32(0, 0x3c000020, true);
    new DataView(segmentHeader.buffer).setUint32(4, segment.length, true);
    parts.push(...segmentHeader, ...segment);
    for (const byte of segment) checksum ^= byte;
  }
  while ((parts.length + 1) % 16 !== 0) parts.push(0);
  parts.push(checksum);
  const body = new Uint8Array(parts);
  const whole = new Uint8Array(body.length + 32);
  whole.set(body);
  whole.set(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), body.length);
  return whole;
}

/** The same, signed by `key`. */
export async function signedKitImage(version: string, key: SigningKey, filler = 7): Promise<Uint8Array> {
  return signImage(await kitImage(version, filler), key);
}
