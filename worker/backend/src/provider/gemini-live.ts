import { GEMINI_LIVE_MODEL_ALLOWLIST, type GeminiLiveModelId } from "../../../shared/contracts/capability";
import { isGeminiLiveVoice, type GeminiLiveVoice } from "../../../shared/contracts/gemini-voices";
import { AGENT_LANGUAGES, AGENT_LANGUAGE_AUTO, DEFAULT_AGENT_LANGUAGE, type AgentLanguage, type AgentLanguageCode } from "../../../shared/contracts/flow";

/**
 * Gemini Live adapter. What was read from Google's documentation and SDK, and when, is in docs/GEMINI-LIVE.md.
 * It has opened one live session, on the private test Worker on 2026-11-12: Google accepted the key and the model
 * and answered in binary frames (see "Found on the first live call" in that file). The test suite never talks to
 * Google, and a socket opened in a test is not live proof.
 *
 * The Worker is a backend, so it connects with the owner's API key, as Google advises and as Google's own SDK does:
 * the key goes in the `x-goog-api-key` header of the WebSocket upgrade. This file never places a credential in a URL.
 */
export const GEMINI_LIVE_ADAPTER = "api_key_header" as const;

/** The Live endpoint, as the `https` URL a Worker upgrades from. Used with the API key in a header. */
export const GEMINI_LIVE_HTTPS =
  "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** The same endpoint as Google documents it. Its documented `?key=` form is never used here. */
export const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Endpoint for an already-minted ephemeral token. Only reached when GEMINI_EPHEMERAL_TOKEN is set, for tests. */
export const GEMINI_CONSTRAINED_HTTPS =
  "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

export const PROVIDER_SETUP_TIMEOUT_MS = 8_000;

export const OUTBOUND_AUDIO_CAP_BYTES = 64 * 1024;

export interface GeminiSetupMessage {
  setup: {
    model: `models/${GeminiLiveModelId}`;
    /**
     * `speechConfig` is present only when a voice is chosen (`GEMINI_LIVE_VOICE`, or a test call's pick). Without it
     * Google uses its own default voice.
     */
    generationConfig: {
      responseModalities: ["AUDIO"];
      speechConfig?: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GeminiLiveVoice } } };
    };
    systemInstruction: { parts: [{ text: string }] };
    /**
     * Google's `ContextWindowCompressionConfig` with an empty `SlidingWindow`: at the default trigger (80% of the
     * model's window) the oldest turns are dropped. Google keeps the system instruction.
     */
    contextWindowCompression: { slidingWindow: Record<string, never> };
    /** Google's `RealtimeInputConfig`. Always sent, with the turn-detection values in `ACTIVITY_DETECTION`. */
    realtimeInputConfig: { automaticActivityDetection: typeof ACTIVITY_DETECTION };
    /**
     * Present only on a recording session. Google's `AudioTranscriptionConfig`. `languageCodes` (BCP-47 hints) is the
     * agent step's language; it is left out for "auto", which is Google's automatic detection. See
     * `inputTranscriptionConfig`.
     */
    inputAudioTranscription?: { languageCodes?: [AgentLanguageCode] };
    outputAudioTranscription?: Record<string, never>;
  };
}

