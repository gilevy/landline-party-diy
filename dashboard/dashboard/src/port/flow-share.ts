import type { AiVoiceId } from "../../../shared/contracts/integrations";
import { isVoiceOf, stepAgent } from "../../../shared/contracts/ai-voices";
import { AGENT_PROMPT_LIMITS, agentPromptText } from "../../../shared/contracts/agent-prompt";
import { agentStepLanguage, type AgentLanguage } from "../../../shared/contracts/flow";
import type { FlowStep } from "../../../shared/contracts/index";
import type { FlowAnnotations, FlowRevision, ForkFlowResult, KitStatus, PresenceLink, StepDraft } from "./types";
import { buildNextRevision } from "./flow-draft";

/** Shown for a 409 from the fork, and for an apply whose revision moved. */
export const CONFLICT_MESSAGE = "This changed somewhere else. Reload to see the latest.";

/** Live UI when the Worker has no atomic fork route. The dashboard does not copy and then assign. */
export const FORK_UNAVAILABLE = "Giving this phone its own copy isn't available on this server yet. Nothing was changed.";

export const DELETE_IN_USE = "A flow a phone uses can't be deleted. Nothing was deleted.";

export const PHONE_ON_ANOTHER = "This phone is on another flow now.";
export const PHONE_HAS_NO_FLOW = "This phone has no flow now. Reload to see the phones.";
export const FLOW_APPLIED_AGAIN = "The flow was applied again.";
export const DRAFT_CHANGED = "A draft changed. Reload to see the drafts.";
export const NOT_SHARED_MESSAGE = "This phone is the only one on this flow. Apply it to this phone.";
export const PHONE_GONE = "That phone is gone. Reload to see the phones.";
export const DELETE_NOT_AVAILABLE = "Deleting a flow isn't available on this server yet. Nothing was deleted.";
export const DRAFTS_SEEN_BY_EVERY_PHONE = "Saved drafts are seen by every phone on this flow until they're applied.";
export const SHARE_SET_CHANGED = "Who shares this flow changed. Check the list and choose again.";
export const EDITS_NOT_INCLUDED = "These unsaved edits can't be included in this phone's copy. Save or discard them first. Nothing was changed.";

/** A stored fork past this size is `flow_too_large`. Same figure as a flow edit: 262,144 minus a 256-byte envelope. */
export const FLOW_DEFINITION_MAX_BYTES = 261_888;

/**
 * Shown for 400 `flow_too_large`. The stored copy is the whole current draft, including saved edits on other steps,
 * plus this phone's unsaved edits. The editor keeps what was typed.
 */
export const FORK_TOO_LARGE =
  "This flow is too large to copy, saved drafts included. Shorten an agent prompt or the spoken lines on its steps. Emoji and non-Latin text take more room than English. Nothing was copied.";

/** 400 `flow_too_large` with `part: "shared"`. The restated shared copy is too large, not this phone's definition. */
export const SHARED_FORK_TOO_LARGE = "The shared flow is too large to split. Shorten it first. Nothing was changed.";

/** Same words Apply uses when a draft changes more than the screen can show. Fork uses it too. */
export const UNREADABLE_DRAFT =
  "The Worker's unapplied revision changes more than a label, branch target, or agent prompt, so it cannot be applied from here. Nothing was applied.";

/** 400 `flow_too_large` when adding a phone whose starter copy is over the limit. No phone is added. */
export const STARTER_TOO_LARGE = "That starter is too large to use. Choose another.";

/** Shown for 400 `flow_too_large` on Copy from… and New flow. Those copy the applied flow, not its drafts. */
export const COPY_TOO_LARGE =
  "This flow is too large to copy. Shorten an agent prompt or the spoken lines on its steps. Emoji and non-Latin text take more room than English. Nothing was copied.";

/** 400 `invalid_message` on a new phone flow when no step is named. */
export const NEW_FLOW_REFUSED = "This flow doesn't pass today's checks. Open it, fix it, and try again.";

/** A second same-flow `/flow/new` conflict: no flow id was minted, and nothing changed. */
export const NEW_FLOW_MINT_FAILED = "Couldn't make a new flow. Nothing was changed. Try again.";

/** The phone toast after a fork. The second sentence is for saved drafts the screen could show. */
export function forkSuccessToast(phoneName: string, sharedDraftDiscarded: boolean): string {
  const base = `${phoneName} now has its own flow.`;
  if (!sharedDraftDiscarded) return base;
  return `${base} Draft changes to the shared flow moved to ${phoneName}.`;
}

