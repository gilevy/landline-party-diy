import { CONTRACT_REVISION, CONTRACT_VERSION } from "./version";

/** Bootstrap HTTP does not emit device datagrams. The agent path does. */
export const REALTIME_CONTRACT = {
  version: CONTRACT_VERSION,
  transport: "device_websocket",
  emittedByBootstrap: false,
  emittedOnAgentPath: true,
} as const;

/** 100 ms of 16 kHz s16le. Duration is this budget, not "whatever fits". */
export const UPLINK_RATE_HZ = 16_000;
export const DOWNLINK_RATE_HZ = 24_000;
export const PCM_SAMPLE_BYTES = 2;
export const FRAME_DURATION_MAX_MS = 100;
export const DEVICE_AUDIO_FRAME_MAX_BYTES = (UPLINK_RATE_HZ * PCM_SAMPLE_BYTES * FRAME_DURATION_MAX_MS) / 1000;
export const DOWNLINK_FRAME_MAX_BYTES = (DOWNLINK_RATE_HZ * PCM_SAMPLE_BYTES * FRAME_DURATION_MAX_MS) / 1000;
export const UPLINK_QUEUE_FRAMES = 2;
export const DOWNLINK_QUEUE_FRAMES = 4;
/** Raw UTF-8 datagram, same number firmware measures. Not a second cap. */
export const DEVICE_CONTROL_JSON_MAX_CHARS = 2_048;
/** Host `uint32_t` rejects this value. The server does not wrap. */
/** Largest unsigned 32-bit value. Inclusive for generations and epochs. */
export const WIRE_UINT32_MAX = 4_294_967_295;
/** Sequence numbers must be strictly below this. The value itself is not a usable seq. */
export const WIRE_SEQ_MAX_EXCLUSIVE = WIRE_UINT32_MAX;

export function pcmDurationMs(byteLength: number, sampleRateHz: number): number | null {
  if (!Number.isInteger(byteLength) || byteLength < PCM_SAMPLE_BYTES || byteLength % PCM_SAMPLE_BYTES !== 0) return null;
  const duration = (byteLength * 1000) / (sampleRateHz * PCM_SAMPLE_BYTES);
  if (duration <= 0 || duration > FRAME_DURATION_MAX_MS) return null;
  return duration;
}

export type DeviceMessage =
  | { v: 0; type: "digit"; digit: string }
  | { v: 0; type: "hello"; credentialGeneration: number; contractRevision: typeof CONTRACT_REVISION }
  | { v: 0; type: "offhook"; intentId: string; socketEpoch?: number }
  | { v: 0; type: "audio_in"; seq: number; format: "pcm_s16le_16000"; byteLength: number }
  | { v: 0; type: "ack"; ref: string; seq?: number; generation?: number }
  | { v: 0; type: "ping"; nonce: string }
  | { v: 0; type: "cancel"; socketEpoch?: number }
  | { v: 0; type: "hangup"; generation?: number; socketEpoch?: number }
  /**
   * Sent by the kit after its `hello`, on every connection. A separate message rather than a `hello` key: a Worker
   * that predates it answers with a non-terminal `unsupported` error and the kit stays connected, whereas an unknown
   * `hello` key is a terminal connection error that would lock a newer kit out of an older Worker.
   */
  | { v: 0; type: "kit_info"; firmwareVersion: string }
  /**
   * How an update the Worker offered is going (firmware/include/yy_ota.h). Latest only: a kit that was offline sends
   * where it got to on its next connection. `rolled_back` is sent after a restart into the version before
   * `version`, because `version` never reached the Worker. A kit reports its new version in `kit_info` as usual.
   */
  | {
      v: 0;
      type: "firmware_status";
      version: string;
      state: FirmwareUpdateState;
      reason: FirmwareUpdateReason | null;
    };

