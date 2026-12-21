import { UNSAVED_FLOW_HINT, useUnsavedFlowChanges } from "@/port/unsaved-flow";
import { useState } from "react";
import { Link } from "react-router";
import { useDashboard } from "@/load-context";
import {
  agentStepLabel,
  checkFlowName,
  DELETE_IN_USE,
  DELETE_NOT_AVAILABLE,
  firstPromptLine,
  FLOW_NAME_MAX,
  flowInUseMessage,
  forkName,
  FORK_UNAVAILABLE,
  publishedDefinition,
  shareWithLabel,
} from "@/port/flow-share";
import { dialTargetsOf, emergencyDialSteps, flowBlockers } from "@/port/flow-draft";
import type { FlowRevision, KitRow } from "@/port/types";
import { recoverSharingRefusal } from "@/port/refusal-recovery";
import { starterFlowId } from "./add-phone";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

function FlowNote({ note, links }: { note: string; links: { href: string; label: string }[] }) {
  return (
    <p role="status">
      {note}
      {links.map((link) => (
        <Link key={link.href} to={link.href}>
          {" "}
          Open {link.label}
        </Link>
      ))}
    </p>
  );
}

/** The phone's flow, at the top of its Flow section: the name, who shares it, and Change flow. */
export function FlowCard({ kit, onForked }: { kit: KitRow; onForked: (toast: string) => void }) {
  // Swapping or renaming the flow under unsaved Call Map edits would throw them away, so those wait for a save.
  const unsaved = useUnsavedFlowChanges() > 0;
  const { load, port, reload } = useDashboard();
  const [sheet, setSheet] = useState(false);
  const [copying, setCopying] = useState(false);
  const [listed, setListed] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<FlowRevision | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<FlowRevision | null>(null);
  const [copySourceId, setCopySourceId] = useState<string | null>(null);
  const [noteLinks, setNoteLinks] = useState<{ href: string; label: string }[]>([]);
  const [renaming, setRenaming] = useState(false);
  if (load.status !== "ready") return null;
  const snapshot = load.snapshot;
  const flow = snapshot.flows.find((item) => item.flowId === kit.flowId);
  const others = snapshot.kits.filter((item) => item.flowId === kit.flowId && item.kitId !== kit.kitId);
  const share = flow ? shareWithLabel(others) : null;
  const line = flow ? firstPromptLine(flow, snapshot.prompts[0]?.text) : "";
  const newFlowAvailable = snapshot.flowFork === true && port.newPhoneFlow !== undefined;

  function labelsFor(flowId: string) {
    return snapshot.stepAnnotations.find((item) => item.flowId === flowId) ?? null;
  }

  function showNote(message: string | null, links: { href: string; label: string }[] = []) {
    setNote(message);
    setNoteLinks(message ? links : []);
  }

  function beginCopy(definition: FlowRevision, sourceFlowId: string) {
    if (!flow || flow.revision < 1 || flow.flowId === "") {
      showNote("This phone isn't on a flow yet. Choose a household flow. Nothing was changed.");
      return;
    }
    showNote(null);
    setCopySourceId(sourceFlowId);
    setPending(definition);
  }

  function linksFor(sourceFlowId: string, stepIds: string[]) {
    const source = snapshot.flows.find((item) => item.flowId === sourceFlowId);
    const phone = snapshot.kits.find((item) => item.flowId === sourceFlowId);
    if (!source || !phone) return [];
    return stepIds.map((stepId) => ({
      href: `/phones/${phone.kitId}/flow/steps/${encodeURIComponent(stepId)}`,
      label: agentStepLabel(source, labelsFor(sourceFlowId), stepId),
    }));
  }

  async function commitCopy(definition: FlowRevision) {
    if (!flow || flow.revision < 1 || flow.flowId === "") {
      showNote("This phone isn't on a flow yet. Choose a household flow. Nothing was changed.");
      setPending(null);
      return;
    }
    if (!port.newPhoneFlow || !newFlowAvailable) {
      showNote(FORK_UNAVAILABLE);
      return;
    }
    setBusy(true);
    showNote(null);
    try {
      const result = await port.newPhoneFlow({ kitId: kit.kitId, expectedFlowId: flow.flowId, definition });
      if (!result.ok) {
        const links = result.error === "invalid_message" && copySourceId ? linksFor(copySourceId, result.stepIds ?? []) : [];
        if (result.error === "fork_conflict" || result.error === "not_found") {
          const plan = await recoverSharingRefusal(reload, {
            kitId: kit.kitId,
            flowId: flow.flowId,
            refusal: result.error === "fork_conflict" ? { kind: "fork_conflict", currentFlowId: result.currentFlowId } : { kind: "not_found" },
            canApply: false,
            unsaved: false,
            phoneName: kit.displayName,
            refusedForkKey: null,
            describedMessage: result.message,
          });
          showNote(plan.message, links);
          return;
        }
        showNote(result.message, links);
        return;
      }
      await reload();
      setPending(null);
      setSheet(false);
      setCopying(false);
      onForked(`${kit.displayName} now has its own flow.`);
    } catch {
      showNote("Nothing was changed. The request failed before the server replied.");
    } finally {
      setBusy(false);
    }
  }

  async function shareFlow(next: FlowRevision) {
    setBusy(true);
    showNote(null);
    try {
      const result = await port.assignFlowToKit({ kitId: kit.kitId, flowId: next.flowId });
      if (!result.ok) {
        showNote(result.message);
        if (result.message === "That flow was deleted. Reload.") {
          await recoverSharingRefusal(reload, {
            kitId: kit.kitId,
            flowId: next.flowId,
            refusal: { kind: "assignment" },
            canApply: false,
            unsaved: false,
            phoneName: kit.displayName,
            refusedForkKey: null,
            describedMessage: result.message,
          });
        }
        return;
      }
      await reload();
      setSheet(false);
    } catch {
      showNote("The flow was not changed. The request failed before the server replied.");
    } finally {
      setBusy(false);
    }
  }

  async function removeFlow(target: FlowRevision) {
    if (snapshot.kits.some((item) => item.flowId === target.flowId)) {
      showNote(DELETE_IN_USE);
      setPendingDelete(null);
      return;
    }
    if (snapshot.flowFork !== true || !port.deleteFlow) {
      showNote(DELETE_NOT_AVAILABLE);
      setPendingDelete(null);
      return;
    }
    setBusy(true);
    try {
      const result = await port.deleteFlow(target.flowId);
      showNote(result.ok ? result.message : result.error === "flow_in_use" ? flowInUseMessage(result.phoneCount ?? 0) : result.message);
      if (result.ok) await reload();
    } catch {
      showNote("Nothing was deleted. The request failed before the server replied.");
    } finally {
      setBusy(false);
      setPendingDelete(null);
    }
  }

  const taken = new Set(snapshot.flows.map((item) => item.name));
  const starterId = starterFlowId(snapshot);
  const starter = snapshot.flows.find((item) => item.flowId === starterId) ?? snapshot.flows[0];
  const unused = snapshot.flows.filter((item) => !snapshot.kits.some((phone) => phone.flowId === item.flowId));
  const household = snapshot.flows.filter((item) => item.flowId !== kit.flowId && snapshot.kits.some((phone) => phone.flowId === item.flowId));
  const otherPhones = snapshot.kits.filter((item) => item.kitId !== kit.kitId && snapshot.flows.some((itemFlow) => itemFlow.flowId === item.flowId));

  return (
    <section className="flow-card" aria-labelledby={`flow-${kit.kitId}`}>
      <p className="eyebrow">Flow</p>
      {flow ? (
        <>
          <h2 id={`flow-${kit.kitId}`}>{flow.name}</h2>
          {line ? <p className="hint">{line}</p> : null}
          {share ? (
            others.length >= 2 ? (
              <>
                <button type="button" className="share-tag" aria-expanded={listed} onClick={() => setListed((value) => !value)}>
                  {share}
                </button>
                {listed ? (
                  <ul aria-label="Other phones on this flow">
                    {others.map((item) => (
                      <li key={item.kitId}>{item.displayName}</li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : (
              <p className="share-tag">{share}</p>
            )
          ) : null}
          <div className="flow-actions">
            <button type="button" className="text-link" disabled={unsaved} aria-describedby={unsaved ? `flow-unsaved-${kit.kitId}` : undefined} onClick={() => { showNote(null); setSheet(true); }}>
              Change flow
            </button>
            {port.renameFlow ? (
              <button type="button" className="text-link" disabled={unsaved} aria-describedby={unsaved ? `flow-unsaved-${kit.kitId}` : undefined} onClick={() => { showNote(null); setRenaming(true); }}>
                Rename
              </button>
            ) : null}
          </div>
          {unsaved ? (
            <p id={`flow-unsaved-${kit.kitId}`} className="hint">
              {UNSAVED_FLOW_HINT}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <h2 id={`flow-${kit.kitId}`}>No flow yet</h2>
          <p className="hint">Calls to this phone play “This phone isn’t set up yet” and hang up.</p>
          <Button onClick={() => { showNote(null); setSheet(true); }}>Set up flow</Button>
        </>
      )}
      {note && pending === null && !sheet && !renaming ? <FlowNote note={note} links={noteLinks} /> : null}
      <Dialog open={sheet} onOpenChange={(open) => (busy ? undefined : setSheet(open))}>
        <DialogContent>
          <DialogTitle>Change flow</DialogTitle>
          <DialogDescription>Switching never deletes the old flow.</DialogDescription>
          {note && pending === null ? <FlowNote note={note} links={noteLinks} /> : null}
          <div className="change-flow">
            {flow && newFlowAvailable ? (
              <>
                <Button
                  aria-disabled={busy || !starter}
                  onClick={() => {
                    if (!starter || busy) return;
                    const name = forkName(starter.name, kit.displayName, taken);
                    beginCopy(publishedDefinition(starter, name, labelsFor(starter.flowId), snapshot.prompts), starter.flowId);
                  }}
                >
                  New flow
                </Button>
                <p className="hint">Starts from the starter template</p>
                <Button variant="outline" aria-expanded={copying} onClick={() => setCopying((value) => !value)}>
                  Copy from…
                </Button>
                <p className="hint">Another phone’s applied flow</p>
                {copying ? (
                  <ul aria-label="Copy from a phone">
                    {otherPhones.map((phone) => {
                      const source = snapshot.flows.find((item) => item.flowId === phone.flowId);
                      if (!source) return null;
                      return (
                        <li key={phone.kitId}>
                          <Button
                            variant="outline"
                            aria-disabled={busy}
                            onClick={() => {
                              if (busy) return;
                              const name = forkName(source.name, kit.displayName, taken);
                              beginCopy(publishedDefinition(source, name, labelsFor(source.flowId), snapshot.prompts), source.flowId);
                            }}
                          >
                            {phone.displayName}
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </>
            ) : flow ? (
              <p className="hint">{FORK_UNAVAILABLE}</p>
            ) : (
              <p className="hint">Choose a household flow. This phone has no flow to copy.</p>
            )}
            <h3>Household flows</h3>
            <ul>
              {household.map((item) => {
                const users = snapshot.kits.filter((phone) => phone.flowId === item.flowId).map((phone) => phone.displayName);
                return (
                  <li key={item.flowId}>
                    <Button variant="outline" aria-disabled={busy} onClick={() => { if (!busy) void shareFlow(item); }}>
                      {item.name}
                    </Button>
                    <p className="hint">Used by {users.join(", ")}</p>
                  </li>
                );
              })}
            </ul>
            <h3>Not on any phone</h3>
            <ul>
              {unused.map((item) => (
                <li key={item.flowId}>
                  <p>{item.name}</p>
                  <p className="hint">Not on any phone</p>
                  {item.flowId === starterId || snapshot.flowFork !== true || port.deleteFlow === undefined ? null : (
                    <Button variant="outline" onClick={() => setPendingDelete(item)}>
                      Delete
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={pending !== null} onOpenChange={(open) => (open || busy ? undefined : setPending(null))}>
        <DialogContent>
          <DialogTitle>Change what {kit.displayName} can call?</DialogTitle>
          {pending && flow ? <CopyDialChange phone={kit.displayName} current={flow} next={pending} /> : null}
          {note ? <FlowNote note={note} links={noteLinks} /> : null}
          <CopyConfirm
            phone={kit.displayName}
            current={flow}
            next={pending}
            busy={busy}
            onCancel={() => setPending(null)}
            onConfirm={() => {
              if (pending) void commitCopy(pending);
            }}
          />
        </DialogContent>
      </Dialog>
      <Dialog open={pendingDelete !== null} onOpenChange={(open) => (open || busy ? undefined : setPendingDelete(null))}>
        <DialogContent>
          <DialogTitle>Delete {pendingDelete?.name}?</DialogTitle>
          <DialogDescription>This flow is not on any phone. Deleting it cannot be undone.</DialogDescription>
          <div className="dialog-actions">
            <Button variant="outline" disabled={busy} onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button disabled={busy || !pendingDelete} onClick={() => { if (pendingDelete) void removeFlow(pendingDelete); }}>
              Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {flow && port.renameFlow ? (
        <RenameFlowDialog
          // Keyed by flow: after Change flow the box starts from this flow's name, not the one the phone had before.
          key={flow.flowId}
          open={renaming}
          flow={flow}
          phones={[kit.displayName, ...others.map((item) => item.displayName)]}
          taken={snapshot.flows.filter((item) => item.flowId !== flow.flowId).map((item) => item.name)}
          onClose={() => setRenaming(false)}
          onRenamed={async (message) => {
            setRenaming(false);
            await reload();
            showNote(message);
          }}
        />
      ) : null}
    </section>
  );
}

/** Renames the flow on every phone that uses it. The name is published at once; calls in progress are not affected. */
export function RenameFlowDialog({
  open,
  flow,
  phones,
  taken,
  onClose,
  onRenamed,
}: {
  open: boolean;
  flow: FlowRevision;
  phones: string[];
  taken: string[];
  onClose: () => void;
  onRenamed: (message: string) => Promise<void>;
}) {
  const { port } = useDashboard();
  const [value, setValue] = useState(flow.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = `rename-flow-${flow.flowId}`;

  function close() {
    if (busy) return;
    setError(null);
    setValue(flow.name);
    onClose();
  }

  async function submit() {
    if (busy || !port.renameFlow) return;
    const checked = checkFlowName(value, flow.name, taken);
    if (!checked.ok) {
      setError(checked.message);
      return;
    }
    if (checked.unchanged) {
      close();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await port.renameFlow({ flowId: flow.flowId, baseRevision: flow.revision, name: checked.name });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setBusy(false);
      await onRenamed(result.message);
    } catch {
      setError("Nothing was renamed. The request failed before the server replied.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent className="group-dialog">
        <DialogTitle>Rename {flow.name}</DialogTitle>
        <DialogDescription>
          {phones.length > 1
            ? `The new name shows on every phone that uses this flow: ${phones.join(", ")}.`
            : phones.length === 1
              ? `The new name shows on ${phones[0]}.`
              : "No phone uses this flow yet."}
        </DialogDescription>
        <form
          className="group-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div>
            <Label htmlFor={inputId}>Flow name</Label>
            {/* Read-only, not disabled, while a request is out: a disabled field drops keyboard focus. */}
            <Input
              id={inputId}
              value={value}
              maxLength={FLOW_NAME_MAX}
              autoComplete="off"
              readOnly={busy}
              aria-disabled={busy}
              onChange={(event) => {
                setValue(event.target.value);
                setError(null);
              }}
            />
          </div>
          {error ? (
            <p className="alert" role="alert">
              {error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button type="button" variant="outline" aria-disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" aria-disabled={busy || value.trim().length === 0} aria-busy={busy}>
              Save name
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CopyDialChange({ phone, current, next }: { phone: string; current: FlowRevision; next: FlowRevision }) {
  const canCall = dialTargetsOf(next);
  const before = dialTargetsOf(current);
  const gained = canCall.filter((id) => !before.includes(id));
  const lost = before.filter((id) => !canCall.includes(id));
  const emergency = emergencyDialSteps(next);
  return (
    <div id="copy-dial-targets">
      <p>
        This copies a flow onto {phone}. It does not share it. {phone} will be able to call: {canCall.length > 0 ? canCall.join(", ") : "no dial targets"}.
      </p>
      {gained.length > 0 || lost.length > 0 ? (
        <ul>
          {gained.length > 0 ? <li>Dial targets gained: {gained.join(", ")}</li> : null}
          {lost.length > 0 ? <li>Dial targets lost: {lost.join(", ")}</li> : null}
        </ul>
      ) : (
        <p>No dial target changes.</p>
      )}
      {emergency.length > 0 ? (
        <p className="alert" role="alert" id="copy-emergency">
          This flow has a Dial step with an emergency number, so it cannot be used (emergency_not_configurable_in_flow).
        </p>
      ) : null}
    </div>
  );
}

function CopyConfirm({
  phone,
  current,
  next,
  busy,
  onCancel,
  onConfirm,
}: {
  phone: string;
  current: FlowRevision | undefined;
  next: FlowRevision | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [checked, setChecked] = useState(false);
  if (!current || !next) return null;
  const gained = dialTargetsOf(next).filter((id) => !dialTargetsOf(current).includes(id));
  const lost = dialTargetsOf(current).filter((id) => !dialTargetsOf(next).includes(id));
  const needsCheck = gained.length > 0 || lost.length > 0;
  const blocked = emergencyDialSteps(next).length > 0 || flowBlockers(next).some((item) => item.code !== "emergency_not_configurable_in_flow");
  const canConfirm = !busy && !blocked && (!needsCheck || checked);
  return (
    <>
      {needsCheck ? (
        <p className="dial-confirm">
          <input id="copy-dial-confirm" type="checkbox" checked={checked} disabled={busy} onChange={(event) => setChecked(event.target.checked)} />{" "}
          <label htmlFor="copy-dial-confirm">I confirm this change to what {phone} can call.</label>
        </p>
      ) : null}
      <div className="dialog-actions">
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          Keep current flow
        </Button>
        <Button disabled={!canConfirm} aria-busy={busy} onClick={onConfirm}>
          {busy ? "Changing" : "Use this flow"}
        </Button>
      </div>
    </>
  );
}
