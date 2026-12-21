import { useState } from "react";
import { Link } from "react-router";
import { useDashboard } from "@/load-context";
import { DELETE_IN_USE, DELETE_NOT_AVAILABLE, firstPromptLine, flowInUseMessage } from "@/port/flow-share";
import type { FlowRevision } from "@/port/types";
import { starterFlowId } from "./add-phone";
import { RenameFlowDialog } from "./flow-card";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

/**
 * Every flow in the household, with the phones that use it. Edit opens the flow on a phone that uses it, because
 * steps are edited and applied from a phone's Flow tab. Rename and Delete work here. Delete is offered only for a
 * flow no phone uses; a flow a phone uses says which phones to move first.
 */
export function FlowsPage() {
  const { load, port, reload } = useDashboard();
  const [renaming, setRenaming] = useState<FlowRevision | null>(null);
  const [deleting, setDeleting] = useState<FlowRevision | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  if (load.status === "loading") return <p role="status">Loading your flows…</p>;
  if (load.status !== "ready") {
    return (
      <div className="alert" role="alert">
        <h1>Flows</h1>
        <p>Flows show here once the dashboard can read your phones.</p>
      </div>
    );
  }
  const snapshot = load.snapshot;
  const starterId = starterFlowId(snapshot);
  const canDelete = snapshot.flowFork === true && port.deleteFlow !== undefined;
  const flows = [...snapshot.flows].sort((a, b) => a.name.localeCompare(b.name));

  async function remove(target: FlowRevision) {
    if (snapshot.kits.some((kit) => kit.flowId === target.flowId)) {
      setNote({ ok: false, text: DELETE_IN_USE });
      setDeleting(null);
      return;
    }
    if (!canDelete || !port.deleteFlow) {
      setNote({ ok: false, text: DELETE_NOT_AVAILABLE });
      setDeleting(null);
      return;
    }
    setBusy(true);
    try {
      const result = await port.deleteFlow(target.flowId);
      if (result.ok) {
        setNote({ ok: true, text: result.message });
        await reload();
      } else {
        setNote({ ok: false, text: result.error === "flow_in_use" ? flowInUseMessage(result.phoneCount ?? 0) : result.message });
      }
    } catch {
      setNote({ ok: false, text: "Nothing was deleted. The request failed before the server replied." });
    } finally {
      setBusy(false);
      setDeleting(null);
    }
  }

  return (
    <div className="flows-page">
      <header className="qb-hed page-heading">
        <p className="eyebrow">What happens when someone picks up</p>
        <h1>Flows</h1>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">
          Each phone runs one flow. Phones can share a flow: editing, applying or renaming it changes every phone that uses it.
        </p>
      </header>
      <p className={note && !note.ok ? "alert" : "hint"} role="status">
        {note?.text ?? ""}
      </p>
      {flows.length === 0 ? <p className="hint">No flows yet. Add a phone to start one.</p> : null}
      <ul className="flows-list" aria-label="Flows">
        {flows.map((flow) => {
          const phones = snapshot.kits.filter((kit) => kit.flowId === flow.flowId);
          const line = firstPromptLine(flow, snapshot.prompts[0]?.text);
          const headingId = `flows-${flow.flowId}`;
          const isStarter = flow.flowId === starterId;
          return (
            <li key={flow.flowId}>
              <article className="flows-item flow-card" aria-labelledby={headingId}>
                <h2 id={headingId}>{flow.name}</h2>
                {line ? <p className="hint">{line}</p> : null}
                <p className="flows-users">
                  {phones.length === 0 ? "Not on any phone" : `Used by ${phones.map((kit) => kit.displayName).join(", ")}`}
                </p>
                <div className="flow-actions">
                  {phones[0] ? (
                    <Link className="text-link" to={`/phones/${phones[0].kitId}/flow`} aria-label={`Edit ${flow.name}`}>
                      Edit
                    </Link>
                  ) : null}
                  {port.renameFlow ? (
                    <button type="button" className="text-link" aria-label={`Rename ${flow.name}`} onClick={() => { setNote(null); setRenaming(flow); }}>
                      Rename
                    </button>
                  ) : null}
                  {canDelete && !isStarter && phones.length === 0 ? (
                    <button type="button" className="text-link" aria-label={`Delete ${flow.name}`} onClick={() => { setNote(null); setDeleting(flow); }}>
                      Delete
                    </button>
                  ) : null}
                </div>
                {phones.length === 0 && !isStarter ? (
                  <p className="hint">Put it on a phone from that phone's Flow tab to edit its steps.</p>
                ) : null}
                {canDelete && phones.length > 0 && !isStarter ? (
                  <p className="hint">To delete it, move {phones.length === 1 ? "that phone" : "those phones"} to another flow first.</p>
                ) : null}
                {isStarter ? <p className="hint">The starter flow new phones begin with. It can't be deleted.</p> : null}
              </article>
            </li>
          );
        })}
      </ul>
      {renaming ? (
        <RenameFlowDialog
          key={renaming.flowId}
          open
          flow={renaming}
          phones={snapshot.kits.filter((kit) => kit.flowId === renaming.flowId).map((kit) => kit.displayName)}
          taken={snapshot.flows.filter((item) => item.flowId !== renaming.flowId).map((item) => item.name)}
          onClose={() => setRenaming(null)}
          onRenamed={async (message) => {
            setRenaming(null);
            await reload();
            setNote({ ok: true, text: message });
          }}
        />
      ) : null}
      <Dialog open={deleting !== null} onOpenChange={(open) => (open || busy ? undefined : setDeleting(null))}>
        <DialogContent>
          <DialogTitle>Delete {deleting?.name}?</DialogTitle>
          <DialogDescription>This flow is not on any phone. Deleting it cannot be undone.</DialogDescription>
          <div className="dialog-actions">
            <Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button disabled={busy || !deleting} onClick={() => { if (deleting) void remove(deleting); }}>
              Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
