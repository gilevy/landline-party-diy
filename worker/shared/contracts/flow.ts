import type { AiVoiceId } from "./integrations";

export const FLOW_SCHEMA_VERSION = "v0" as const;

export const STEP_TYPES = ["play", "gather", "branch", "dial", "hangup", "agent", "text", "webhook", "calendar", "agent_message", "connect_agent"] as const;
export type StepType = (typeof STEP_TYPES)[number];

/** Schema exists. Bootstrap does not execute any step as a successful flow action. */
export const STEP_EXECUTION = {
  play: "schema_only",
  /** Ask a question: runs before Talk to AI or the end, answered on the keypad or by voice. */
  gather: "runs_before_agent",
  /** Follows the last answer to Ask a question (keys only: its cases are keys); no answer takes the default. */
  branch: "runs_before_agent",
  dial: "schema_only",
  hangup: "schema_only",
  agent: "schema_only",
  /** Runs today, on either side of a Talk to AI step: before it answers, and after the call ends. Needs Twilio. */
  text: "runs_beside_agent",
  /** Runs today, on either side of a Talk to AI step, like a text. Carries the call's answers so far. */
  webhook: "runs_beside_agent",
  /** Runs today before Talk to AI or the end: read out by the Worker, or handed to Talk to AI. Needs Google Calendar. */
  calendar: "runs_before_agent",
  /** Runs today before Talk to AI or the end: records a message for a personal agent. Needs speech on the Worker. */
  agent_message: "runs_before_agent",
  /** Runs today in place of Talk to AI: the phone's AI voice, with a personal agent behind it. Needs speech on the Worker. */
  connect_agent: "runs_before_agent",
} as const;

/** Typed speech limits (R7). Text is trimmed, 1..500 characters, and carries no control characters. */
export const SPEECH_TEXT_LIMITS = { minChars: 1, maxChars: 500 } as const;

/**
 * Optional operator-facing step label (dashboard P1/P2 "label"). One line of plain text, trimmed, 1..40 code points.
 * It is display-only: no runtime path reads it, and it is never sent to a kit or a provider.
 */
export const STEP_LABEL_LIMITS = { minChars: 1, maxChars: 40 } as const;

/** Exactly one of `assetId` or `text` (R7). `text` is spoken with Workers AI TTS from the APPLIED revision only. */
export type PlayStep =
  | { id: string; type: "play"; assetId: string; text?: undefined; nextStepId: string | null; label?: string }
  | { id: string; type: "play"; text: string; assetId?: undefined; nextStepId: string | null; label?: string };

/**
 * Ask a question. The Worker speaks `promptText` (when set), then listens for the answer: keys pressed on the phone's
 * keypad (`dtmf`, up to `maxDigits`, ended early by #), or a spoken reply (`speech`, transcribed when the caller stops
 * talking). `timeoutMs` is how long it waits for the whole answer. The answer is kept for the call only: a Send to a
 * webhook step later in the flow carries it, and a branch can follow it. Nothing is stored.
 */
export type GatherStep =
  | {
      id: string;
      label?: string;
      type: "gather";
      input: "dtmf";
      maxDigits: number;
      timeoutMs: number;
      /** Optional typed prompt spoken before collecting digits (R7). Same limits as Play `text`. */
      promptText?: string;
      nextStepId: string | null;
    }
  | {
      id: string;
      label?: string;
      type: "gather";
      input: "speech";
      maxDigits?: undefined;
      timeoutMs: number;
      promptText?: string;
      nextStepId: string | null;
    };

/** The longest a spoken answer is listened to, whatever the step's `timeoutMs`. */
export const SPEECH_ANSWER_MAX_MS = 60_000;

export interface BranchCase {
  equals: string;
  nextStepId: string;
}

export interface BranchStep {
  id: string;
  label?: string;
  type: "branch";
  on: "gather_result";
  cases: BranchCase[];
  defaultStepId: string | null;
}

export interface DialStep {
  id: string;
  label?: string;
  type: "dial";
  targetId: string;
  timeoutMs: number;
  onAnswerStepId: string | null;
  onNoAnswerStepId: string | null;
}

