import { ActionPicker } from "./computer-companions";
import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router";
import type { FlowStep } from "../../../shared/contracts/index";
import { AGENT_LANGUAGES, AGENT_LANGUAGE_AUTO, agentStepLanguage, type AgentLanguage } from "../../../shared/contracts/flow";
import { AI_AGENTS, aiAgent, isVoiceOf, stepAgent } from "../../../shared/contracts/ai-voices";
import { isAiVoiceId, type AiVoiceId } from "../../../shared/contracts/integrations";
import { useDashboard, type RefreshOutcome } from "@/load-context";
import {
  applyScrollDelta,
  barCover,
  fineFloorDelta,
  isOverlayScroller,
  isPinnedControl,
  measureBand,
  nearestDelta,
  FOCUS_VISIBLE_MIN,
  placeReading,
  PROMPT_FLOOR,
  type Rect,
} from "@/port/editor-scroll";
import { compactBanner } from "@/port/editor-banner";
import { AGENT_PROMPT_LIMITS, agentPromptText } from "../../../shared/contracts/agent-prompt";
import {
  alsoUsedBanner,
  definitionForFork,
  describeForkFailure,
  DRAFTS_SEEN_BY_EVERY_PHONE,
  EDITS_NOT_INCLUDED,
  FORK_TOO_LARGE,
  forkDropsEdits,
  forkName,
  forkSuccessToast,
  UNREADABLE_DRAFT,
  visibleDraftMoved,
  pendingSourceDraftRevision,
  PHONE_ON_ANOTHER,
  SHARE_SET_CHANGED,
  SHARED_FORK_TOO_LARGE,
} from "@/port/flow-share";
import { forkAttemptKey, forkInputsChanged, planSharingRecovery, recoverSharingRefusal, sharingRefusalOf, type SharingRecovery } from "@/port/refusal-recovery";
import { WhoGetsDialog } from "./who-gets";
import {
  agentPromptIssue,
  annotationOf,
  branchTargetChoices,
  charCount,
  draftSummary,
  formatCount,
  isDialStep,
  relateStepDraft,
  STEP_LABEL_MAX_CHARS,
  validateStepDraft,
} from "@/port/flow-draft";
import type { DeclaredModelPair, DraftIssue, FlowRevision, PromptDocument, StepAnnotation, StepDraft, StepDraftChanges } from "@/port/types";
import { STEP_KIND } from "./flow-stack";
import { TestCallPanel } from "./test-call";
import { IdText } from "./id-text";
import { TextWithIds } from "./text-with-ids";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { usePhoneContext } from "./phone-context";
import { Label } from "./ui/label";

function EditorFallback({ title, children }: { title: string; children: ReactNode }) {
  const { kitId } = useParams();
  return (
    <div className="alert page-fallback" role="alert">
      <h1>{title}</h1>
      {children}
      <p>
        <Link className="tap-link" to={kitId ? `/phones/${kitId}/flow` : "/"}>
          Back to the phone
        </Link>
      </p>
    </div>
  );
}

/** Step editor for every step type. The file name and this route export predate v1 and are kept for the router. */
export function AgentEditorPage() {
  const { kitId, stepId } = useParams();
  const { load, refreshWarning, clearRefreshWarning } = useDashboard();
  useEffect(() => {
    clearRefreshWarning();
    return () => clearRefreshWarning();
  }, [clearRefreshWarning]);
  if (load.status === "loading") return <p role="status">Loading the dashboard adapter…</p>;
  if (load.status === "error") {
    return (
      <EditorFallback title="Step unavailable">
        <p>
          <TextWithIds text={load.failure.message} />
        </p>
        <p>No step was loaded and nothing was saved.</p>
      </EditorFallback>
    );
  }
  const kit = load.snapshot.kits.find((item) => item.kitId === kitId);
  const flow = kit ? load.snapshot.flows.find((item) => item.flowId === kit.flowId) : undefined;
  const step = flow?.steps.find((item) => item.id === stepId);
  if (!flow || !step) {
    return (
      <EditorFallback title="Step not in this sample">
        <p>That step is not in the loaded flow. Nothing was created in its place.</p>
      </EditorFallback>
    );
  }
  const prompt = step.type === "agent" ? (load.snapshot.prompts.find((item) => item.promptId === step.promptId) ?? null) : null;
  const relation = relateStepDraft(flow, load.snapshot.stepDrafts, step.id);
  const base = baseValues(step, annotationOf(load.snapshot.stepAnnotations, flow, step.id), publishedPromptText(step, prompt));
  return (
    <StepEditor
      key={`${flow.flowId}:${step.id}`}
      flow={flow}
      step={step}
      prompt={prompt}
      base={base}
      current={relation.current}
      conflicts={relation.conflicts}
      pair={load.snapshot.declaredPairs[0] ?? null}
      banner={load.snapshot.banner}
      refreshWarning={refreshWarning}
    />
  );
}

/**
 * The editable v1 values. There is no spoken-line (TTS) field: a product decision
 * hides it until Server confirms where the runtime reads it.
 */
interface FormValues {
  label: string;
  targets: string[];
  otherKeys: string | null;
  /** The agent prompt as the form shows it. Empty on every other step type. */
  prompt: string;
  /** The agent step's language (absent on the step means English). Null on every other step type. */
  language: AgentLanguage | null;
  /** The agent step's AI agent (Gemini, ChatGPT or xAI). Null on every other step type. */
  provider: AiVoiceId | null;
  /** The agent step's voice, one of its agent's. Null means the agent's default, and on every other step type. */
  voice: string | null;
  companionActions: string[];
}

function publishedPromptText(step: FlowStep, prompt: PromptDocument | null): string {
  if (step.type === "agent" && typeof step.promptText === "string") return step.promptText;
  return prompt?.text ?? "";
}

function baseValues(step: FlowStep, annotation: StepAnnotation, prompt: string): FormValues {
  return {
    label: annotation.label ?? "",
    targets: step.type === "branch" ? step.cases.map((item) => item.nextStepId) : [],
    otherKeys: step.type === "branch" ? step.defaultStepId : null,
    prompt,
    language: step.type === "agent" ? agentStepLanguage(step) : null,
    provider: step.type === "agent" ? stepAgent(step) : null,
    voice: step.type === "agent" ? (step.voice ?? null) : null,
    companionActions: step.type === "agent" ? step.companionActions ?? [] : [],
  };
}

function withDraft(base: FormValues, draft: StepDraft | null, tableText: string): FormValues {
  if (!draft) return base;
  const { label, branch, promptText, language, provider, voice } = draft.changes;
  return {
    label: label === undefined ? base.label : (label ?? ""),
    targets: branch ? branch.cases.map((item) => item.nextStepId) : base.targets,
    otherKeys: branch ? branch.defaultStepId : base.otherKeys,
    prompt: promptText === undefined ? base.prompt : promptText === null ? tableText : promptText,
    language: language ?? base.language,
    provider: provider === undefined || base.provider === null ? base.provider : (provider ?? "gemini"),
    voice: voice === undefined ? base.voice : voice,
    companionActions: draft.changes.companionActions === undefined ? base.companionActions : draft.changes.companionActions ?? [],
  };
}

