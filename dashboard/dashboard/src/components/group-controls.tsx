import { Phone } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { deriveStatus, initialKitState } from "../../../shared/contracts/index";
import { useDashboard } from "@/load-context";
import { EVENT_FEATURES_BUILD, eventFeaturesEnabled } from "@/config/event-features";
import { GROUP_LIMITS, RING_SECONDS } from "../../../shared/contracts/group";
import type { FlowRevision, GroupRow, KitRow } from "@/port/types";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/*
 * Groups on the Phones page. A group is the phones that ring
 * together. Ringing a group rings every phone in it that is not in use; the first pick-up answers and the rest
 * stop. A group edit is one form with Apply: nothing is stored until then, and every change affects the next ring
 * only. Use for every phone assigns one flow to the phones here that do not already use it.
 */

export interface GroupNote {
  ok: boolean;
  text: string;
}

/** The ring times a group may be given. The kit stops a ring by itself at 35 seconds, so 30 is the longest. */
const RING_TIMES = [10, 15, 20, 30] as const;

/** How a group rings, from the rule the adapter reports for it. Empty for a rule this build does not know. */
function ringRule(group: GroupRow): string {
  if (group.ringPolicy === "all_idle_kits") return "Ringing this group rings every phone in it that is not in use. The first phone picked up answers and the rest stop.";
  if (group.ringPolicy === "one_idle_kit") return "Ringing this group rings one phone in it that is not in use.";
  return "";
}

/** A group name as the Worker stores it: trimmed, inner spaces collapsed. Create and edit both send this form. */
function tidyName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

function phones(count: number): string {
  return `${count} ${count === 1 ? "phone" : "phones"}`;
}

/** How the group rings, in plain words. Says only what the adapter reported. */
export function groupSummary(group: GroupRow): string {
  const time = group.ringSeconds === undefined ? "" : `, for ${group.ringSeconds} seconds`;
  if (group.ringPolicy === "all_idle_kits") return `${phones(group.kitCount)} · Rings every phone not in use${time}`;
  if (group.ringPolicy === "one_idle_kit") return `${phones(group.kitCount)} · Rings one phone that is not in use${time}`;
  return phones(group.kitCount);
}