/**
 * Turn detection (Google's `AutomaticActivityDetection`, a field of `setup.realtimeInputConfig`; read 2026-11-20, see
 * docs/GEMINI-LIVE.md). Worker constants, not flow settings. Each value is chosen against what real calls showed:
 * short answers heard wrong, the first words of an answer lost, and a risk of cutting off
 * a slow speaker.
 * - Start LOW: Google's default is HIGH. Until 2026-12-02 HIGH was pinned so a short, quiet answer would always count.
 *   Then two bench calls with a podcast playing near the handset kept stopping the agent mid-sentence. Our reading
 *   (not verified against a call at LOW yet): at HIGH a voice across the room starts a caller turn, and Google's
 *   `interrupted` comes from this detector before the model weighs anything, so no prompt can prevent it. LOW needs
 *   clearer speech to start a turn. The handset mic sits at the caller's mouth, so their voice should still clear
 *   it; a very quiet one-word answer is the risk.
 * - prefixPaddingMs 200: Google says 0 may clip the start of words, and defines this as the speech needed before
 *   start-of-speech is committed, so a larger value would make a one-word answer such as "yes" (about 250 ms) less
 *   likely to count at all. 200 ms is above 0 and below one short word.
 * - End LOW: Google's default is HIGH, which ends a turn sooner. LOW lets a caller pause mid-sentence.
 * - silenceDurationMs 1000: Google says its default is about 800 ms and recommends 500 to 800 ms. A slow or older
 *   caller on a handset pauses longer, so this waits a little more. The cost is about 0.2 s more before each reply.
 *   The kit's background noise filter relies on this wait too (firmware/include/yy_audio.h, yy_room): the quiet
 *   after each caller turn keeps their own voice from being learned as the room. Shorten it with that in mind.
 */
export const ACTIVITY_DETECTION = {
  disabled: false,
  startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
  prefixPaddingMs: 200,
  endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
  silenceDurationMs: 1000,
} as const;

/**
 * The standing line added after the language line on every call. The model hears everything the caller's microphone
 * hears, and on 2026-12-02 took words from a podcast playing nearby as the caller's. Background is described by what
 * it is and by not fitting the conversation, not by loudness: a soft-spoken caller with a TV on must not be the voice
 * that is ignored, and Try it runs through a browser mic, not a handset. It does not ask the agent to check whether
 * the caller spoke: that would turn every background-triggered turn into "could you repeat that?". It yields to the
 * owner's prompt, which may, for example, have two people share the handset.
 */
export const BACKGROUND_AUDIO_INSTRUCTION =
  "Other sound may reach the caller's microphone too, such as a TV, radio, podcast or other people in the room. " +
  "Treat speech that does not fit your conversation with the caller as background: do not answer it or act on it, " +
  "and carry on with the conversation. If an answer the caller gives you is unclear, ask them to repeat it. Follow " +
  "the instructions above where they say otherwise.";

/** The standing line for "auto" (shown to the owner as "Detect language"). */
export const DETECT_LANGUAGE_INSTRUCTION =
  "Reply in the language the caller speaks. If you are not sure which language that is, ask the caller.";

/**
 * The standing line added after the owner's prompt: lock to one language, or, for "auto", follow the caller's
 * language and ask when unsure. Google says native-audio models detect the language themselves and can switch
 * mid-call; the "auto" line keeps that and adds the ask. gemini-3.8-live is a native-audio model,
 * and Google's capabilities guide says native-audio models choose their language themselves, do not support an
 * explicit language code, and can be restricted to a language through the system instruction (read 2026-11-20).
 * So the language is set here, in the prompt, and `speechConfig.languageCode` is not sent: sending a field the
 * model does not support could fail the setup and with it every call.
 */
export function languageInstruction(language: AgentLanguage = DEFAULT_AGENT_LANGUAGE): string {
  if (language === AGENT_LANGUAGE_AUTO) return DETECT_LANGUAGE_INSTRUCTION;
  const name = AGENT_LANGUAGES[language];
  return (
    `Always speak and reply in ${name}, whatever language the caller seems to use. ` +
    `If you cannot understand the caller, ask them to repeat in ${name} rather than switching to another language.`
  );
}

/** Everything the Worker adds after the owner's prompt: the language line, then the background-audio line. */
export function standingInstructions(language?: AgentLanguage): string {
  return `${languageInstruction(language)}\n\n${BACKGROUND_AUDIO_INSTRUCTION}`;
}

/**
 * The caller-side transcription config for one recording call. Google's Live reference (read 2026-11-20) gives
 * `AudioTranscriptionConfig.languageCodes` as "BCP-47 language codes providing hints about the languages present in
 * the audio", defaulting to automatic detection when omitted or empty. Without a hint, short answers on an
 * English-locked call were transcribed as other languages. So a locked step sends
 * its own code, and "auto" sends nothing, keeping Google's detection. This is only a hint, and only for the
 * transcript: the agent's spoken language is still set by `languageInstruction`.
 */