/** Label and branch only, so a prompt edit is not treated as a label edit. */
function sameOther(a: FormValues, b: FormValues): boolean {
  return sameValues({ ...a, prompt: "" }, { ...b, prompt: "" });
}

/** The port stores a trimmed label, so values compare as they would be stored. */
function normalized(values: FormValues): FormValues {
  return { ...values, label: values.label.trim() };
}

function sameValues(a: FormValues, b: FormValues): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

function changesFrom(step: FlowStep, values: FormValues): StepDraftChanges {
  const changes: StepDraftChanges = { label: values.label.trim() };
  // Sent only when it differs from the applied step, so a save that leaves the language alone does not carry it.
  if (step.type === "agent" && values.language !== null && values.language !== agentStepLanguage(step)) {
    changes.language = values.language;
  }
  // The same for the AI agent: Gemini is stored as no `provider`, as on every step saved before the others.
  if (step.type === "agent" && values.provider !== null && values.provider !== stepAgent(step)) {
    changes.provider = values.provider === "gemini" ? null : values.provider;
  }
  // The same for the voice. Null clears the step's voice, so calls use the agent's default.
  if (step.type === "agent" && JSON.stringify(values.companionActions) !== JSON.stringify(step.companionActions ?? [])) {
    changes.companionActions = values.companionActions.length ? values.companionActions : null;
  }
  if (step.type === "agent" && values.voice !== (step.voice ?? null)) changes.voice = values.voice;
  if (step.type === "branch") {
    changes.branch = {
      cases: step.cases.map((item, index) => ({ equals: item.equals, nextStepId: values.targets[index] ?? item.nextStepId })),
      defaultStepId: values.otherKeys,
    };
  }
  return changes;
}

const LABEL_CODES = new Set<DraftIssue["code"]>(["label_too_long", "label_multiline"]);
const PROMPT_CODES = new Set<DraftIssue["code"]>(["prompt_empty", "prompt_too_long", "prompt_invalid"]);
const LANGUAGE_CODES = new Set<DraftIssue["code"]>(["language_invalid", "language_not_agent"]);
const VOICE_CODES = new Set<DraftIssue["code"]>(["voice_invalid", "voice_not_agent", "provider_invalid"]);
const DEFAULT_VOICE = "";

/** How a voice reads in the menu: its name, then how it sounds when the provider says. */
function voiceLabel(option: { label: string; note: string }): string {
  return option.note ? `${option.label} (${option.note})` : option.label;
}

/** The first choice in the Voice menu: the agent's own default. */
function defaultVoiceLabel(agent: AiVoiceId): string {
  const entry = aiAgent(agent);
  const named = entry.voices.find((option) => option.id === entry.defaultVoice);
  return named ? `${entry.name} default (${named.label})` : "Worker default";
}

/** The Language select's choices: English first (the default), the rest of the list, then "Detect language". */
const LANGUAGE_CHOICES: { value: AgentLanguage; label: string }[] = [
  ...(Object.entries(AGENT_LANGUAGES) as [AgentLanguage, string][]).map(([value, label]) => ({ value, label })),
  { value: AGENT_LANGUAGE_AUTO, label: "Detect language" },
];
const BRANCH_CODES = new Set<DraftIssue["code"]>([
  "case_set_changed",
  "dangling_next",
  "duplicate_case_key",
  "self_reference",
  "branch_dial_read_only",
]);

