export const OPERATOR_SESSION_COOKIE = {
  name: "__Host-yy_session",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
  path: "/",
  maxAgeSeconds: 12 * 60 * 60,
} as const;

export const AUTH_BOUNDARY = {
  openRegistration: false,
  defaultOperatorPassword: null,
  credentialsInUrls: false,
  browserKeyEntry: false,
  routeEnforcement: "not_wired_no_http_routes",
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
