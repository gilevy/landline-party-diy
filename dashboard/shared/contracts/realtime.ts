import { CONTRACT_VERSION } from "./version";

export const REALTIME_CONTRACT = {
  version: CONTRACT_VERSION,
  transport: "not_implemented",
  emittedByBootstrap: false,
} as const;

/** Device control messages are JSON and carry no audio bytes. 100ms of 16 kHz s16le. */
export const DEVICE_AUDIO_FRAME_MAX_BYTES = 3_200;
export const DEVICE_CONTROL_JSON_MAX_CHARS = 2_048;

export type DeviceMessage =
  | { v: 0; type: "digit"; digit: string }
  | { v: 0; type: "hello"; credentialGeneration: number }
  | { v: 0; type: "offhook"; intentId: string }
  | { v: 0; type: "audio_in"; seq: number; format: "pcm_s16le_16000"; byteLength: number }
  | { v: 0; type: "ack"; ref: string }
  | { v: 0; type: "ping"; nonce: string }
  | { v: 0; type: "cancel" }
  | { v: 0; type: "hangup" };

/**
 * Shapes the server would send later. Bootstrap has no socket that emits them.
 * sessionId and generation are server-owned.
 */
export type ServerMessage =
  | { v: 0; type: "hello_ok"; sessionId: string; generation: number }
  | { v: 0; type: "flow_assigned"; flowId: string; revision: number; entryStepId: string; entryType: "agent" }
  | { v: 0; type: "status"; status: "unknown" | "offline" | "idle" | "ringing" | "in_call"; agentReady: boolean }
  | { v: 0; type: "audio_out"; seq: number; format: "pcm_s16le_24000"; byteLength: number }
  | { v: 0; type: "ack"; ref: string }
  | { v: 0; type: "pong"; nonce: string; rotary?: true }
  | { v: 0; type: "hangup"; reason: "local" | "provider_failure" | "policy" }
  | { v: 0; type: "error"; error: "unauthorized" | "busy" | "stale_generation" | "unsupported" };

const ID = /^[a-z][a-z0-9_]{1,63}$/;
const NONCE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN = [
  "kitId",
  "ownerId",
  "sessionId",
  "generation",
  "optedIn",
  "model",
  "url",
  "apiKey",
  "authorization",
  "token",
  "data",
  "bytes",
  "audio",
  "prompt",
  "transcript",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseDeviceMessage(
  input: unknown,
): { ok: true; message: DeviceMessage } | { ok: false; error: "invalid_message" | "payload_too_large" | "untrusted_claim" } {
  let encoded = "";
  try {
    encoded = JSON.stringify(input);
  } catch {
    return { ok: false, error: "invalid_message" };
  }
  if (encoded.length > DEVICE_CONTROL_JSON_MAX_CHARS) return { ok: false, error: "payload_too_large" };
  if (!isRecord(input)) return { ok: false, error: "invalid_message" };
  if (FORBIDDEN.some((key) => key in input)) return { ok: false, error: "untrusted_claim" };
  if (input.v !== 0 || typeof input.type !== "string") return { ok: false, error: "invalid_message" };

  switch (input.type) {
    case "hello":
      if (!sameKeys(input, ["v", "type", "credentialGeneration"])) return { ok: false, error: "invalid_message" };
      if (typeof input.credentialGeneration !== "number" || !Number.isInteger(input.credentialGeneration) || input.credentialGeneration < 0) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "hello", credentialGeneration: input.credentialGeneration } };
    case "digit":
      if (!sameKeys(input, ["v", "type", "digit"]) || typeof input.digit !== "string" || !/^[0-9]$/.test(input.digit)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "digit", digit: input.digit } };
    case "offhook":
      if (!sameKeys(input, ["v", "type", "intentId"]) || typeof input.intentId !== "string" || !ID.test(input.intentId)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "offhook", intentId: input.intentId } };
    case "audio_in":
      if (!sameKeys(input, ["v", "type", "seq", "format", "byteLength"])) return { ok: false, error: "invalid_message" };
      if (input.format !== "pcm_s16le_16000") return { ok: false, error: "invalid_message" };
      if (!whole(input.seq) || input.seq < 0) return { ok: false, error: "invalid_message" };
      if (!whole(input.byteLength) || input.byteLength < 1 || input.byteLength > DEVICE_AUDIO_FRAME_MAX_BYTES) {
        return { ok: false, error: "payload_too_large" };
      }
      return {
        ok: true,
        message: { v: 0, type: "audio_in", seq: input.seq, format: "pcm_s16le_16000", byteLength: input.byteLength },
      };
    case "ack":
      if (!sameKeys(input, ["v", "type", "ref"]) || typeof input.ref !== "string" || !ID.test(input.ref)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "ack", ref: input.ref } };
    case "ping":
      if (!sameKeys(input, ["v", "type", "nonce"]) || typeof input.nonce !== "string" || !NONCE.test(input.nonce)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "ping", nonce: input.nonce } };
    case "cancel":
      if (!sameKeys(input, ["v", "type"])) return { ok: false, error: "invalid_message" };
      return { ok: true, message: { v: 0, type: "cancel" } };
    case "hangup":
      if (!sameKeys(input, ["v", "type"])) return { ok: false, error: "invalid_message" };
      return { ok: true, message: { v: 0, type: "hangup" } };
    default:
      return { ok: false, error: "invalid_message" };
  }
}

function sameKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function whole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** Accepting a hello does not mark the device connected, ringing, answered, or agent-ready. */
export function connectionFromHelloAccepted(): { connected: false; ringing: false; answered: false; agentReady: false } {
  return { connected: false, ringing: false, answered: false, agentReady: false };
}
