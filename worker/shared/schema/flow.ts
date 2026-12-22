import { validCompanionActions } from "../contracts/flow";
import { agentPromptText, resavedAgentPromptText, storedAgentPromptText } from "../contracts/agent-prompt";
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
  SPEECH_TEXT_LIMITS,
  isAgentLanguage,
  type AgentLanguage,
  STEP_LABEL_LIMITS,
  STEP_TYPES,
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
/** Emergency short codes. This phone can't call 911 or any emergency number; a flow that names one is refused. */
export const EMERGENCY_NUMBERS = ["911", "112", "999", "000", "110", "119", "933", "100", "101", "102", "108", "190", "911911"] as const;
const EMERGENCY_TARGET = new RegExp(`^(${EMERGENCY_NUMBERS.join("|")})$`, "i");
export const EMERGENCY_WORDS = ["emergency", "pstn", "sos", "police", "ambulance", "fire_dept"];

export interface FlowError {
  code:
    | "invalid_flow"
    | "invalid_id"
    | "duplicate_step_id"
    | "missing_entry"
    | "dangling_next"
    | "self_reference"
    | "invalid_speech_text"
    | "invalid_prompt_text"
    | "invalid_label"
    | "play_source_required"
    | "forbidden_reference"
    | "emergency_not_configurable_in_flow"
    | "unknown_step_type"
    | "limit_exceeded"
    | "invalid_address";
}

/**
 * Keys no flow may carry, at any level. The one web address a flow can hold is a Send to a webhook step's `address`,
 * which is checked against the integration address rules (`webhookStepAddress`) when saved and again when used.
 */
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

/**
 * Parses the optional owner-configured extra emergency list (env `EMERGENCY_EXTRA_NUMBERS`, comma or semicolon
 * separated). Each entry is 2..15 digits after removing spaces, dashes, dots, parentheses and one leading `+`.
 * Invalid entries are ignored. The result can only ADD to EMERGENCY_NUMBERS: there is no way to remove a built-in.
 */
export function parseExtraEmergencyNumbers(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const out = new Set<string>();
  for (const part of raw.split(/[,;]+/)) {
    const digits = part.replace(/[\s().\-]/g, "").replace(/^\+/, "");
    if (/^[0-9]{2,15}$/.test(digits)) out.add(digits);
  }
  return [...out];
}

export interface FlowValidationOptions {
  /** Extra emergency numbers from the owner. Added to the built-ins, never replacing them. */
  extraEmergencyNumbers?: readonly string[];
  /**
   * This revision is already stored. Its `promptText` may still hold invisible characters that a new
   * prompt cannot. New writes leave this off, so those characters stay rejected there.
   */
  storedPrompt?: boolean;
  /**
   * For a whole-flow save: the `promptText` each agent step holds in the revision being edited, by step id. A step
   * that posts that same text back is held to `storedMaxChars`, not `maxChars` (`resavedAgentPromptText`).
   */
  savedPromptTexts?: ReadonlyMap<string, string>;
  /**
   * The applied revision's `promptText` by step id. Used when the edited revision cannot be read, or its entry for
   * that step is missing or differs, so a label edit can still post that applied prompt back.
   */
  appliedPromptTexts?: ReadonlyMap<string, string>;
}

type PromptCheck = (stepId: string, value: unknown) => string | undefined;

function promptCheckFor(options: FlowValidationOptions): PromptCheck {
  if (options.storedPrompt === true) return (_stepId, value) => storedAgentPromptText(value);
  const saved = options.savedPromptTexts;
  const applied = options.appliedPromptTexts;
  return (stepId, value) => {
    const first = agentPromptText(value);
    if (first !== undefined) return first;
    const kept = saved?.get(stepId);
    if (kept !== undefined) {
      const match = resavedAgentPromptText(value, kept);
      if (match !== undefined) return match;
    }
    const appliedKept = applied?.get(stepId);
    return appliedKept === undefined ? undefined : resavedAgentPromptText(value, appliedKept);
  };
}

/**
 * True when a dial target names an emergency number or service, alone or as one `_`/`-`/`+` token of an id.
 * `extra` numbers are checked IN ADDITION to the built-ins, as a token (optionally `tel`/`e` prefixed) and as the
 * target's digits run together.
 */
