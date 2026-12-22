import { validCompanionActions } from "../contracts/flow";
import { checkAddress } from "./address";
import { isVoiceOf } from "../contracts/ai-voices";
import { isAiVoiceId, type AiVoiceId } from "../contracts/integrations";
import {
  AGENT_ID_PATTERN,
  CALENDAR_DAY_LIMITS,
  CALENDAR_DETAILS,
  CALENDAR_ID_PATTERN,
  type CalendarDetail,
  FLOW_SCHEMA_VERSION,
  HOLD_KINDS,
  SPEECH_ANSWER_MAX_MS,
  STEP_TYPES,
  isAgentLanguage,
  type AgentLanguage,
  type FlowRevision,
  type FlowStep,
  type StepType,
} from "../contracts/flow";

export const FLOW_LIMITS = {
  maxSteps: 32,
  maxVisitsPerCall: 8,
  maxBranchCases: 16,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 120_000,
  maxAgentDurationMs: 900_000,
} as const;

const ID = /^[a-z][a-z0-9_]{1,63}$/;
const DTMF = /^[0-9*#]{1,8}$/;
const EMERGENCY_TARGET = /^(911|112|999)$/i;

export interface FlowError {
  code:
    | "invalid_flow"
    | "invalid_id"
    | "duplicate_step_id"
    | "missing_entry"
    | "dangling_next"
    | "forbidden_reference"
    | "emergency_not_configurable_in_flow"
    | "unknown_step_type"
    | "limit_exceeded"
    | "invalid_address";
}

const FORBIDDEN_KEYS = new Set([
  "url",
  "webhook",
  "tool",
  "tools",
  "script",
  "model",
  "endpoint",
  "command",
  "systeminstruction",
  "prompt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasForbiddenKey(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => FORBIDDEN_KEYS.has(key.toLowerCase()));
}

function badReference(value: string): boolean {
  return value.includes("://") || /^(https?|wss?|javascript):/i.test(value);
}

function emergencyTarget(value: string): boolean {
  const lower = value.toLowerCase();
  return EMERGENCY_TARGET.test(value) || lower.includes("emergency") || lower.includes("pstn");
}

/** Emergency short codes the Worker refuses as a text's number: alone or after a 1 to 3 digit country code. */
const EMERGENCY_SHORT_CODES = ["911", "112", "999", "000", "110", "119", "933", "100", "101", "102", "108", "190", "911911"];

export function emergencyPhoneNumber(e164: string): boolean {
  const digits = e164.replace(/^\+/, "");
  return EMERGENCY_SHORT_CODES.some((code) => digits === code || (digits.length <= code.length + 3 && digits.endsWith(code)));
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value) && !badReference(value);
}

function visitCapReached(visits: number): boolean {
  return visits > FLOW_LIMITS.maxVisitsPerCall;
}

export { visitCapReached };

export function validateFlow(input: unknown): { ok: true; flow: FlowRevision } | { ok: false; errors: FlowError[] } {
  if (!isRecord(input) || hasForbiddenKey(input)) return { ok: false, errors: [{ code: "invalid_flow" }] };
  if (input.schemaVersion !== FLOW_SCHEMA_VERSION) return { ok: false, errors: [{ code: "invalid_flow" }] };
  const flowId = input.flowId;
  const name = input.name;
  const revision = input.revision;
  const entryStepId = input.entryStepId;
  if (!validId(flowId) || typeof name !== "string" || name.length < 1 || name.length > 80) {
    return { ok: false, errors: [{ code: "invalid_id" }] };
  }
  if (badReference(name)) return { ok: false, errors: [{ code: "forbidden_reference" }] };
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    return { ok: false, errors: [{ code: "invalid_flow" }] };
  }
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > FLOW_LIMITS.maxSteps) {
    return { ok: false, errors: [{ code: "limit_exceeded" }] };
  }

  const errors: FlowError[] = [];
  const steps: FlowStep[] = [];
  const seen = new Set<string>();

  for (const raw of input.steps) {
    const parsed = parseStep(raw);
    if (!parsed.ok) {
      errors.push({ code: parsed.code });
      continue;
    }
    if (seen.has(parsed.step.id)) errors.push({ code: "duplicate_step_id" });
    seen.add(parsed.step.id);
    steps.push(parsed.step);
  }

  if (!validId(entryStepId)) return { ok: false, errors: [...errors, { code: "missing_entry" }] };
  if (!seen.has(entryStepId)) errors.push({ code: "missing_entry" });

  if (errors.length === 0) {
    for (const step of steps) {
      for (const nextId of nextIds(step)) {
        if (!seen.has(nextId)) errors.push({ code: "dangling_next" });
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    flow: {
      schemaVersion: FLOW_SCHEMA_VERSION,
      flowId,
      name,
      revision,
      entryStepId,
      steps,
    },
  };
}

function nextIds(step: FlowStep): string[] {
  switch (step.type) {
    case "play":
    case "gather":
    case "agent":
    case "text":
    case "webhook":
    case "calendar":
    case "agent_message":
    case "connect_agent":
      return step.nextStepId ? [step.nextStepId] : [];
    case "hangup":
      return [];
    case "branch":
      return [
        ...step.cases.map((item) => item.nextStepId),
        ...(step.defaultStepId ? [step.defaultStepId] : []),
      ];
    case "dial":
      return [
        ...(step.onAnswerStepId ? [step.onAnswerStepId] : []),
        ...(step.onNoAnswerStepId ? [step.onNoAnswerStepId] : []),
      ];
    default:
      return [];
  }
}

function parseStep(raw: unknown): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!isRecord(raw) || hasForbiddenKey(raw)) return { ok: false, code: "invalid_flow" };
  if (typeof raw.type !== "string" || !STEP_TYPES.includes(raw.type as StepType)) {
    return { ok: false, code: "unknown_step_type" };
  }
  if (!validId(raw.id)) return { ok: false, code: "invalid_id" };
  switch (raw.type) {
    case "play":
      return parsePlay(raw);
    case "gather":
      return parseGather(raw);
    case "branch":
      return parseBranch(raw);
    case "dial":
      return parseDial(raw);
    case "hangup":
      return parseHangup(raw);
    case "agent":
      return parseAgent(raw);
    case "text":
      return parseText(raw);
    case "webhook":
      return parseWebhook(raw);
    case "calendar":
      return parseCalendar(raw);
    case "agent_message":
    case "connect_agent":
      return parsePersonalAgent(raw, raw.type);
    default:
      return { ok: false, code: "unknown_step_type" };
  }
}