export const FIRMWARE_UPDATE_STATES = ["waiting", "downloading", "restarting", "failed", "refused", "rolled_back"] as const;
export type FirmwareUpdateState = (typeof FIRMWARE_UPDATE_STATES)[number];
/**
 * Why: `refused` is unsupported (unsigned image or no second slot), not_newer, too_large or busy; `failed` is
 * download_failed, invalid_image (including a signature this kit does not trust) or wrong_version; `waiting`
 * carries line_busy after a download stopped for a call.
 */
export const FIRMWARE_UPDATE_REASONS = [
  "unsupported",
  "not_newer",
  "too_large",
  "busy",
  "line_busy",
  "download_failed",
  "invalid_image",
  "wrong_version",
] as const;
export type FirmwareUpdateReason = (typeof FIRMWARE_UPDATE_REASONS)[number];

/** v0.2 server datagrams. b6e8143 rejects the keys this host parser does not list. */
export type ServerMessage =
  | { v: 0; type: "socket_ready"; connectionId: string; serverEpoch: number; socketEpoch: number }
  | {
      v: 0;
      type: "hello_ok";
      sessionId: string;
      generation: number;
      intentId: string;
      socketEpoch: number;
      serverEpoch: number;
      connectionId: string;
    }
  | { v: 0; type: "flow_assigned"; flowId: string; revision: number; entryStepId: string; entryType: "agent" }
  | { v: 0; type: "status"; status: "unknown" | "offline" | "idle" | "ringing" | "in_call"; agentReady: boolean }
  | { v: 0; type: "audio_out"; seq: number; format: "pcm_s16le_24000"; byteLength: number }
  | {
      v: 0;
      type: "ack";
      ref: string;
      seq?: number;
      generation?: number;
      sessionId?: string;
      socketEpoch?: number;
      serverEpoch?: number;
      connectionId?: string;
    }
  | { v: 0; type: "pong"; nonce: string; rotary?: true; connectionId: string; socketEpoch: number; serverEpoch: number }
  | {
      v: 0;
      type: "hangup";
      reason: "local" | "provider_failure" | "policy";
      /** hook is device on-hook. cancel drops the server session only. server is provider or policy. None of these stop the ringer. */
      cause: "hook" | "cancel" | "server";
      scope: "session";
      generation: number;
      sessionId: string;
      serverEpoch: number;
      connectionId: string;
      /** Epoch of the attempt being ended. Not the next attempt. */
      socketEpoch: number;
      nextSocketEpoch: number;
    }
  | {
      v: 0;
      type: "attempt_closed";
      intentId: string;
      socketEpoch: number;
      nextSocketEpoch: number;
      serverEpoch: number;
      connectionId: string;
      reason: "local" | "refused";
    }
  /** Device hook-down while only a ring is outstanding. Ring teardown only, not a call hangup. */
  | { v: 0; type: "ring_clear"; ringId: string }
  /**
   * Revision 7. The server asks this kit to ring. `deadline` is server epoch milliseconds and is informational:
   * the kit must not rely on clock agreement. The ring ends only on off-hook (answer), `ring_cancel`, or hook-down.
   * This phone can't call 911 or any emergency number, and a ring never names a dial target.
   */
  | { v: 0; type: "ring"; ringId: string; deadline: number }
  /**
   * Revision 7. The server withdrew a ring: `no_answer` is the ring time running out (the group's own, 10 to 30 s),
   * `answered_elsewhere` means another kit rung with this one went off-hook first, and `cancelled` is an operator
   * cancel. Stop the ringer. Not a call hangup.
   */
  | { v: 0; type: "ring_cancel"; ringId: string; reason: "no_answer" | "answered_elsewhere" | "cancelled" }
  /**
   * Asks the kit to install this version. Sent only when an operator asks, and only to a kit whose `kit_info` showed
   * firmware that understands it. The kit fetches it itself from GET /v0/device/firmware/:version with its device
   * credential, so the message names no address. It installs only an image signed by a key its running image trusts.
   */
  | { v: 0; type: "firmware_offer"; version: string; sizeBytes: number }
  /**
   * The answer to the first `kit_info` on a connection whose hello was admitted, for firmware that takes updates
   * (FIRMWARE_OTA_SINCE or later) only. It is the kit's proof of admission: a new image on trial is kept only after
   * it. Older firmware is never sent it.
   */
  | { v: 0; type: "kit_info_ok"; firmwareVersion: string }
  /**
   * The kit's audio settings, set per kit on the dashboard: `roomFilter` is the background noise filter strength, a
   * whole number from 0 (off) to 100 (firmware/include/yy_audio.h, yy_room). Sent right after `kit_info_ok` on each
   * connection, and again when the owner changes it, only to firmware from ROOM_FILTER_SINCE on: older firmware would
   * count it as malformed.
   */
  | { v: 0; type: "audio_settings"; roomFilter: number }
  | {
      v: 0;
      type: "error";
      error:
        | "unauthorized"
        | "busy"
        | "stale_generation"
        | "unsupported"
        | "rate_limited"
        | "opt_in_required"
        | "not_configured"
        | "provider_unavailable"
        | "provider_auth_failed"
        | "backpressure"
        | "payload_too_large"
        | "not_found"
        | "audience_refused"
        | "duration_exceeded"
        | "seq_exhausted"
        | "directory_unavailable";
      scope: "attempt" | "session" | "connection";
      /** True only for an unbound attempt or a connection. A session error does not end the session. */
      terminal: boolean;
      generation: number | null;
      sessionId: string | null;
      intentId: string | null;
      socketEpoch: number | null;
      serverEpoch: number;
      connectionId: string | null;
      /** Present when this refusal retires one ping nonce. Absent on every other error. */
      nonce?: string;
      /**
       * Revision 7: the seq that a binary length mismatch released. The next accepted descriptor seq is
       * `expectedSeq + 1`. Present only on that `unsupported` session error; absent on every other error.
       */
      expectedSeq?: number;
    };