function StepEditor({
  flow,
  step,
  prompt,
  base,
  current,
  conflicts,
  pair,
  banner,
  refreshWarning,
}: {
  flow: FlowRevision;
  step: FlowStep;
  prompt: PromptDocument | null;
  base: FormValues;
  current: StepDraft | null;
  conflicts: StepDraft[];
  pair: DeclaredModelPair | null;
  banner: string;
  refreshWarning: string | null;
}) {
  const navigate = useNavigate();
  const { kitId } = useParams();
  const { phone } = usePhoneContext(flow.flowId);
  const { port, reload, clearRefreshWarning, load } = useDashboard();
  const [choosing, setChoosing] = useState(false);
  const [forking, setForking] = useState(false);
  const [blockedForkKey, setBlockedForkKey] = useState<string | null>(null);
  const [applyLabel, setApplyLabel] = useState<string | null>(null);
  const recovery = useRef<SharingRecovery | null>(null);
  const thisPhone = load.status === "ready" ? load.snapshot.kits.find((item) => item.kitId === kitId) : undefined;
  const shareWith = load.status === "ready" ? load.snapshot.kits.filter((item) => item.flowId === flow.flowId && item.kitId !== kitId) : [];
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleColumnRef = useRef<HTMLDivElement>(null);
  const pinnedTagRef = useRef<HTMLParagraphElement>(null);
  const sentence = compactBanner(banner);
  const [showPinned, setShowPinned] = useState(false);

  useLayoutEffect(() => {
    const column = titleColumnRef.current;
    const tag = pinnedTagRef.current;
    if (!column || !tag || !sentence) {
      setShowPinned(false);
      return;
    }
    let cancelled = false;
    const measure = () => {
      if (cancelled) return;
      const available = column.clientWidth;
      const needed = tag.scrollWidth;
      setShowPinned(available > 0 && needed > 0 && needed <= available + 0.5);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(column);
    const fonts = document.fonts;
    const onFonts = () => measure();
    fonts?.addEventListener?.("loadingdone", onFonts);
    void fonts?.ready?.then(() => {
      if (!cancelled) measure();
    });
    window.addEventListener("resize", measure);
    return () => {
      cancelled = true;
      observer?.disconnect();
      fonts?.removeEventListener?.("loadingdone", onFonts);
      window.removeEventListener("resize", measure);
    };
  }, [sentence]);
  const valuesRef = useRef(withDraft(base, current, prompt?.text ?? ""));
  const [values, setValues] = useState(valuesRef.current);
  const [savedValues, setSavedValues] = useState(valuesRef.current);
  const [fieldIssues, setFieldIssues] = useState<DraftIssue[]>([]);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const focusNotice = useRef(false);
  const [saving, setSaving] = useState(false);
  const [submitEpoch, setSubmitEpoch] = useState(0);
  const saveTicket = useRef(0);
  /** Set synchronously so a second submit in the same turn cannot pass the `saving` state check. */
  const saveInFlight = useRef(false);
  /** The revision these form values started from. If the flow moves, the form says so and is never silently rebased. */
  const [formRevision, setFormRevision] = useState(flow.revision);
  const stale = formRevision !== flow.revision;
  const dirty = !sameValues(values, savedValues);
  const promptEditing = load.status === "ready" && load.snapshot.promptEditing === true;
  const promptEditable = step.type === "agent" && typeof port.saveAgentPrompt === "function" && promptEditing;
  const editorForkKey = (() => {
    if (!thisPhone || load.status !== "ready") return null;
    const overlay = {
      stepId: step.id,
      ...(promptEditable ? { text: values.prompt } : {}),
      ...(values.language !== null ? { language: values.language } : {}),
      ...(step.type === "agent" ? { voice: values.voice, ...(values.provider ? { provider: values.provider } : {}) } : {}),
      label: values.label,
    };
    const currentDraft = load.snapshot.currentDraftByFlowId?.[flow.flowId];
    const annotations = load.snapshot.stepAnnotations.find((item) => item.flowId === flow.flowId);
    const name = forkName(currentDraft?.name ?? flow.name, thisPhone.displayName, load.snapshot.flows.map((item) => item.name));
    const definition = definitionForFork(flow, currentDraft, name, overlay, annotations);
    const shownDraft = pendingSourceDraftRevision(
      load.snapshot.stepDrafts,
      load.snapshot.draftRevisionByFlowId,
      flow.flowId,
      flow.revision,
      currentDraft,
    );
    return forkAttemptKey({
      kitId: thisPhone.kitId,
      sourceFlowId: flow.flowId,
      baseRevision: flow.revision,
      sourceDraftRevision: shownDraft.pending ? shownDraft.revision ?? null : null,
      definition,
    });
  })();
  const sameRefusedFork = editorForkKey !== null && !forkInputsChanged(blockedForkKey, editorForkKey);
  function remembered(submitted: FormValues): FormValues {
    if (!promptEditable) return submitted;
    const text = agentPromptText(submitted.prompt);
    return text === undefined ? submitted : { ...submitted, prompt: text };
  }
  const leaving = useRef(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => !leaving.current && dirty && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!notice || !focusNotice.current) return;
    focusNotice.current = false;
    noticeRef.current?.focus();
  }, [notice]);

  const fieldErrors = [...new Set(fieldIssues.map((item) => item.message))];
  const messageText = [fieldErrors.join("\n"), formErrors.join("\n"), notice ?? "", refreshWarning ?? ""].filter(Boolean).join("\n");
  const messageKey = messageText ? `${submitEpoch}\n${messageText}` : "";

  useEffect(() => {
    const screen = document.querySelector(".editor-screen");
    const bar = screen?.querySelector(".editor-actions");
    const chrome = screen?.querySelector(".editor-chrome");
    if (!(screen instanceof HTMLElement) || !(bar instanceof HTMLElement) || !(chrome instanceof HTMLElement)) return;
    if (typeof ResizeObserver === "undefined") return;
    const boxOf = (node: Element): Rect => {
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    };
    const remember = (placement: { promptFloor: number; together: boolean }) => {
      screen.dataset.promptFloor = String(placement.promptFloor);
      screen.dataset.readingTogether = placement.together ? "yes" : "no";
    };
    const measureChrome = () => {
      const cover = barCover(bar);
      screen.style.setProperty("--editor-bar-height", `${Math.ceil(bar.getBoundingClientRect().height + cover + 8)}px`);
      screen.style.setProperty("--editor-chrome-height", `${Math.ceil(chrome.getBoundingClientRect().height)}px`);
    };
    const placeFrame = () => {
      measureChrome();
      const overlay = isOverlayScroller(screen);
      const band = measureBand(screen, chrome, bar);
      const active = document.activeElement;
      // The anchor is the editable-fields wrapper. A single-line label input is shorter than PROMPT_FLOOR.
      const anchor = document.getElementById("step-fields");
      if (active instanceof HTMLElement && bar.contains(active) && isPinnedControl(active, chrome, bar)) return;
      if (active instanceof HTMLElement && screen.contains(active) && !isPinnedControl(active, chrome, bar)) {
        const box = boxOf(active);
        const visible = Math.min(box.bottom, band.bottom) - Math.max(box.top, band.top);
        if (anchor?.contains(active)) {
          if (visible <= 0) applyScrollDelta(screen, nearestDelta(band, box));
          return;
        }
        if (visible >= FOCUS_VISIBLE_MIN) return;
        applyScrollDelta(screen, nearestDelta(band, box));
        return;
      }
      if (!overlay) return;
      const fields = anchor instanceof HTMLElement ? boxOf(anchor) : null;
      if (!fields) return;
      const fieldsVisible = Math.min(fields.bottom, band.bottom) - Math.max(fields.top, band.top);
      const fine = fineFloorDelta(band, fields);
      if (fine) {
        applyScrollDelta(screen, fine, true);
        return;
      }
      if (fieldsVisible >= PROMPT_FLOOR) return;
      const placement = placeReading(band, fields, []);
      applyScrollDelta(screen, placement.delta);
      remember(placement);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || isPinnedControl(target, chrome, bar)) return;
      const band = measureBand(screen, chrome, bar);
      applyScrollDelta(screen, nearestDelta(band, boxOf(target)));
    };
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === screen) placeFrame();
        else measureChrome();
      }
    });
    observer.observe(bar);
    observer.observe(chrome);
    observer.observe(screen);
    window.addEventListener("resize", placeFrame);
    screen.addEventListener("focusin", onFocusIn);
    placeFrame();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", placeFrame);
      screen.removeEventListener("focusin", onFocusIn);
    };
  }, []);

  useEffect(() => {
    if (!messageKey) return;
    const screen = document.querySelector(".editor-screen");
    const bar = screen?.querySelector(".editor-actions");
    const chrome = screen?.querySelector(".editor-chrome");
    const feedback = document.getElementById("editor-feedback");
    if (!(screen instanceof HTMLElement) || !(bar instanceof HTMLElement) || !(chrome instanceof HTMLElement) || !(feedback instanceof HTMLElement)) return;
    const messages = [...feedback.querySelectorAll("[role=alert], [role=status], [data-draft=saved]")].flatMap((node) => {
      if (!(node instanceof HTMLElement)) return [];
      const box = node.getBoundingClientRect();
      return [{ top: box.top, bottom: box.bottom }];
    });
    const anchor = document.getElementById("step-fields");
    const fields = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : null;
    const band = measureBand(screen, chrome, bar);
    const fieldsRect = fields ? { top: fields.top, bottom: fields.bottom } : null;
    const placement = placeReading(band, fieldsRect, messages);
    const fine = fieldsRect ? fineFloorDelta(band, { top: fieldsRect.top - placement.delta, bottom: fieldsRect.bottom - placement.delta }) : 0;
    applyScrollDelta(screen, placement.delta + fine, Math.abs(placement.delta + fine) <= 1);
    screen.dataset.promptFloor = String(placement.promptFloor);
    screen.dataset.readingTogether = placement.together ? "yes" : "no";
  }, [messageKey]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  function update(patch: Partial<FormValues>) {
    valuesRef.current = { ...valuesRef.current, ...patch };
    setValues(valuesRef.current);
    setNotice(null);
    setFieldIssues((issues) => (issues.length === 0 ? issues : []));
    setFormErrors((errors) => (errors.length === 0 ? errors : []));
  }

  function keptPrompt(message: string, promptStored: boolean): string {
    return promptStored ? `${message} The agent prompt draft was kept.` : message;
  }

  function promptUnchangedNotice(promptWasSent: boolean, revision: number | undefined, removedEarlierDraft: boolean): string {
    if (removedEarlierDraft) {
      return `Nothing differs from revision ${flow.revision}, so no draft is kept. Your earlier draft was removed. Nothing was applied.`;
    }
    if (promptWasSent && revision !== undefined && revision !== flow.revision) {
      return "The prompt already matches the saved draft. Nothing was applied.";
    }
    return `Nothing differs from revision ${flow.revision}, so no draft is kept. Nothing was applied.`;
  }

  /**
   * A stored prompt can still leave this step with no draft, when the new revision matches the applied one.
   * Uses the snapshot `reload` already stored. Another read would replace the revision Apply is checking.
   */
  function noticeAfterPromptSave(refreshed: RefreshOutcome, promptWasStored: boolean, baseline: string): string {
    if (!promptWasStored || refreshed.outcome !== "ok") return baseline;
    const snapshot = refreshed.snapshot;
    if (snapshot.unreadableDraftFlowIds.includes(flow.flowId)) return baseline;
    const forStep = snapshot.stepDrafts.some((item) => item.flowId === flow.flowId && item.stepId === step.id);
    if (forStep) return baseline;
    const matched = "The prompt now matches the applied revision; this step has nothing to apply.";
    if (snapshot.stepDrafts.some((item) => item.flowId === flow.flowId)) {
      return `${matched} Apply the other drafts from the flow page; applying affects the next call only.`;
    }
    return matched;
  }

  async function onSave(): Promise<boolean | undefined> {
    if (saving || saveInFlight.current) return false;
    saveInFlight.current = true;
    let ticket = saveTicket.current;
    try {
      setSubmitEpoch((epoch) => epoch + 1);
      setNotice(null);
      const submitted = valuesRef.current;
      const draft: StepDraft = { flowId: flow.flowId, baseRevision: formRevision, stepId: step.id, changes: changesFrom(step, submitted) };
      const checked = validateStepDraft(flow, draft);
      const promptDirty = promptEditable && submitted.prompt !== savedValues.prompt;
      const promptProblem = promptDirty ? agentPromptIssue(step.id, submitted.prompt) : null;
      if (!checked.ok || promptProblem) {
        setFieldIssues([...(checked.ok ? [] : checked.issues), ...(promptProblem ? [promptProblem] : [])]);
        return;
      }
      ticket = ++saveTicket.current;
      setSaving(true);
      setFieldIssues([]);
      setFormErrors([]);
      let promptStored = false;
      let promptRevision: number | undefined;
      try {
        if (promptDirty && port.saveAgentPrompt) {
          const promptResult = await port.saveAgentPrompt({
            flowId: flow.flowId,
            baseRevision: formRevision,
            stepId: step.id,
            text: submitted.prompt,
          });
          if (ticket !== saveTicket.current) return;
          if (!promptResult.ok || promptResult.applied !== false) {
            if (!promptResult.ok && promptResult.error === "conflict") await reload();
            setFormErrors([
              promptResult.ok ? "The adapter reported an unexpected save result. It was not treated as applied." : promptResult.message,
            ]);
            return;
          }
          promptStored = promptResult.stored;
          promptRevision = promptResult.revision;
        }
        if (!sameOther(submitted, savedValues)) {
          const result = await port.saveStepDraft(draft);
          if (ticket !== saveTicket.current) return;
          if (result.ok && result.applied === false && (result.persistence === "local_sample_only" || result.persistence === "worker_draft")) {
            const typedDuring = !sameValues(valuesRef.current, submitted);
            const stored = remembered(submitted);
            if (!typedDuring) {
              valuesRef.current = stored;
              setValues(stored);
            }
            setSavedValues(stored);
            const refreshed = await reload();
            if (ticket !== saveTicket.current) return;
            if (typedDuring) {
              setNotice(
                "A draft was kept for the earlier values. Changes typed during the save are still unsaved and were not overwritten. Not applied.",
              );
              return;
            }
            setNotice(
              noticeAfterPromptSave(
                refreshed,
                promptStored,
                result.stored || promptStored
                  ? "Draft saved. Not applied. Apply it from the flow page; applying affects the next call only."
                  : promptUnchangedNotice(promptDirty, promptRevision, result.removedEarlierDraft),
              ),
            );
            return true;
          }
          if (!result.ok && result.error === "validation_failed" && result.issues && result.issues.length > 0) {
            setFieldIssues(result.issues);
            if (promptStored) setFormErrors(["The agent prompt draft was kept."]);
            return;
          }
          if (!result.ok && result.error === "conflict") {
            setFormErrors([keptPrompt(`${result.message} It was not applied and not merged.`, promptStored)]);
            await reload();
            return;
          }
          const fallback = result.ok ? "The adapter reported an unexpected save result. It was not treated as applied." : result.message;
          setFormErrors([keptPrompt(fallback, promptStored)]);
          return;
        }
        const typedDuring = !sameValues(valuesRef.current, submitted);
        const stored = remembered(submitted);
        if (!typedDuring) {
          valuesRef.current = stored;
          setValues(stored);
        }
        setSavedValues(stored);
        const refreshed = await reload();
        if (ticket !== saveTicket.current) return;
        if (typedDuring) {
          setNotice(
            "A draft was kept for the earlier values. Changes typed during the save are still unsaved and were not overwritten. Not applied.",
          );
          return;
        }
        setNotice(
          noticeAfterPromptSave(
            refreshed,
            promptStored,
            promptStored
              ? "Draft saved. Not applied. Apply it from the flow page; applying affects the next call only."
              : promptUnchangedNotice(true, promptRevision, false),
          ),
        );
        return true;
      } catch {
        if (ticket !== saveTicket.current) return;
        setFormErrors([keptPrompt("The draft was not saved. The adapter failed before replying. Nothing was applied.", promptStored)]);
      } finally {
        if (ticket === saveTicket.current) setSaving(false);
      }
    } finally {
      saveInFlight.current = false;
    }
  }

  function restart() {
    valuesRef.current = withDraft(base, current, prompt?.text ?? "");
    setValues(valuesRef.current);
    setSavedValues(valuesRef.current);
    setFormRevision(flow.revision);
    setFieldIssues([]);
    setFormErrors([]);
    setNotice(null);
  }

  async function onDiscard(draft: StepDraft) {
    try {
      const result = await port.discardStepDraft({ flowId: draft.flowId, baseRevision: draft.baseRevision, stepId: draft.stepId });
      if (!result.ok) {
        setFormErrors([result.message]);
        return;
      }
      await reload();
      focusNotice.current = true;
      setNotice(result.removed ? "Draft discarded. Nothing was applied." : "No draft matched, so nothing was discarded. Nothing was applied.");
    } catch {
      setFormErrors(["The draft was not discarded. The adapter failed before replying."]);
    }
  }

  function leave() {
    clearRefreshWarning();
    void navigate(kitId ? `/phones/${kitId}/flow` : phone ? `/phones/${phone.kitId}/flow` : "/", { state: { restoreFocusStepId: step.id } });
  }

  const labelInvalid = fieldIssues.some((item) => LABEL_CODES.has(item.code));
  const promptInvalid = fieldIssues.some((item) => PROMPT_CODES.has(item.code));
  const languageInvalid = fieldIssues.some((item) => LANGUAGE_CODES.has(item.code));
  const voiceInvalid = fieldIssues.some((item) => VOICE_CODES.has(item.code));
  const promptCount = charCount(values.prompt.replace(/\r\n?/g, "\n").trim());
  const branchInvalid = fieldIssues.some((item) => BRANCH_CODES.has(item.code));
  const errorsId = fieldIssues.length > 0 ? " step-errors" : "";
  const branchDescribedBy = `branch-help${branchInvalid ? errorsId : ""}`;
  const savedDraft = !stale && !dirty && current !== null && sameValues(values, withDraft(base, current, prompt?.text ?? ""));
  const kind = STEP_KIND[step.type];

  return (
    <section className="editor-screen" aria-labelledby="step-editor-title">
      <div className="editor-chrome">
        <div className="editor-top">
          <div ref={titleColumnRef} data-title-column="">
            <h1 id="step-editor-title" tabIndex={-1} ref={headingRef}>
              {kind} step
            </h1>
            {sentence ? (
              <div className="pinned-measure" data-pinned={showPinned ? "shown" : "omitted"}>
                <p ref={pinnedTagRef} className="sample-tag" aria-hidden="true">
                  {sentence}
                </p>
              </div>
            ) : null}
          </div>
          <Button variant="outline" size="icon" className="icon-hit" aria-label="Close editor" onClick={leave}>
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
      <p className="hint">
        {phone ? `${phone.displayName} · ` : ""}
        {flow.name} · revision {flow.revision} · step <IdText value={step.id} />
      </p>
      {banner ? (
        <p className="editor-banner" role="status">
          {banner}
        </p>
      ) : null}
      {shareWith.length > 0 ? (
        <>
          <p className="banner" role="status">
            {alsoUsedBanner(shareWith)}
          </p>
          <p>{DRAFTS_SEEN_BY_EVERY_PHONE}</p>
        </>
      ) : null}
      <p className="lede">
        Save keeps your changes as a draft. The phone uses them from the next call after you press Apply on the Flow tab.
      </p>
      {conflicts.length > 0 ? (
        <section className="alert" id="draft-conflicts" aria-labelledby="draft-conflicts-title">
          <h2 id="draft-conflicts-title">Draft from an older revision</h2>
          {conflicts.map((draft) => (
            <div key={`${draft.baseRevision}:${draft.stepId}`}>
              <p role="alert">
                This draft was made on revision {draft.baseRevision}. The flow is now revision {flow.revision}. It was not
                applied and not merged.
              </p>
              <ul>
                {draftSummary(draft).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <Button variant="outline" onClick={() => void onDiscard(draft)}>
                Discard draft
              </Button>
            </div>
          ))}
          {stale ? null : <p>The form below starts from revision {flow.revision}.</p>}
        </section>
      ) : null}
      {stale ? (
        <section className="alert" id="form-stale" aria-labelledby="form-stale-title">
          <h2 id="form-stale-title">This form is out of date</h2>
          <p role="alert">
            This form started on revision {formRevision}. The flow is now revision {flow.revision}. Saving from this form
            reports a conflict and keeps nothing. Nothing was overwritten or merged.
          </p>
          <Button variant="outline" onClick={restart}>
            Start from revision {flow.revision}
          </Button>
        </section>
      ) : null}
      <form
        className="editor-form"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void onSave();
        }}
      >
        <div id="step-fields">
          <div>
            <div className="prompt-label">
              <Label htmlFor="step-label">Step label</Label>
              <span id="label-count">
                {charCount(values.label.trim())} / {STEP_LABEL_MAX_CHARS}
              </span>
            </div>
            <Input
              id="step-label"
              value={values.label}
              aria-describedby={`label-count step-help${labelInvalid ? errorsId : ""}`}
              aria-invalid={labelInvalid}
              onChange={(event) => update({ label: event.target.value })}
            />
            <p id="step-help" className="hint">
              A short name for this step in the flow&apos;s list. One line, up to {STEP_LABEL_MAX_CHARS} characters. Leave it
              empty for no name.
            </p>
          </div>
          {promptEditable ? (
            <div>
              <Label htmlFor="agent-prompt">Agent prompt</Label>
              <Textarea
                id="agent-prompt"
                value={values.prompt}
                aria-invalid={promptInvalid || promptCount > AGENT_PROMPT_LIMITS.maxChars}
                aria-disabled={saving}
                aria-describedby={`prompt-count prompt-help${promptInvalid ? errorsId : ""}`}
                onChange={(event) => update({ prompt: event.target.value })}
              />
              <span
                id="prompt-count"
                className="prompt-count"
                data-near-limit={promptCount >= Math.ceil(AGENT_PROMPT_LIMITS.maxChars * 0.9) && promptCount <= AGENT_PROMPT_LIMITS.maxChars ? "true" : "false"}
                data-over-limit={promptCount > AGENT_PROMPT_LIMITS.maxChars ? "true" : "false"}
              >
                {formatCount(promptCount)} / {formatCount(AGENT_PROMPT_LIMITS.maxChars)} characters
              </span>
              <p id="prompt-help" className="hint">
                {`What the AI should do and say. Plain text, up to ${formatCount(AGENT_PROMPT_LIMITS.maxChars)} characters (an emoji can count as more than one).${step.id === flow.entryStepId ? "" : " Only the first agent step's prompt is used on a call."}`}
              </p>
            </div>
          ) : null}
          {step.type === "agent" && values.language !== null ? (
            <div>
              <Label htmlFor="agent-language">Language</Label>
              <select
                id="agent-language"
                className="field-control"
                value={values.language}
                aria-invalid={languageInvalid}
                aria-disabled={saving}
                aria-describedby={`language-help${languageInvalid ? errorsId : ""}`}
                onChange={(event) => update({ language: event.target.value as AgentLanguage })}
              >
                {LANGUAGE_CHOICES.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
              <p id="language-help" className="hint">
                The agent answers in this language and asks the caller to repeat rather than switching. Detect language
                answers in whatever language the caller speaks.
              </p>
            </div>
          ) : null}
          {step.type === "agent" && values.provider !== null ? (
            <div>
              <Label htmlFor="agent-provider">AI agent</Label>
              <select
                id="agent-provider"
                className="field-control"
                value={values.provider}
                aria-invalid={voiceInvalid}
                aria-disabled={saving}
                aria-describedby="provider-help"
                onChange={(event) => {
                  if (!isAiVoiceId(event.target.value)) return;
                  // Each agent has its own voices: a new agent starts on its own default.
                  update({ provider: event.target.value, voice: null });
                }}
              >
                {AI_AGENTS.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
              <p id="provider-help" className="hint">
                Which AI the caller talks to on this step. Each one needs its key on the{" "}
                <Link to="/integrations">Integrations</Link> page; a step whose agent has no key cannot open.
              </p>
            </div>
          ) : null}
          {step.type === "agent" && values.provider !== null ? (
            <div>
              <Label htmlFor="agent-voice">Voice</Label>
              <select
                id="agent-voice"
                className="field-control"
                value={values.voice ?? DEFAULT_VOICE}
                aria-invalid={voiceInvalid}
                aria-disabled={saving}
                aria-describedby={`voice-help${voiceInvalid ? errorsId : ""}`}
                onChange={(event) => update({ voice: values.provider && isVoiceOf(values.provider, event.target.value) ? event.target.value : null })}
              >
                <option value={DEFAULT_VOICE}>{defaultVoiceLabel(values.provider)}</option>
                <optgroup label="Try first">
                  {aiAgent(values.provider)
                    .voices.filter((option) => option.suggested)
                    .map((option) => (
                      <option key={option.id} value={option.id}>
                        {voiceLabel(option)}
                      </option>
                    ))}
                </optgroup>
                <optgroup label="Other voices">
                  {aiAgent(values.provider)
                    .voices.filter((option) => !option.suggested)
                    .map((option) => (
                      <option key={option.id} value={option.id}>
                        {voiceLabel(option)}
                      </option>
                    ))}
                </optgroup>
              </select>
              <p id="voice-help" className="hint">
                {`${aiAgent(values.provider).name}'s own voices. The AI's voice on calls that reach this step, once saved and applied. Try it uses the voice chosen here.`}
                {values.provider === "gemini" ? " Worker default is the voice set on your Worker, or Google's own when none is set." : ""}
              </p>
            </div>
          ) : null}
          {step.type === "agent" ? (
            <>
            {port.companions && <ActionPicker api={port.companions} selected={values.companionActions} onChange={companionActions => update({companionActions})} />}
            <TestCallPanel
              companionActions={values.companionActions}
              port={port}
              prompt={values.prompt}
              language={values.language ?? agentStepLanguage(step)}
              greetFirst={step.greetFirst !== false}
              provider={values.provider ?? stepAgent(step)}
              voice={values.voice}
            />
            </>
          ) : null}
          {step.type === "branch" ? (
            <fieldset className="branch-targets">
              <legend>Branch targets</legend>
              {step.cases.map((item, index) =>
                isDialStep(flow, item.nextStepId) ? (
                  <p key={`${index}:${item.equals}`} id={`branch-case-${index}`} className="readonly-path">
                    If they press {item.equals}, go to {stepChoiceLabel(flow, item.nextStepId)}. Read-only: a path to a
                    Dial step cannot change in v1.
                  </p>
                ) : (
                  <div key={`${index}:${item.equals}`}>
                    <Label htmlFor={`branch-case-${index}`}>If they press {item.equals}, go to</Label>
                    <select
                      id={`branch-case-${index}`}
                      className="field-control"
                      value={values.targets[index] ?? item.nextStepId}
                      aria-invalid={branchInvalid}
                      aria-describedby={branchDescribedBy}
                      onChange={(event) => {
                        const targets = [...valuesRef.current.targets];
                        targets[index] = event.target.value;
                        update({ targets });
                      }}
                    >
                      <TargetOptions flow={flow} branchStepId={step.id} current={values.targets[index] ?? item.nextStepId} />
                    </select>
                  </div>
                ),
              )}
              {isDialStep(flow, step.defaultStepId) ? (
                <p id="branch-other" className="readonly-path">
                  Other keys go to {stepChoiceLabel(flow, step.defaultStepId ?? "")}. Read-only: a path to a Dial step
                  cannot change in v1.
                </p>
              ) : step.defaultStepId === null ? (
                <p id="branch-other" className="readonly-path">
                  Other keys: no next step. Read-only: whether other keys have a next step cannot change in v1.
                </p>
              ) : (
                <div>
                  <Label htmlFor="branch-other">Other keys go to</Label>
                  <select
                    id="branch-other"
                    className="field-control"
                    value={values.otherKeys ?? ""}
                    aria-invalid={branchInvalid}
                    aria-describedby={branchDescribedBy}
                    onChange={(event) => update({ otherKeys: event.target.value === "" ? null : event.target.value })}
                  >
                    {values.otherKeys === null ? (
                      // Only a draft from elsewhere can hold this; it is shown, not offered, and Save reports why.
                      <option value="" disabled>
                        No next step, cannot be chosen in v1
                      </option>
                    ) : null}
                    <TargetOptions flow={flow} branchStepId={step.id} current={values.otherKeys} />
                  </select>
                </div>
              )}
              <p id="branch-help" className="hint">
                Only other steps already in this flow. A path cannot go back to this branch, and a path to or from a Dial
                step cannot change. Keys, the number of paths, and whether other keys have a next step cannot change in
                v1.
              </p>
            </fieldset>
          ) : null}
        </div>
        <div id="editor-feedback">
        {dirty ? <p className="draft-marker">Unsaved changes. Nothing has been saved or applied.</p> : null}
        {savedDraft ? (
          <p className="draft-marker" data-draft="saved">
            Draft saved, not applied. It waits for Apply on the flow page.
            {thisPhone && values.companionActions.length > 0 && (
              <Link className="tap-link" to={`/phones/${thisPhone.kitId}/flow`}>Review draft on Flow →</Link>
            )}
          </p>
        ) : null}
        {fieldErrors.length > 0 && !choosing ? (
          <div id="step-errors">
            {fieldErrors.map((message) => (
              <p key={`${submitEpoch}:${message}`} className="alert" role="alert">
                {message}
              </p>
            ))}
          </div>
        ) : null}
        {formErrors.length > 0 && !choosing ? (
          <div id="form-errors">
            {formErrors.map((message) => (
              <p key={`${submitEpoch}:${message}`} className="alert" role="alert">
                {message}
              </p>
            ))}
          </div>
        ) : null}
        {notice ? (
          <p className="worker-note" role="status" tabIndex={-1} ref={noticeRef}>
            {notice}
          </p>
        ) : null}
        {refreshWarning ? (
          <p className="alert" role="alert">
            {refreshWarning}
          </p>
        ) : null}
        </div>
        <ReadOnlyFacts step={step} prompt={prompt} pair={pair} editPrompt={promptEditable} />
        <details className="tech-details">
          <summary>
            <span className="disclosure-mark" aria-hidden="true" />
            Technical details
          </summary>
          {step.type === "agent" ? <VoiceModel pair={pair} /> : null}
          <p>API keys stay on the Worker, not in this browser. This step has no key field.</p>
          {step.type === "agent" ? <p>Max duration {step.maxDurationMs} ms (schema only; this screen does not enforce it).</p> : null}
          <p>
            Step id <IdText value={step.id} />
          </p>
          {step.type === "agent" ? (
            <>
              <p>
                Prompt id <IdText value={step.promptId} />
              </p>
              <p>Authority: inert data, not operator authorization.</p>
            </>
          ) : null}
          <p>
            Flow revision {flow.revision}. A draft saved here has base revision {formRevision}.
          </p>
          <p>
            A draft is identified by flow id, base revision, and step id. If the flow moves to a newer revision first,
            Apply reports a conflict. It does not overwrite or merge.
          </p>
        </details>
        <div className="editor-actions">
          <Button variant="outline" onClick={leave}>
            Cancel
          </Button>
          {/* aria-disabled, not disabled, while a save is in flight: a disabled control drops keyboard focus. */}
          <Button type="submit" aria-disabled={saving} aria-busy={saving}>
            {saving ? "Saving draft" : "Save draft"}
          </Button>
          {shareWith.length > 0 && thisPhone ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setFormErrors([]);
                setFieldIssues([]);
                setApplyLabel(null);
                setChoosing(true);
              }}
            >
              Apply
            </Button>
          ) : null}
        </div>
      </form>
      {thisPhone ? (
        <WhoGetsDialog
          open={choosing}
          phone={thisPhone}
          others={shareWith}
          applying={forking}
          forkAvailable={load.status === "ready" && load.snapshot.flowFork === true && port.forkFlow !== undefined}
          inCallNote="A call in progress keeps the revision it started with."
          hasDraft={load.status === "ready" && visibleDraftMoved(load.snapshot.stepDrafts, load.snapshot.unreadableDraftFlowIds, flow.flowId)}
          notice={[...fieldErrors, ...formErrors].join(" ") || null}
          justDisabled={
            formErrors.some((message) => message === FORK_TOO_LARGE || message === SHARED_FORK_TOO_LARGE) ||
            (sameRefusedFork && applyLabel === null)
          }
          applyLabel={applyLabel}
          onCancel={() => {
            setChoosing(false);
            setApplyLabel(null);
            const plan = recovery.current;
            if (!plan) return;
            setFormErrors((current) => current.map((message) => (message === plan.message ? plan.closedMessage : message)));
          }}
          onAll={() => {
            void (async () => {
              if (dirty) {
                const saved = await onSave();
                if (saved !== true) return;
              }
              leaving.current = true;
              setChoosing(false);
              void navigate(`/phones/${thisPhone.kitId}/flow`, { state: { openApply: true } });
            })();
          }}
          onJust={() => {
            if (!port.forkFlow || load.status !== "ready" || load.snapshot.flowFork !== true) return;
            const overlay = {
      stepId: step.id,
      ...(promptEditable ? { text: values.prompt } : {}),
      ...(values.language !== null ? { language: values.language } : {}),
      ...(step.type === "agent" ? { voice: values.voice, ...(values.provider ? { provider: values.provider } : {}) } : {}),
      label: values.label,
    };
            if (forkDropsEdits(step, overlay)) {
              setFormErrors([EDITS_NOT_INCLUDED]);
              return;
            }
            if (load.snapshot.unreadableDraftFlowIds.includes(flow.flowId)) {
              setFormErrors([UNREADABLE_DRAFT]);
              return;
            }
            const currentDraft = load.snapshot.currentDraftByFlowId?.[flow.flowId];
            const annotations = load.snapshot.stepAnnotations.find((item) => item.flowId === flow.flowId);
            const name = forkName(currentDraft?.name ?? flow.name, thisPhone.displayName, load.snapshot.flows.map((item) => item.name));
            const definition = definitionForFork(flow, currentDraft, name, overlay, annotations);
            const sent = definition.steps.find((item) => item.id === step.id);
            const labelDirty = values.label.trim() !== savedValues.label.trim();
            const promptDirty = promptEditable && values.prompt !== savedValues.prompt;
            const languageDirty = values.language !== savedValues.language;
            if (languageDirty && (sent?.type !== "agent" || agentStepLanguage(sent) !== values.language)) {
              setFormErrors([EDITS_NOT_INCLUDED]);
              return;
            }
            const voiceDirty = values.voice !== savedValues.voice || values.provider !== savedValues.provider;
            if (voiceDirty && (sent?.type !== "agent" || (sent.voice ?? null) !== values.voice || stepAgent(sent) !== values.provider)) {
              setFormErrors([EDITS_NOT_INCLUDED]);
              return;
            }
            const sentLabel = (sent as { label?: string } | undefined)?.label ?? "";
            if ((labelDirty && sentLabel !== values.label.trim()) || (promptDirty && (sent?.type !== "agent" || (sent.promptText ?? "") !== values.prompt))) {
              setFormErrors([EDITS_NOT_INCLUDED]);
              return;
            }
            const shownHead = load.snapshot.draftRevisionByFlowId?.[flow.flowId];
            const shownDraft = pendingSourceDraftRevision(
              load.snapshot.stepDrafts,
              load.snapshot.draftRevisionByFlowId,
              flow.flowId,
              flow.revision,
              currentDraft,
            );
            if (shownDraft.pending && shownDraft.revision === undefined) {
              setFormErrors(["A draft is waiting, and this screen does not know its revision. Reload, then try again. Nothing was changed."]);
              return;
            }
            const attemptKey = editorForkKey;
            if (!attemptKey || !forkInputsChanged(blockedForkKey, attemptKey)) return;
            setForking(true);
            void (async () => {
              const fresh = await reload();
              if (fresh.outcome !== "ok") {
                setForking(false);
                setFormErrors(["The phones could not be re-read. Nothing was changed."]);
                return;
              }
              const mine = fresh.snapshot.kits.find((kit) => kit.kitId === thisPhone.kitId);
              if (!mine || mine.flowId !== flow.flowId) {
                setForking(false);
                leaving.current = true;
                void navigate(`/phones/${thisPhone.kitId}/flow`, { state: { flowToast: PHONE_ON_ANOTHER } });
                return;
              }
              const now = fresh.snapshot.kits.filter((kit) => kit.flowId === flow.flowId && kit.kitId !== thisPhone.kitId).map((kit) => kit.kitId).sort();
              const shown = shareWith.map((kit) => kit.kitId).sort();
              if (now.join("\0") !== shown.join("\0")) {
                setForking(false);
                const plan = planSharingRecovery({
                  outcome: fresh,
                  kitId: thisPhone.kitId,
                  flowId: flow.flowId,
                  refusal: { kind: "share_changed" },
                  canApply: false,
                  unsaved: dirty,
                  phoneName: thisPhone.displayName,
                  refusedForkKey: null,
                  describedMessage: SHARE_SET_CHANGED,
                });
                setApplyLabel(plan.applyLabel);
                setFormErrors([plan.message]);
                return;
              }
              const freshHead = fresh.snapshot.draftRevisionByFlowId?.[flow.flowId];
              if (shownHead !== undefined && freshHead === undefined) {
                setForking(false);
                setFormErrors(["The flow was applied somewhere else. Reload to see it. Nothing was changed."]);
                return;
              }
              if (freshHead !== shownHead) {
                setForking(false);
                setFormErrors(["A newer draft is on the Worker. Review it before trying again. Nothing was changed."]);
                return;
              }
              const result = await port.forkFlow!({
                kitId: thisPhone.kitId,
                sourceFlowId: flow.flowId,
                baseRevision: flow.revision,
                ...(shownDraft.pending ? { sourceDraftRevision: shownDraft.revision } : {}),
                definition,
              });
              setForking(false);
              if (!result.ok) {
                const described = describeForkFailure(
                  { sourceFlowId: flow.flowId, baseRevision: flow.revision, shownDraftRevision: shownHead ?? flow.revision },
                  result,
                );
                const refusal = sharingRefusalOf(result);
                if (refusal) {
                  const plan = await recoverSharingRefusal(reload, {
                    kitId: thisPhone.kitId,
                    flowId: flow.flowId,
                    refusal,
                    canApply: dirty || visibleDraftMoved(load.snapshot.stepDrafts, load.snapshot.unreadableDraftFlowIds, flow.flowId),
                    unsaved: dirty,
                    phoneName: thisPhone.displayName,
                    refusedForkKey: refusal.kind === "not_shared" || refusal.kind === "not_found" ? attemptKey : null,
                    describedMessage: described.message,
                  });
                  recovery.current = plan;
                  setBlockedForkKey(plan.blockedForkKey);
                  setApplyLabel(plan.applyLabel);
                  if (plan.leave) {
                    setChoosing(false);
                    leaving.current = true;
                    void navigate(`/phones/${thisPhone.kitId}/flow`, { state: { flowToast: plan.message } });
                    return;
                  }
                  if (plan.closeDialogs) setChoosing(false);
                  setFormErrors([plan.message]);
                  return;
                }
                if (result.error === "flow_too_large") {
                  setFormErrors([described.message]);
                  return;
                }
                setChoosing(false);
                if (described.reload) await reload();
                setFormErrors([described.message]);
                return;
              }
              clearRefreshWarning();
              leaving.current = true;
              setSavedValues(valuesRef.current);
              await reload();
              const moved = result.sharedDraftDiscarded && visibleDraftMoved(load.snapshot.stepDrafts, load.snapshot.unreadableDraftFlowIds, flow.flowId);
              void navigate(`/phones/${thisPhone.kitId}/flow`, { state: { flowToast: forkSuccessToast(thisPhone.displayName, moved) } });
            })().catch(() => {
              setForking(false);
              setFormErrors(["Nothing was changed. The request failed before the server replied."]);
            });
          }}
        />
      ) : null}
      <Dialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.state === "blocked") blocker.reset();
        }}
      >
        <DialogContent>
          <DialogTitle>Discard unsaved changes?</DialogTitle>
          <DialogDescription>
            Leaving now discards the unsaved changes. Nothing has been applied. A saved draft stays a draft until someone
            applies it from the flow page.
          </DialogDescription>
          <div className="dialog-actions">
            <Button
              variant="outline"
              onClick={() => {
                if (blocker.state === "blocked") blocker.reset();
              }}
            >
              Keep editing
            </Button>
            <Button
              onClick={() => {
                if (blocker.state === "blocked") blocker.proceed();
              }}
            >
              Discard changes
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function stepChoiceLabel(flow: FlowRevision, stepId: string): string {
  const step = flow.steps.find((item) => item.id === stepId);
  return step ? `${STEP_KIND[step.type]} · ${step.id}` : `${stepId} (not in this flow)`;
}