/**
 * Send a text, checked as the Worker checks it: an E.164 number set in the step (never an emergency number, alone or
 * after a country code) and 1..500 characters. The Worker also refuses the owner's extra emergency numbers.
 */
function parseText(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "to", "text", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  if (typeof raw.to !== "string" || !/^\+[1-9][0-9]{7,14}$/.test(raw.to)) return { ok: false, code: "invalid_flow" };
  if (emergencyPhoneNumber(raw.to)) return { ok: false, code: "emergency_not_configurable_in_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  if (typeof raw.text !== "string") return { ok: false, code: "invalid_flow" };
  const text = raw.text.trim();
  if (text.length < 1 || [...text].length > 500 || /[\u0000-\u001f\u007f-\u009f]/.test(text) || text.includes("://")) {
    return { ok: false, code: "invalid_flow" };
  }
  return { ok: true, step: { id: raw.id as string, type: "text", to: raw.to, text, nextStepId } };
}

/** Mirrors the Worker's `parseCalendar`. */
function parseCalendar(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "calendarId", "days", "events", "details", "deliver", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  if (typeof raw.calendarId !== "string" || !CALENDAR_ID_PATTERN.test(raw.calendarId)) return { ok: false, code: "invalid_flow" };
  if (typeof raw.days !== "number" || !Number.isInteger(raw.days) || raw.days < CALENDAR_DAY_LIMITS.min || raw.days > CALENDAR_DAY_LIMITS.max) {
    return { ok: false, code: "invalid_flow" };
  }
  if ((raw.deliver !== "say" && raw.deliver !== "ai") || (raw.events !== "all" && raw.events !== "next")) return { ok: false, code: "invalid_flow" };
  const given = raw.details;
  if (!Array.isArray(given) || given.length === 0 || given.length > CALENDAR_DETAILS.length || given.some((item) => !CALENDAR_DETAILS.includes(item as CalendarDetail))) {
    return { ok: false, code: "invalid_flow" };
  }
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  const details = CALENDAR_DETAILS.filter((item) => given.includes(item));
  return { ok: true, step: { id: raw.id as string, type: "calendar", calendarId: raw.calendarId, days: raw.days, events: raw.events, details, deliver: raw.deliver, nextStepId } };
}

function exactKeys(raw: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(raw).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function optionalStepId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (validId(value)) return value;
  return undefined;
}

function timeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < FLOW_LIMITS.minTimeoutMs || value > FLOW_LIMITS.maxTimeoutMs) return undefined;
  return value;
}

/** Words a Say a message step speaks: 1 to 500 characters of one-line plain text with no web link. Mirrors the Worker. */
const SPEECH_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function speechText(value: unknown): string | undefined {
  if (typeof value !== "string" || SPEECH_FORBIDDEN.test(value)) return undefined;
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < 1 || length > 500 || badReference(trimmed)) return undefined;
  return trimmed;
}