export function GroupHeader({ group, onNote }: { group: GroupRow; onNote: (note: GroupNote) => void }) {
  const { load, port, reload } = useDashboard();
  const snapshot = load.status === "ready" ? load.snapshot : null;
  const canEdit = snapshot?.groupsEditable === true && port.updateGroup !== undefined && group.version !== undefined;
  const eventOn = import.meta.env.VITEST ? eventFeaturesEnabled() : EVENT_FEATURES_BUILD;
  const canRing = eventOn && snapshot?.groupRingAvailable === true && port.ringGroup !== undefined;
  const groupRinging =
    snapshot !== null &&
    snapshot.kits.some((kit) => {
      if (kit.groupId !== group.groupId) return false;
      return deriveStatus(snapshot.presenceByKitId[kit.kitId] ?? initialKitState()) === "ringing";
    });
  const canCancel = canRing && groupRinging && port.cancelGroupRing !== undefined;
  const phonesInGroup = snapshot?.kits.filter((kit) => kit.groupId === group.groupId) ?? [];
  const [editing, setEditing] = useState(false);
  const [ringBusy, setRingBusy] = useState(false);
  const [ringNote, setRingNote] = useState<GroupNote | null>(null);

  async function onRing() {
    if (ringBusy || !port.ringGroup) return;
    setRingBusy(true);
    try {
      const result = await port.ringGroup(group.groupId);
      setRingNote({ ok: result.ok && result.outcome === "ringing", text: result.message });
      await reload();
    } catch {
      setRingNote({ ok: false, text: "The ring request failed. No phone was rung and nothing retried." });
    } finally {
      setRingBusy(false);
    }
  }

  async function onCancel() {
    if (ringBusy || !port.cancelGroupRing) return;
    setRingBusy(true);
    try {
      const result = await port.cancelGroupRing(group.groupId);
      setRingNote({ ok: result.ok, text: result.message });
      await reload();
    } catch {
      setRingNote({ ok: false, text: "The cancellation failed. No phone was changed and nothing retried." });
    } finally {
      setRingBusy(false);
    }
  }

  return (
    <header className="group-head qb-ghead">
      <div>
        <h2 id={`group-${group.groupId}`}>{group.displayName}</h2>
        <p className="hint" id={`group-summary-${group.groupId}`}>
          {groupSummary(group)}
        </p>
      </div>
      {canEdit ? (
        <Button variant="outline" aria-label={`Edit group ${group.displayName}`} onClick={() => setEditing(true)}>
          Edit
        </Button>
      ) : (
        <span className="phone-badge" aria-hidden="true">
          <Phone size={20} />
        </span>
      )}
      {group.kitCount === 0 ? (
        <p className="hint group-wide">
          No phones yet.{canEdit ? " Use Move in a phone's details to put it here." : ""}
        </p>
      ) : null}
      {canRing && group.kitCount > 0 ? (
        <div className="group-ring group-wide">
          {canCancel ? (
            <Button
              variant="outline"
              className="qb-cancel"
              aria-label={`Cancel ring ${group.displayName}`}
              aria-describedby={`group-summary-${group.groupId}`}
              aria-disabled={ringBusy}
              aria-busy={ringBusy}
              onClick={() => void onCancel()}
            >
              Cancel ring
            </Button>
          ) : (
            <Button
              variant="outline"
              className="qb-gring"
              aria-label={`Ring group ${group.displayName}`}
              aria-describedby={`group-summary-${group.groupId}`}
              aria-disabled={ringBusy}
              aria-busy={ringBusy}
              onClick={() => void onRing()}
            >
              Ring group
            </Button>
          )}
          {ringNote ? (
            <p className={ringNote.ok ? undefined : "hint"} role="status">
              {ringNote.text}
            </p>
          ) : null}
        </div>
      ) : null}
      {eventOn && phonesInGroup.length > 0 && snapshot && snapshot.flows.length > 0 ? (
        <GroupFlowAssign groupName={group.displayName} phones={phonesInGroup} flows={snapshot.flows} />
      ) : null}
      {canEdit && editing ? <GroupEditDialog group={group} onClose={() => setEditing(false)} onNote={onNote} /> : null}
    </header>
  );
}

