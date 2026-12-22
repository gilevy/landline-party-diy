import { declarations, actionInstruction, type actionsFor } from "./companion";
import { functionTools, type VoiceFunction } from "../agents/conversation";
import type { AiVoiceId } from "../../../shared/contracts/integrations";
import { isVoiceOf } from "../../../shared/contracts/ai-voices";
import type { AgentLanguage } from "../../../shared/contracts/flow";
import { isGeminiLiveVoice } from "../../../shared/contracts/gemini-voices";
import { geminiCredentialEnv } from "../integrations/gemini";
import { realtimeKey } from "../integrations/ai-voice";
import { transcriptionInFrame } from "../transcript";
import {
  buildGreetingMessage,
  buildSetupMessage,
  bytesToBase64,
  classifyProviderFrame,
  openProviderSocket,
  providerPcmParts,
  usageCounts,
  type ProviderFrameClass,
  type ProviderOpenResult,
  type UsageCounts,
} from "./gemini-live";
import {
  buildRealtimeGreeting,
  buildRealtimeSessionUpdate,
  createRealtimeReader,
  createUpsampler16kTo24k,
  openRealtimeSocket,
  realtimeAudioAppend,
  realtimeModel,
} from "./realtime";

/**
 * The one small interface every AI voice has behind a Talk to AI step: open a session with a prompt, send caller audio, receive voice audio, signal interruption, close. A kit's
 * call (do/device-link.ts) and the dashboard's test call (http/test-call.ts) use only this, so neither names a
 * provider. Gemini keeps its own adapter (gemini-live.ts); ChatGPT and xAI share the OpenAI Realtime one (realtime.ts).
 */

export interface VoiceCallOptions {
  handset?: boolean;
  actions?: Awaited<ReturnType<typeof actionsFor>>;
  /** What the voice may do on a personal agent's call. Never together with `actions`. */
  functions?: VoiceFunction[];
  prompt: string;
  language: AgentLanguage;
  /** One of this agent's own voices (shared/contracts/ai-voices.ts). Null: the agent's default. */
  voice: string | null;
  /** Ask for the text of both sides: a recorded call, or the dashboard's test call. */
  transcribe: boolean;
}

/** What one provider frame means for the call, the same for every provider. */
export interface VoiceFrame {
  frame: ProviderFrameClass;
  /** 24 kHz PCM16 for the kit to play, in order. */
  pcm: Uint8Array[];
  words: { caller: string | null; agent: string | null; agentTurnEnded: boolean };
  usage: UsageCounts | null;
}

export interface VoiceSession {
  readonly provider: AiVoiceId;
  /** The messages that configure the session, sent once right after the socket opens. */
  setupMessages: string[];
  /** The setup carried a transcription language hint (Gemini only), for `provider_setup_refused`. */
  languageHinted: boolean;
  /** The messages that make the agent speak first. */
  greetingMessages(): string[];
  /** One frame of caller audio, 16 kHz PCM16, as the provider wants it. Empty when nothing is to be sent yet. */
  callerAudio(pcm16k: Uint8Array): string[];
  /** Reads one parsed provider frame. Called once per frame, in order. */
  read(message: unknown): VoiceFrame;
}

export type VoiceSessionResult = { ok: true; session: VoiceSession } | { ok: false; error: "model_not_allowlisted" };

/** One call's session for this provider. Builds the setup now, so a call that cannot be set up is refused early. */
export function createVoiceSession(provider: AiVoiceId, env: { GEMINI_LIVE_MODEL?: string }, options: VoiceCallOptions): VoiceSessionResult {
  const prompt = options.actions?.length ? options.prompt + "\n\n" + actionInstruction(!!options.handset) : options.prompt;
  if (provider === "gemini") {
    const setup = buildSetupMessage(env.GEMINI_LIVE_MODEL ?? "", prompt, {
      transcribe: options.transcribe,
      language: options.language,
      voice: isGeminiLiveVoice(options.voice) ? options.voice : null,
    });
    if (!setup.ok) return setup;
    Object.assign(setup.message.setup, declarations(options.actions, true), functionTools(options.functions ?? [], true));
    return {
      ok: true,
      session: {
        provider,
        setupMessages: [JSON.stringify(setup.message)],
        languageHinted: (setup.message.setup.inputAudioTranscription?.languageCodes?.length ?? 0) > 0,
        greetingMessages: () => [JSON.stringify(buildGreetingMessage())],
        callerAudio: (pcm) => [JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: bytesToBase64(pcm) } } })],
        read: (message) => ({
          frame: classifyProviderFrame(message),
          pcm: providerPcmParts(message),
          words: transcriptionInFrame(message),
          usage: usageCounts(message),
        }),
      },
    };
  }
  const reader = createRealtimeReader();
  const upsample = provider === "openai" ? createUpsampler16kTo24k() : null;
  const update = buildRealtimeSessionUpdate(provider, prompt, {
    transcribe: options.transcribe,
    language: options.language,
    voice: isVoiceOf(provider, options.voice) ? options.voice : null,
  });
  Object.assign(update.session as object, declarations(options.actions, false), functionTools(options.functions ?? [], false));
  return {
    ok: true,
    session: {
      provider,
      setupMessages: [JSON.stringify(update)],
      languageHinted: false,
      greetingMessages: () => buildRealtimeGreeting().map((message) => JSON.stringify(message)),
      callerAudio: (pcm) => {
        const audio = upsample ? upsample(pcm) : pcm;
        return audio.byteLength > 0 ? [JSON.stringify(realtimeAudioAppend(audio))] : [];
      },
      read: reader,
    },
  };
}

/**
 * Opens the provider's socket with the credential in use now: Gemini's as `geminiCredentialEnv` orders it, or the key
 * saved in the dashboard for ChatGPT or xAI. The credential goes only into the upgrade's headers. It is read before the
 * timer starts, because a dashboard-saved key is in D1.
 */
export async function openVoiceSocketWithin(
  provider: AiVoiceId,
  env: { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string },
  timeoutMs: number,
): Promise<ProviderOpenResult> {
  if (provider === "gemini") {
    const credentials = await geminiCredentialEnv(env);
    return withOpenTimer(timeoutMs, (signal) => openProviderSocket(credentials, signal));
  }
  const key = await realtimeKey(env, provider);
  const model = realtimeModel(provider, env);
  return withOpenTimer(timeoutMs, (signal) => openRealtimeSocket(provider, key, model, signal));
}

/**
 * The time limit is on opening the socket, and only on that. The signal is the fetch's for as long as the connection
 * lives, so a timer left running would abort it later and take a live call's socket down with it (device-link.ts,
 * `openProviderBody`). The timer is cleared as soon as the open has finished either way.
 */
async function withOpenTimer(timeoutMs: number, open: (signal: AbortSignal) => Promise<ProviderOpenResult>): Promise<ProviderOpenResult> {
  const opening = new AbortController();
  const timer = setTimeout(() => opening.abort(), timeoutMs);
  try {
    return await open(opening.signal);
  } finally {
    clearTimeout(timer);
  }
}