export function emergencyTarget(value: string, extra: readonly string[] = []): boolean {
  const lower = value.toLowerCase();
  if (EMERGENCY_TARGET.test(lower) || EMERGENCY_WORDS.some((word) => lower.includes(word))) return true;
  const tokens = lower.split(/[_\-+]/);
  if (tokens.some((token) => EMERGENCY_TARGET.test(token) || /^(tel|e)?(911|112|999)$/.test(token))) return true;
  if (extra.length === 0) return false;
  const extras = new Set(extra);
  for (const token of tokens) {
    const match = /^(?:tel|e)?([0-9]+)$/.exec(token);
    if (match?.[1] && extras.has(match[1])) return true;
  }
  const digits = lower.replace(/[^0-9]/g, "");
  return digits.length > 0 && extras.has(digits);
}

/** A Send a text step's number: E.164 (a +, the country code, then the number), as the step stores it. */
export function textRecipient(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 16) return null;
  return /^\+[1-9][0-9]{7,14}$/.test(raw) ? raw : null;
}

/**
 * True when an E.164 number reaches emergency services: a built-in short code or an owner-added number, alone, with
 * a country code in front, or as the whole number. Errs on refusing. Checked when a flow is saved and again when
 * a text is sent.
 */
export function emergencyPhoneNumber(e164: string, extra: readonly string[] = []): boolean {
  const digits = e164.replace(/^\+/, "");
  if (emergencyTarget(digits, extra)) return true;
  const codes = [...EMERGENCY_NUMBERS, ...extra];
  // "+1 911", "+44 999" and the like: a short code after a 1 to 3 digit country code.
  if (codes.some((code) => digits.length <= code.length + 3 && digits.endsWith(code))) return true;
  // An owner-added number written the national way, with a leading trunk 0 ("07700 900123" for +44 7700 900123).
  return extra.some((code) => {
    const national = code.replace(/^0+/, "");
    return national.length >= 6 && national !== code && digits.length <= national.length + 3 && digits.endsWith(national);
  });
}

// C0 and C1 controls, DEL, line/paragraph separators, and bidi overrides/isolates.
const SPEECH_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Trimmed speech text, or undefined when it is not 1..500 characters of text without control characters or URLs. */
export function speechText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (SPEECH_FORBIDDEN.test(value)) return undefined;
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < SPEECH_TEXT_LIMITS.minChars || length > SPEECH_TEXT_LIMITS.maxChars) return undefined;
  if (badReference(trimmed)) return undefined;
  return trimmed;
}

/** Trimmed step label, or undefined when it is not 1..40 code points of one-line plain text without a URL. */
export function stepLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (SPEECH_FORBIDDEN.test(value)) return undefined;
  const trimmed = value.trim();
  const length = [...trimmed].length;
  if (length < STEP_LABEL_LIMITS.minChars || length > STEP_LABEL_LIMITS.maxChars) return undefined;
  if (badReference(trimmed)) return undefined;
  return trimmed;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value) && !badReference(value);
}

function visitCapReached(visits: number): boolean {
  return visits > FLOW_LIMITS.maxVisitsPerCall;
}

export { visitCapReached };

export function validateFlow(
  input: unknown,
  options: FlowValidationOptions = {},
): { ok: true; flow: FlowRevision } | { ok: false; errors: FlowError[] } {
  const extraEmergency = options.extraEmergencyNumbers ?? [];
  const promptCheck = promptCheckFor(options);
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
    const parsed = parseStep(raw, extraEmergency, promptCheck, options.storedPrompt === true);
    if (!parsed.ok) {
      errors.push({ code: parsed.code });
      // A step that names a valid id but fails to parse still exists, so it is not also reported as missing_entry.
      if (isRecord(raw) && validId(raw.id)) seen.add(raw.id);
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
        // R7: a step may not name itself as a branch case, branch default, next, onAnswer, or onNoAnswer target.
        if (nextId === step.id) errors.push({ code: "self_reference" });
        else if (!seen.has(nextId)) errors.push({ code: "dangling_next" });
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

function parseStep(
  raw: unknown,
  extraEmergency: readonly string[],
  promptCheck: PromptCheck,
  stored = false,
): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!isRecord(raw) || hasForbiddenKey(raw)) return { ok: false, code: "invalid_flow" };
  if (typeof raw.type !== "string" || !STEP_TYPES.includes(raw.type as StepType)) {
    return { ok: false, code: "unknown_step_type" };
  }
  if (!validId(raw.id)) return { ok: false, code: "invalid_id" };
  if (!("label" in raw)) return parseTypedStep(raw, extraEmergency, promptCheck, stored);
  // The optional label is checked here and removed, so each step parser keeps its exact key list.
  const label = stepLabel(raw.label);
  if (label === undefined) return { ok: false, code: "invalid_label" };
  const { label: _label, ...rest } = raw;
  const parsed = parseTypedStep(rest, extraEmergency, promptCheck, stored);
  return parsed.ok ? { ok: true, step: { ...parsed.step, label } } : parsed;
}