function GroupFlowAssign({ groupName, phones, flows }: { groupName: string; phones: KitRow[]; flows: FlowRevision[] }) {
  const { port, reload } = useDashboard();
  const ids = useId();
  const [flowId, setFlowId] = useState(flows[0]?.flowId ?? "");
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState<string[]>([]);
  const [failed, setFailed] = useState<{ kitId: string; name: string; message: string }[]>([]);
  const [alreadyNote, setAlreadyNote] = useState<string | null>(null);

  async function assign(targets: KitRow[], already: string[], fromRetry: boolean, extra = "") {
    if (busy || targets.length === 0 || !flowId) return;
    setBusy(true);
    setAlreadyNote(null);
    const nextChanged = [...already];
    const nextFailed: { kitId: string; name: string; message: string }[] = [];
    const pending = targets.filter((phone) => phone.flowId !== flowId);
    try {
      const name = flows.find((flow) => flow.flowId === flowId)?.name ?? "that flow";
      const alreadyThere = targets.filter((phone) => phone.flowId === flowId).map((phone) => phone.displayName);
      const alreadyLine =
        alreadyThere.length === 0
          ? ""
          : `${alreadyThere.join(", ")} ${alreadyThere.length === 1 ? "already uses" : "already use"} ${name}.`;
      const withExtra = (primary: string) => {
        const text = [primary, extra].filter((part) => part.length > 0).join(" ");
        return text.length > 0 ? text : null;
      };
      if (pending.length === 0) {
        setChanged(already);
        setFailed([]);
        if (!fromRetry && already.length === 0) setAlreadyNote(withExtra(`Every phone here already uses ${name}. Nothing changed.`));
        else if (already.length > 0) setAlreadyNote(withExtra(alreadyLine));
        else setAlreadyNote(withExtra(`${alreadyLine} That applies from the next call. A call in progress keeps the flow it started with.`));
        return;
      }
      for (const phone of pending) {
        try {
          const result = await port.assignFlowToKit({ kitId: phone.kitId, flowId });
          if (result.ok) nextChanged.push(phone.displayName);
          else nextFailed.push({ kitId: phone.kitId, name: phone.displayName, message: result.message });
        } catch {
          nextFailed.push({ kitId: phone.kitId, name: phone.displayName, message: "The request failed before the Worker replied." });
        }
      }
      setChanged(nextChanged);
      setFailed(nextFailed);
      setAlreadyNote(withExtra(fromRetry ? alreadyLine : ""));
      await reload();
    } finally {
      setBusy(false);
    }
  }

  const chosen = flows.find((flow) => flow.flowId === flowId)?.name ?? "that flow";
  const changedVerb = changed.length === 1 ? "now uses" : "now use";
  const reportParts = [
    changed.length > 0
      ? `Changed: ${changed.join(", ")} ${changedVerb} ${chosen} from the next call. A call in progress keeps the flow it started with.`
      : "",
    failed.length > 0 ? `Did not change: ${failed.map((phone) => `${phone.name} (${phone.message})`).join(" ")}` : "",
    alreadyNote ?? "",
  ].filter((part) => part.length > 0);
  const report = reportParts.length > 0 ? reportParts.join(" ") : null;

  return (
    <div className="group-wide qb-add-step">
      <Label htmlFor={`${ids}-flow`}>Flow</Label>
      <select
        id={`${ids}-flow`}
        className="field-control"
        value={flowId}
        aria-disabled={busy}
        onChange={(event) => {
          if (busy) return;
          setFlowId(event.target.value);
          setChanged([]);
          setFailed([]);
          setAlreadyNote(null);
        }}
      >
        {flows.map((flow) => (
          <option key={flow.flowId} value={flow.flowId}>
            {flow.name}
          </option>
        ))}
      </select>
      <Button
        variant="outline"
        aria-disabled={busy || phones.length === 0}
        aria-busy={busy}
        onClick={() => {
          if (phones.length === 0) return;
          void assign(phones, [], false);
        }}
      >
        {busy && failed.length === 0 ? "Assigning" : `Use for every phone in this group`}
      </Button>
      {report ? (
        <p className={failed.length > 0 ? "hint" : undefined} role="status">
          {report}
        </p>
      ) : null}
      {failed.length > 0 ? (
        <Button
          variant="outline"
          aria-disabled={busy}
          onClick={() => {
            const left = phones.filter((phone) => failed.some((item) => item.kitId === phone.kitId));
            const gone = failed.filter((item) => !left.some((phone) => phone.kitId === item.kitId)).map((item) => item.name);
            const goneLine =
              gone.length === 0
                ? ""
                : gone.length === 1
                  ? `${gone[0]} is no longer in this group, so it was not retried.`
                  : `${gone.join(", ")} are no longer in this group, so they were not retried.`;
            if (left.length === 0) {
              setFailed([]);
              setAlreadyNote(goneLine);
              return;
            }
            void assign(left, changed, true, goneLine);
          }}
        >
          Retry phones that did not change
        </Button>
      ) : null}
      <p className="qb-caption">Assigns {groupName} one phone at a time. A phone that already uses the flow is left as it is.</p>
    </div>
  );
}