export interface HangupStep {
  id: string;
  label?: string;
  type: "hangup";
  reason: "completed" | "caller" | "policy";
}

/**
 * The language an agent step speaks, as a BCP-47 code from this short list, or "auto". An agent step with no
 * `language` is English (`DEFAULT_AGENT_LANGUAGE`), so a flow saved before this field existed is English-locked.
 * "auto" ("Detect language") replies in the caller's language and asks when unsure. Keep this list the same in worker/ and dashboard/ copies.
 */
export const AGENT_LANGUAGES = {
  "en-US": "English",
  "es-US": "Spanish",
  "fr-FR": "French",
  "de-DE": "German",
  "it-IT": "Italian",
  "pt-BR": "Portuguese",
  "he-IL": "Hebrew",
  "hi-IN": "Hindi",
  "ja-JP": "Japanese",
  "zh-CN": "Mandarin Chinese",
} as const;
export type AgentLanguageCode = keyof typeof AGENT_LANGUAGES;
export const AGENT_LANGUAGE_AUTO = "auto" as const;
export type AgentLanguage = AgentLanguageCode | typeof AGENT_LANGUAGE_AUTO;
export const DEFAULT_AGENT_LANGUAGE: AgentLanguageCode = "en-US";

export function isAgentLanguage(value: unknown): value is AgentLanguage {
  return value === AGENT_LANGUAGE_AUTO || (typeof value === "string" && Object.prototype.hasOwnProperty.call(AGENT_LANGUAGES, value));
}

/** The language a call on this agent step uses. Absent means English. */
export function agentStepLanguage(step: { language?: AgentLanguage }): AgentLanguage {
  return step.language ?? DEFAULT_AGENT_LANGUAGE;
}

export interface AgentStep {
  id: string;
  label?: string;
  type: "agent";
  promptId: string;
  maxDurationMs: number;
  nextStepId: string | null;
  /** Whether the agent speaks first when the call connects. Absent means yes. */
  greetFirst?: boolean;
  /** The language the agent speaks: a code from `AGENT_LANGUAGES`, or "auto". Absent means English. */
  language?: AgentLanguage;
  /**
   * Which AI agent the step talks through: Gemini, ChatGPT (`openai`) or xAI. Absent means Gemini, as every step did
   * before the others. Its key is set once on the Integrations page; the choice is the step's own.
   */
  provider?: AiVoiceId;
  /**
   * The AI's voice: one of that agent's own voices (`AI_AGENTS` in ai-voices.ts). Absent means the agent's default
   * (for Gemini, the Worker's own `GEMINI_LIVE_VOICE`, or Google's default when that is empty).
   */
  voice?: string;
  companionActions?: string[];
  /**
   * Owner-edited prompt text for this step. Absent means the call reads the `prompt` table row for `promptId`.
   * Present only on a revision that saved a prompt draft. The next call uses it after that revision is applied.
   */
  promptText?: string;
}

/**
 * Send a text: one SMS to the number set in the step (`to`, E.164, never an emergency number), sent through the
 * account's Twilio integration. The step runner sends it and moves straight on; the caller hears nothing. `text` has
 * the same limits as spoken text.
 */
export interface TextStep {
  id: string;
  label?: string;
  type: "text";
  to: string;
  text: string;
  nextStepId: string | null;
}

/**
 * Send to a webhook: one JSON POST to the https address set in the step, with the answers given so far on this call
 * (see `WebhookStepEvent` in integrations.ts). The step runner sends it and moves straight on; the caller hears
 * nothing. The address follows the same rules as the Webhook integration's (no IP addresses or local names); when that
 * integration has a signing secret, the request is signed with it.
 */
export interface WebhookStep {
  id: string;
  label?: string;
  type: "webhook";
  address: string;
  nextStepId: string | null;
}