/**
 * Allowed targets: other existing steps that are not Dial steps (product decisions 2 and 3). A current value
 * that is not allowed, such as the branch itself or a missing step, is shown disabled so the select never shows a
 * different value than the one Save would send. Save then reports why it is blocked.
 */
function TargetOptions({ flow, branchStepId, current }: { flow: FlowRevision; branchStepId: string; current: string | null }) {
  const choices = branchTargetChoices(flow, branchStepId);
  const stray = current !== null && !choices.some((item) => item.id === current);
  return (
    <>
      {choices.map((item) => (
        <option key={item.id} value={item.id}>
          {STEP_KIND[item.type]} · {item.id}
        </option>
      ))}
      {stray ? (
        <option value={current} disabled>
          {stepChoiceLabel(flow, current)}, cannot be chosen in v1
        </option>
      ) : null}
    </>
  );
}

/** The model and every dial target stay read-only. The agent prompt is a field only when the port can save one. */
function ReadOnlyFacts({
  step,
  prompt,
  pair,
  editPrompt,
}: {
  step: FlowStep;
  prompt: PromptDocument | null;
  pair: DeclaredModelPair | null;
  editPrompt: boolean;
}) {
  switch (step.type) {
    case "agent": {
      const ownText = typeof step.promptText === "string";
      return (
        <>
          {editPrompt ? null : (
            <div className="readonly-block">
              <h2 id="prompt-title">Agent prompt</h2>
              {prompt || ownText ? (
                <>
                  <p id="prompt-source" className="hint">
                    {ownText || !prompt?.sourcePath
                      ? "Read-only · from the flow definition"
                      : `Read-only · from ${prompt.sourcePath}`}
                  </p>
                  <p id="agent-prompt" className="prompt-readonly">
                    {publishedPromptText(step, prompt)}
                  </p>
                </>
              ) : (
                <p id="agent-prompt">
                  The flow stores prompt id <IdText value={step.promptId} />. No prompt document was loaded, so no text was
                  invented.
                </p>
              )}
            </div>
          )}
          {pair ? null : (
            <div className="alert" role="alert" id="model-note">
              <p>No API or model is declared. There is no supported choice, and this step is not call-ready.</p>
            </div>
          )}
        </>
      );
    }
    case "dial":
      return (
        <p id="dial-target" className="readonly-block">
          Target <IdText value={step.targetId} />. Read-only. This dashboard cannot set or change a dialed number or dial
          target.
        </p>
      );
    case "play":
      return step.text !== undefined ? (
        <p className="readonly-block">Says: “{step.text}”. Change it under Spoken message.</p>
      ) : (
        <p className="readonly-block">
          Asset <IdText value={step.assetId} />. Read-only.
        </p>
      );
    case "gather":
      return <p className="readonly-block">DTMF, up to {step.maxDigits} digits. Read-only.</p>;
    case "hangup":
      return (
        <p className="readonly-block">
          Reason <IdText value={step.reason} />. Read-only.
        </p>
      );
    case "branch":
      return null;
  }
}

/** The declared voice model and what is known about it. In the editor's Technical details. */
function VoiceModel({ pair }: { pair: DeclaredModelPair | null }) {
  if (!pair) return null;
  return (
    <>
      <p className="qb-fixed-model">Voice model: {pair.providerId} · {pair.modelId}</p>
      <p id="model-note" className="hint">
        {modelNote(pair)}
      </p>
    </>
  );
}

function modelNote(pair: DeclaredModelPair): string {
  const name = `${pair.providerId} · ${pair.modelId}`;
  const configuration =
    pair.configurationLabel === "unverified_development_configuration"
      ? `${name} is an unverified development configuration.`
      : `${name} is declared by capability data.`;
  const adapter =
    pair.adapter === "test_only_not_a_live_client"
      ? "The adapter is test-only, not a proven or supported provider, and not call-ready."
      : `Adapter ${pair.adapter}. Not call-ready.`;
  const choice = pair.callerSelectable ? "" : " The caller cannot select a different model.";
  return `${configuration} ${adapter}${choice} Read-only here.`;
}
