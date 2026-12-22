import { AGENT_PROMPT_LIMITS, agentPromptText } from "../../../shared/contracts/agent-prompt";
import {
  validCompanionActions,
  AGENT_LANGUAGES,
  AGENT_LANGUAGE_AUTO,
  agentStepLanguage,
  isAgentLanguage,
  type AgentLanguage,
} from "../../../shared/contracts/flow";
import type { FlowStep, StepType } from "../../../shared/contracts/index";
import { aiAgent, isVoiceOf, stepAgent } from "../../../shared/contracts/ai-voices";
import { isAiVoiceId, type AiVoiceId } from "../../../shared/contracts/integrations";
import { V1_EDIT_LIMITS_PROPOSAL } from "../../../shared/contracts/proposals";
import type { DraftIssue, DraftIssueCode, DraftKey, FlowAnnotations, FlowRevision, StepAnnotation, StepDraft, StepDraftChanges } from "./types";

/**
 * Pure draft rules for product decisions P1/P2, the v1 editable set, and the follow-ups.
 * A draft is keyed by (flowId, baseRevision, stepId). A label, branch targets, and an agent step's prompt text can
 * change through Save and Apply. Step ids, order, types, models, and dial targets cannot. The prompt text is stored
 * on the draft revision and is what the next call reads only after Apply. A branch path to or from a Dial step is
 * read-only. A step may not name itself as a next step. Save checks the edited step; Apply checks every step of the
 * resulting revision; the sample adapter keeps `validateFlow` as the backstop.
 */
export const STEP_LABEL_MAX_CHARS = V1_EDIT_LIMITS_PROPOSAL.stepLabelMaxChars;

/** Dashboard-local typed spoken line cap (default A2). Not in shared/contracts; Server's planned 1-500 is not frozen. */
export const TTS_MAX_CHARS = 300;

/**
 * Product decision 4: the spoken-line field stays hidden until Server confirms where the runtime reads it.
 * While this is false, Save and Apply refuse `ttsText` as `forbidden_field`. The rules below stay ready behind `{ tts: true }`.
 */
export const TTS_WIRED = false;

/**
 * The dashboard's emergency dial-target guard. It covers the repo's `EMERGENCY_TARGET = /^(911|112|999)$/i` in
 * shared/schema/flow.ts plus "000" (product decision 1). Server's list is authoritative and longer; this is a subset guard
 * that rejects with the same code, `emergency_not_configurable_in_flow`.
 */
export const EMERGENCY_DIAL_TARGETS: ReadonlySet<string> = new Set(["911", "112", "999", "000"]);

/** A value made only of digits and phone punctuation (space, +, -, ., parentheses). Letters or `_` never qualify. */
const PHONE_LIKE = /^[+\s().\-\d]+$/;

/**
 * Trimmed and case-insensitive, as the repo regex is. A phone-like value (only digits and phone punctuation, such as
 * "+911", "9 1 1", or "(911)") whose digits are in the set also counts. An ordinary id that merely contains those
 * digits, such as `floor1_room12` or `target_911_lobby`, does not (INTERIM ruling on REV-r2-A-1 / B-3). The repo's
 * `emergency` and `pstn` substring rule is mirrored as-is, so this never accepts what validateFlow rejects.
 */
export function isEmergencyDialTarget(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (EMERGENCY_DIAL_TARGETS.has(normalized)) return true;
  if (PHONE_LIKE.test(normalized) && EMERGENCY_DIAL_TARGETS.has(normalized.replace(/\D/g, ""))) return true;
  return normalized.includes("emergency") || normalized.includes("pstn");
}

