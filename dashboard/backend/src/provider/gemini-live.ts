import { GEMINI_LIVE_MODEL_ALLOWLIST, type GeminiLiveModelId } from "../../../shared/contracts/capability";

/** Test-only. This module never opens a socket and never accepts an API key. */
export const GEMINI_LIVE_ADAPTER = "test_only_not_a_live_client" as const;

/** Documented BidiGenerateContent WebSocket endpoint. No query string. No credential. */
export const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export const OUTBOUND_AUDIO_CAP_BYTES = 64 * 1024;

export interface GeminiSetupMessage {
  setup: {
    model: `models/${GeminiLiveModelId}`;
    generationConfig: { responseModalities: ["AUDIO"] };
    systemInstruction: { parts: [{ text: string }] };
  };
}

export function mayOpenProvider(input: {
  configured: boolean;
  optedIn: boolean;
}): { ok: false; error: "not_configured" | "not_opted_in" | "live_transport_not_in_bootstrap" } {
  if (!input.configured) return { ok: false, error: "not_configured" };
  if (!input.optedIn) return { ok: false, error: "not_opted_in" };
  return { ok: false, error: "live_transport_not_in_bootstrap" };
}

export function connectGeminiLive(): { ok: false; error: "live_transport_not_in_bootstrap"; adapter: typeof GEMINI_LIVE_ADAPTER } {
  return { ok: false, error: "live_transport_not_in_bootstrap", adapter: GEMINI_LIVE_ADAPTER };
}

export function buildProviderSocketUrl(apiKey?: string): { ok: false; error: "credential_in_url_rejected" | "live_transport_not_in_bootstrap" } {
  if (apiKey) return { ok: false, error: "credential_in_url_rejected" };
  return { ok: false, error: "live_transport_not_in_bootstrap" };
}

export function buildSetupMessage(
  model: string,
  promptText: string,
): { ok: true; message: GeminiSetupMessage } | { ok: false; error: "model_not_allowlisted" } {
  if (!GEMINI_LIVE_MODEL_ALLOWLIST.includes(model as GeminiLiveModelId)) {
    return { ok: false, error: "model_not_allowlisted" };
  }
  const modelId = model as GeminiLiveModelId;
  return {
    ok: true,
    message: {
      setup: {
        model: `models/${modelId}`,
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: promptText }] },
      },
    },
  };
}

export type ProviderFrameClass =
  | { kind: "handshake_observed" }
  | { kind: "barge_in_stop_playback" }
  | { kind: "auth_failed"; publicError: "provider_auth_failed" }
  | { kind: "provider_going_away"; reconnect: false }
  | { kind: "ignored_no_tool_authority" }
  | { kind: "unsupported_frame" }
  | { kind: "output_audio_not_played"; playback: "not_implemented" };

export function classifyProviderFrame(message: unknown): ProviderFrameClass {
  if (!isRecord(message)) return { kind: "unsupported_frame" };
  if (isAuthFailure(message)) return { kind: "auth_failed", publicError: "provider_auth_failed" };
  if ("setupComplete" in message) return { kind: "handshake_observed" };
  if ("toolCall" in message) return { kind: "ignored_no_tool_authority" };
  if ("goAway" in message) return { kind: "provider_going_away", reconnect: false };
  const content = message.serverContent;
  if (isRecord(content) && content.interrupted === true) return { kind: "barge_in_stop_playback" };
  const mimeType = firstInlineMime(content);
  if (mimeType === "audio/pcm;rate=24000") {
    return { kind: "output_audio_not_played", playback: "not_implemented" };
  }
  if (mimeType !== null) return { kind: "unsupported_frame" };
  return { kind: "unsupported_frame" };
}

export function createAudioBuffer(): { bytes: number } {
  return { bytes: 0 };
}

export function enqueueAudio(buffer: { bytes: number }, chunkBytes: number): "queued" | "backpressure" {
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) return "backpressure";
  if (buffer.bytes + chunkBytes > OUTBOUND_AUDIO_CAP_BYTES) return "backpressure";
  buffer.bytes += chunkBytes;
  return "queued";
}

export function providerFailureFallback(): {
  fallback: "stop";
  reconnectAttempts: 0;
  publicError: "provider_unavailable";
} {
  return { fallback: "stop", reconnectAttempts: 0, publicError: "provider_unavailable" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuthFailure(message: Record<string, unknown>): boolean {
  const error = message.error;
  if (!isRecord(error)) return false;
  return error.code === 401 || error.status === "UNAUTHENTICATED";
}

function firstInlineMime(content: unknown): string | null {
  if (!isRecord(content) || !isRecord(content.modelTurn) || !Array.isArray(content.modelTurn.parts)) return null;
  const part = content.modelTurn.parts[0];
  if (!isRecord(part) || !isRecord(part.inlineData)) return null;
  return typeof part.inlineData.mimeType === "string" ? part.inlineData.mimeType : null;
}