export function inputTranscriptionConfig(
  language: AgentLanguage = DEFAULT_AGENT_LANGUAGE,
): NonNullable<GeminiSetupMessage["setup"]["inputAudioTranscription"]> {
  if (language === AGENT_LANGUAGE_AUTO) return {};
  return { languageCodes: [language] };
}

export function mayOpenProvider(input: {
  configured: boolean;
  optedIn: boolean;
}): { ok: false; error: "not_configured" | "not_opted_in" } | { ok: true; transport: typeof GEMINI_LIVE_ADAPTER } {
  if (!input.configured) return { ok: false, error: "not_configured" };
  if (!input.optedIn) return { ok: false, error: "not_opted_in" };
  return { ok: true, transport: GEMINI_LIVE_ADAPTER };
}

export function connectGeminiLive(): { ok: false; error: "query_key_auth_rejected"; adapter: typeof GEMINI_LIVE_ADAPTER } {
  return { ok: false, error: "query_key_auth_rejected", adapter: GEMINI_LIVE_ADAPTER };
}

export function buildProviderSocketUrl(apiKey?: string): { ok: false; error: "credential_in_url_rejected" } {
  void apiKey;
  return { ok: false, error: "credential_in_url_rejected" };
}

/**
 * The Gemini ephemeral token as configured on this Worker, or null when it is unconfigured.
 * GEMINI_EPHEMERAL_TOKEN is optional (it is not in `secrets.required`). An unset binding, a non-string value, an empty
 * string, and a whitespace-only string are all "unconfigured": no caller may read `.length` on the raw binding, and
 * nothing contacts Gemini without a token. Never logged, never returned.
 */
export function geminiEphemeralToken(env: unknown): string | null {
  if (typeof env !== "object" || env === null) return null;
  const raw = (env as { GEMINI_EPHEMERAL_TOKEN?: unknown }).GEMINI_EPHEMERAL_TOKEN;
  if (typeof raw !== "string") return null;
  const token = raw.trim();
  return token.length > 0 ? token : null;
}

/** The owner's Gemini API key, or null. Sent only to Google, only in a header. Never logged, never returned. */
export function geminiApiKey(env: unknown): string | null {
  if (typeof env !== "object" || env === null) return null;
  const raw = (env as { GEMINI_API_KEY?: unknown }).GEMINI_API_KEY;
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  return key.length > 0 ? key : null;
}

export type ProviderCredential = { kind: "pre_minted_token"; token: string } | { kind: "api_key"; apiKey: string };

/**
 * How this Worker authenticates to Gemini Live. The normal setup is GEMINI_API_KEY alone. GEMINI_EPHEMERAL_TOKEN,
 * when set, is used in its place on the constrained endpoint; it exists for tests and one-off checks, because such a
 * token stops opening sessions a minute after Google issued it. This Worker does not mint tokens.
 */
export function providerCredential(env: unknown): ProviderCredential | null {
  const token = geminiEphemeralToken(env);
  if (token !== null) return { kind: "pre_minted_token", token };
  const apiKey = geminiApiKey(env);
  return apiKey !== null ? { kind: "api_key", apiKey } : null;
}

export function geminiConfigured(env: unknown): boolean {
  return providerCredential(env) !== null;
}

/** Model audio the kit can play: raw PCM at 24 kHz. A missing rate is taken as the documented 24 kHz output. */
export function isPcm24k(mimeType: unknown): boolean {
  if (typeof mimeType !== "string") return false;
  const [type, ...params] = mimeType.toLowerCase().split(";").map((part) => part.trim());
  if (type !== "audio/pcm" && type !== "audio/l16") return false;
  const rate = params.find((part) => part.startsWith("rate="));
  return rate === undefined || rate === "rate=24000";
}

export function providerAuthorizationValue(ephemeralToken: string): string {
  return `Token ${ephemeralToken}`;
}

