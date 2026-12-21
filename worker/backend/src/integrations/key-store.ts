import { INTEGRATION_KEY_LIMITS, integrationForInstance, type IntegrationStatus } from "../../../shared/contracts/integrations";
import { problemText } from "./problems";

/**
 * Integration keys entered in the dashboard. Write-only: a key goes in through `saveIntegrationKey`, comes out only to
 * this Worker's own provider code through `readIntegrationKey`, and nothing here returns, logs or reports any part of
 * one. Stored as AES-GCM ciphertext in `integration_credential` (migration 0013).
 *
 * An integration with several fields (Twilio) goes in through `saveIntegrationFields`: its secret fields are sealed
 * together as one JSON object, and its other fields are kept in plain text as settings (migration 0014). The settings
 * are part of the cipher's associated data, so the secrets decrypt only beside the settings they were saved with.
 *
 * The AES key is derived with HKDF from `INTEGRATION_ENCRYPTION_KEY` when the owner set one (at least 32 bytes), else
 * from `OPERATOR_BOOTSTRAP_TOKEN`, under its own label so the two uses never share a key. If that secret changes, saved
 * keys stop decrypting and report `unreadable` until they are saved again; nothing falls back to a guess.
 */

const HKDF_INFO = "yada-diy integration credential v1";
const SECRET_MIN_BYTES = 32;

interface CredentialRow {
  integration_id: string;
  ciphertext: string;
  iv: string;
  saved_at: string;
  checked_at: string | null;
  check_ok: number | null;
  check_problem: string | null;
  settings_json?: string | null;
  secret_format?: number | null;
}

type KeyStoreEnv = { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string };

function rootSecret(env: KeyStoreEnv): string | null {
  const own = (env as { INTEGRATION_ENCRYPTION_KEY?: unknown }).INTEGRATION_ENCRYPTION_KEY;
  if (typeof own === "string" && new TextEncoder().encode(own).byteLength >= SECRET_MIN_BYTES) return own;
  const bootstrap = env.OPERATOR_BOOTSTRAP_TOKEN;
  if (typeof bootstrap === "string" && new TextEncoder().encode(bootstrap).byteLength >= SECRET_MIN_BYTES) return bootstrap;
  return null;
}

/**
 * An HMAC-SHA-256 key for signing short-lived values (an OAuth `state`), derived from the same root secret under its
 * own label, so it never shares a key with the credential cipher. Null when there is no root secret.
 */
export async function signingKey(env: KeyStoreEnv, label: string): Promise<CryptoKey | null> {
  const secret = rootSecret(env);
  if (secret === null) return null;
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(`yada-diy signing v1 ${label}`) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** True when this Worker has a secret strong enough to encrypt saved keys. */
export function keyStoreReady(env: KeyStoreEnv): boolean {
  return rootSecret(env) !== null;
}

async function aesKey(env: KeyStoreEnv): Promise<CryptoKey | null> {
  const secret = rootSecret(env);
  if (secret === null) return null;
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(HKDF_INFO) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** A key as typed: trimmed, printable ASCII without spaces, within the length limits. Null when it is not. */
export function normalizeKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (key.length < INTEGRATION_KEY_LIMITS.minLength || key.length > INTEGRATION_KEY_LIMITS.maxLength) return null;
  if (!/^[\x21-\x7e]+$/.test(key)) return null;
  return key;
}

async function readRow(env: KeyStoreEnv, integrationId: string): Promise<CredentialRow | null> {
  try {
    return await env.CONFIG_DB.prepare(
      `SELECT integration_id, ciphertext, iv, saved_at, checked_at, check_ok, check_problem, settings_json, secret_format
       FROM integration_credential WHERE integration_id = ?`,
    )
      .bind(integrationId)
      .first<CredentialRow>();
  } catch (error) {
    // A database with migration 0013 but not 0014 has no settings columns yet: only single keys can be in it.
    if (!/no such column/i.test(String(error))) throw error;
    return env.CONFIG_DB.prepare(
      "SELECT integration_id, ciphertext, iv, saved_at, checked_at, check_ok, check_problem FROM integration_credential WHERE integration_id = ?",
    )
      .bind(integrationId)
      .first<CredentialRow>();
  }
}

function associatedData(integrationId: string, format: 1 | 2, settingsJson: string): Uint8Array {
  return new TextEncoder().encode(format === 1 ? integrationId : `${integrationId}\n${settingsJson}`);
}

/** Settings as stored: a JSON object of strings, in the order they were saved. */
function settingsOf(row: CredentialRow): Record<string, string> | null {
  if (row.secret_format !== 2 || typeof row.settings_json !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(row.settings_json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) if (typeof value === "string") out[name] = value;
    return out;
  } catch {
    return null;
  }
}

export async function saveIntegrationKey(env: KeyStoreEnv, integrationId: string, key: string, savedBy: string): Promise<{ savedAt: string } | null> {
  const aes = await aesKey(env);
  if (aes === null) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(integrationId) }, aes, new TextEncoder().encode(key)),
  );
  const savedAt = new Date().toISOString();
  await env.CONFIG_DB.prepare(
    `INSERT INTO integration_credential (integration_id, ciphertext, iv, saved_at, saved_by, checked_at, check_ok, check_problem)
     VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL)
     ON CONFLICT(integration_id) DO UPDATE SET
       ciphertext = ?2, iv = ?3, saved_at = ?4, saved_by = ?5, checked_at = NULL, check_ok = NULL, check_problem = NULL`,
  )
    .bind(integrationId, toBase64(sealed), toBase64(iv), savedAt, savedBy)
    .run();
  return { savedAt };
}