/** U+2028/U+2029 line and paragraph separators, U+202A-U+202E bidi embeddings and overrides, U+2066-U+2069 bidi isolates. */
const LABEL_FORBIDDEN_FORMAT: ReadonlySet<number> = new Set([
  0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

/**
 * Not plain one-line text: any control character (Unicode category Cc: U+0000-U+001F and U+007F-U+009F, so tab, CR,
 * and LF too), or one of the separators and bidi controls above. Written as code points so the source holds no
 * invisible characters.
 */
export function hasForbiddenLabelChar(value: string): boolean {
  for (const char of value) {
    const point = char.codePointAt(0) ?? 0;
    if (point <= 0x1f || (point >= 0x7f && point <= 0x9f) || LABEL_FORBIDDEN_FORMAT.has(point)) return true;
  }
  return false;
}

/** Length in Unicode code points, so an emoji counts once. The counter and the cap use the same count. */
export function charCount(value: string): number {
  return [...value].length;
}

/** A count as the contract writes it, with a thousands separator: 30,000. */
export function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

export function ttsAllowed(type: StepType): boolean {
  return type === "play" || type === "gather";
}

export interface DraftRuleOptions {
  /** Validate `ttsText` instead of refusing it. Defaults to `TTS_WIRED`. */
  tts?: boolean;
}

export function sameDraftKey(a: DraftKey, b: DraftKey): boolean {
  return a.flowId === b.flowId && a.baseRevision === b.baseRevision && a.stepId === b.stepId;
}

/** `current` is the draft made on the flow's current revision. `conflicts` were made on a revision that has since moved. */
export function relateStepDraft(
  flow: FlowRevision,
  drafts: StepDraft[],
  stepId: string,
): { current: StepDraft | null; conflicts: StepDraft[] } {
  const mine = drafts.filter((draft) => draft.flowId === flow.flowId && draft.stepId === stepId);
  return {
    current: mine.find((draft) => draft.baseRevision === flow.revision) ?? null,
    conflicts: mine.filter((draft) => draft.baseRevision !== flow.revision),
  };
}

export function annotationOf(annotations: FlowAnnotations[], flow: FlowRevision, stepId: string): StepAnnotation {
  const record = annotations.find((item) => item.flowId === flow.flowId && item.revision === flow.revision);
  return record?.steps[stepId] ?? {};
}

const MESSAGES: Record<DraftIssueCode, string> = {
  unknown_step: "That step is not in this revision of the flow.",
  forbidden_field: "Only the step label, branch targets, and an agent step's prompt, language, AI agent and voice can change in v1.",
  prompt_not_agent: "Only an agent step has an agent prompt.",
  language_not_agent: "Only an agent step has a language.",
  language_invalid: "Choose a language from the list.",
  voice_not_agent: "Only an agent step has a voice.",
  voice_invalid: "Choose a voice from the list for this AI agent.",
  provider_invalid: "Choose Gemini, ChatGPT or xAI.",
  prompt_empty: "Agent prompt is empty. Write the prompt before saving.",
  prompt_too_long: `Agent prompt is longer than ${formatCount(AGENT_PROMPT_LIMITS.maxChars)} characters.`,
  prompt_invalid: "Agent prompt must be plain text, with no control or direction characters.",
  label_too_long: `Step label is longer than ${STEP_LABEL_MAX_CHARS} characters.`,
  label_multiline: "Step label must be one line of plain text, with no tabs, line breaks, or control or direction characters.",
  tts_not_allowed_on_step: "Only a Play or Gather step has a spoken line.",
  tts_empty: "Spoken line is empty. Clear it instead of saving blank text.",
  tts_too_long: `Spoken line is longer than ${TTS_MAX_CHARS} characters.`,
  case_set_changed:
    "Branch keys, the number of paths, and whether other keys have a next step cannot change in v1. Only where each path goes can change.",
  dangling_next: "A path goes to a step that is not in this flow (dangling_next).",
  self_reference: "A step cannot go to itself (self_reference).",
  branch_dial_read_only: "A branch path to or from a Dial step is read-only in v1 (branch_dial_read_only).",
  emergency_not_configurable_in_flow:
    "A Dial step names an emergency number. Emergency calling is not configurable in a flow (emergency_not_configurable_in_flow).",
  duplicate_case_key: "Two branch paths use the same key.",
  step_set_changed: "Applying would add, remove, reorder, or change a step that v1 cannot edit.",
};

/** Why `value` cannot be saved as an agent prompt, or null when it can. The message does not include the text. */
export function agentPromptIssue(stepId: string, value: string): DraftIssue | null {
  if (agentPromptText(value) !== undefined) return null;
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  if (normalized === "") return issue("prompt_empty", stepId);
  if (charCount(normalized) > AGENT_PROMPT_LIMITS.maxChars) return issue("prompt_too_long", stepId);
  return issue("prompt_invalid", stepId);
}

export function issue(code: DraftIssueCode, stepId: string): DraftIssue {
  return { code, stepId, message: MESSAGES[code] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unique(issues: DraftIssue[]): DraftIssue[] {
  const seen = new Set<string>();
  return issues.filter((item) => {
    const key = `${item.code}:${item.stepId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function isDialStep(flow: FlowRevision, stepId: string | null): boolean {
  return stepId !== null && flow.steps.some((step) => step.id === stepId && step.type === "dial");
}

/** Steps a branch path may be pointed at in v1: existing steps, not the branch itself, and not a Dial step. */
export function branchTargetChoices(flow: FlowRevision, branchStepId: string): FlowStep[] {
  return flow.steps.filter((step) => step.id !== branchStepId && step.type !== "dial");
}

/** Every step id a step can go to next. Mirrors `nextIds` in shared/schema/flow.ts. */
export function nextTargets(step: FlowStep): string[] {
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
    case "branch":
      return [...step.cases.map((item) => item.nextStepId), ...(step.defaultStepId ? [step.defaultStepId] : [])];
    case "dial":
      return [...(step.onAnswerStepId ? [step.onAnswerStepId] : []), ...(step.onNoAnswerStepId ? [step.onNoAnswerStepId] : [])];
    case "hangup":
      return [];
  }
}

/** Target checks on one resulting step: self_reference, dangling_next, and an emergency dial target. */
function targetIssues(ids: Set<string>, step: FlowStep): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const targets = nextTargets(step);
  if (targets.includes(step.id)) issues.push(issue("self_reference", step.id));
  if (targets.some((target) => !ids.has(target))) issues.push(issue("dangling_next", step.id));
  if (step.type === "dial" && isEmergencyDialTarget(step.targetId)) issues.push(issue("emergency_not_configurable_in_flow", step.id));
  return issues;
}

/** Emergency dial targets anywhere in a flow. Pasting can never give a phone one of these. */
export function emergencyDialSteps(flow: FlowRevision): string[] {
  return flow.steps.flatMap((step) => (step.type === "dial" && isEmergencyDialTarget(step.targetId) ? [step.id] : []));
}

/** Dial target ids a flow can call, in step order, without repeats. */
export function dialTargetsOf(flow: FlowRevision | undefined): string[] {
  if (!flow) return [];
  return [...new Set(flow.steps.flatMap((step) => (step.type === "dial" ? [step.targetId] : [])))];
}

function withBranch(step: FlowStep, branch: StepDraftChanges["branch"]): FlowStep {
  if (step.type !== "branch" || !branch) return structuredClone(step);
  return {
    ...structuredClone(step),
    cases: step.cases.map((item, index) => ({ equals: item.equals, nextStepId: branch.cases[index]?.nextStepId ?? item.nextStepId })),
    defaultStepId: branch.defaultStepId,
  };
}

/**
 * Hard checks at Save, repeated at Apply, on the edited step only. Runtime guards stay even though the type has no
 * dial, prompt, or model key.
 */
export function validateStepDraft(
  flow: FlowRevision,
  input: StepDraft,
  options: DraftRuleOptions = {},
): { ok: true; changes: StepDraftChanges } | { ok: false; issues: DraftIssue[] } {
  const tts = options.tts ?? TTS_WIRED;
  const step = flow.steps.find((item) => item.id === input.stepId);
  if (!step) return { ok: false, issues: [issue("unknown_step", input.stepId)] };
  const raw: unknown = input.changes;
  if (!isRecord(raw)) return { ok: false, issues: [issue("forbidden_field", step.id)] };
  const allowed = tts ? ["label", "ttsText", "branch", "promptText", "language", "provider", "voice", "companionActions"] : ["label", "branch", "promptText", "language", "provider", "voice", "companionActions"];
  const issues: DraftIssue[] = [];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) issues.push(issue("forbidden_field", step.id));
  const changes: StepDraftChanges = {};
  if ("label" in raw) {
    const label = raw.label;
    if (label === null) changes.label = null;
    else if (typeof label !== "string") issues.push(issue("forbidden_field", step.id));
    else if (hasForbiddenLabelChar(label)) issues.push(issue("label_multiline", step.id));
    else if (charCount(label.trim()) > STEP_LABEL_MAX_CHARS) issues.push(issue("label_too_long", step.id));
    else changes.label = label.trim() === "" ? null : label.trim();
  }
  if (tts && "ttsText" in raw) {
    const text = raw.ttsText;
    if (!ttsAllowed(step.type)) issues.push(issue("tts_not_allowed_on_step", step.id));
    else if (text === null) changes.ttsText = null;
    else if (typeof text !== "string") issues.push(issue("forbidden_field", step.id));
    else if (text.trim() === "") issues.push(issue("tts_empty", step.id));
    else if (charCount(text.trim()) > TTS_MAX_CHARS) issues.push(issue("tts_too_long", step.id));
    else changes.ttsText = text.trim();
  }
  if ("promptText" in raw) {
    const text = raw.promptText;
    if (step.type !== "agent") issues.push(issue("prompt_not_agent", step.id));
    else if (text === null) changes.promptText = null;
    else if (typeof text !== "string") issues.push(issue("forbidden_field", step.id));
    else {
      const normalized = agentPromptText(text);
      if (normalized === undefined) {
        const problem = agentPromptIssue(step.id, text);
        if (problem) issues.push(problem);
      } else changes.promptText = normalized;
    }
  }
  if ("language" in raw) {
    if (step.type !== "agent") issues.push(issue("language_not_agent", step.id));
    else if (!isAgentLanguage(raw.language)) issues.push(issue("language_invalid", step.id));
    else changes.language = raw.language;
  }
  // The voice is checked against the agent the step will have: the draft's, else the step's own.
  let agent: AiVoiceId = step.type === "agent" ? stepAgent(step) : "gemini";
  if ("provider" in raw) {
    if (step.type !== "agent") issues.push(issue("voice_not_agent", step.id));
    else if (raw.provider !== null && !isAiVoiceId(raw.provider)) issues.push(issue("provider_invalid", step.id));
    else {
      // Gemini is kept as no provider, so a Gemini step never shows a change it does not have.
      changes.provider = raw.provider === "gemini" ? null : raw.provider;
      agent = raw.provider ?? "gemini";
    }
  }
  if ("companionActions" in raw) {
    if (step.type !== "agent" || (raw.companionActions !== null && !validCompanionActions(raw.companionActions))) issues.push(issue("forbidden_field", step.id));
    else changes.companionActions = raw.companionActions;
  }
  if ("voice" in raw) {
    if (step.type !== "agent") issues.push(issue("voice_not_agent", step.id));
    else if (raw.voice !== null && !isVoiceOf(agent, raw.voice)) issues.push(issue("voice_invalid", step.id));
    else changes.voice = raw.voice as string | null;
  } else if ("provider" in raw && step.type === "agent" && step.voice !== undefined && !isVoiceOf(agent, step.voice)) {
    // A new agent with the old agent's voice still on the step: that voice is not one of the new agent's.
    issues.push(issue("voice_invalid", step.id));
  }
  if ("branch" in raw) {
    const branch = raw.branch;
    if (step.type !== "branch") issues.push(issue("forbidden_field", step.id));
    else if (
      !isRecord(branch) ||
      !Array.isArray(branch.cases) ||
      branch.cases.length !== step.cases.length ||
      !(branch.defaultStepId === null || typeof branch.defaultStepId === "string") ||
      // INTERIM ruling on REV-r2-B-1: a default may not change between "no next step" (null) and a step.
      (branch.defaultStepId === null) !== (step.defaultStepId === null) ||
      branch.cases.some(
        (item: unknown, index) =>
          !isRecord(item) || item.equals !== step.cases[index]?.equals || typeof item.nextStepId !== "string",
      )
    ) {
      issues.push(issue("case_set_changed", step.id));
    } else {
      const cases = branch.cases as { equals: string; nextStepId: string }[];
      const next = { cases: cases.map((item) => ({ equals: item.equals, nextStepId: item.nextStepId })), defaultStepId: branch.defaultStepId as string | null };
      const paths: [string | null, string | null][] = [
        ...step.cases.map((item, index): [string | null, string | null] => [item.nextStepId, next.cases[index]?.nextStepId ?? null]),
        [step.defaultStepId, next.defaultStepId],
      ];
      if (paths.some(([before, after]) => before !== after && (isDialStep(flow, before) || isDialStep(flow, after)))) {
        issues.push(issue("branch_dial_read_only", step.id));
      }
      changes.branch = next;
    }
  }
  if (issues.length === 0) {
    const ids = new Set(flow.steps.map((item) => item.id));
    issues.push(...targetIssues(ids, withBranch(step, changes.branch)));
  }
  if (issues.length > 0) return { ok: false, issues: unique(issues) };
  return { ok: true, changes };
}

/** Drops values equal to the base revision, so a draft that changes nothing is not kept. */
export function dropUnchanged(flow: FlowRevision, annotation: StepAnnotation, stepId: string, changes: StepDraftChanges): StepDraftChanges {
  const step = flow.steps.find((item) => item.id === stepId);
  const next: StepDraftChanges = {};
  if (changes.label !== undefined && changes.label !== (annotation.label ?? null)) next.label = changes.label;
  if (changes.ttsText !== undefined && changes.ttsText !== (annotation.ttsText ?? null)) next.ttsText = changes.ttsText;
  if (changes.branch && step?.type === "branch") {
    const base = JSON.stringify({ cases: step.cases, defaultStepId: step.defaultStepId });
    if (JSON.stringify(changes.branch) !== base) next.branch = changes.branch;
  }
  if (changes.language !== undefined && step?.type === "agent" && changes.language !== agentStepLanguage(step)) {
    next.language = changes.language;
  }
  if (changes.provider !== undefined && step?.type === "agent" && (changes.provider ?? "gemini") !== stepAgent(step)) next.provider = changes.provider;
  if (changes.companionActions !== undefined && step?.type === "agent" && JSON.stringify(changes.companionActions ?? []) !== JSON.stringify(step.companionActions ?? [])) next.companionActions = changes.companionActions;
  if (changes.voice !== undefined && step?.type === "agent" && changes.voice !== (step.voice ?? null)) next.voice = changes.voice;
  return next;
}

function currentDrafts(flow: FlowRevision, drafts: StepDraft[]): StepDraft[] {
  return drafts.filter((draft) => draft.flowId === flow.flowId && draft.baseRevision === flow.revision);
}

/** A copy of `step` with the draft's language. An agent step drafted back to English keeps no `language` key. */
export function withLanguage(step: FlowStep, language: StepDraftChanges["language"]): FlowStep {
  if (step.type !== "agent" || language === undefined) return step;
  const { language: _old, ...rest } = step;
  return language === "en-US" && step.language === undefined ? rest : { ...rest, language };
}

/**
 * A copy of `step` with the draft's AI agent and voice. `null` drops the field: no `provider` is Gemini, and no `voice`
 * is the agent's default.
 */
export function withVoice(step: FlowStep, voice: StepDraftChanges["voice"], provider?: StepDraftChanges["provider"], actions?: string[] | null): FlowStep {
  if (step.type !== "agent") return step;
  let next: FlowStep = step;
  if (actions !== undefined) {
    const { companionActions: _old, ...rest } = next;
    next = actions === null ? rest : { ...rest, companionActions: actions };
  }
  if (provider !== undefined) {
    const { provider: _old, ...rest } = next;
    next = provider === null || provider === "gemini" ? rest : { ...rest, provider };
  }
  if (voice !== undefined && next.type === "agent") {
    const { voice: _old, ...rest } = next;
    next = voice === null ? rest : { ...rest, voice };
  }
  return next;
}

function withBranchTargets(flow: FlowRevision, drafts: StepDraft[]): FlowStep[] {
  return flow.steps.map((step) => {
    const changes = drafts.find((draft) => draft.stepId === step.id)?.changes;
    return withVoice(withLanguage(withBranch(step, changes?.branch), changes?.language), changes?.voice, changes?.provider, changes?.companionActions);
  });
}

/**
 * Reasons Apply is blocked. It re-runs the Save checks on every draft, then checks every step of the resulting
 * revision, so a base flow with a duplicate key, a self-reference, a dangling target, or an emergency dial is caught too.
 */
export function applyBlockers(flow: FlowRevision, drafts: StepDraft[], options: DraftRuleOptions = {}): DraftIssue[] {
  const mine = currentDrafts(flow, drafts);
  const issues: DraftIssue[] = [];
  for (const draft of mine) {
    const checked = validateStepDraft(flow, draft, options);
    if (!checked.ok) issues.push(...checked.issues);
  }
  const ids = new Set(flow.steps.map((step) => step.id));
  for (const step of withBranchTargets(flow, mine)) {
    if (step.type === "branch") {
      const keys = step.cases.map((item) => item.equals);
      if (new Set(keys).size !== keys.length) issues.push(issue("duplicate_case_key", step.id));
    }
    issues.push(...targetIssues(ids, step));
  }
  return unique(issues);
}

/**
 * Structural problems in a revision as served, with no draft: duplicate key, self_reference, dangling_next, and an
 * emergency dial. Apply runs the same checks, and paste refuses a flow that has any of them (INTERIM ruling on REV-r2-A-13).
 */
export function flowBlockers(flow: FlowRevision): DraftIssue[] {
  return applyBlockers(flow, []);
}

/**
 * Splits Apply's blockers into those a draft causes (Discard or fix the draft) and those already in the revision
 * itself (no draft to discard, and v1 cannot edit them). An issue the base revision has on its own is a revision issue.
 */
export function splitApplyBlockers(flow: FlowRevision, drafts: StepDraft[]): { draft: DraftIssue[]; revision: DraftIssue[] } {
  const base = new Set(flowBlockers(flow).map((item) => `${item.code}:${item.stepId}`));
  const all = applyBlockers(flow, drafts);
  return {
    draft: all.filter((item) => !base.has(`${item.code}:${item.stepId}`)),
    revision: all.filter((item) => base.has(`${item.code}:${item.stepId}`)),
  };
}

/** Plain-text lines describing what a draft changes. Used by the flow page and the step editor. */
export function draftSummary(draft: StepDraft): string[] {
  const lines: string[] = [];
  const { label, ttsText, branch, promptText, language, provider, voice } = draft.changes;
  if (label !== undefined) lines.push(label === null ? "Draft label: cleared" : `Draft label: ${label}`);
  if (language !== undefined) lines.push(`Draft language: ${agentLanguageLabel(language)}`);
  if (provider !== undefined) lines.push(`Draft AI agent: ${aiAgent(provider ?? "gemini").name}`);
  if (draft.changes.companionActions !== undefined) lines.push("Computer actions selected · " + (draft.changes.companionActions?.length ?? 0));
  if (voice !== undefined) lines.push(`Draft voice: ${voice ?? "Default"}`);
  if (promptText === null) lines.push("Draft agent prompt: cleared (uses the shared prompt, including later edits to it)");
  else if (promptText !== undefined) lines.push("Draft agent prompt: updated");
  // The spoken-line field is hidden (product decision 4). A draft from another adapter that carries one is named, not shown.
  if (ttsText !== undefined) lines.push("Draft has a spoken-line value, which v1 does not use. Apply refuses it.");
  if (branch) {
    const paths = branch.cases.map((item) => `${item.equals} goes to ${item.nextStepId}`);
    paths.push(branch.defaultStepId ? `other keys go to ${branch.defaultStepId}` : "other keys have no next step");
    lines.push(`Draft branch targets: ${paths.join("; ")}`);
  }
  return lines;
}

function withoutLanguage(step: FlowStep): FlowStep {
  if (step.type !== "agent") return step;
  const { language: _language, voice: _voice, provider: _provider, companionActions: _actions, ...rest } = step;
  return rest;
}

/** How the editor and draft summaries name a language. */
export function agentLanguageLabel(language: AgentLanguage): string {
  return language === AGENT_LANGUAGE_AUTO ? "Detect language" : AGENT_LANGUAGES[language];
}

/** Same ids, order, and types. Every non-branch step is unchanged, and a branch keeps its keys. */
export function sameSkeleton(base: FlowRevision, next: FlowRevision): boolean {
  if (base.flowId !== next.flowId || base.entryStepId !== next.entryStepId || base.steps.length !== next.steps.length) return false;
  return base.steps.every((step, index) => {
    const other = next.steps[index];
    if (!other || other.id !== step.id || other.type !== step.type) return false;
    // An agent step's language and voice are draftable fields, so they are not part of the skeleton.
    if (step.type === "agent" && other.type === "agent") return JSON.stringify(withoutLanguage(step)) === JSON.stringify(withoutLanguage(other));
    if (step.type !== "branch" || other.type !== "branch") return JSON.stringify(step) === JSON.stringify(other);
    return other.on === step.on && JSON.stringify(other.cases.map((item) => item.equals)) === JSON.stringify(step.cases.map((item) => item.equals));
  });
}

export interface BuildOptions extends DraftRuleOptions {
  /**
   * Test seam only. Production code never passes it. It replaces the step composer so a test can prove that the
   * `sameSkeleton` guard, not the composer alone, refuses an added, removed, reordered, or changed step.
   */
  composeSteps?: (flow: FlowRevision, drafts: StepDraft[]) => FlowStep[];
}

/** Builds revision N+1 of the same flow from the drafts on revision N. Nothing else changes. */
export function buildNextRevision(
  flow: FlowRevision,
  annotations: FlowAnnotations | null,
  drafts: StepDraft[],
  options: BuildOptions = {},
): { ok: true; flow: FlowRevision; annotations: FlowAnnotations } | { ok: false; issues: DraftIssue[] } {
  const mine = currentDrafts(flow, drafts);
  const blockers = applyBlockers(flow, mine, options);
  if (blockers.length > 0) return { ok: false, issues: blockers };
  const next: FlowRevision = {
    schemaVersion: flow.schemaVersion,
    flowId: flow.flowId,
    name: flow.name,
    revision: flow.revision + 1,
    entryStepId: flow.entryStepId,
    steps: (options.composeSteps ?? withBranchTargets)(flow, mine),
  };
  if (!sameSkeleton(flow, next)) return { ok: false, issues: [issue("step_set_changed", flow.entryStepId)] };
  const steps: Record<string, StepAnnotation> = structuredClone(
    annotations && annotations.flowId === flow.flowId && annotations.revision === flow.revision ? annotations.steps : {},
  );
  for (const draft of mine) {
    const entry: StepAnnotation = { ...steps[draft.stepId] };
    if (draft.changes.label === null) delete entry.label;
    else if (draft.changes.label !== undefined) entry.label = draft.changes.label;
    if (draft.changes.ttsText === null) delete entry.ttsText;
    else if (draft.changes.ttsText !== undefined) entry.ttsText = draft.changes.ttsText;
    if (Object.keys(entry).length === 0) delete steps[draft.stepId];
    else steps[draft.stepId] = entry;
  }
  return { ok: true, flow: next, annotations: { flowId: flow.flowId, revision: next.revision, steps } };
}