function parseTypedStep(
  raw: Record<string, unknown>,
  extraEmergency: readonly string[],
  promptCheck: PromptCheck,
  stored = false,
): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  switch (raw.type) {
    case "play":
      return parsePlay(raw);
    case "gather":
      return parseGather(raw);
    case "branch":
      return parseBranch(raw);
    case "dial":
      return parseDial(raw, extraEmergency);
    case "hangup":
      return parseHangup(raw);
    case "agent":
      return parseAgent(raw, promptCheck);
    case "text":
      return parseText(raw, extraEmergency, stored);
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

function parsePlay(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  const hasAsset = "assetId" in raw;
  const hasText = "text" in raw;
  // Exactly one of assetId or text (R7).
  if (hasAsset === hasText) {
    return exactKeys(raw, ["id", "type", "nextStepId", ...(hasAsset ? ["assetId", "text"] : [])])
      ? { ok: false, code: "play_source_required" }
      : { ok: false, code: "invalid_flow" };
  }
  if (!exactKeys(raw, ["id", "type", hasAsset ? "assetId" : "text", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  if (hasText) {
    const text = speechText(raw.text);
    if (text === undefined) return { ok: false, code: "invalid_speech_text" };
    return { ok: true, step: { id: raw.id as string, type: "play", text, nextStepId } };
  }
  if (!validId(raw.assetId)) return { ok: false, code: "invalid_id" };
  return { ok: true, step: { id: raw.id as string, type: "play", assetId: raw.assetId, nextStepId } };
}

function parseGather(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  const hasPrompt = "promptText" in raw;
  // A keypad answer says how many keys it takes; a spoken one has no such count.
  const speech = raw.input === "speech";
  const keys = ["id", "type", "input", ...(speech ? [] : ["maxDigits"]), "timeoutMs", "nextStepId", ...(hasPrompt ? ["promptText"] : [])];
  if (!exactKeys(raw, keys)) {
    return { ok: false, code: "invalid_flow" };
  }
  let promptText: string | undefined;
  if (hasPrompt) {
    promptText = speechText(raw.promptText);
    if (promptText === undefined) return { ok: false, code: "invalid_speech_text" };
  }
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
    step: {
      id: raw.id as string,
      type: "gather",
      input: "dtmf",
      maxDigits: raw.maxDigits,
      timeoutMs,
      ...prompt,
      nextStepId,
    },
  };
}

/** A Send to a webhook step's address: an https address that passes the integration address rules, as typed. */
export function webhookStepAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return checkAddress(raw, "https").ok ? raw : null;
}

function parseWebhook(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "address", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  const address = webhookStepAddress(raw.address);
  if (address === null) return { ok: false, code: "invalid_address" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  return { ok: true, step: { id: raw.id as string, type: "webhook", address, nextStepId } };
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

function parseDial(
  raw: Record<string, unknown>,
  extraEmergency: readonly string[] = [],
): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "targetId", "timeoutMs", "onAnswerStepId", "onNoAnswerStepId"])) {
    return { ok: false, code: "invalid_flow" };
  }
  const timeoutMs = timeout(raw.timeoutMs);
  const onAnswerStepId = optionalStepId(raw.onAnswerStepId);
  const onNoAnswerStepId = optionalStepId(raw.onNoAnswerStepId);
  if (typeof raw.targetId !== "string" || timeoutMs === undefined || onAnswerStepId === undefined || onNoAnswerStepId === undefined) {
    return { ok: false, code: "invalid_flow" };
  }
  if (emergencyTarget(raw.targetId, extraEmergency)) return { ok: false, code: "emergency_not_configurable_in_flow" };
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

function parseText(
  raw: Record<string, unknown>,
  extraEmergency: readonly string[] = [],
  /**
   * A stored revision. Its text step may have an empty number: migration 0016 gave one to a step whose saved number
   * had already been removed. That step sends nothing and the call still runs; a new save must give a number.
   */
  stored = false,
): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "to", "text", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  const to = stored && raw.to === "" ? "" : textRecipient(raw.to);
  if (to === null) return { ok: false, code: "invalid_flow" };
  if (to !== "" && emergencyPhoneNumber(to, extraEmergency)) return { ok: false, code: "emergency_not_configurable_in_flow" };
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  const text = speechText(raw.text);
  if (text === undefined) return { ok: false, code: "invalid_speech_text" };
  return { ok: true, step: { id: raw.id as string, type: "text", to, text, nextStepId } };
}