/** True when this flow has a draft the screen can show, so a discarded draft was a real change. */
export function visibleDraftMoved(stepDrafts: { flowId: string }[], unreadableDraftFlowIds: string[], flowId: string): boolean {
  if (unreadableDraftFlowIds.includes(flowId)) return false;
  return stepDrafts.some((draft) => draft.flowId === flowId);
}

/** Shown when delete still returns 409 `flow_in_use` after the screen tried to block it. */
export function flowInUseMessage(phoneCount: number): string {
  const phones = phoneCount === 1 ? "1 phone" : `${phoneCount} phones`;
  return `This flow is still used by ${phones}. Nothing was deleted.`;
}

export function phoneStatusLabel(status: KitStatus, presence: PresenceLink): "Online" | "Offline" | "Ringing" | "On a call" {
  if (status === "ringing") return "Ringing";
  if (status === "in_call") return "On a call";
  if (status === "idle" && presence === "fresh") return "Online";
  return "Offline";
}

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** One other phone names it. Three or more phones say how many others, and the list is separate. */
export function shareWithLabel(others: { displayName: string }[]): string | null {
  if (others.length === 0) return null;
  if (others.length === 1) return `Shared with ${others[0]!.displayName}`;
  return `Shared with ${others.length} other phones`;
}

export function alsoUsedBanner(others: { displayName: string }[]): string {
  return `Also used by ${joinNames(others.map((item) => item.displayName))}. You'll choose who gets these changes when you apply.`;
}

export function justSubline(others: { displayName: string }[], hasDraft = false): string {
  if (others.length === 0) {
    return hasDraft
      ? "This phone is the only one on this flow. Draft changes move to this phone."
      : "This phone is the only one on this flow.";
  }
  const names = joinNames(others.map((item) => item.displayName));
  const kept = others.length === 1 ? `${names} keeps the applied version.` : `${names} keep the applied version.`;
  if (!hasDraft) return kept;
  return `${kept} Draft changes move to this phone.`;
}

/** Two phones are named. Three or more read "All N phones". */
export function allPhonesLabel(phoneName: string, others: { displayName: string }[]): string {
  const count = others.length + 1;
  if (count >= 3) return `All ${count} phones`;
  if (others.length === 1) return `${phoneName} and ${others[0]!.displayName}`;
  return phoneName;
}

/** Most characters a flow name may have. The Worker refuses a longer one. */
export const FLOW_NAME_MAX = 80;

/**
 * A new name for a flow, checked as the Worker checks it (1 to 80 characters, no web link), plus one line of plain
 * text and not another flow's name, so the household's flows stay easy to tell apart. `taken` is the other flows' names.
 */
export function checkFlowName(raw: string, current: string, taken: Iterable<string>): { ok: true; name: string; unchanged: boolean } | { ok: false; message: string } {
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length === 0) return { ok: false, message: "Type a name for the flow. Nothing was renamed." };
  if ([...name].length > FLOW_NAME_MAX) return { ok: false, message: `Use ${FLOW_NAME_MAX} characters or fewer. Nothing was renamed.` };
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(name)) return { ok: false, message: "Use plain text for the name. Nothing was renamed." };
  if (name.includes("://") || /^(https?|wss?|javascript):/i.test(name)) return { ok: false, message: "A flow name cannot be a web link. Nothing was renamed." };
  if (name === current) return { ok: true, name, unchanged: true };
  const lower = name.toLocaleLowerCase();
  for (const other of taken) {
    if (other !== current && other.toLocaleLowerCase() === lower) return { ok: false, message: `Another flow is already called ${other}. Choose a different name. Nothing was renamed.` };
  }
  return { ok: true, name, unchanged: false };
}

/** "<name> (Hallway)", then "<name> (Hallway 2)" when that name is already used. */
export function forkName(flowName: string, phoneName: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const first = `${flowName} (${phoneName})`;
  if (!used.has(first)) return first;
  let n = 2;
  while (used.has(`${flowName} (${phoneName} ${n})`)) n += 1;
  return `${flowName} (${phoneName} ${n})`;
}

/**
 * The applied revision, ready to stand alone as a new flow. Drafts are not a parameter, so they cannot be copied in.
 * Labels come from annotations. An agent step with no prompt text of its own gets the prompt document's text,
 * so the copy does not depend on the source flow's saved prompt.
 */