type ServerMessageOf<K extends ServerMessage["type"]> = Extract<ServerMessage, { type: K }>;

/**
 * Every key each server datagram may carry, including optional keys. The compile-time check below fails when a
 * server message gains a key that is not listed here, so the emergency structural test sees every field.
 */
export const SERVER_MESSAGE_KEYS = {
  socket_ready: ["v", "type", "connectionId", "serverEpoch", "socketEpoch"],
  hello_ok: ["v", "type", "sessionId", "generation", "intentId", "socketEpoch", "serverEpoch", "connectionId"],
  flow_assigned: ["v", "type", "flowId", "revision", "entryStepId", "entryType"],
  status: ["v", "type", "status", "agentReady"],
  audio_out: ["v", "type", "seq", "format", "byteLength"],
  ack: ["v", "type", "ref", "seq", "generation", "sessionId", "socketEpoch", "serverEpoch", "connectionId"],
  pong: ["v", "type", "nonce", "rotary", "connectionId", "socketEpoch", "serverEpoch"],
  hangup: ["v", "type", "reason", "cause", "scope", "generation", "sessionId", "serverEpoch", "connectionId", "socketEpoch", "nextSocketEpoch"],
  attempt_closed: ["v", "type", "intentId", "socketEpoch", "nextSocketEpoch", "serverEpoch", "connectionId", "reason"],
  ring_clear: ["v", "type", "ringId"],
  ring: ["v", "type", "ringId", "deadline"],
  ring_cancel: ["v", "type", "ringId", "reason"],
  firmware_offer: ["v", "type", "version", "sizeBytes"],
  kit_info_ok: ["v", "type", "firmwareVersion"],
  audio_settings: ["v", "type", "roomFilter"],
  error: ["v", "type", "error", "scope", "terminal", "generation", "sessionId", "intentId", "socketEpoch", "serverEpoch", "connectionId", "nonce", "expectedSeq"],
} as const satisfies { [K in ServerMessage["type"]]: readonly (keyof ServerMessageOf<K>)[] };

type UnlistedKeys<K extends ServerMessage["type"]> = Exclude<keyof ServerMessageOf<K>, (typeof SERVER_MESSAGE_KEYS)[K][number]>;