export type FlowStep = PlayStep | GatherStep | BranchStep | DialStep | HangupStep | AgentStep | TextStep | WebhookStep | CalendarStep | AgentMessageStep | ConnectAgentStep;
/** How many days a Read my calendar step covers, starting today in the household time zone. */
export const CALENDAR_DAY_LIMITS = { min: 1, max: 7 } as const;
/** A Google Calendar id: "primary", or an address such as `abc123@group.calendar.google.com`. */
export const CALENDAR_ID_PATTERN = /^(?:primary|[A-Za-z0-9._%+#-]{1,200}@[A-Za-z0-9.-]{1,100})$/;

/** What a Read my calendar step reads of each event. */
export const CALENDAR_DETAILS = ["time", "title", "location", "description"] as const;
export type CalendarDetail = (typeof CALENDAR_DETAILS)[number];

/**
 * Read my calendar: the events on the account's connected Google Calendar for `days` days from today (household time),
 * from the calendar named in the step (`calendarId`, "primary" for the account's own). With `deliver: "say"` the Worker
 * reads them out with text to speech, like a Say a message step. With `deliver: "ai"` they are handed to the Talk to AI
 * step that follows, which talks the caller through them; with no Talk to AI after it, they are read out instead.
 * `events: "next"` reads only the first event that has not ended yet; `"all"` reads every event in the range. `details`
 * says what is read of each one (at least one of them, in `CALENDAR_DETAILS` order).
 */
export interface CalendarStep {
  id: string;
  label?: string;
  type: "calendar";
  calendarId: string;
  days: number;
  events: "all" | "next";
  details: CalendarDetail[];
  deliver: "say" | "ai";
  nextStepId: string | null;
}

/** A personal agent's id, as `/v0/agents` gives it. */
export const AGENT_ID_PATTERN = /^agt_[0-9a-f]{16}$/;

/**
 * Leave a message for an agent: the Worker says who the message is for, listens, and puts the words in that personal
 * agent's inbox, which the agent reads over MCP. With `requirePin` the caller dials the household PIN first (the one
 * Computer Companion uses); the Worker checks it and the agent never sees it. An agent that cannot take messages from
 * this phone is said to be unavailable, and the call goes on.
 */
export interface AgentMessageStep {
  id: string;
  label?: string;
  type: "agent_message";
  agentId: string;
  requirePin: boolean;
  nextStepId: string | null;
}

/** What the caller hears until the agent joins: a tune, jokes, or small talk from the phone's AI voice. */
export const HOLD_KINDS = ["music", "jokes", "chat"] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

/**
 * Connect to my agent: the Worker starts that personal agent, and the phone's AI voice talks with the caller until it
 * joins, then passes questions and answers between them. The PIN works as it does for a message. The flow goes on to
 * `nextStepId` only when the agent cannot be reached; a call that it joined ends when the caller is done.
 */
export interface ConnectAgentStep {
  id: string;
  label?: string;
  type: "connect_agent";
  agentId: string;
  requirePin: boolean;
  whileWaiting: HoldKind;
  nextStepId: string | null;
}

export interface FlowRevision {
  schemaVersion: typeof FLOW_SCHEMA_VERSION;
  flowId: string;
  name: string;
  revision: number;
  entryStepId: string;
  steps: FlowStep[];
}

export interface FlowSnapshot {
  flowId: string;
  revision: number;
  entryStepId: string;
  entryType: StepType;
  maxDurationMs: number | null;
  /** The entry agent step speaks first. Set by snapshotFlow; absent on a snapshot taken before this field existed. */
  greetFirst?: boolean;
}

export function snapshotFlow(flow: FlowRevision): FlowSnapshot | null {
  const entry = flow.steps.find((step) => step.id === flow.entryStepId);
  if (!entry) return null;
  return {
    flowId: flow.flowId,
    revision: flow.revision,
    entryStepId: entry.id,
    entryType: entry.type,
    maxDurationMs: entry.type === "agent" ? entry.maxDurationMs : null,
    greetFirst: entry.type === "agent" && entry.greetFirst !== false,
  };
}

/** Paired device and local action fingerprints. No tool arguments or credentials. */
export function validCompanionActions(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 12 &&
    new Set(value).size === value.length && value.every(ref => typeof ref === "string" && /^[a-f0-9]{32}\.[a-f0-9]{32}$/.test(ref));
}