function GroupEditDialog({ group, onClose, onNote }: { group: GroupRow; onClose: () => void; onNote: (note: GroupNote) => void }) {
  const { load, port, reload } = useDashboard();
  const groupCount = load.status === "ready" ? load.snapshot.groups.length : 1;
  const [name, setName] = useState(group.displayName);
  const [seconds, setSeconds] = useState(group.ringSeconds);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ids = useId();
  // The button pressed unmounts when the delete confirm opens or closes, so focus moves on with it: to "Keep group"
  // when the confirm opens, back to "Delete group" when it closes (kept, or the Worker refused the delete).
  const deleteRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const confirmWas = useRef(confirmDelete);
  useEffect(() => {
    if (confirmWas.current === confirmDelete) return;
    confirmWas.current = confirmDelete;
    (confirmDelete ? keepRef : deleteRef).current?.focus();
  }, [confirmDelete]);
  // A fresh read with a newer version means someone else changed the group: the form shows it as it is now.
  useEffect(() => {
    setName(group.displayName);
    setSeconds(group.ringSeconds);
    setConfirmDelete(false);
  }, [group.version, group.displayName, group.ringSeconds]);

  const trimmed = tidyName(name);
  const nameChanged = trimmed !== group.displayName;
  const secondsChanged = seconds !== group.ringSeconds;
  const deleteBlocked =
    group.kitCount > 0
      ? `Move its ${phones(group.kitCount)} to another group first.`
      : groupCount <= 1
        ? "This is the only group, and every phone needs one."
        : null;

  async function onApply() {
    if (busy || trimmed.length === 0 || !port.updateGroup || group.version === undefined) return;
    if (!nameChanged && !secondsChanged) {
      onClose();
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.updateGroup({
        groupId: group.groupId,
        baseVersion: group.version,
        ...(nameChanged ? { displayName: trimmed } : {}),
        ...(secondsChanged && seconds !== undefined ? { ringSeconds: seconds } : {}),
      });
      await reload();
      if (result.ok) {
        onNote({ ok: true, text: result.message });
        onClose();
        return;
      }
      if (result.error === "unknown_group" || result.error === "result_unknown") {
        // The reload may have removed this group, and this dialog with it: say what happened on the page.
        onNote({ ok: false, text: result.message });
        onClose();
        return;
      }
      setProblem(
        result.error === "version_conflict"
          ? "This group changed since you opened it, so nothing was changed. The form now shows the group as it is."
          : result.message,
      );
    } catch {
      setProblem("The request failed. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  async function onDelete() {
    if (busy || !port.deleteGroup || group.version === undefined) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.deleteGroup(group.groupId, group.version);
      await reload();
      if (result.ok || result.error === "unknown_group" || result.error === "result_unknown") {
        onNote({ ok: result.ok, text: result.message });
        onClose();
        return;
      }
      setConfirmDelete(false);
      setProblem(result.message);
    } catch {
      setProblem("The request failed. Nothing was deleted.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <DialogContent className="group-dialog">
        <DialogTitle>Edit group</DialogTitle>
        <DialogDescription>{ringRule(group) || "Name the group and choose how long it rings."}</DialogDescription>
        <form
          className="group-form"
          onSubmit={(event) => {
            event.preventDefault();
            void onApply();
          }}
        >
          <div>
            <Label htmlFor={`${ids}-name`}>Name</Label>
            {/* Read-only, not disabled, while a request is out: a disabled field drops keyboard focus. */}
            <Input
              id={`${ids}-name`}
              value={name}
              maxLength={GROUP_LIMITS.nameMaxChars}
              autoComplete="off"
              readOnly={busy}
              aria-disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          {seconds !== undefined ? (
            <div>
              <Label htmlFor={`${ids}-seconds`}>Ring for</Label>
              <select
                id={`${ids}-seconds`}
                className="field-control"
                value={seconds}
                // aria-disabled, not disabled, while a request is out: a disabled control drops keyboard focus.
                aria-disabled={busy}
                aria-describedby={`${ids}-seconds-help`}
                onChange={(event) => (busy ? undefined : setSeconds(Number(event.target.value)))}
              >
                {[...new Set([...RING_TIMES, seconds])]
                  .sort((a, b) => a - b)
                  .map((value) => (
                    <option key={value} value={value}>
                      {value} seconds
                    </option>
                  ))}
              </select>
              <p className="hint" id={`${ids}-seconds-help`}>
                If nobody picks up in that time, the ring stops. If every phone is in use or offline, nothing rings.
              </p>
            </div>
          ) : null}
          <p className="hint">Changes apply to the next ring.</p>
          {problem ? (
            <p className="alert" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="dialog-actions">
            {/* aria-disabled, not disabled, on dialog buttons: a disabled button drops keyboard focus. */}
            <Button variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : onClose())}>
              Cancel
            </Button>
            <Button type="submit" aria-disabled={busy || trimmed.length === 0} aria-busy={busy}>
              Apply
            </Button>
          </div>
        </form>
        {port.deleteGroup ? (
          <section className="group-delete" aria-labelledby={`${ids}-delete`}>
            <h3 id={`${ids}-delete`}>Delete group</h3>
            {deleteBlocked ? (
              <>
                <p className="hint" id={`${ids}-delete-why`}>
                  {deleteBlocked}
                </p>
                {/* Same ref as the live button: after a refused delete this may be the one that takes focus. */}
                <Button ref={deleteRef} variant="outline" aria-disabled aria-describedby={`${ids}-delete-why`}>
                  Delete group
                </Button>
              </>
            ) : confirmDelete ? (
              <>
                <p id={`${ids}-delete-why`}>Delete {group.displayName}? It has no phones. This cannot be undone.</p>
                <div className="dialog-actions">
                  <Button ref={keepRef} variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : setConfirmDelete(false))}>
                    Keep group
                  </Button>
                  <Button aria-disabled={busy} aria-busy={busy} aria-describedby={`${ids}-delete-why`} onClick={() => void onDelete()}>
                    Delete {group.displayName}
                  </Button>
                </div>
              </>
            ) : (
              <Button ref={deleteRef} variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : setConfirmDelete(true))}>
                Delete group
              </Button>
            )}
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** "New group" under the group list. Shown only when the adapter can create one. */
export function NewGroup({ onNote }: { onNote: (note: GroupNote) => void }) {
  const { load, port, reload } = useDashboard();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ids = useId();
  if (load.status !== "ready" || load.snapshot.groupsEditable !== true || !port.createGroup) return null;

  function close() {
    setOpen(false);
    setName("");
    setProblem(null);
  }

  async function onCreate() {
    const tidy = tidyName(name);
    if (busy || tidy.length === 0 || !port.createGroup) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.createGroup(tidy);
      if (result.ok) {
        await reload();
        onNote({ ok: true, text: result.message });
        close();
        return;
      }
      // The Worker may have created it after all: show the groups as they are.
      if (result.error === "result_unknown") await reload();
      setProblem(result.message);
    } catch {
      setProblem("The request failed. No group was created.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="outline" className="new-group" onClick={() => setOpen(true)}>
        + New group
      </Button>
      <Dialog open={open} onOpenChange={(next) => (next || busy ? undefined : close())}>
        <DialogContent className="group-dialog">
          <DialogTitle>New group</DialogTitle>
          <DialogDescription>
            A group is the phones that ring together. It starts with no phones and a {RING_SECONDS.default} second ring.
          </DialogDescription>
          <form
            className="group-form"
            onSubmit={(event) => {
              event.preventDefault();
              void onCreate();
            }}
          >
            <div>
              <Label htmlFor={`${ids}-name`}>Name</Label>
              <Input
                id={`${ids}-name`}
                value={name}
                maxLength={GROUP_LIMITS.nameMaxChars}
                autoComplete="off"
                placeholder="Kitchen"
                readOnly={busy}
                aria-disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            {problem ? (
              <p className="alert" role="alert">
                {problem}
              </p>
            ) : null}
            <div className="dialog-actions">
              <Button variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : close())}>
                Cancel
              </Button>
              <Button type="submit" aria-disabled={busy || tidyName(name).length === 0} aria-busy={busy}>
                Create group
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * The phone's group, by name, with Move. Shown in a phone's details. Move appears only when the adapter can move a
 * phone and there is another group to move it to. A move never changes the phone's flow.
 */
export function PhoneGroup({ kit, onNote }: { kit: KitRow; onNote?: (note: GroupNote) => void }) {
  const { load, port, reload } = useDashboard();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ids = useId();
  const snapshot = load.status === "ready" ? load.snapshot : null;
  const groups = snapshot?.groups ?? [];
  const canMove = snapshot?.groupsEditable === true && port.moveKitToGroup !== undefined && groups.length > 1;
  const targetGroup = groups.find((group) => group.groupId === target) ?? null;

  function close() {
    setOpen(false);
    setTarget(null);
    setProblem(null);
  }

  async function onMove() {
    if (busy || !port.moveKitToGroup || !targetGroup) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.moveKitToGroup(kit.kitId, targetGroup.groupId);
      await reload();
      if (result.ok || result.error === "unknown_kit" || result.error === "result_unknown") {
        // On a phone that is gone, the reload removes this card and its dialog: say what happened on the page.
        onNote?.({ ok: result.ok, text: result.message });
        close();
        return;
      }
      setProblem(result.message);
    } catch {
      setProblem("The request failed. Nothing was moved.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <p className="phone-group">
      <span>
        <span className="hint">In group </span>
        {kit.groupDisplayName}
      </span>
      {canMove ? (
        <Button variant="outline" aria-label={`Move ${kit.displayName} to another group`} onClick={() => setOpen(true)}>
          Move
        </Button>
      ) : null}
      {canMove ? (
        <Dialog open={open} onOpenChange={(next) => (next || busy ? undefined : close())}>
          <DialogContent className="group-dialog">
            <DialogTitle>Move {kit.displayName}</DialogTitle>
            <DialogDescription>Choose the group this phone rings with.</DialogDescription>
            <form
              className="group-form"
              onSubmit={(event) => {
                event.preventDefault();
                void onMove();
              }}
            >
              {/* aria-disabled, not disabled, while a request is out: a disabled fieldset drops keyboard focus. */}
              <fieldset className="group-choices" aria-disabled={busy}>
                <legend className="field-label">Group</legend>
                {groups.map((group) => {
                  const current = group.groupId === kit.groupId;
                  return (
                    <label key={group.groupId} className="group-choice">
                      <input
                        type="radio"
                        name={`${ids}-group`}
                        value={group.groupId}
                        checked={target === null ? current : target === group.groupId}
                        onChange={() => (busy ? undefined : setTarget(current ? null : group.groupId))}
                      />
                      <span>
                        {group.displayName}
                        <span className="hint">{current ? " · current" : ` · ${phones(group.kitCount)}`}</span>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
              <p id={`${ids}-effect`} role="status">
                {targetGroup
                  ? `It will ring with ${targetGroup.displayName} from the next ring. Its flow does not change.`
                  : "Pick another group to move this phone."}
              </p>
              {problem ? (
                <p className="alert" role="alert">
                  {problem}
                </p>
              ) : null}
              <div className="dialog-actions">
                <Button variant="outline" aria-disabled={busy} onClick={() => (busy ? undefined : close())}>
                  Cancel
                </Button>
                <Button type="submit" aria-disabled={busy || !targetGroup} aria-busy={busy} aria-describedby={`${ids}-effect`}>
                  Move
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}
    </p>
  );
}
