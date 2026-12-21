import { CONTRACT_VERSION, MILESTONE } from "./version";

/**
 * Development default from the Gemini Live API capabilities guide
 * (model string `gemini-3.8-live`) and the Live API deprecations list.
 * Callers cannot select a model.
 */
export const GEMINI_LIVE_MODEL_ALLOWLIST = ["gemini-3.8-live"] as const;
export type GeminiLiveModelId = (typeof GEMINI_LIVE_MODEL_ALLOWLIST)[number];

export const GEMINI_LIVE_DOCS = {
  capabilities: "https://ai.google.dev/gemini-api/docs/live-api/capabilities",
  websocket: "https://ai.google.dev/api/live",
  websocketGuide: "https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket",
} as const;

export interface PublicCapability {
  contractVersion: typeof CONTRACT_VERSION;
  milestone: typeof MILESTONE;
  providerId: "gemini-live";
  adapter: "test_only_not_a_live_client";
  liveTransport: "not_opened";
  mode: "realtime_native_audio";
  model: {
    id: GeminiLiveModelId | null;
    resourceName: `models/${GeminiLiveModelId}` | null;
    source: "deployment_allowlist";
    callerSelectable: false;
    binding: "allowlisted" | "rejected_not_allowlisted";
  };
  codec: {
    input: { encoding: "pcm_s16le"; sampleRateHz: 16000; mimeType: "audio/pcm;rate=16000" };
    output: {
      encoding: "pcm_s16le";
      sampleRateHz: 24000;
      mimeType: "audio/pcm;rate=24000";
      mimeToken: "derived_from_documented_24khz_pcm_and_input_mime_convention";
    };
  };
  voice: {
    callerSelectable: false;
    deploymentAllowlistFrozen: false;
    docsExample: "Kore";
  };
  bargeIn: {
    defaultActivityHandling: "START_OF_ACTIVITY_INTERRUPTS";
    serverSignal: "serverContent.interrupted";
    clientMustStopPlayback: true;
  };
  configured: boolean;
  optedIn: boolean;
  configuredIsConsent: false;
  otherRealtimeProviders: "unsupported";
  sttLlmTtsPipeline: "separate_pipeline_not_this_adapter";
  transcriptionDefault: "off";
  tools: "not_sent_model_has_no_command_authority";
}

export function buildPublicCapability(input: {
  modelSetting: string;
  secretPresent: boolean;
  kitOptedIn: boolean;
}): PublicCapability {
  const allowed = GEMINI_LIVE_MODEL_ALLOWLIST.includes(input.modelSetting as GeminiLiveModelId);
  const modelId = allowed ? (input.modelSetting as GeminiLiveModelId) : null;
  return {
    contractVersion: CONTRACT_VERSION,
    milestone: MILESTONE,
    providerId: "gemini-live",
    adapter: "test_only_not_a_live_client",
    liveTransport: "not_opened",
    mode: "realtime_native_audio",
    model: {
      id: modelId,
      resourceName: modelId ? `models/${modelId}` : null,
      source: "deployment_allowlist",
      callerSelectable: false,
      binding: allowed ? "allowlisted" : "rejected_not_allowlisted",
    },
    codec: {
      input: { encoding: "pcm_s16le", sampleRateHz: 16000, mimeType: "audio/pcm;rate=16000" },
      output: {
        encoding: "pcm_s16le",
        sampleRateHz: 24000,
        mimeType: "audio/pcm;rate=24000",
        mimeToken: "derived_from_documented_24khz_pcm_and_input_mime_convention",
      },
    },
    voice: { callerSelectable: false, deploymentAllowlistFrozen: false, docsExample: "Kore" },
    bargeIn: {
      defaultActivityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      serverSignal: "serverContent.interrupted",
      clientMustStopPlayback: true,
    },
    configured: input.secretPresent,
    optedIn: input.kitOptedIn,
    configuredIsConsent: false,
    otherRealtimeProviders: "unsupported",
    sttLlmTtsPipeline: "separate_pipeline_not_this_adapter",
    transcriptionDefault: "off",
    tools: "not_sent_model_has_no_command_authority",
  };
}