export type ProviderOpenResult =
  | { ok: true; socket: WebSocket }
  | { ok: false; error: "not_configured" | "provider_auth_failed" | "provider_unavailable" };

async function upgrade(target: string, headers: Record<string, string>, signal?: AbortSignal): Promise<ProviderOpenResult> {
  const url = new URL(target);
  // No query string and no user-info: a credential can only ever be in a header.
  if (url.search.length > 0 || url.username || url.password) return { ok: false, error: "provider_unavailable" };
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { Upgrade: "websocket", ...headers },
      // Never follow a redirect with a credential attached. Any 3xx is provider_unavailable.
      redirect: "manual",
      signal,
    });
  } catch {
    return { ok: false, error: "provider_unavailable" };
  }
  if (response.status >= 300 && response.status < 400) return { ok: false, error: "provider_unavailable" };
  // Google refuses a missing or unknown key at the upgrade.
  if (response.status === 401 || response.status === 403) return { ok: false, error: "provider_auth_failed" };
  const socket = response.webSocket;
  if (!socket) return { ok: false, error: "provider_unavailable" };
  try {
    // Google's frames are JSON in binary frames. Ask for them as ArrayBuffers, which decode without an await.
    // decodeProviderData still reads a Blob, for a runtime that ignores this.
    socket.binaryType = "arraybuffer";
  } catch {
    // Not settable here. The decoder handles whatever arrives.
  }
  socket.accept();
  return { ok: true, socket };
}

/** Opens the Live endpoint with the API key in the `x-goog-api-key` header. */
export async function openKeyedSocket(apiKey: string | null | undefined, signal?: AbortSignal): Promise<ProviderOpenResult> {
  // Unset, empty, or whitespace-only: unconfigured. Gemini is not contacted.
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) return { ok: false, error: "not_configured" };
  return upgrade(GEMINI_LIVE_HTTPS, { "x-goog-api-key": apiKey.trim() }, signal);
}

/** Opens the constrained endpoint with an already-minted ephemeral token. Tests and one-off checks only. */
export async function openConstrainedSocket(ephemeralToken: string | null | undefined, signal?: AbortSignal): Promise<ProviderOpenResult> {
  if (typeof ephemeralToken !== "string" || ephemeralToken.trim().length === 0) return { ok: false, error: "not_configured" };
  return upgrade(GEMINI_CONSTRAINED_HTTPS, { Authorization: providerAuthorizationValue(ephemeralToken.trim()) }, signal);
}

/** The provider connection for one call, by whichever credential this Worker has. */
export async function openProviderSocket(env: unknown, signal?: AbortSignal): Promise<ProviderOpenResult> {
  const credential = providerCredential(env);
  if (credential === null) return { ok: false, error: "not_configured" };
  if (credential.kind === "pre_minted_token") return openConstrainedSocket(credential.token, signal);
  return openKeyedSocket(credential.apiKey, signal);
}

/**
 * The setup message for one call. `transcribe` is true only when the session is recording (the phone's recording
 * switch was on at call start). It then also asks Google for the text of both sides, as `inputAudioTranscription`
 * and `outputAudioTranscription`: top-level setup fields, siblings of `generationConfig`, each an
 * `AudioTranscriptionConfig` (read from Google's Live API reference on 2026-11-17; see docs/GEMINI-LIVE.md). The input
 * side carries the step's language as a hint (`inputTranscriptionConfig`); the output side stays empty, since Google
 * infers it from the model's own reply. Without recording neither key is present, not even as undefined.
 *
 * Every setup asks for a sliding context window (`contextWindowCompression`, read from the same reference on
 * 2026-11-19). Without it an audio-only session ends at 15 minutes. The window drops the oldest turns and always
 * keeps the system instruction.
 *
 * `language` is the entry agent step's language (absent: English). One standing line from `languageInstruction`
 * always follows the owner's prompt: a language lock, or for "auto" the detect-and-ask line, then
 * `BACKGROUND_AUDIO_INSTRUCTION` (`standingInstructions`). Every setup carries `realtimeInputConfig` with
 * `ACTIVITY_DETECTION`.
 *
 * `voice` is one of Google's prebuilt voices (shared/contracts/gemini-voices.ts). Absent or null: no `speechConfig`
 * is sent and Google picks its default voice, as before voices could be chosen.
 */