export function publishedDefinition(
  flow: FlowRevision,
  name: string,
  annotations?: FlowAnnotations | null,
  prompts?: { promptId: string; text: string }[],
): FlowRevision {
  const copy = structuredClone(flow);
  copy.name = name;
  for (const step of copy.steps) {
    const label = annotations?.steps[step.id]?.label;
    if (typeof label === "string" && label !== "") (step as LabeledStep).label = label;
    if (step.type === "agent" && (typeof step.promptText !== "string" || step.promptText === "")) {
      const text = prompts?.find((item) => item.promptId === step.promptId)?.text;
      if (typeof text === "string" && text !== "") step.promptText = text;
    }
  }
  for (const step of copy.steps) if (step.type === "agent") delete step.companionActions;
  return copy;
}

/** Unsaved editor fields carried into a fork. A prompt is included only on an agent step. */
export interface ForkOverlay {
  stepId: string;
  text?: string;
  label?: string;
  /** The agent step's language as the editor shows it. Applied to an agent step only. */
  language?: AgentLanguage;
  /** The agent step's AI agent as the editor shows it. Applied to an agent step only. */
  provider?: AiVoiceId;
  /** The agent step's voice as the editor shows it; null is the agent's default. Applied to an agent step only. */
  voice?: string | null;
}

type LabeledStep = FlowStep & { label?: string };

/**
 * Just this phone's fork body. Starts from the shared flow's newest draft revision, which already holds every
 * pending edit, including another step and a pending rename. With no draft, starts from the applied revision.
 * Unsaved editor text is laid on top. The source objects are not modified. `name` is the new phone's flow name.
 */
export function definitionForFork(
  applied: FlowRevision,
  currentDraft: FlowRevision | undefined,
  name: string,
  overlay?: ForkOverlay,
  annotations?: FlowAnnotations | null,
): FlowRevision {
  const copy = structuredClone(currentDraft ?? applied);
  copy.flowId = applied.flowId;
  copy.name = name;
  if (!currentDraft && annotations) {
    for (const step of copy.steps) {
      const label = annotations.steps[step.id]?.label;
      if (typeof label === "string" && label !== "") (step as LabeledStep).label = label;
    }
  }
  if (overlay) {
    const step = copy.steps.find((item) => item.id === overlay.stepId);
    if (step?.type === "agent" && overlay.text !== undefined) step.promptText = overlay.text;
    if (step?.type === "agent" && overlay.language !== undefined && overlay.language !== agentStepLanguage(step)) {
      step.language = overlay.language;
    }
    if (step?.type === "agent" && overlay.provider !== undefined && overlay.provider !== (step.provider ?? "gemini")) {
      if (overlay.provider === "gemini") delete step.provider;
      else step.provider = overlay.provider;
    }
    if (step?.type === "agent" && overlay.voice !== undefined && overlay.voice !== (step.voice ?? null)) {
      if (overlay.voice === null) delete step.voice;
      else step.voice = overlay.voice;
    }
    // A voice left from another agent would make the copy fail the flow check: the agent's default is used instead.
    if (step?.type === "agent" && step.voice !== undefined && !isVoiceOf(stepAgent(step), step.voice)) delete step.voice;
    if (step && overlay.label !== undefined) {
      const trimmed = overlay.label.trim();
      if (trimmed === "") delete (step as LabeledStep).label;
      else (step as LabeledStep).label = trimmed;
    }
  }
  for (const step of copy.steps) if (step.type === "agent") delete step.companionActions;
  return copy;
}

/**
 * The sample's saved draft, as one document: the applied revision, every saved step edit, and a pending rename.
 * Just this phone does not call this. It copies `currentDraftByFlowId` and adds only unsaved editor text.
 */
export function savedDraftDocument(
  applied: FlowRevision,
  annotations: FlowAnnotations | null,
  drafts: StepDraft[],
  pendingName?: string,
): FlowRevision | null {
  const mine = drafts.filter((draft) => draft.flowId === applied.flowId && draft.baseRevision === applied.revision);
  if (mine.length === 0 && !pendingName) return null;
  const built = buildNextRevision(applied, annotations, mine);
  const copy = structuredClone(built.ok ? built.flow : applied);
  const labels = built.ok ? built.annotations : annotations;
  for (const step of copy.steps) {
    const label = labels?.steps[step.id]?.label;
    if (typeof label === "string" && label !== "") (step as LabeledStep).label = label;
  }
  for (const draft of mine) {
    const step = copy.steps.find((item) => item.id === draft.stepId);
    if (step?.type === "agent" && typeof draft.changes.promptText === "string") step.promptText = draft.changes.promptText;
    if (step?.type === "agent" && draft.changes.language !== undefined) step.language = draft.changes.language;
    if (step?.type === "agent" && draft.changes.provider !== undefined) {
      if (draft.changes.provider === null || draft.changes.provider === "gemini") delete step.provider;
      else step.provider = draft.changes.provider;
    }
    if (step?.type === "agent" && draft.changes.companionActions !== undefined) {
      if (draft.changes.companionActions === null) delete step.companionActions;
      else step.companionActions = draft.changes.companionActions;
    }
    if (step?.type === "agent" && draft.changes.voice !== undefined) {
      if (draft.changes.voice === null) delete step.voice;
      else step.voice = draft.changes.voice;
    }
  }
  if (pendingName) copy.name = pendingName;
  return copy;
}

