export const OPERATOR_SESSION_COOKIE = {
  name: "__Host-yy_session",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
  path: "/",
  maxAgeSeconds: 12 * 60 * 60,
} as const;

/**
 * Long-lived trusted-device cookie, set on every successful operator login. It bypasses only the per-username
 * backoff below, never the per-address throttles or the password check. Stored as a SHA-256 hash; 30 days.
 */
export const TRUSTED_DEVICE_COOKIE = {
  name: "__Host-yy_trusted",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
  path: "/",
  maxAgeSeconds: 30 * 24 * 60 * 60,
} as const;

/**
 * Per-username login backoff (R6-5). There is no hard per-username refusal. After `freeFailures` failures inside
 * the decay window, each further failure blocks unverified attempts for `baseDelayMs * 2^(n-1)`, capped at
 * `maxDelayMs`. A blocked attempt gets 429 with Retry-After and no password verification. The counter decays after
 * `decayMs` with no failure, a successful login clears it, and the operator reset command clears it for the
 * operator it resets (other usernames keep theirs).
 */
export const LOGIN_BACKOFF = {
  freeFailures: 8,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  decayMs: 10 * 60 * 1000,
} as const;

export function loginBackoffMs(failures: number): number {
  if (!Number.isFinite(failures) || failures <= LOGIN_BACKOFF.freeFailures) return 0;
  const step = Math.min(failures - LOGIN_BACKOFF.freeFailures - 1, 30);
  return Math.min(LOGIN_BACKOFF.maxDelayMs, LOGIN_BACKOFF.baseDelayMs * 2 ** step);
}

/** Minimum OPERATOR_BOOTSTRAP_TOKEN length in UTF-8 bytes. Setup and reset refuse to run below this. */
export const BOOTSTRAP_SECRET_MIN_BYTES = 32;

export function bootstrapSecretStrong(secret: string): boolean {
  return new TextEncoder().encode(secret).byteLength >= BOOTSTRAP_SECRET_MIN_BYTES;
}

/**
 * Operator accounts. A Worker can have more than one operator; each signs in with its own username and password and
 * gets its own sessions and trusted devices. There is still no open registration: the first operator is created once
 * with the bootstrap secret (`POST /v0/setup/operator`, refused once any operator exists), and every later one is
 * added by an operator who is already signed in (`POST /v0/operators`). An operator cannot remove itself, and the last
 * operator cannot be removed. Setup and add use the same rules: a username matching `usernamePattern` and a password
 * of `passwordMinLength` to `passwordMaxLength` characters, with no other character rules. Sign-in checks only the
 * stored hash, so a password set under an older rule still works.
 */
export const OPERATOR_ACCOUNTS = {
  usernamePattern: /^[a-z][a-z0-9_]{1,63}$/,
  passwordMinLength: 12,
  passwordMaxLength: 128,
  maxOperators: 20,
} as const;

export const AUTH_BOUNDARY = {
  openRegistration: false,
  defaultOperatorPassword: null,
  credentialsInUrls: false,
  browserKeyEntry: false,
  routeEnforcement: "operator_session_and_device_credential",
  publicAuthError: "unauthorized",
} as const;

export const CSRF_HEADER = "X-YY-Request" as const;

export function enforceBrowserMutation(input: {
  method: string;
  origin: string | null;
  csrfHeader: string | null;
  allowedOrigin: string;
}): "allow" | "reject" {
  const method = input.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return "allow";
  if (!input.origin || input.origin !== input.allowedOrigin) return "reject";
  if (input.csrfHeader !== "1") return "reject";
  return "allow";
}

export function authorizeDeviceKit(credentialKitId: string, requestedKitId: string): "allow" | "deny" {
  if (credentialKitId.length === 0 || credentialKitId !== requestedKitId) return "deny";
  return "allow";
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function timingSafeEqualString(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftDigest);
  const rightBytes = new Uint8Array(rightDigest);
  let diff = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return diff === 0 && left.length === right.length;
}

export async function deviceCredentialMatches(presented: string, storedHashHex: string): Promise<boolean> {
  const presentedHash = await sha256Hex(presented);
  return timingSafeEqualString(presentedHash, storedHashHex.toLowerCase());
}
