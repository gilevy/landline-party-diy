import { useEffect, useRef, useState, type RefObject } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useDashboard } from "@/load-context";
import {
  alsoUsedBanner,
  definitionForFork,
  describeForkFailure,
  DRAFTS_SEEN_BY_EVERY_PHONE,
  FORK_TOO_LARGE,
  forkName,
  forkSuccessToast,
  UNREADABLE_DRAFT,
  visibleDraftMoved,
  pendingSourceDraftRevision,
  SHARE_SET_CHANGED,
  SHARED_FORK_TOO_LARGE,
} from "@/port/flow-share";
import { forkAttemptKey, forkInputsChanged, planSharingRecovery, recoverSharingRefusal, sharingRefusalOf, type SharingRecovery } from "@/port/refusal-recovery";
import { draftSummary, splitApplyBlockers } from "@/port/flow-draft";
import type { DashboardSnapshot, DraftIssue, FlowRevision, KitRow, StepDraft } from "@/port/types";
import { WhoGetsDialog } from "./who-gets";
import { FlowStack, FutureStepScope, STEP_KIND, startsOnEntryAgent } from "./flow-stack";
import { CallMap, callMapFits } from "./call-map";
import { UNSAVED_FLOW_HINT, useUnsavedFlowChanges } from "@/port/unsaved-flow";
import { IdText } from "./id-text";
import { TextWithIds } from "./text-with-ids";
import { StepCatalog } from "./step-catalog";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

const NEXT_CALL_ONLY =
  "Saving keeps a draft. Apply publishes a new revision of this same flow to every phone that uses it. It affects the next call only. A call in progress keeps the revision it started with.";