/** True when an unsaved prompt cannot be put on the step, so the fork must not run. */
export function forkDropsEdits(step: FlowStep | undefined, overlay: ForkOverlay | undefined): boolean {
  return overlay?.text !== undefined && step?.type !== "agent";
}

/** The draft revision to send, or none when this revision has no pending draft. `revision` is missing when the head is unknown. */
export function pendingSourceDraftRevision(
  drafts: StepDraft[],
  heads: Record<string, number> | undefined,
  flowId: string,
  baseRevision: number,
  currentDraft?: FlowRevision,
): { pending: false } | { pending: true; revision: number | undefined } {
  const head = heads?.[flowId];
  const pending =
    currentDraft !== undefined ||
    drafts.some((draft) => draft.flowId === flowId && draft.baseRevision === baseRevision) ||
    (typeof head === "number" && head > baseRevision);
  if (!pending) return { pending: false };
  return { pending: true, revision: heads?.[flowId] };
}

export function forkConflictMessage(input: {
  sourceFlowId: string;
  baseRevision: number;
  currentFlowId: string | null;
  currentRevision: number | null;
}): string {
  if (input.currentFlowId !== null && input.currentFlowId !== input.sourceFlowId) return PHONE_ON_ANOTHER;
  if (input.currentRevision !== null && input.currentRevision !== input.baseRevision) return FLOW_APPLIED_AGAIN;
  return DRAFT_CHANGED;
}

/** How a fork refusal is shown. A newer unseen draft is reloaded and not retried. */
export function describeForkFailure(
  source: { sourceFlowId: string; baseRevision: number; shownDraftRevision?: number },
  result: Extract<ForkFlowResult, { ok: false }>,
): { message: string; reload: boolean; offerApply: boolean; retryDraftRevision: number | null } {
  if (result.error === "not_shared") {
    return { message: NOT_SHARED_MESSAGE, reload: true, offerApply: true, retryDraftRevision: null };
  }
  if (result.error === "not_found") {
    return { message: PHONE_GONE, reload: true, offerApply: false, retryDraftRevision: null };
  }
  if (result.error === "fork_conflict") {
    const shown = source.shownDraftRevision ?? source.baseRevision;
    if (typeof result.currentDraftRevision === "number" && result.currentDraftRevision > shown) {
      return {
        message: "A newer draft is on the Worker. Review it before trying again. Nothing was changed.",
        reload: true,
        offerApply: false,
        retryDraftRevision: null,
      };
    }
    const draftOnly =
      (result.currentFlowId === null || result.currentFlowId === source.sourceFlowId) &&
      (result.currentRevision === null || result.currentRevision === source.baseRevision);
    return {
      message: forkConflictMessage({ ...source, currentFlowId: result.currentFlowId, currentRevision: result.currentRevision }),
      reload: true,
      offerApply: false,
      retryDraftRevision: draftOnly && typeof result.currentDraftRevision === "number" ? result.currentDraftRevision : null,
    };
  }
  return { message: result.message, reload: false, offerApply: false, retryDraftRevision: null };
}

/** A name for an agent step, from its label when it has one. Never the prompt text. */
export function agentStepLabel(flow: FlowRevision, annotations: FlowAnnotations | null | undefined, stepId: string): string {
  const noted = annotations?.steps[stepId]?.label;
  const step = flow.steps.find((item) => item.id === stepId) as (FlowStep & { label?: string }) | undefined;
  const label = typeof noted === "string" && noted !== "" ? noted : step?.label;
  if (typeof label === "string" && label !== "") return label;
  const index = flow.steps.findIndex((item) => item.id === stepId);
  return index >= 0 ? `Agent step ${index + 1}` : stepId;
}

