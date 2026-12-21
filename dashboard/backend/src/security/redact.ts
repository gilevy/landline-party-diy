const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "token",
  "secret",
  "password",
  "apikey",
  "api_key",
  "prompt",
  "transcript",
  "audio",
  "data",
  "credential",
  "systeminstruction",
  "key",
  "bearer",
]);

const ALLOWED_EVENTS = new Set(["http_rejected", "auth_failed", "provider_frame_ignored"]);

export function redact(value: unknown, denylist: readonly string[] = []): unknown {
  const hidden = denylist.filter((item) => item.length > 0);
  return walk(value, hidden);
}

export function contentFreeEvent(name: string, _fields?: Record<string, unknown>): { event: string } {
  if (!ALLOWED_EVENTS.has(name)) return { event: "unknown_event" };
  return { event: name };
}

function walk(value: unknown, denylist: readonly string[]): unknown {
  if (typeof value === "string") return containsSecret(value, denylist) ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((item) => walk(item, denylist));
  if (!isRecord(value)) return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      output[key] = "[redacted]";
      continue;
    }
    output[key] = walk(child, denylist);
  }
  return output;
}

function containsSecret(value: string, denylist: readonly string[]): boolean {
  return denylist.some((secret) => secret.length > 0 && value.includes(secret));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
