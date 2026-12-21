import { useId, useState } from "react";
import { useDashboard } from "@/load-context";
import { GROUP_LIMITS } from "../../../shared/contracts/group";
import type { KitRow } from "@/port/types";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** A phone name as the Worker stores it: trimmed, inner spaces collapsed. */
function tidyName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/**
 * Rename a phone from its card. A small dialog, like the group edit. Only the name changes: the
 * phone's link, group, flow and switches stay. After any answer the page reads again, so every place that shows
 * the name shows it as the Worker has it. Hidden on an adapter or Worker that cannot rename.
 */
export function KitRename({ kit }: { kit: KitRow }) {
  const { load, port, reload } = useDashboard();
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(kit.displayName);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  if (!port.renameKit || load.status !== "ready" || load.snapshot.kitRename !== true) return null;
  const trimmed = tidyName(name);

  function start() {
    setName(kit.displayName);
    setProblem(null);
    setOpen(true);
  }

  function close() {
    if (!busy) setOpen(false);
  }

  async function onSave() {
    if (busy || !port.renameKit || trimmed.length === 0) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await port.renameKit(kit.kitId, trimmed);
      await reload();
      if (result.ok || result.unknown || result.gone) {
        // The read may have changed or removed this card: say what happened on the card, not in the dialog.
        setNote({ ok: result.ok, text: result.message });
        setOpen(false);
        return;
      }
      setProblem(result.message);
    } catch {
      setNote({ ok: false, text: "The request failed. It is not known whether the name changed. Reload to see the phone as it is now." });
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kit-rename">
      <Button variant="outline" aria-label={`Rename ${kit.displayName}`} onClick={start}>
        Rename
      </Button>
      <p className={note && !note.ok ? "hint" : undefined} role="status">{note?.text ?? ""}</p>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
        <DialogContent className="group-dialog">
          <DialogTitle>Rename {kit.displayName}</DialogTitle>
          <DialogDescription>Only the name changes. The phone keeps its kit link, group, flow and switches.</DialogDescription>
          <form
            className="group-form"
            onSubmit={(event) => {
              event.preventDefault();
              void onSave();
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
            {problem ? (
              <p className="alert" role="alert">
                {problem}
              </p>
            ) : null}
            <div className="dialog-actions">
              <Button variant="outline" aria-disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" aria-disabled={busy || trimmed.length === 0} aria-busy={busy}>
                Save name
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