export function buildSetupMessage(
  model: string,
  promptText: string,
  options: { transcribe?: boolean; language?: AgentLanguage; voice?: GeminiLiveVoice | null } = {},
): { ok: true; message: GeminiSetupMessage } | { ok: false; error: "model_not_allowlisted" } {
  if (!GEMINI_LIVE_MODEL_ALLOWLIST.includes(model as GeminiLiveModelId)) {
    return { ok: false, error: "model_not_allowlisted" };
  }
  const modelId = model as GeminiLiveModelId;
  const setup: GeminiSetupMessage["setup"] = {
    model: `models/${modelId}`,
    generationConfig: { responseModalities: ["AUDIO"] },
    systemInstruction: { parts: [{ text: `${promptText}\n\n${standingInstructions(options.language)}` }] },
    realtimeInputConfig: { automaticActivityDetection: ACTIVITY_DETECTION },
    contextWindowCompression: { slidingWindow: {} },
  };
  if (options.voice) {
    setup.generationConfig = {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } },
    };
  }
  if (options.transcribe === true) {
    setup.inputAudioTranscription = inputTranscriptionConfig(options.language);
    setup.outputAudioTranscription = {};
  }
  return { ok: true, message: { setup } };
}

/**
 * The voice for real calls: the `GEMINI_LIVE_VOICE` var when it names one of Google's prebuilt voices, else null
 * (Google's default). Read loosely, so an empty or misspelled value falls back instead of failing calls.
 */
export function geminiLiveVoice(env: unknown): GeminiLiveVoice | null {
  const raw = typeof env === "object" && env !== null ? (env as { GEMINI_LIVE_VOICE?: unknown }).GEMINI_LIVE_VOICE : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : raw;
  return isGeminiLiveVoice(trimmed) ? trimmed : null;
}

/**
 * A provider frame as text. Google sends its JSON in binary WebSocket frames, and a Worker may be handed those as
 * an ArrayBuffer, a typed-array view, or a Blob, depending on the socket's binaryType. All three are read, and a
 * text frame is passed through. Null means the frame was none of these or could not be read.
 */
export async function decodeProviderData(data: unknown): Promise<string | null> {
  try {
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
    if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
    if (typeof Blob !== "undefined" && data instanceof Blob) return await data.text();
    return null;
  } catch {
    return null;
  }
}

/**
 * The first turn, sent once after setup so the agent speaks first instead of waiting on a silent line. It is an
 * instruction to the model, written here; it holds nothing the caller said.
 */
export const GREETING_INSTRUCTION = "The caller just picked up. Greet them briefly.";

export function buildGreetingMessage(): {
  clientContent: { turns: [{ role: "user"; parts: [{ text: string }] }]; turnComplete: true };
} {
  return { clientContent: { turns: [{ role: "user", parts: [{ text: GREETING_INSTRUCTION }] }], turnComplete: true } };
}

/** Server frames that carry nothing this Worker acts on. They are expected, and are never a failure. */
const NOOP_KEYS = new Set(["sessionResumptionUpdate", "usageMetadata", "toolCallCancellation"]);

/**
 * The `UsageMetadata` token counts this Worker reads, and so the only ones `provider_session_metrics` may print
 * (`security/redact.ts` builds its key list from this one). The per-modality detail lists are not read.
 */
export const USAGE_COUNT_KEYS = [
  "promptTokenCount",
  "cachedContentTokenCount",
  "responseTokenCount",
  "toolUsePromptTokenCount",
  "thoughtsTokenCount",
  "totalTokenCount",
] as const;

export type UsageCounts = Partial<Record<(typeof USAGE_COUNT_KEYS)[number], number>>;

/**
 * The token counts in a frame's `usageMetadata`, or null when the frame has none. A count is kept only when it is a
 * non-negative whole number. Google may send this beside other content, so it is read from every frame.
 */