function parseCalendar(raw: Record<string, unknown>): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  if (!exactKeys(raw, ["id", "type", "calendarId", "days", "events", "details", "deliver", "nextStepId"])) return { ok: false, code: "invalid_flow" };
  if (typeof raw.calendarId !== "string" || !CALENDAR_ID_PATTERN.test(raw.calendarId)) return { ok: false, code: "invalid_flow" };
  if (typeof raw.days !== "number" || !Number.isInteger(raw.days) || raw.days < CALENDAR_DAY_LIMITS.min || raw.days > CALENDAR_DAY_LIMITS.max) {
    return { ok: false, code: "limit_exceeded" };
  }
  if (raw.deliver !== "say" && raw.deliver !== "ai") return { ok: false, code: "invalid_flow" };
  if (raw.events !== "all" && raw.events !== "next") return { ok: false, code: "invalid_flow" };
  const given = raw.details;
  if (!Array.isArray(given) || given.length === 0 || given.length > CALENDAR_DETAILS.length || given.some((item) => !CALENDAR_DETAILS.includes(item as CalendarDetail))) {
    return { ok: false, code: "invalid_flow" };
  }
  // Kept in one order, each once, so the same choice always saves the same way.
  const details = CALENDAR_DETAILS.filter((item) => given.includes(item));
  const nextStepId = optionalStepId(raw.nextStepId);
  if (nextStepId === undefined) return { ok: false, code: "invalid_id" };
  return {
    ok: true,
    step: { id: raw.id as string, type: "calendar", calendarId: raw.calendarId, days: raw.days, events: raw.events, details, deliver: raw.deliver, nextStepId },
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

function parseAgent(
  raw: Record<string, unknown>,
  promptCheck: PromptCheck,
): { ok: true; step: FlowStep } | { ok: false; code: FlowError["code"] } {
  // `greetFirst` and `promptText` are optional. Absent `greetFirst` means the agent greets first.
  // Absent `promptText` means the call reads the prompt table. Present `promptText` is the owner's draft.
  const base = ["id", "type", "promptId", "maxDurationMs", "nextStepId"];
  const hasGreet = Object.prototype.hasOwnProperty.call(raw, "greetFirst");
  const hasPrompt = Object.prototype.hasOwnProperty.call(raw, "promptText");
  // `language` is optional too. Absent means English; present must be a code from AGENT_LANGUAGES, or "auto".
  const hasLanguage = Object.prototype.hasOwnProperty.call(raw, "language");
  // `provider` is optional. Absent means Gemini; present must be a named AI agent.
  const hasProvider = Object.prototype.hasOwnProperty.call(raw, "provider");
  // `voice` is optional. Absent means the agent's default; present must be one of that agent's own voices.
  const hasVoice = Object.prototype.hasOwnProperty.call(raw, "voice");
  const keys = [
    ...base,
    ...(hasGreet ? ["greetFirst"] : []),
    ...(hasPrompt ? ["promptText"] : []),
    ...(hasLanguage ? ["language"] : []),
    ...(hasProvider ? ["provider"] : []),
    ...(hasVoice ? ["voice"] : []),
    ...("companionActions" in raw ? ["companionActions"] : []),
  ];
  if (!exactKeys(raw, keys)) return { ok: false, code: "invalid_flow" };
  if (hasGreet && typeof raw.greetFirst !== "boolean") return { ok: false, code: "invalid_flow" };
  if (hasLanguage && !isAgentLanguage(raw.language)) return { ok: false, code: "invalid_flow" };
  if (hasProvider && !isAiVoiceId(raw.provider)) return { ok: false, code: "invalid_flow" };
  const agent: AiVoiceId = hasProvider ? (raw.provider as AiVoiceId) : "gemini";
  if ("companionActions" in raw && !validCompanionActions(raw.companionActions)) return { ok: false, code: "invalid_flow" };
  if (hasVoice && !isVoiceOf(agent, raw.voice)) return { ok: false, code: "invalid_flow" };
  let promptText: string | undefined;
  if (hasPrompt) {
    promptText = promptCheck(raw.id as string, raw.promptText);
    if (promptText === undefined) return { ok: false, code: "invalid_prompt_text" };
  }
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
      ...(promptText === undefined ? {} : { promptText }),
      ...(hasLanguage ? { language: raw.language as AgentLanguage } : {}),
      ...(hasProvider ? { provider: agent } : {}),
      ...(hasVoice ? { voice: raw.voice as string } : {}),
      ...(validCompanionActions(raw.companionActions) ? { companionActions: raw.companionActions } : {}),
    },
  };
}
