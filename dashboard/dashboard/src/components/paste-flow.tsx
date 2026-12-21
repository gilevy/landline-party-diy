import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useDashboard } from "@/load-context";
import { recoverSharingRefusal } from "@/port/refusal-recovery";
import { dialTargetsOf, emergencyDialSteps, flowBlockers } from "@/port/flow-draft";
import type { DashboardSnapshot, FlowRevision, KitRow } from "@/port/types";
import { STEP_KIND } from "./flow-stack";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import type { FlowClipboard } from "./kit-card";

interface PastePlan {
  sameFlow: boolean;
  summary: string;
  canCall: string[];
  gained: string[];
  lost: string[];
  known: boolean;
  missing: string | null;
  emergencySteps: string[];
  structureIssues: string[];
  dialChangeKey: string;
}

interface ClipboardApi {
  clipboard: FlowClipboard | null;
  copy: (kit: KitRow) => void;
  paste: (kit: KitRow) => void;
  clear: () => void;
}

const ClipboardContext = createContext<ClipboardApi | null>(null);

export function useFlowClipboard(): ClipboardApi {
  const value = useContext(ClipboardContext);
  if (!value) throw new Error("Flow clipboard is only available inside the dashboard shell.");
  return value;
}

/** Holds the in-memory flow clipboard across the phone list and a phone page. */
export function FlowClipboardProvider({ children }: { children: ReactNode }) {
  const { load, port, reload } = useDashboard();
  const [clipboard, setClipboard] = useState<FlowClipboard | null>(null);
  const [pasteTarget, setPasteTarget] = useState<KitRow | null>(null);
  const [assigning, setAssigning] = useState(false);
  const [shareNote, setShareNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [dialConfirmedFor, setDialConfirmedFor] = useState<string | null>(null);
  const shareNoteRef = useRef<HTMLParagraphElement>(null);
  const plan = load.status === "ready" ? pastePlan(load.snapshot, clipboard, pasteTarget) : null;
  const blocked = plan !== null && pasteBlocked(plan);
  const needsDialConfirm = plan !== null && !plan.sameFlow && !blocked && (plan.gained.length > 0 || plan.lost.length > 0);
  const dialConfirmed = plan !== null && dialConfirmedFor === plan.dialChangeKey;
  const canAssign = plan !== null && !plan.sameFlow && !blocked && (!needsDialConfirm || dialConfirmed);
  const assignDescribedBy = plan
    ? ["paste-dial-targets", ...(plan.missing ? ["paste-missing"] : []), ...(plan.emergencySteps.length > 0 ? ["paste-emergency"] : []), ...(plan.structureIssues.length > 0 ? ["paste-structure"] : [])].join(" ")
    : undefined;

  useEffect(() => {
    if (shareNote) shareNoteRef.current?.focus();
  }, [shareNote]);

  async function onConfirmPaste() {
    if (!clipboard || !pasteTarget || assigning || !canAssign) return;
    const target = pasteTarget;
    const source = clipboard;
    setAssigning(true);
    try {
      const result = await port.assignFlowToKit({ kitId: target.kitId, flowId: source.flowId });
      setPasteTarget(null);
      if (result.ok && result.forked === false && result.flowId === source.flowId) {
        await reload();
        setShareNote({
          ok: true,
          text: result.unchanged
            ? `${target.displayName} already uses this shared flow. Nothing changed.`
            : `${target.displayName} now uses the same shared flow as ${source.fromName}, revision ${result.revision}. Nothing was copied or forked. It affects the next call only. No phone was contacted.`,
        });
        return;
      }
      if (!result.ok && result.message === "That flow was deleted. Reload.") {
        await recoverSharingRefusal(reload, {
          kitId: target.kitId,
          flowId: source.flowId,
          refusal: { kind: "assignment" },
          canApply: false,
          unsaved: false,
          phoneName: target.displayName,
          refusedForkKey: null,
          describedMessage: result.message,
        });
      }
      setShareNote({
        ok: false,
        text: result.ok ? "The adapter reported an unexpected result. It was not treated as assigned." : result.message,
      });
    } catch {
      setPasteTarget(null);
      setShareNote({ ok: false, text: "Nothing was assigned. The adapter failed before replying." });
    } finally {
      setAssigning(false);
    }
  }

  const api: ClipboardApi = {
    clipboard,
    copy: (kit) => {
      setShareNote(null);
      setClipboard({ flowId: kit.flowId, revision: kit.revision, fromKitId: kit.kitId, fromName: kit.displayName });
    },
    paste: (kit) => {
      setShareNote(null);
      setDialConfirmedFor(null);
      setPasteTarget(kit);
    },
    clear: () => setClipboard(null),
  };

  return (
    <ClipboardContext.Provider value={api}>
      {children}
      {shareNote ? (
        <p id="share-note" className={shareNote.ok ? "worker-note" : "alert"} role={shareNote.ok ? "status" : "alert"} tabIndex={-1} ref={shareNoteRef}>
          {shareNote.text}
        </p>
      ) : null}
      <Dialog open={pasteTarget !== null} onOpenChange={(open) => (open || assigning ? undefined : setPasteTarget(null))}>
        <DialogContent>
          <DialogTitle>Use the same shared flow?</DialogTitle>
          {plan ? (
            <>
              <DialogDescription asChild>
                <div>
                  <p id="paste-summary">{plan.summary}</p>
                  {plan.sameFlow ? null : (
                    <div id="paste-dial-targets">
                      <PasteDialTargets plan={plan} />
                    </div>
                  )}
                  {plan.missing ? (
                    <p className="alert" role="alert" id="paste-missing">
                      {plan.missing}
                    </p>
                  ) : null}
                  {plan.emergencySteps.length > 0 ? (
                    <p className="alert" role="alert" id="paste-emergency">
                      This flow has a Dial step with an emergency number, so it cannot be assigned
                      (emergency_not_configurable_in_flow). Emergency calling is not configurable in a flow.
                    </p>
                  ) : null}
                  {plan.structureIssues.length > 0 ? (
                    <div className="alert" role="alert" id="paste-structure">
                      <p>This flow has a problem that Apply would also block, so it cannot be assigned:</p>
                      <ul>
                        {plan.structureIssues.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </DialogDescription>
              {needsDialConfirm ? (
                <p className="dial-confirm">
                  <input
                    id="paste-dial-confirm"
                    type="checkbox"
                    checked={dialConfirmed}
                    disabled={assigning}
                    aria-describedby="paste-dial-targets"
                    onChange={(event) => setDialConfirmedFor(event.target.checked ? plan.dialChangeKey : null)}
                  />{" "}
                  <label htmlFor="paste-dial-confirm">I confirm this change to what {pasteTarget?.displayName} can call.</label>
                </p>
              ) : null}
            </>
          ) : null}
          <div className="dialog-actions">
            <Button variant="outline" disabled={assigning} onClick={() => setPasteTarget(null)}>
              {plan?.sameFlow ? "Close" : "Keep current flow"}
            </Button>
            {plan && !plan.sameFlow ? (
              <Button disabled={assigning || !canAssign} aria-busy={assigning} aria-describedby={assignDescribedBy} onClick={() => void onConfirmPaste()}>
                {assigning ? "Assigning" : "Assign shared flow"}
              </Button>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </ClipboardContext.Provider>
  );
}

function pasteBlocked(plan: PastePlan): boolean {
  return !plan.known || plan.emergencySteps.length > 0 || plan.structureIssues.length > 0;
}

function stepName(flow: FlowRevision, stepId: string): string {
  const index = flow.steps.findIndex((step) => step.id === stepId);
  const step = flow.steps[index];
  return step ? `${STEP_KIND[step.type]} step ${index + 1}` : stepId;
}

function pastePlan(snapshot: DashboardSnapshot, clipboard: FlowClipboard | null, opened: KitRow | null): PastePlan | null {
  if (!clipboard || !opened) return null;
  const target = snapshot.kits.find((kit) => kit.kitId === opened.kitId);
  const incoming = snapshot.flows.find((flow) => flow.flowId === clipboard.flowId);
  const name = target?.displayName ?? opened.displayName;
  const missing = !target
    ? `${name} is no longer in the loaded phones, so nothing can be assigned.`
    : !incoming
      ? "That flow is not loaded, so nothing can be assigned. The dashboard cannot say what it would let this phone call."
      : null;
  if (!target || !incoming) {
    return {
      sameFlow: false,
      summary: `Nothing can be assigned to ${name}.`,
      canCall: [],
      gained: [],
      lost: [],
      known: false,
      missing,
      emergencySteps: [],
      structureIssues: [],
      dialChangeKey: "unknown",
    };
  }
  const currentFlow = snapshot.flows.find((flow) => flow.flowId === target.flowId);
  const pinned = snapshot.presenceByKitId[target.kitId]?.session?.pinnedFlow;
  const sameFlow = target.flowId === clipboard.flowId;
  const canCall = dialTargetsOf(incoming);
  const before = dialTargetsOf(currentFlow);
  const gained = canCall.filter((id) => !before.includes(id));
  const lost = before.filter((id) => !canCall.includes(id));
  const parts = [
    sameFlow
      ? `${name} already uses this shared flow, revision ${incoming.revision}. Nothing would change.`
      : `${name} will use the same shared flow as ${clipboard.fromName}, revision ${incoming.revision}. This is not a copy; applied edits reach both phones. Affects the next call only.`,
  ];
  if (pinned) parts.push(`${name} is in a call. That call keeps revision ${pinned.revision}.`);
  return {
    sameFlow,
    summary: parts.join(" "),
    canCall,
    gained,
    lost,
    known: true,
    missing: null,
    emergencySteps: emergencyDialSteps(incoming),
    structureIssues: flowBlockers(incoming)
      .filter((item) => item.code !== "emergency_not_configurable_in_flow")
      .map((item) => `${stepName(incoming, item.stepId)}: ${item.message}`),
    dialChangeKey: JSON.stringify([target.kitId, target.flowId, incoming.flowId, incoming.revision, gained, lost]),
  };
}

function PasteDialTargets({ plan }: { plan: PastePlan }) {
  if (!plan.known) return <p>Not assignable, so what this phone can call does not change.</p>;
  if (pasteBlocked(plan)) {
    return (
      <>
        <p>Not assignable, so what this phone can call does not change.</p>
        {plan.gained.length > 0 || plan.lost.length > 0 ? (
          <ul>
            {plan.gained.length > 0 ? <li>It would have added: {plan.gained.join(", ")}</li> : null}
            {plan.lost.length > 0 ? <li>It would have removed: {plan.lost.join(", ")}</li> : null}
          </ul>
        ) : null}
      </>
    );
  }
  return (
    <>
      <p>This phone will be able to call: {plan.canCall.length > 0 ? plan.canCall.join(", ") : "no dial targets"}.</p>
      {plan.gained.length > 0 || plan.lost.length > 0 ? (
        <ul>
          {plan.gained.length > 0 ? <li>Dial targets gained: {plan.gained.join(", ")}</li> : null}
          {plan.lost.length > 0 ? <li>Dial targets lost: {plan.lost.join(", ")}</li> : null}
        </ul>
      ) : (
        <p>No dial target changes.</p>
      )}
    </>
  );
}