function parsePlay(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  // A recording (assetId) or typed words (text), never both.
  const hasText = "text" in raw;
  if (!exactKeys(raw, ["id", "type", hasText ? "text" : "assetId", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  if (hasText) {
    const text = speechText(raw.text);
    if (text === undefined) return { ok: false, code: "invalid_flow" };
    return { ok: true, step: { id: raw.id as string, type: "play", text, nextStepId } };
  }
  if (!validId(raw.assetId)) return { ok: false, code: "invalid_id" };
  return { ok: true, step: { id: raw.id as string, type: "play", assetId: raw.assetId, nextStepId } };
}

function parseGather(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  // Mirrors the Worker: a keypad answer has a key count, a spoken one has none and waits at most a minute.
  const hasPrompt = "promptText" in raw;
  const speech = raw.input === "speech";
  const keys = ["id", "type", "input", ...(speech ? [] : ["maxDigits"]), "timeoutMs", "nextStepId", ...(hasPrompt ? ["promptText"] : [])];
  if (!exactKeys(raw, keys)) return { ok: false, code: "invalid_flow" };
  const promptText = hasPrompt ? speechText(raw.promptText) : undefined;
  if (hasPrompt && promptText === undefined) return { ok: false, code: "invalid_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  const timeoutMs = timeout(raw.timeoutMs);
  if ((raw.input !== "dtmf" && !speech) || nextStepId === undefined || timeoutMs === undefined) {
    return { ok: false, code: "invalid_flow" };
  }
  const prompt = promptText === undefined ? {} : { promptText };
  if (speech) {
    if (timeoutMs > SPEECH_ANSWER_MAX_MS) return { ok: false, code: "limit_exceeded" };
    return { ok: true, step: { id: raw.id as string, type: "gather", input: "speech", timeoutMs, ...prompt, nextStepId } };
  }
  if (typeof raw.maxDigits !== "number" || !Number.isInteger(raw.maxDigits) || raw.maxDigits < 1 || raw.maxDigits > 16) {
    return { ok: false, code: "limit_exceeded" };
  }
  return {
    ok: true,
    step: { id: raw.id as string, type: "gather", input: "dtmf", maxDigits: raw.maxDigits, timeoutMs, ...prompt, nextStepId },
  };
}

/** A Send to a webhook step: an https address that passes the integration address rules. Mirrors the Worker. */
function parseWebhook(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "address", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  if (typeof raw.address !== "string" || !checkAddress(raw.address, "https").ok) return { ok: false, code: "invalid_address" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  return { ok: true, step: { id: raw.id as string, type: "webhook", address: raw.address, nextStepId } };
}

function parseBranch(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "on", "cases", "defaultStepId"])) return { ok: false, code: "invalid_flow" };
  if (raw.on !== "gather_result" || !Array.isArray(raw.cases) || raw.cases.length < 1 || raw.cases.length > FLOW_LIMITS.maxBranchCases) {
    return { ok: false, code: "invalid_flow" };
  }
  const defaultStepId = optionalStepId(raw.defaultStepId);
  if (defaultStepId === undefined) return { ok: false, code: "invalid_id" };
  const cases = [];
  for (const item of raw.cases) {
    if (!isRecord(item) || !exactKeys(item, ["equals", "nextStepId"])) return { ok: false, code: "invalid_flow" };
    if (typeof item.equals !== "string" || !DTMF.test(item.equals) || !validId(item.nextStepId)) {
      return { ok: false, code: "invalid_flow" };
    }
    cases.push({ equals: item.equals, nextStepId: item.nextStepId });
  }
  return {
    ok: true,
    step: { id: raw.id as string, type: "branch", on: "gather_result", cases, defaultStepId },
  };
}

function parseDial(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "targetId", "timeoutMs", "onAnswerStepId", "onNoAnswerStepId"])) {
    return { ok: false, code: "invalid_flow" };
  }
  const timeoutMs = timeout(raw.timeoutMs);
  const onAnswerStepId = optionalStepId(raw.onAnswerStepId);
  const onNoAnswerStepId = optionalStepId(raw.onNoAnswerStepId);
  if (typeof raw.targetId !== "string" || timeoutMs === undefined || onAnswerStepId === undefined || onNoAnswerStepId === undefined) {
    return { ok: false, code: "invalid_flow" };
  }
  if (emergencyTarget(raw.targetId)) return { ok: false, code: "emergency_not_configurable_in_flow" };
  if (!validId(raw.targetId)) return { ok: false, code: "invalid_id" };
  return {
    ok: true,
    step: {
      id: raw.id as string,
      type: "dial",
      targetId: raw.targetId,
      timeoutMs,
      onAnswerStepId,
      onNoAnswerStepId,
    },
  };
}