/** Agent steps whose own `promptText` fails today's strict check. Steps with no prompt text are not listed. */
export function strictPromptStepIds(flow: FlowRevision): string[] {
  return flow.steps.flatMap((step) => {
    if (step.type !== "agent" || !("promptText" in step)) return [];
    return agentPromptText(step.promptText) === undefined ? [step.id] : [];
  });
}

/** Why a prompt failed today's strict check. A missing string is reported as a character, because the text is not here to classify. */
export function promptProblem(value: unknown): "character" | "too_long" | "empty" {
  if (typeof value !== "string") return "character";
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  const length = [...trimmed].length;
  if (length < AGENT_PROMPT_LIMITS.minChars) return "empty";
  if (length > AGENT_PROMPT_LIMITS.maxChars) {
    const prefix = [...trimmed].slice(0, AGENT_PROMPT_LIMITS.maxChars).join("");
    return agentPromptText(prefix) === undefined ? "character" : "too_long";
  }
  return "character";
}

function promptProblemClause(names: string[], problem: "character" | "too_long" | "empty"): string {
  const list = names.join(", ");
  const many = names.length > 1;
  const subject = many ? `The prompts in ${list}` : `The prompt in ${list}`;
  if (problem === "too_long") return `${subject} ${many ? "are" : "is"} too long.`;
  if (problem === "empty") return `${subject} ${many ? "are" : "is"} empty.`;
  return `${subject} ${many ? "have" : "has"} a character that isn't allowed.`;
}

function promptOpenClosing(count: number, problem: "character" | "too_long" | "empty"): string {
  if (count > 1) {
    if (problem === "too_long") return "Open them, shorten them, and try again.";
    if (problem === "empty") return "Open them, write one, and try again.";
    return "Open them, remove it, and try again.";
  }
  if (problem === "too_long") return "Open it, shorten it, and try again.";
  if (problem === "empty") return "Open it, write one, and try again.";
  return "Open it, remove it, and try again.";
}

/**
 * Names each refused prompt by what failed: a character, the length, or an empty prompt.
 * The prompt text and the character are not included. When no phone uses the flow, there is nothing to open.
 */
export function promptStepMessage(items: { name: string; text: unknown }[], canOpen: boolean): string {
  if (items.length === 0) return NEW_FLOW_REFUSED;
  const groups = new Map<"character" | "too_long" | "empty", string[]>();
  for (const item of items) {
    const problem = promptProblem(item.text);
    groups.set(problem, [...(groups.get(problem) ?? []), item.name]);
  }
  const order = ["character", "too_long", "empty"] as const;
  const clauses = order.flatMap((problem) => {
    const names = groups.get(problem);
    return names && names.length > 0 ? [promptProblemClause(names, problem)] : [];
  });
  const only = order.find((problem) => (groups.get(problem)?.length ?? 0) > 0) ?? "character";
  const mixed = order.filter((problem) => (groups.get(problem)?.length ?? 0) > 0).length > 1;
  const closing = !canOpen ? "Choose another flow." : mixed ? "Open them and try again." : promptOpenClosing(items.length, only);
  return `${clauses.join(" ")} ${closing}`;
}

/** Copy for 400 `invalid_message` on a fork. Names the step when the error gives one. */
export function forkValidationMessage(flowErrors: unknown): string {
  if (!Array.isArray(flowErrors) || flowErrors.length === 0) return "The flow was refused. Nothing was changed.";
  const parts = flowErrors.flatMap((item) => {
    if (typeof item === "string" && item !== "") return [item];
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const code = typeof record.code === "string" ? record.code : "";
      const step = typeof record.stepId === "string" ? record.stepId : typeof record.step === "string" ? record.step : "";
      if (step !== "" && code !== "") return [`${step} (${code})`];
      if (code !== "") return [code];
      if (step !== "") return [step];
    }
    return [];
  });
  if (parts.length === 0) return "The flow was refused. Nothing was changed.";
  return `This flow was refused (${parts.join(", ")}). Nothing was changed.`;
}

export function firstPromptLine(flow: FlowRevision, tablePrompt: string | undefined): string {
  const entry = flow.steps.find((step) => step.id === flow.entryStepId);
  const onStep = entry?.type === "agent" && typeof entry.promptText === "string" ? entry.promptText : "";
  const text = (onStep || tablePrompt || "").trim();
  const line = text.split(/\r?\n/)[0] ?? "";
  return line.trim();
}
