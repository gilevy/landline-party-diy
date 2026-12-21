import { CONTRACT_VERSION, MILESTONE } from "./version";

/**
 * Deployment allowlist only. The model string, header, and MIME are not verified in this repo.
 * Callers cannot select a model. `configured` does not mean a token is valid.
 */
export const GEMINI_LIVE_MODEL_ALLOWLIST = ["gemini-3.8-live"] as const;
export type GeminiLiveModelId = (typeof GEMINI_LIVE_MODEL_ALLOWLIST)[number];

export const GEMINI_LIVE_DOCS = {
  model: "https://ai.google.dev/gemini-api/docs/models/gemini-3.8-live",
  capabilities: "https://ai.google.dev/gemini-api/docs/live-api/capabilities",
  websocket: "https://ai.google.dev/api/live",
  websocketGuide: "https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket",
} as const;

export interface PublicCapability {
  contractVersion: typeof CONTRACT_VERSION;
  milestone: typeof MILESTONE;
  providerId: "gemini-live";
  adapter: "api_key_header";
  liveTransport: "workers_fetch_upgrade";
  liveProviderProof: false;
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
      forwardedMimeType: "audio/pcm;rate=24000";
      mimeToken: "unverified";
    };
  };
  voice: {
    callerSelectable: false;
    deploymentAllowlistFrozen: false;
    docsExample: "Kore";
    docsExampleVerified: false;
  };
  bargeIn: {
    defaultActivityHandling: "START_OF_ACTIVITY_INTERRUPTS";
    activityHandlingVerified: false;
    serverSignal: "serverContent.interrupted";
    clientMustStopPlayback: true;
    playbackClearEmitted: false;
    hostPlayout: "unsupported_host_has_no_playback_clear_parser";
    ackIsFramesPlayedProof: false;
    downlinkCredit: "device_ack_seq_releases_one_server_slot";
  };
  configured: boolean;
  apiKeyPresent: boolean;
  apiKeyOpensSocket: false;
  optedIn: boolean;
  configuredIsConsent: false;
  tokenMintHttp: "unverified";
  verification: {
    modelRuntimeVerified: false;
    modelDocCitedInBundle: false;
    modelDoc: typeof GEMINI_LIVE_DOCS.model;
    apiKeyInQuery: "cited_unverified_rejected";
    ephemeralInQuery: "cited_unverified_rejected";
    ephemeralAuthorizationHeader: "unverified_no_bundle_excerpt";
    outputSampleRateHz: 24000;
    outputMimeToken: "unverified";
    configuredMeansTokenValid: false;
  };
  otherRealtimeProviders: "unsupported";
  sttLlmTtsPipeline: "separate_pipeline_not_this_adapter";
  transcriptionDefault: "off";
  tools: "not_sent_model_has_no_command_authority";
}

export function buildPublicCapability(input: {
  modelSetting: string;
  secretPresent: boolean;
  apiKeyPresent?: boolean;
  kitOptedIn: boolean;
}): PublicCapability {
  const allowed = GEMINI_LIVE_MODEL_ALLOWLIST.includes(input.modelSetting as GeminiLiveModelId);
  const modelId = allowed ? (input.modelSetting as GeminiLiveModelId) : null;
  return {
    contractVersion: CONTRACT_VERSION,
    milestone: MILESTONE,
    providerId: "gemini-live",
    adapter: "api_key_header",
    liveTransport: "workers_fetch_upgrade",
    liveProviderProof: false,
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
        forwardedMimeType: "audio/pcm;rate=24000",
        mimeToken: "unverified",
      },
    },
    voice: { callerSelectable: false, deploymentAllowlistFrozen: false, docsExample: "Kore", docsExampleVerified: false },
    bargeIn: {
      defaultActivityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      activityHandlingVerified: false,
      serverSignal: "serverContent.interrupted",
      clientMustStopPlayback: true,
      playbackClearEmitted: false,
      hostPlayout: "unsupported_host_has_no_playback_clear_parser",
      ackIsFramesPlayedProof: false,
      downlinkCredit: "device_ack_seq_releases_one_server_slot",
    },
    configured: input.secretPresent,
    apiKeyPresent: input.apiKeyPresent ?? false,
    apiKeyOpensSocket: false,
    optedIn: input.kitOptedIn,
    configuredIsConsent: false,
    tokenMintHttp: "unverified",
    verification: {
      modelRuntimeVerified: false,
      modelDocCitedInBundle: false,
      modelDoc: GEMINI_LIVE_DOCS.model,
      apiKeyInQuery: "cited_unverified_rejected",
      ephemeralInQuery: "cited_unverified_rejected",
      ephemeralAuthorizationHeader: "unverified_no_bundle_excerpt",
      outputSampleRateHz: 24000,
      outputMimeToken: "unverified",
      configuredMeansTokenValid: false,
    },
    otherRealtimeProviders: "unsupported",
    sttLlmTtsPipeline: "separate_pipeline_not_this_adapter",
    transcriptionDefault: "off",
    tools: "not_sent_model_has_no_command_authority",
  };
}