/**
 * Saves every field of a multi-field integration at once: `secrets` sealed together, `settings` in plain text and bound
 * to the secrets as associated data. Any earlier check result is cleared. Null when there is no encryption secret.
 */
export async function saveIntegrationFields(
  env: KeyStoreEnv,
  integrationId: string,
  secrets: Record<string, string>,
  settings: Record<string, string>,
  savedBy: string,
  /**
   * `{ baseId, max }` adds a new instance only: nothing is written when `integrationId` is already saved, or when
   * `baseId` already has `max` instances. One statement, so two adds at once cannot both pass. `"update"` changes a
   * saved row only, so a line removed in the meantime is not written back (`missing`). `refused` says which stopped it.
   */
  addOnly?: { baseId: string; max: number } | "update",
  /** With `"update"`: change the row only while it is still this save (its IV), else refuse as `missing`. */
  expectIv?: string,
): Promise<{ savedAt: string } | { refused: "taken" | "limit" | "missing" } | null> {
  const aes = await aesKey(env);
  if (aes === null) return null;
  const settingsJson = JSON.stringify(settings);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: associatedData(integrationId, 2, settingsJson) },
      aes,
      new TextEncoder().encode(JSON.stringify(secrets)),
    ),
  );
  const savedAt = new Date().toISOString();
  if (addOnly === "update") {
    const updated = await env.CONFIG_DB.prepare(
      `UPDATE integration_credential SET
         ciphertext = ?2, iv = ?3, saved_at = ?4, saved_by = ?5, checked_at = NULL, check_ok = NULL, check_problem = NULL,
         settings_json = ?6, secret_format = 2
       WHERE integration_id = ?1 AND (?7 IS NULL OR iv = ?7)`,
    )
      .bind(integrationId, toBase64(sealed), toBase64(iv), savedAt, savedBy, settingsJson, expectIv ?? null)
      .run();
    return (updated.meta.changes ?? 0) > 0 ? { savedAt } : { refused: "missing" };
  }
  if (addOnly) {
    const added = await env.CONFIG_DB.prepare(
      `INSERT INTO integration_credential (integration_id, ciphertext, iv, saved_at, saved_by, checked_at, check_ok, check_problem, settings_json, secret_format)
       SELECT ?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, 2
       WHERE NOT EXISTS (SELECT 1 FROM integration_credential WHERE integration_id = ?1)
         AND (SELECT COUNT(*) FROM integration_credential WHERE ${INSTANCE_MATCH.replaceAll("?1", "?7")}) < ?8`,
    )
      .bind(integrationId, toBase64(sealed), toBase64(iv), savedAt, savedBy, settingsJson, addOnly.baseId, addOnly.max)
      .run();
    if ((added.meta.changes ?? 0) > 0) return { savedAt };
    return { refused: (await savedInstanceIds(env, addOnly.baseId)).length >= addOnly.max ? "limit" : "taken" };
  }
  await env.CONFIG_DB.prepare(
    `INSERT INTO integration_credential (integration_id, ciphertext, iv, saved_at, saved_by, checked_at, check_ok, check_problem, settings_json, secret_format)
     VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, ?6, 2)
     ON CONFLICT(integration_id) DO UPDATE SET
       ciphertext = ?2, iv = ?3, saved_at = ?4, saved_by = ?5, checked_at = NULL, check_ok = NULL, check_problem = NULL,
       settings_json = ?6, secret_format = 2`,
  )
    .bind(integrationId, toBase64(sealed), toBase64(iv), savedAt, savedBy, settingsJson)
    .run();
  return { savedAt };
}