/** Leave a message for an agent and Connect to my agent hold the same things, and the second says how the wait is filled. */
function parsePersonalAgent(raw: Record<string, unknown>, type: "agent_message" | "connect_agent"): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "agentId", "requirePin", "nextStepId", ...(type === "connect_agent" ? ["whileWaiting"] : [])])) return { ok: false, code: "invalid_flow" };
  if (typeof raw.agentId !== "string" || !AGENT_ID_PATTERN.test(raw.agentId) || typeof raw.requirePin !== "boolean") return { ok: false, code: "invalid_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  const step = { id: raw.id as string, agentId: raw.agentId, requirePin: raw.requirePin, nextStepId };
  if (type === "agent_message") return { ok: true, step: { ...step, type } };
  const whileWaiting = HOLD_KINDS.find((kind) => kind === raw.whileWaiting);
  return whileWaiting ? { ok: true, step: { ...step, type, whileWaiting } } : { ok: false, code: "invalid_flow" };
}

function parseHangup(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "reason"])) return { ok: false, code: "invalid_flow" };
  if (raw.reason !== "completed" && raw.reason !== "caller" && raw.reason !== "policy") {
    return { ok: false, code: "invalid_flow" };
  }
  return { ok: true, step: { id: raw.id as string, type: "hangup", reason: raw.reason } };
}

function parseAgent(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  // `greetFirst` is optional. When present it must be a boolean; when absent the agent greets first.
  const base = ["id", "type", "promptId", "maxDurationMs", "nextStepId"];
  const hasGreet = Object.prototype.hasOwnProperty.call(raw, "greetFirst");
  // `language` is optional too, with the Worker's rule: absent means English; present must be a code from
  // AGENT_LANGUAGES, or "auto".
  const hasLanguage = Object.prototype.hasOwnProperty.call(raw, "language");
  // `provider` and `voice` too, with the Worker's rule: absent `provider` means Gemini; absent `voice` means the agent's
  // default; a present voice must be one of that agent's own voices.
  const hasProvider = Object.prototype.hasOwnProperty.call(raw, "provider");
  const hasVoice = Object.prototype.hasOwnProperty.call(raw, "voice");
  const keys = [
    ...base,
    ...(hasGreet ? ["greetFirst"] : []),
    ...(hasLanguage ? ["language"] : []),
    ...(hasProvider ? ["provider"] : []),
    ...(hasVoice ? ["voice"] : []),
    ...("companionActions" in raw ? ["companionActions"] : []),
  ];
  if (!exactKeys(raw, keys)) {
    return { ok: false, code: "invalid_flow" };
  }
  if (hasGreet && typeof raw.greetFirst !== "boolean") return { ok: false, code: "invalid_flow" };
  if (hasLanguage && !isAgentLanguage(raw.language)) return { ok: false, code: "invalid_flow" };
  if (hasProvider && !isAiVoiceId(raw.provider)) return { ok: false, code: "invalid_flow" };
  const agent: AiVoiceId = hasProvider ? (raw.provider as AiVoiceId) : "gemini";
  if ("companionActions" in raw && !validCompanionActions(raw.companionActions)) return { ok: false, code: "invalid_flow" };
  if (hasVoice && !isVoiceOf(agent, raw.voice)) return { ok: false, code: "invalid_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (!validId(raw.promptId) || nextStepId === undefined) return { ok: false, code: "invalid_id" };
  if (
    typeof raw.maxDurationMs !== "number" ||
    !Number.isInteger(raw.maxDurationMs) ||
    raw.maxDurationMs < FLOW_LIMITS.minTimeoutMs ||
    raw.maxDurationMs > FLOW_LIMITS.maxAgentDurationMs
  ) {
    return { ok: false, code: "limit_exceeded" };
  }
  return {
    ok: true,
    step: {
      id: raw.id as string,
      type: "agent",
      promptId: raw.promptId,
      maxDurationMs: raw.maxDurationMs,
      nextStepId,
      ...(hasGreet ? { greetFirst: raw.greetFirst as boolean } : {}),
      ...(hasLanguage ? { language: raw.language as AgentLanguage } : {}),
      ...(hasProvider ? { provider: agent } : {}),
      ...(hasVoice ? { voice: raw.voice as string } : {}),
      ...(validCompanionActions(raw.companionActions) ? { companionActions: raw.companionActions } : {}),
    },
  };
}