function FlowPicker({
  kitId,
  currentFlowId,
  flows,
  pickerRef,
  assignedNote,
  onStart,
  onAssigned,
}: {
  kitId: string;
  currentFlowId: string | null;
  flows: FlowRevision[];
  pickerRef: RefObject<HTMLButtonElement | null>;
  assignedNote: string | null;
  onStart: () => void;
  onAssigned: (note: string) => void;
}) {
  const { port, reload } = useDashboard();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [note, setNote] = useState<string | null>(null);
  const choices = flows.filter((flow) => flow.flowId !== currentFlowId);
  const unsaved = useUnsavedFlowChanges() > 0;

  async function assign(flow: FlowRevision) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    onStart();
    setNote(null);
    try {
      const result = await port.assignFlowToKit({ kitId, flowId: flow.flowId });
      if (!result.ok) {
        setNote(result.message);
        if (result.message === "That flow was deleted. Reload.") {
          await recoverSharingRefusal(reload, {
            kitId,
            flowId: flow.flowId,
            refusal: { kind: "assignment" },
            canApply: false,
            unsaved: false,
            phoneName: kitId,
            refusedForkKey: null,
            describedMessage: result.message,
          });
        }
        return;
      }
      await reload();
      setOpen(false);
      onAssigned(`${flow.name} is the flow for this phone from the next call. A call in progress keeps the flow it started with.`);
    } catch {
      setNote("The flow was not changed. The request failed before the Worker replied.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="flow-picker">
      <Button
        ref={pickerRef}
        variant="outline"
        aria-expanded={open}
        aria-describedby={unsaved ? "flow-picker-unsaved" : assignedNote ? "flow-assigned-note" : undefined}
        disabled={unsaved}
        onClick={() => setOpen((value) => !value)}
      >
        Use a different flow
      </Button>
      {unsaved ? (
        <p id="flow-picker-unsaved" className="hint">
          {UNSAVED_FLOW_HINT}
        </p>
      ) : null}
      {open && !unsaved ? (
        <ul aria-label="Household flows">
          {choices.length === 0 ? <li>No other flow in this household.</li> : null}
          {choices.map((flow) => (
            <li key={flow.flowId}>
              <Button variant="outline" aria-disabled={busy} onClick={() => void assign(flow)}>
                {flow.name}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <p id="flow-assigned-note" role="status">
        {assignedNote ?? ""}
      </p>
      {note ? <p role="status">{note}</p> : null}
    </div>
  );
}

function NoFlowYet({
  kitId,
  flows,
  pickerRef,
  assignedNote,
  onStart,
  onAssigned,
}: {
  kitId: string;
  flows: FlowRevision[];
  pickerRef: RefObject<HTMLButtonElement | null>;
  assignedNote: string | null;
  onStart: () => void;
  onAssigned: (note: string) => void;
}) {
  return (
    // The flow card above already says "No flow yet", so this adds only the picker.
    <div className="stack">
      <FlowPicker
        kitId={kitId}
        currentFlowId={null}
        flows={flows}
        pickerRef={pickerRef}
        assignedNote={assignedNote}
        onStart={onStart}
        onAssigned={onAssigned}
      />
    </div>
  );
}

function kitUseLabel(count: number): string {
  if (count === 0) return "Used by no phones";
  if (count === 1) return "Used by 1 phone";
  return `Used by ${count} phones`;
}

export function FlowPage() {
  const { kitId } = useParams();
  return <FlowPageBody key={kitId} />;
}

function FlowPageBody() {
  const { kitId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { load, port } = useDashboard();
  const pickerRef = useRef<HTMLButtonElement>(null);
  const [assignedNote, setAssignedNote] = useState<string | null>(null);
  const focusPicker = useRef(false);
  useEffect(() => {
    if (!focusPicker.current) return;
    focusPicker.current = false;
    pickerRef.current?.focus();
  });
  function noteAssigned(note: string) {
    focusPicker.current = true;
    setAssignedNote(note);
  }
  const restoreFocusStepId =
    location.state && typeof location.state === "object" && "restoreFocusStepId" in location.state
      ? String(location.state.restoreFocusStepId)
      : null;
  useEffect(() => {
    if (!restoreFocusStepId || load.status !== "ready") return;
    document.getElementById(`edit-${restoreFocusStepId}`)?.focus();
  }, [restoreFocusStepId, load.status]);
  useEffect(() => {
    if (load.status !== "ready" || !location.state || typeof location.state !== "object") return;
    if (!("openApply" in location.state)) return;
    const rest = { ...(location.state as Record<string, unknown>) };
    delete rest.openApply;
    navigate(location.pathname, { replace: true, state: Object.keys(rest).length > 0 ? rest : null });
  }, [load.status, location.pathname, location.state, navigate]);
  if (load.status === "loading") return <p role="status">Loading the dashboard adapter…</p>;
  if (load.status === "error") {
    return (
      <div className="alert" role="alert">
        <h1>Flow unavailable</h1>
        <p>
          <TextWithIds text={load.failure.message} />
        </p>
      </div>
    );
  }
  const kit = load.snapshot.kits.find((item) => item.kitId === kitId);
  if (!kit) {
    return (
      <div className="alert" role="alert">
        <h1>Phone not in this household</h1>
        <p>That phone is not in the loaded dashboard. Nothing was created in its place.</p>
      </div>
    );
  }
  const flow = kit.flowId ? load.snapshot.flows.find((item) => item.flowId === kit.flowId) : undefined;
  if (!flow) {
    return (
      <NoFlowYet
        kitId={kit.kitId}
        flows={load.snapshot.flows}
        pickerRef={pickerRef}
        assignedNote={assignedNote}
        onStart={() => setAssignedNote(null)}
        onAssigned={noteAssigned}
      />
    );
  }
  const kits = load.snapshot.kits.filter((item) => item.flowId === flow.flowId);
  const agentFirst = startsOnEntryAgent(flow);
  const annotations =
    load.snapshot.stepAnnotations.find((item) => item.flowId === flow.flowId && item.revision === flow.revision)?.steps ?? {};
  const drafts = load.snapshot.stepDrafts.filter((draft) => draft.flowId === flow.flowId);
  const mapped = callMapFits(flow, typeof port.saveFlowTexts === "function");
  return (
    <div className="stack">
      <p className="banner" role="status">
        {load.snapshot.banner}
      </p>
      <header className="qb-hed page-heading">
        {/* The flow's name and who shares it are in the flow card above, on the phone's Flow section. */}
        <p className="eyebrow">{kit.displayName} · when someone picks up</p>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">
          {mapped
            ? "Click a step to change it. Save once when you're done. Changes apply from the next call."
            : load.snapshot.promptEditing === true
            ? "Review what happens when someone picks up. You can edit agent prompts and step labels. Numbers and the step order are read-only."
            : "Review what happens when someone picks up. Numbers and the step order are read-only."}
        </p>
        {kits.filter((item) => item.kitId !== kit.kitId).length > 0 ? (
          <>
            <p className="banner" role="status">
              {alsoUsedBanner(kits.filter((item) => item.kitId !== kit.kitId))}
            </p>
            <p>{DRAFTS_SEEN_BY_EVERY_PHONE}</p>
          </>
        ) : null}
        <p>
          <Link className="tap-link" to={`/phones/${kit.kitId}/flow/preview`} aria-label={`Preview ${flow.name} in the browser`}>
            Preview
          </Link>
        </p>
        {drafts.some((draft) => draft.baseRevision === flow.revision) ? (
          <p className="qb-note">Draft · changes not applied</p>
        ) : null}
      </header>
      <FlowPicker
        kitId={kit.kitId}
        currentFlowId={flow.flowId}
        flows={load.snapshot.flows}
        pickerRef={pickerRef}
        assignedNote={assignedNote}
        onStart={() => setAssignedNote(null)}
        onAssigned={noteAssigned}
      />
      <FlowDrafts
        flow={flow}
        drafts={drafts}
        snapshot={load.snapshot}
        phone={kit}
        openApply={location.state !== null && typeof location.state === "object" && "openApply" in location.state && location.state.openApply === true}
      />
      {mapped ? (
        <>
        {drafts.length > 0 ? (
          <p id="next-call-note" className="sr-only">
            {NEXT_CALL_ONLY}
          </p>
        ) : null}
        <CallMap
          key={flow.flowId}
          flow={flow}
          phone={kit}
          others={kits.filter((item) => item.kitId !== kit.kitId)}
          hasDrafts={drafts.length > 0}
        />
        </>
      ) : (
        <>
          <p className="pickup">
            <i aria-hidden="true" /> Someone picks up
          </p>
          <FlowStack
            flow={flow}
            annotations={annotations}
            draftStepIds={drafts.filter((draft) => draft.baseRevision === flow.revision).map((draft) => draft.stepId)}
            kitId={kit.kitId}
          />
          <p id="next-call-note" className="hint">
            {NEXT_CALL_ONLY}
          </p>
          <div className="qb-add-step">
            <Button variant="outline" className="qb-add-step-btn" disabled aria-describedby="add-step-soon add-step-note">
              Add step
            </Button>
            <p id="add-step-soon" className="qb-caption">More step types coming soon</p>
          </div>
          <p id="add-step-note" className="hint">
            Adding, removing, or reordering steps is future release scope. This control does not change the flow.
          </p>
        </>
      )}
      <StepCatalog hasAgentStep={flow.steps.some((step) => step.type === "agent")} />
      <details className="tech-details">
        <summary>
          <span className="disclosure-mark" aria-hidden="true" />
          About this flow
        </summary>
        <div className="pill-row">
          <span className="pill">
            {flow.steps.length} {flow.steps.length === 1 ? "step" : "steps"}
          </span>
          <span className="pill">{kitUseLabel(kits.length)}</span>
          <span className="pill">
            <IdText value={flow.flowId} />
            <span className="pill-sep">&nbsp;·&nbsp;</span>
            <span>revision {flow.revision}</span>
          </span>
        </div>
        {agentFirst ? (
          <p>
            No greeting, menu, or gather step comes before the agent. The entry step is <IdText value={flow.entryStepId} />.
          </p>
        ) : (
          <p>
            {kits.length === 0
              ? "No phone in this sample uses this flow."
              : `Assigned to ${kits.length} ${kits.length === 1 ? "phone" : "phones"}.`}{" "}
            It does not start on an agent. The steps are schema only and do not run in this slice.
          </p>
        )}
        <FutureStepScope />
      </details>
    </div>
  );
}

function stepName(flow: FlowRevision, stepId: string): string {
  const index = flow.steps.findIndex((step) => step.id === stepId);
  const step = flow.steps[index];
  return step ? `${STEP_KIND[step.type]} step ${index + 1}` : stepId;
}

function BlockerList({ flow, issues }: { flow: FlowRevision; issues: DraftIssue[] }) {
  return (
    <ul>
      {issues.map((item) => (
        <li key={`${item.code}:${item.stepId}`}>
          {stepName(flow, item.stepId)}: {item.message}
        </li>
      ))}
    </ul>
  );
}

/** Apply is flow-level (implementation default A1): one Apply publishes every current-base draft as revision N+1. */
function FlowDrafts({
  flow,
  drafts,
  snapshot,
  phone,
  openApply,
}: {
  flow: FlowRevision;
  drafts: StepDraft[];
  snapshot: DashboardSnapshot;
  phone: KitRow;
  openApply: boolean;
}) {
  const { port, reload } = useDashboard();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [retryDraft, setRetryDraft] = useState<number | null>(null);
  const [blockedForkKey, setBlockedForkKey] = useState<string | null>(null);
  const recovery = useRef<SharingRecovery | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const shownShare = useRef<string[] | null>(null);
  const openedApply = useRef(false);
  const current = drafts.filter((draft) => draft.baseRevision === flow.revision);
  const conflicted = drafts.filter((draft) => draft.baseRevision !== flow.revision);
  const split = splitApplyBlockers(flow, current);
  const blocked = split.draft.length > 0 || split.revision.length > 0;
  const kits = snapshot.kits.filter((kit) => kit.flowId === flow.flowId);
  const inCall = snapshot.kits.filter((kit) => {
    const pinned = snapshot.presenceByKitId[kit.kitId]?.session?.pinnedFlow;
    return pinned?.flowId === flow.flowId;
  });

  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  useEffect(() => {
    if (!openApply || openedApply.current || current.length === 0) return;
    openedApply.current = true;
    shownShare.current = kits.map((kit) => kit.kitId).sort();
    setErrors([]);
    setConfirming(true);
  }, [openApply, current.length, kits]);

  function rememberShare() {
    shownShare.current = kits.map((kit) => kit.kitId).sort();
    setErrors([]);
    setConfirming(true);
  }

  function closeConfirm() {
    setConfirming(false);
    const plan = recovery.current;
    if (!plan) return;
    setErrors((current) => current.map((message) => (message === plan.message ? plan.closedMessage : message)));
  }

  async function shareUnchanged(): Promise<DashboardSnapshot | null> {
    const peeked = await port.read({ keepShownDraft: true });
    if (!peeked.ok) {
      setErrors(["The phones could not be re-read. Nothing was changed."]);
      return null;
    }
    const shownHead = snapshot.draftRevisionByFlowId?.[flow.flowId] ?? null;
    const nowHead = peeked.snapshot.draftRevisionByFlowId?.[flow.flowId] ?? null;
    if (shownHead !== nowHead) {
      setErrors(["The drafts changed after this page loaded them. Reload and review them before applying. Nothing was changed."]);
      return null;
    }
    const now = peeked.snapshot.kits.filter((kit) => kit.flowId === flow.flowId).map((kit) => kit.kitId).sort();
    const shown = shownShare.current ?? [];
    if (now.join("\0") !== shown.join("\0")) {
      const refreshed = await reload();
      const plan = planSharingRecovery({
        outcome: refreshed,
        kitId: phone.kitId,
        flowId: flow.flowId,
        refusal: { kind: "share_changed" },
        canApply: false,
        unsaved: false,
        phoneName: phone.displayName,
        refusedForkKey: null,
        describedMessage: SHARE_SET_CHANGED,
      });
      shownShare.current = [phone.kitId, ...plan.others.map((kit) => kit.kitId)].sort();
      setConfirming(!plan.closeDialogs);
      setErrors([plan.message]);
      return null;
    }
    return peeked.snapshot;
  }

  async function onApply() {
    if (applying) return;
    if (!(await shareUnchanged())) return;
    setApplying(true);
    setErrors([]);
    setNotice(null);
    try {
      const result = await port.applyFlowDrafts({ flowId: flow.flowId, baseRevision: flow.revision });
      setConfirming(false);
      if (result.ok && result.reachedKit === false && result.affects === "next_call_only" && result.flowId === flow.flowId) {
        await reload();
        setNotice(
          `Revision ${result.revision} is published for this flow. It affects the next call only. A call in progress keeps the revision it started with. No phone was contacted.`,
        );
        return;
      }
      if (result.ok) {
        setErrors(["The adapter reported an unexpected apply result. It was not treated as published."]);
        return;
      }
      setErrors([result.message, ...(result.issues ?? []).map((item) => `${stepName(flow, item.stepId)}: ${item.message}`)]);
      if (result.error === "conflict" || result.message === "That draft revision is gone. Nothing was applied. Reload to see the drafts.") await reload();
    } catch {
      setConfirming(false);
      setErrors(["Nothing was applied. The adapter failed before replying."]);
    } finally {
      setApplying(false);
    }
  }

  async function onJust(sourceDraftRevision?: number) {
    if (applying || !port.forkFlow || snapshot.flowFork !== true) return;
    if (snapshot.unreadableDraftFlowIds.includes(flow.flowId)) {
      setErrors([UNREADABLE_DRAFT]);
      return;
    }
    const latest = await shareUnchanged();
    if (!latest) return;
    const applied = latest.flows.find((item) => item.flowId === flow.flowId) ?? flow;
    const currentDraft = latest.currentDraftByFlowId?.[flow.flowId];
    const draft = pendingSourceDraftRevision(latest.stepDrafts, latest.draftRevisionByFlowId, flow.flowId, applied.revision, currentDraft);
    const revision = sourceDraftRevision ?? (draft.pending ? draft.revision : undefined);
    if (draft.pending && revision === undefined) {
      setErrors(["A draft is waiting, and this screen does not know its revision. Reload, then try again. Nothing was changed."]);
      return;
    }
    const name = forkName(currentDraft?.name ?? applied.name, phone.displayName, latest.flows.map((item) => item.name));
    const annotations = latest.stepAnnotations.find((item) => item.flowId === flow.flowId);
    const definition = definitionForFork(applied, currentDraft, name, undefined, annotations);
    const attemptKey = forkAttemptKey({
      kitId: phone.kitId,
      sourceFlowId: flow.flowId,
      baseRevision: flow.revision,
      sourceDraftRevision: revision ?? null,
      definition,
    });
    if (!forkInputsChanged(blockedForkKey, attemptKey)) return;
    setApplying(true);
    setErrors([]);
    setNotice(null);
    setRetryDraft(null);
    try {
      const result = await port.forkFlow({
        kitId: phone.kitId,
        sourceFlowId: flow.flowId,
        baseRevision: flow.revision,
        ...(revision !== undefined ? { sourceDraftRevision: revision } : {}),
        definition,
      });
      setConfirming(false);
      if (!result.ok) {
        const shownHead = snapshot.draftRevisionByFlowId?.[flow.flowId] ?? flow.revision;
        const described = describeForkFailure({ sourceFlowId: flow.flowId, baseRevision: flow.revision, shownDraftRevision: shownHead }, result);
        const refusal = sharingRefusalOf(result);
        if (refusal) {
          const plan = await recoverSharingRefusal(reload, {
            kitId: phone.kitId,
            flowId: flow.flowId,
            refusal,
            canApply: current.length > 0,
            unsaved: false,
            phoneName: phone.displayName,
            refusedForkKey: refusal.kind === "not_shared" || refusal.kind === "not_found" ? attemptKey : null,
            describedMessage: described.message,
          });
          recovery.current = plan;
          setBlockedForkKey(plan.blockedForkKey);
          setRetryDraft(described.retryDraftRevision);
          if (plan.leave && plan.phone) {
            void navigate(`/phones/${phone.kitId}/flow`, { state: { flowToast: plan.message } });
            return;
          }
          if (plan.leave) {
            setConfirming(false);
            setErrors([plan.message]);
            return;
          }
          setErrors([plan.message]);
          setConfirming(!plan.closeDialogs);
          return;
        }
        setErrors([described.message]);
        setRetryDraft(described.retryDraftRevision);
        if (described.reload) await reload();
        if (result.error === "flow_too_large") setConfirming(true);
        return;
      }
      await reload();
      const moved = result.sharedDraftDiscarded && visibleDraftMoved(snapshot.stepDrafts, snapshot.unreadableDraftFlowIds, flow.flowId);
      void navigate(`/phones/${phone.kitId}/flow`, { state: { flowToast: forkSuccessToast(phone.displayName, moved) } });
    } catch {
      setConfirming(false);
      setErrors(["Nothing was changed. The request failed before the server replied."]);
    } finally {
      setApplying(false);
    }
  }

  async function onDiscard(draft: StepDraft) {
    setErrors([]);
    setNotice(null);
    try {
      const result = await port.discardStepDraft({ flowId: draft.flowId, baseRevision: draft.baseRevision, stepId: draft.stepId });
      if (!result.ok) {
        setErrors([result.message]);
        return;
      }
      await reload();
      setNotice(
        result.removed
          ? `Draft for ${stepName(flow, draft.stepId)} discarded. Nothing was applied.`
          : "No draft matched, so nothing was discarded. Nothing was applied.",
      );
    } catch {
      setErrors(["The draft was not discarded. The adapter failed before replying."]);
    }
  }

  if (current.length === 0 && conflicted.length === 0 && !notice && errors.length === 0) return null;
  const count = current.length;
  return (
    <section className="drafts-panel" aria-labelledby="drafts-title">
      <h2 id="drafts-title">Drafts</h2>
      {notice ? (
        <p className="worker-note" role="status" tabIndex={-1} ref={noticeRef}>
          {notice}
        </p>
      ) : null}
      {errors.length > 0 && !confirming ? (
        <div id="drafts-errors" className="alert" role="alert">
          {errors.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      ) : null}
      {count > 0 ? (
        <>
          <p>Saved on revision {flow.revision}, not applied:</p>
          <ul>
            {current.map((draft) => (
              <li key={draft.stepId}>
                <p>
                  {stepName(flow, draft.stepId)} (<IdText value={draft.stepId} />): {draftSummary(draft).join(". ")}
                </p>
                <Button variant="outline" onClick={() => void onDiscard(draft)}>
                  Discard draft for {stepName(flow, draft.stepId)}
                </Button>
              </li>
            ))}
          </ul>
          {blocked ? (
            <div id="apply-blockers" className="alert">
              {split.draft.length > 0 ? (
                <div id="apply-blockers-draft">
                  <p>Apply is blocked by a draft. Discard or fix the draft named below:</p>
                  <BlockerList flow={flow} issues={split.draft} />
                </div>
              ) : null}
              {split.revision.length > 0 ? (
                <div id="apply-blockers-revision">
                  <p>
                    Revision {flow.revision} itself cannot be applied from the dashboard. These problems are in the
                    revision, not in a draft, and v1 cannot edit them:
                  </p>
                  <BlockerList flow={flow} issues={split.revision} />
                </div>
              ) : null}
            </div>
          ) : null}
          <Button
            disabled={blocked || applying}
            aria-describedby={blocked ? "apply-blockers next-call-note" : "next-call-note"}
            onClick={rememberShare}
          >
            Apply {count} {count === 1 ? "draft" : "drafts"} as revision {flow.revision + 1}
          </Button>
        </>
      ) : null}
      {conflicted.length > 0 ? (
        <section className="alert" id="conflicted-drafts" aria-labelledby="conflicted-drafts-title">
          <h3 id="conflicted-drafts-title">Drafts from an older revision</h3>
          <p role="alert">
            These drafts were made on an older revision. The flow is now revision {flow.revision}. They are not part of
            Apply, and they were not overwritten or merged.
          </p>
          <ul>
            {conflicted.map((draft) => (
              <li key={`${draft.baseRevision}:${draft.stepId}`}>
                <p>
                  {stepName(flow, draft.stepId)}, made on revision {draft.baseRevision}: {draftSummary(draft).join(". ")}
                </p>
                <Button variant="outline" onClick={() => void onDiscard(draft)}>
                  Discard draft for {stepName(flow, draft.stepId)}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {retryDraft !== null ? (
        <Button variant="outline" onClick={() => void onJust(retryDraft)}>
          Try again
        </Button>
      ) : null}
      {kits.length > 1 ? (
        <WhoGetsDialog
          open={confirming}
          phone={phone}
          others={kits.filter((item) => item.kitId !== phone.kitId)}
          applying={applying}
          forkAvailable={snapshot.flowFork === true && port.forkFlow !== undefined}
          hasDraft={visibleDraftMoved(snapshot.stepDrafts, snapshot.unreadableDraftFlowIds, flow.flowId)}
          notice={errors.length > 0 ? errors.join(" ") : null}
          justDisabled={blockedForkKey !== null || errors.some((message) => message === FORK_TOO_LARGE || message === SHARED_FORK_TOO_LARGE)}
          inCallNote={
            inCall.length > 0
              ? `In a call now, staying on the revision it started with: ${inCall.map((item) => item.displayName).join(", ")}. ${NEXT_CALL_ONLY}`
              : `No phone is in a call on this flow. ${NEXT_CALL_ONLY}`
          }
          onJust={() => void onJust()}
          onAll={() => void onApply()}
          onCancel={closeConfirm}
        />
      ) : (
      <Dialog open={confirming} onOpenChange={(open) => (applying || open ? undefined : closeConfirm())}>
        <DialogContent>
            <>
              <DialogTitle>Apply as revision {flow.revision + 1}?</DialogTitle>
              <DialogDescription>
                This publishes revision {flow.revision + 1} of this same flow. It affects the next call only.{" "}
                {kits.length === 0
                  ? "No phone uses this flow now."
                  : `Phones that use it: ${kits.map((item) => item.displayName).join(", ")}.`}{" "}
                {inCall.length > 0
                  ? `In a call now, staying on the revision it started with: ${inCall
                      .map((item) => `${item.displayName} (revision ${snapshot.presenceByKitId[item.kitId]?.session?.pinnedFlow.revision})`)
                      .join(", ")}.`
                  : "No phone is in a call on this flow."}
              </DialogDescription>
              {errors.length > 0 ? (
                <div className="alert" role="alert">
                  {errors.map((message) => (
                    <p key={message}>{message}</p>
                  ))}
                </div>
              ) : null}
              <div className="dialog-actions">
                <Button variant="outline" disabled={applying} onClick={closeConfirm}>
                  Keep drafts
                </Button>
                <Button disabled={applying} aria-busy={applying} onClick={() => void onApply()}>
                  {applying ? "Applying" : `Apply as revision ${flow.revision + 1}`}
                </Button>
              </div>
            </>
        </DialogContent>
      </Dialog>
      )}
    </section>
  );
}