export async function removeIntegrationKey(env: KeyStoreEnv, integrationId: string): Promise<boolean> {
  const result = await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = ?").bind(integrationId).run();
  return (result.meta.changes ?? 0) > 0;
}

type ReadKey = { kind: "none" } | { kind: "unreadable" } | { kind: "key"; key: string };

/** A multi-field integration's saved fields, for this Worker's own adapter code only. */
export type ReadFields = { kind: "none" } | { kind: "unreadable" } | { kind: "fields"; secrets: Record<string, string>; settings: Record<string, string> };

async function openRow(env: KeyStoreEnv, row: CredentialRow): Promise<string | null> {
  const aes = await aesKey(env);
  if (aes === null) return null;
  const format = row.secret_format === 2 ? 2 : 1;
  if (format === 2 && typeof row.settings_json !== "string") return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(row.iv), additionalData: associatedData(row.integration_id, format, row.settings_json ?? "") },
      aes,
      fromBase64(row.ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

async function decryptRow(env: KeyStoreEnv, row: CredentialRow): Promise<ReadKey> {
  if (row.secret_format === 2) return { kind: "unreadable" };
  const plain = await openRow(env, row);
  return plain === null ? { kind: "unreadable" } : { kind: "key", key: plain };
}

async function decryptFields(env: KeyStoreEnv, row: CredentialRow): Promise<ReadFields> {
  const settings = settingsOf(row);
  if (settings === null) return { kind: "unreadable" };
  const plain = await openRow(env, row);
  if (plain === null) return { kind: "unreadable" };
  try {
    const parsed: unknown = JSON.parse(plain);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "unreadable" };
    const secrets: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) if (typeof value === "string") secrets[name] = value;
    return { kind: "fields", secrets, settings };
  } catch {
    return { kind: "unreadable" };
  }
}

/** The saved fields of a multi-field integration. A missing table or column reads as nothing saved. */
export async function readIntegrationFields(env: KeyStoreEnv, integrationId: string): Promise<ReadFields> {
  let row: CredentialRow | null;
  try {
    row = await readRow(env, integrationId);
  } catch {
    return { kind: "none" };
  }
  if (!row) return { kind: "none" };
  return decryptFields(env, row);
}

/**
 * The saved key, for this Worker's provider code only. A missing table (migration 0013 not applied yet) reads as no
 * key, so an older database keeps working on the server secret.
 */
export async function readIntegrationKey(env: KeyStoreEnv, integrationId: string): Promise<ReadKey> {
  let row: CredentialRow | null;
  try {
    row = await readRow(env, integrationId);
  } catch {
    return { kind: "none" };
  }
  if (!row) return { kind: "none" };
  return decryptRow(env, row);
}

/**
 * What identifies one save of an integration: its IV, fresh on every save. A check reads it before it starts, so its
 * result can be recorded only against the save it checked.
 */
export async function savedMarker(env: KeyStoreEnv, integrationId: string): Promise<string | null> {
  try {
    const row = await env.CONFIG_DB.prepare("SELECT iv FROM integration_credential WHERE integration_id = ?").bind(integrationId).first<{ iv: string }>();
    return row?.iv ?? null;
  } catch {
    return null;
  }
}

