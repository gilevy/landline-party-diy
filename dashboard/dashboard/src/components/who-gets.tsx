import { allPhonesLabel, FORK_UNAVAILABLE, joinNames, justSubline } from "@/port/flow-share";
import type { KitRow } from "@/port/types";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

export function WhoGetsDialog({
  open,
  phone,
  others,
  applying,
  forkAvailable,
  inCallNote,
  hasDraft = false,
  notice = null,
  justDisabled = false,
  applyLabel = null,
  onJust,
  onAll,
  onCancel,
}: {
  open: boolean;
  phone: KitRow;
  others: KitRow[];
  applying: boolean;
  forkAvailable: boolean;
  inCallNote: string;
  hasDraft?: boolean;
  /** A refusal from Just this phone or All phones, drawn in the dialog so it is not hidden behind it. */
  notice?: string | null;
  /** A repeated Just would send the same refused definition. It stays off until the dialog closes. */
  justDisabled?: boolean;
  /** This phone is alone and there is something to apply. Just is not offered. */
  applyLabel?: string | null;
  onJust: () => void;
  onAll: () => void;
  onCancel: () => void;
}) {
  const names = joinNames([phone, ...others].map((item) => item.displayName));
  return (
    <Dialog open={open} onOpenChange={(next) => (applying || next ? undefined : onCancel())}>
      <DialogContent>
        <DialogTitle>Who gets these changes?</DialogTitle>
        <DialogDescription>
          {names}. {inCallNote}
        </DialogDescription>
        {notice ? (
          <p className="alert" role="alert">
            {notice}
          </p>
        ) : null}
        <div className="dialog-actions who-gets">
          {applyLabel ? null : (
            <Button disabled={applying || !forkAvailable || justDisabled} aria-busy={applying} onClick={onJust}>
              Just {phone.displayName}
            </Button>
          )}
          <p className="hint">{justSubline(others, hasDraft)}</p>
          {forkAvailable || applyLabel ? null : <p role="status">{FORK_UNAVAILABLE}</p>}
          <Button variant="outline" aria-disabled={applying} aria-busy={applying} onClick={() => { if (!applying) onAll(); }}>
            {applying ? "Applying" : applyLabel ?? allPhonesLabel(phone.displayName, others)}
          </Button>
          <Button
            variant="outline"
            aria-disabled={applying}
            onClick={() => {
              if (!applying) onCancel();
            }}
          >
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