export function usageCounts(message: unknown): UsageCounts | null {
  if (!isRecord(message) || !isRecord(message.usageMetadata)) return null;
  const usage = message.usageMetadata;
  const counts: UsageCounts = {};
  for (const key of USAGE_COUNT_KEYS) {
    const value = usage[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  }
  return counts;
}

export type ProviderFrameClass =
  | { kind: "handshake_observed" }
  | { kind: "noop" }
  | { kind: "barge_in_stop_playback" }
  | { kind: "auth_failed"; publicError: "provider_auth_failed" }
  | { kind: "provider_error"; publicError: "provider_unavailable" }
  | { kind: "provider_going_away"; reconnect: false }
  | { kind: "ignored_no_tool_authority" }
  | { kind: "unsupported_frame" }
  | { kind: "output_audio"; playback: "credit_not_playout" };

export function classifyProviderFrame(message: unknown): ProviderFrameClass {
  if (!isRecord(message)) return { kind: "unsupported_frame" };
  if (isAuthFailure(message)) return { kind: "auth_failed", publicError: "provider_auth_failed" };
  // Any other top-level error: the provider will not carry this call. Left alone, the call would stay up and silent.
  // (`error: null` or a bare string is not one: the provider's errors are objects.)
  if (isRecord(message.error)) return { kind: "provider_error", publicError: "provider_unavailable" };
  if ("setupComplete" in message) return { kind: "handshake_observed" };
  if ("toolCall" in message) return { kind: "ignored_no_tool_authority" };
  if ("goAway" in message) return { kind: "provider_going_away", reconnect: false };
  const keys = Object.keys(message);
  // An empty frame, or one holding only bookkeeping such as sessionResumptionUpdate.
  if (keys.every((key) => NOOP_KEYS.has(key))) return { kind: "noop" };
  const content = message.serverContent;
  if (isRecord(content) && content.interrupted === true) return { kind: "barge_in_stop_playback" };
  // Audio if ANY part is 24 kHz PCM: a turn may open with a thought or a text part and carry its audio after it.
  const mimes = inlineMimes(content);
  if (mimes.some((mime) => isPcm24k(mime))) return { kind: "output_audio", playback: "credit_not_playout" };
  if (mimes.length > 0) return { kind: "unsupported_frame" };
  // Model content with no inline data in it: a turn or generation boundary, a thought, a transcript.
  if (isRecord(content)) return { kind: "noop" };
  return { kind: "unsupported_frame" };
}

/**
 * The 24 kHz PCM bytes of every audio part of a model turn, in order. A part that is not 24 kHz PCM, or whose data
 * is not base64, is skipped. Shared by a kit call (device-link.ts) and the dashboard's test call (http/test-call.ts).
 */
export function providerPcmParts(message: unknown): Uint8Array[] {
  if (!isRecord(message) || !isRecord(message.serverContent)) return [];
  const turn = message.serverContent.modelTurn;
  if (!isRecord(turn) || !Array.isArray(turn.parts)) return [];
  const chunks: Uint8Array[] = [];
  for (const part of turn.parts) {
    if (!isRecord(part) || !isRecord(part.inlineData)) continue;
    if (!isPcm24k(part.inlineData.mimeType) || typeof part.inlineData.data !== "string") continue;
    try {
      chunks.push(base64ToBytes(part.inlineData.data));
    } catch {
      // Skip a part that is not base64. The rest of the message can still be split.
    }
  }
  return chunks;
}

/** Caller audio for `realtimeInput`: raw bytes as base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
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

/** The mime type of every inline-data part of a model turn, in order. */
function inlineMimes(content: unknown): string[] {
  if (!isRecord(content) || !isRecord(content.modelTurn) || !Array.isArray(content.modelTurn.parts)) return [];
  const mimes: string[] = [];
  for (const part of content.modelTurn.parts) {
    if (isRecord(part) && isRecord(part.inlineData) && typeof part.inlineData.mimeType === "string") {
      mimes.push(part.inlineData.mimeType);
    }
  }
  return mimes;
}