/**
 * Records a check result. With `marker`, only while the row is still the save that was checked: a slow check that
 * finishes after newer details were saved records nothing, so it cannot mark them working or not working.
 */
export async function recordCheck(env: KeyStoreEnv, integrationId: string, ok: boolean, problem: string | null, marker?: string | null): Promise<string> {
  const checkedAt = new Date().toISOString();
  if (marker === undefined) {
    await env.CONFIG_DB.prepare("UPDATE integration_credential SET checked_at = ?, check_ok = ?, check_problem = ? WHERE integration_id = ?")
      .bind(checkedAt, ok ? 1 : 0, problem, integrationId)
      .run();
  } else {
    await env.CONFIG_DB.prepare("UPDATE integration_credential SET checked_at = ?, check_ok = ?, check_problem = ? WHERE integration_id = ? AND iv IS ?")
      .bind(checkedAt, ok ? 1 : 0, problem, integrationId, marker)
      .run();
  }
  return checkedAt;
}

/**
 * The saved instances of an integration that allows several (SIP lines): its own id when saved, then each added
 * `<id>_<8 hex>` instance, oldest first. Empty when the table is not there.
 */
/** Rows that are `?1` itself or one of its added instances (`?1_<hex>`). */
const INSTANCE_MATCH = "(integration_id = ?1 OR substr(integration_id, 1, length(?1) + 1) = ?1 || '_')";

/** Oldest first, by when each was added: rowid, which a later change of its details keeps. */
export async function savedInstanceIds(env: KeyStoreEnv, baseId: string): Promise<string[]> {
  try {
    const rows = await env.CONFIG_DB.prepare(
      `SELECT integration_id FROM integration_credential WHERE ${INSTANCE_MATCH} ORDER BY rowid`,
    )
      .bind(baseId)
      .all<{ integration_id: string }>();
    return rows.results
      .map((row) => row.integration_id)
      .filter((id) => id === baseId || integrationForInstance(id)?.id === baseId);
  } catch {
    return [];
  }
}

/**
 * One integration's status. `serverSecret` says whether the owner set a Worker secret for it (Gemini:
 * `GEMINI_API_KEY` or the test-only ephemeral token). Never reads or returns key material beyond a decrypt test.
 */
export async function integrationStatus(env: KeyStoreEnv, integrationId: string, serverSecret: boolean): Promise<IntegrationStatus> {
  const entry = integrationForInstance(integrationId);
  const empty = { id: integrationId, savedAt: null, checkedAt: null, problem: null, settings: null };
  if (!entry || entry.availability !== "available") return { ...empty, state: "not_available", usable: false };
  let row: CredentialRow | null = null;
  try {
    row = await readRow(env, integrationId);
  } catch {
    row = null;
  }
  if (!row) return { ...empty, state: serverSecret ? "server_secret" : "not_set_up", usable: serverSecret };
  const multi = (entry.fields?.length ?? 1) > 1;
  const readable = multi ? (await decryptFields(env, row)).kind === "fields" : (await decryptRow(env, row)).kind === "key";
  const base = { id: integrationId, savedAt: row.saved_at, checkedAt: row.checked_at, settings: multi ? settingsOf(row) : null };
  if (!readable) {
    const problem = multi
      ? "The saved details can no longer be read, because the Worker's secret changed. Set it up again."
      : "This key was saved under a different Worker secret. Save it again.";
    return { ...base, state: "unreadable", problem, usable: serverSecret };
  }
  // An account connected by signing in (Google) is usable only once the sign-in has saved its token.
  if (entry.connect && !base.settings?.connectedAt) {
    const state = row.check_ok === 0 ? "not_working" : "saved";
    return { ...base, state, problem: problemText(entry.id, "not_connected"), usable: false };
  }
  if (row.check_ok === 1) return { ...base, state: "working", problem: null, usable: true };
  if (row.check_ok === 0) {
    return { ...base, state: "not_working", problem: problemText(entry.id, row.check_problem ?? "unreachable"), usable: true };
  }
  return { ...base, state: "saved", problem: null, usable: true };
}