/** Compile-time completeness check for SERVER_MESSAGE_KEYS. A `false` here is a type error. */
export const SERVER_MESSAGE_KEYS_COMPLETE: { [K in ServerMessage["type"]]: [UnlistedKeys<K>] extends [never] ? true : false } = {
  socket_ready: true,
  hello_ok: true,
  flow_assigned: true,
  status: true,
  audio_out: true,
  ack: true,
  pong: true,
  hangup: true,
  attempt_closed: true,
  ring_clear: true,
  ring: true,
  ring_cancel: true,
  firmware_offer: true,
  kit_info_ok: true,
  audio_settings: true,
  error: true,
};

const ID = /^[a-z][a-z0-9_]{1,63}$/;
const NONCE = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * A kit's firmware version as it reports it in `kit_info`: MAJOR.MINOR.PATCH, each 0 to 65535 with no leading zero,
 * optionally followed by `-` and a pre-release tag of up to 16 letters, digits, dots, and hyphens. At most 32
 * characters. The dashboard only displays it.
 */
export const FIRMWARE_VERSION = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(-[0-9A-Za-z][0-9A-Za-z.-]{0,15})?$/;
export const FIRMWARE_VERSION_MAX_CHARS = 32;

export function isFirmwareVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > FIRMWARE_VERSION_MAX_CHARS) return false;
  const match = FIRMWARE_VERSION.exec(value);
  return Boolean(match && [match[1], match[2], match[3]].every((part) => Number(part) <= 65_535));
}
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
  const generationAllowed = input.type === "hangup" || input.type === "ack";
  const foreignGeneration = !generationAllowed && "generation" in input;
  if (foreignGeneration || FORBIDDEN.some((key) => key !== "generation" && key in input)) return { ok: false, error: "untrusted_claim" };
  if (input.v !== 0 || typeof input.type !== "string") return { ok: false, error: "invalid_message" };

  switch (input.type) {
    case "hello":
      if (!sameKeys(input, ["v", "type", "credentialGeneration", "contractRevision"])) return { ok: false, error: "invalid_message" };
      if (!uint32(input.credentialGeneration, 0)) return { ok: false, error: "invalid_message" };
      if (input.contractRevision !== CONTRACT_REVISION) return { ok: false, error: "invalid_message" };
      return {
        ok: true,
        message: { v: 0, type: "hello", credentialGeneration: input.credentialGeneration, contractRevision: CONTRACT_REVISION },
      };
    case "digit":
      if (!sameKeys(input, ["v", "type", "digit"]) || typeof input.digit !== "string" || !/^[0-9]$/.test(input.digit)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "digit", digit: input.digit } };
    case "offhook":
      if (typeof input.intentId !== "string" || !ID.test(input.intentId)) return { ok: false, error: "invalid_message" };
      if (sameKeys(input, ["v", "type", "intentId"])) {
        return { ok: true, message: { v: 0, type: "offhook", intentId: input.intentId } };
      }
      if (!sameKeys(input, ["v", "type", "intentId", "socketEpoch"]) || !uint32(input.socketEpoch, 1)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "offhook", intentId: input.intentId, socketEpoch: input.socketEpoch } };
    case "audio_in":
      if (!sameKeys(input, ["v", "type", "seq", "format", "byteLength"])) return { ok: false, error: "invalid_message" };
      if (input.format !== "pcm_s16le_16000") return { ok: false, error: "invalid_message" };
      if (!whole(input.seq) || input.seq < 0 || input.seq >= WIRE_SEQ_MAX_EXCLUSIVE) return { ok: false, error: "invalid_message" };
      if (!whole(input.byteLength) || pcmDurationMs(input.byteLength, UPLINK_RATE_HZ) === null) {
        return { ok: false, error: "payload_too_large" };
      }
      return {
        ok: true,
        message: { v: 0, type: "audio_in", seq: input.seq, format: "pcm_s16le_16000", byteLength: input.byteLength },
      };
    case "ack":
      if (typeof input.ref !== "string" || !ID.test(input.ref)) return { ok: false, error: "invalid_message" };
      if (sameKeys(input, ["v", "type", "ref"])) return { ok: true, message: { v: 0, type: "ack", ref: input.ref } };
      if (sameKeys(input, ["v", "type", "ref", "seq"])) {
        if (!whole(input.seq) || input.seq < 0 || input.seq >= WIRE_SEQ_MAX_EXCLUSIVE) return { ok: false, error: "invalid_message" };
        return { ok: true, message: { v: 0, type: "ack", ref: input.ref, seq: input.seq } };
      }
      if (!sameKeys(input, ["v", "type", "ref", "seq", "generation"]) || !whole(input.seq) || !whole(input.generation)) {
        return { ok: false, error: "invalid_message" };
      }
      if (input.seq < 0 || input.seq >= WIRE_SEQ_MAX_EXCLUSIVE || !uint32(input.generation, 1)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "ack", ref: input.ref, seq: input.seq, generation: input.generation } };
    case "ping":
      if (!sameKeys(input, ["v", "type", "nonce"]) || typeof input.nonce !== "string" || !NONCE.test(input.nonce)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "ping", nonce: input.nonce } };
    case "cancel":
      if (sameKeys(input, ["v", "type"])) return { ok: true, message: { v: 0, type: "cancel" } };
      if (!sameKeys(input, ["v", "type", "socketEpoch"]) || !uint32(input.socketEpoch, 1)) return { ok: false, error: "invalid_message" };
      return { ok: true, message: { v: 0, type: "cancel", socketEpoch: input.socketEpoch } };
    case "hangup":
      if (sameKeys(input, ["v", "type"])) return { ok: true, message: { v: 0, type: "hangup" } };
      if (sameKeys(input, ["v", "type", "socketEpoch"])) {
        if (!uint32(input.socketEpoch, 1)) return { ok: false, error: "invalid_message" };
        return { ok: true, message: { v: 0, type: "hangup", socketEpoch: input.socketEpoch } };
      }
      if (sameKeys(input, ["v", "type", "generation"])) {
        if (!uint32(input.generation, 1)) return { ok: false, error: "invalid_message" };
        return { ok: true, message: { v: 0, type: "hangup", generation: input.generation } };
      }
      if (!sameKeys(input, ["v", "type", "generation", "socketEpoch"])) return { ok: false, error: "invalid_message" };
      if (!uint32(input.generation, 1) || !uint32(input.socketEpoch, 1)) return { ok: false, error: "invalid_message" };
      return { ok: true, message: { v: 0, type: "hangup", generation: input.generation, socketEpoch: input.socketEpoch } };
    case "kit_info":
      if (!sameKeys(input, ["v", "type", "firmwareVersion"]) || !isFirmwareVersion(input.firmwareVersion)) {
        return { ok: false, error: "invalid_message" };
      }
      return { ok: true, message: { v: 0, type: "kit_info", firmwareVersion: input.firmwareVersion } };
    case "firmware_status": {
      if (!sameKeys(input, ["v", "type", "version", "state", "reason"]) || !isFirmwareVersion(input.version)) {
        return { ok: false, error: "invalid_message" };
      }
      const state = FIRMWARE_UPDATE_STATES.find((item) => item === input.state);
      const reason = input.reason === null ? null : FIRMWARE_UPDATE_REASONS.find((item) => item === input.reason);
      if (!state || reason === undefined) return { ok: false, error: "invalid_message" };
      return { ok: true, message: { v: 0, type: "firmware_status", version: input.version, state, reason } };
    }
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

/** Host uint32 ceiling. Larger values are rejected and are not echoed. */
function uint32(value: unknown, min = 0): value is number {
  return whole(value) && value >= min && value <= WIRE_UINT32_MAX;
}

/** Accepting a hello does not mark the device connected, ringing, answered, or agent-ready. */
export function connectionFromHelloAccepted(): { connected: false; ringing: false; answered: false; agentReady: false } {
  return { connected: false, ringing: false, answered: false, agentReady: false };
}
