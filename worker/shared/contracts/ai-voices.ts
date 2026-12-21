import type { AiVoiceId } from "./integrations";
import { GEMINI_LIVE_VOICES, GEMINI_LIVE_VOICES_SUGGESTED } from "./gemini-voices";

/**
 * Which AI agent a Talk to AI step talks through, and each one's own voices. The agent and its voice are set in the
 * step (`AgentStep.provider` and `AgentStep.voice`); Integrations holds only each provider's key. A step with no
 * provider uses Gemini, as every step did before ChatGPT and xAI. A step with no voice uses the provider's default.
 *
 * Voice lists, read on 2026-12-10:
 * - Gemini: Google's 30 prebuilt voices (gemini-voices.ts).
 * - ChatGPT: OpenAI's Realtime voices (developers.openai.com, Realtime conversations guide). OpenAI recommends Marin
 *   and Cedar for quality.
 * - xAI: Grok's built-in voices, Ara, Eve, Leo, Rex and Sal, with the use each is suited for as published for them.
 *   Eve is xAI's default. Sent in lower case, as xAI's own examples do.
 *
 * Kept identical in worker/shared/contracts and dashboard/shared/contracts.
 */
export interface AiVoiceOption {
  /** What is stored in the step and sent to the provider. */
  id: string;
  /** What the step editor shows. */
  label: string;
  /** A few words on how it sounds, in the provider's own words where it gives any. */
  note: string;
  /** Listed first, as the ones to try. */
  suggested?: true;
}

export interface AiAgentEntry {
  id: AiVoiceId;
  name: string;
  /** The voice used when the step names none. Null: the provider picks (Gemini: the Worker's voice, else Google's). */
  defaultVoice: string | null;
  voices: readonly AiVoiceOption[];
}

export const AI_AGENTS: readonly AiAgentEntry[] = [
  {
    id: "gemini",
    name: "Gemini",
    defaultVoice: null,
    // The suggested voices first, in their suggested order, then the rest in Google's order.
    voices: [
      ...GEMINI_LIVE_VOICES_SUGGESTED.map((name) => GEMINI_LIVE_VOICES.find((voice) => voice.name === name)!),
      ...GEMINI_LIVE_VOICES.filter((voice) => !(GEMINI_LIVE_VOICES_SUGGESTED as readonly string[]).includes(voice.name)),
    ].map((voice) => ({
      id: voice.name,
      label: voice.name,
      note: voice.style,
      ...((GEMINI_LIVE_VOICES_SUGGESTED as readonly string[]).includes(voice.name) ? { suggested: true as const } : {}),
    })),
  },
  {
    id: "openai",
    name: "ChatGPT",
    defaultVoice: "marin",
    voices: [
      { id: "marin", label: "Marin", note: "Recommended by OpenAI", suggested: true },
      { id: "cedar", label: "Cedar", note: "Recommended by OpenAI", suggested: true },
      { id: "alloy", label: "Alloy", note: "" },
      { id: "ash", label: "Ash", note: "" },
      { id: "ballad", label: "Ballad", note: "" },
      { id: "coral", label: "Coral", note: "" },
      { id: "echo", label: "Echo", note: "" },
      { id: "sage", label: "Sage", note: "" },
      { id: "shimmer", label: "Shimmer", note: "" },
      { id: "verse", label: "Verse", note: "" },
    ],
  },
  {
    id: "xai",
    name: "xAI",
    defaultVoice: "eve",
    voices: [
      { id: "eve", label: "Eve", note: "General-purpose assistant", suggested: true },
      { id: "ara", label: "Ara", note: "Warm, conversational", suggested: true },
      { id: "leo", label: "Leo", note: "Confident, direct" },
      { id: "rex", label: "Rex", note: "Characterful, energetic" },
      { id: "sal", label: "Sal", note: "Distinctive conversational tone" },
    ],
  },
];

export function aiAgent(id: AiVoiceId): AiAgentEntry {
  return AI_AGENTS.find((agent) => agent.id === id) ?? (AI_AGENTS[0] as AiAgentEntry);
}

/** The step's agent: its `provider`, or Gemini when it has none. */
export function stepAgent(step: { provider?: AiVoiceId }): AiVoiceId {
  return step.provider ?? "gemini";
}

/** True when `voice` is one of this agent's own voices. */
export function isVoiceOf(agent: AiVoiceId, voice: unknown): voice is string {
  return typeof voice === "string" && aiAgent(agent).voices.some((option) => option.id === voice);
}
