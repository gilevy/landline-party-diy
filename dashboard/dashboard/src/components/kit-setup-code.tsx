import { useEffect, useRef, useState } from "react";
import { useDashboard } from "@/load-context";
import type { DashboardPort, KitRow } from "@/port/types";
import { Button } from "./ui/button";
import { AddedTicker, Confetti } from "./quiet-mark";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

/*
 * Creating a kit's setup code from its card. The code is a secret that the Worker cannot show again, so it lives in
 * the dialog's state only while the dialog is open: it is never put in browser storage, a URL, a log or the
 * dashboard's shared state, and closing the dialog drops it. Copying is the owner's own act, to their own clipboard.
 *
 * Replacing a credential cannot be undone, so the dialog cannot be closed by accident once that has started: while the
 * request is out nothing closes it, and once the code is showing only "Done, forget the code" does. Escape, a click
 * outside and the corner X would each lose a code that cannot be shown again, leaving the kit with no credential.
 *
 * The card holds only the button. The dialog is rendered by the root layout (src/routes.tsx), above the pages, and the
 * layout reads nothing from the Worker while it is open. So a re-read that would move the phone to another group,
 * remove it, or find the session ended cannot take the dialog, and a code with it, off the screen.
 */

/**
 * The phone a setup code is being made for. The name is the one on the card when the button was pressed.
 * `neverLinked` is true only when the page's last read said no kit had ever connected as this phone. That read can be
 * old, so the code is then asked for only if it is still true, and the Worker checks just before it replaces anything.
 * The question is gentle only with no earlier code too: with one, a kit may have connected since, so the full replace
 * warning stays. `earlierCode` says a code was made before.
 */
export type KitSetupCodeTarget = Pick<KitRow, "kitId" | "displayName"> & { neverLinked?: boolean; earlierCode?: boolean };

/** The target for a phone's card. Only a phone the Worker reports as never connected gets the gentle question. */
export function setupTargetOf(kit: KitRow): KitSetupCodeTarget {
  return { kitId: kit.kitId, displayName: kit.displayName, neverLinked: kit.link === "never_linked", earlierCode: kit.deviceCredential === true };
}

type Step =
  | { name: "confirm"; busy: boolean; error: string | null }
  | { name: "code"; setupCode: string; earlierConnectionEnded: boolean; copyNote: string | null };

/**
 * The prominent setup step on a phone's card, shown only while no kit has ever connected as this phone. A phone that
 * is set up, or whose state could not be read, gets only the quiet `KitRelink` in its details, because a new code
 * cuts off the kit that works now and ends its call. It only asks the root layout to open the dialog.
 */
export function KitSetupCode({ kit }: { kit: KitRow }) {
  const { port, openKitSetupCode } = useDashboard();
  if (!port.createKitSetupCode || kit.link !== "never_linked") return null;
  const reasonId = `setup-code-reason-${kit.kitId}`;
  return (
    <div className="setup-code-panel setup-code-panel-new">
      <p className="setup-code-heading">
        <strong>This phone isn&apos;t linked to a kit yet.</strong>
      </p>
      <p id={reasonId}>
        Make a setup code, then paste it into the kit&apos;s Wi-Fi setup page.
        {kit.deviceCredential ? " A code was made earlier, but no kit had connected with it when this page was read. A new code replaces it." : ""}
      </p>
      <Button aria-label={`Create setup code for ${kit.displayName}`} aria-describedby={reasonId} onClick={() => openKitSetupCode(setupTargetOf(kit))}>
        Create setup code
      </Button>
    </div>
  );
}

/**
 * The quiet way to link a set-up phone to a different kit, kept in the phone's details. It opens the same dialog,
 * whose question warns that the working kit stops connecting and its call ends.
 */
export function KitRelink({ kit }: { kit: KitRow }) {
  const { port, openKitSetupCode } = useDashboard();
  if (!port.createKitSetupCode || kit.link === "never_linked") return null;
  const reasonId = `relink-reason-${kit.kitId}`;
  return (
    <details className="tech-details relink">
      <summary><span className="disclosure-mark" aria-hidden="true" />Linked kit</summary>
      <p className="hint" id={reasonId}>
        Re-linking makes a new setup code for a different kit. If a kit is linked to this phone now, it stops
        connecting.
      </p>
      <Button
        variant="ghost"
        className="relink-button"
        aria-label={`Re-link ${kit.displayName}`}
        aria-describedby={reasonId}
        onClick={() => openKitSetupCode(setupTargetOf(kit))}
      >
        Re-link this phone
      </Button>
    </details>
  );
}

/** The question and then the code. Mounted by the root layout while open; unmounting it is what forgets the code. */
export function KitSetupCodeDialog({ port, kit, onClose }: { port: DashboardPort; kit: KitSetupCodeTarget; onClose: () => void }) {
  const [step, setStep] = useState<Step>({ name: "confirm", busy: false, error: null });
  /** True once the Worker said a kit has connected as this phone since the page was read. */
  const [connectedSince, setConnectedSince] = useState(false);
  // Ask the Worker to replace nothing if a kit has connected, unless it already said one has and the owner goes on.
  const conditional = kit.neverLinked === true && !connectedSince;
  const gentle = conditional && kit.earlierCode !== true;
  const codeBox = useRef<HTMLTextAreaElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const showingCode = step.name === "code";
  // After the Worker says a kit connected since, the main button now replaces it. Focus moves to the safe choice, so
  // a second Enter cannot cut off that kit.
  useEffect(() => {
    if (connectedSince) keepButton.current?.focus();
  }, [connectedSince]);
  // One dialog node carries both steps, so focus is moved to the code when it appears.
  useEffect(() => {
    if (showingCode) codeBox.current?.focus();
  }, [showingCode]);
  const codeId = `setup-code-value-${kit.kitId}`;

  /** Escape, a click outside and the corner X arrive here. They close the question, and nothing after it. */
  function onDismiss() {
    if (step.name === "confirm" && !step.busy) onClose();
  }

  async function onCreate() {
    if (step.name !== "confirm" || step.busy || !port.createKitSetupCode) return;
    setStep({ name: "confirm", busy: true, error: null });
    let next: Step;
    try {
      const result = await port.createKitSetupCode(kit.kitId, conditional ? { onlyIfNeverLinked: true } : {});
      if (!result.ok && result.error === "kit_connected") setConnectedSince(true);
      next = result.ok
        ? { name: "code", setupCode: result.setupCode, earlierConnectionEnded: result.earlierConnectionEnded, copyNote: null }
        : { name: "confirm", busy: false, error: result.message };
    } catch {
      next = {
        name: "confirm",
        busy: false,
        error: "The request failed. The earlier credential may or may not have been replaced. Create a setup code again before setting up the kit.",
      };
    }
    setStep(next);
  }

  async function onCopy() {
    if (step.name !== "code") return;
    let copyNote: string;
    try {
      await navigator.clipboard.writeText(step.setupCode);
      copyNote = "Copied. The code is now on your clipboard. Clipboard history or sync, if you use them, may keep a copy.";
    } catch {
      copyNote = "This browser did not allow copying. Select the code and copy it yourself.";
    }
    setStep((now) => (now.name === "code" ? { ...now, copyNote } : now));
  }

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onDismiss())}>
      {step.name === "confirm" ? (
        <DialogContent closeButton={!step.busy}>
          <DialogTitle>Create a setup code for {kit.displayName}?</DialogTitle>
          {gentle ? (
            <DialogDescription>
              No kit has connected as this phone yet. The code is shown once: paste it into the kit&apos;s Wi-Fi setup
              page.
            </DialogDescription>
          ) : connectedSince ? (
            <DialogDescription>
              A new code cuts off the kit that just connected: it stops connecting, and a call on it ends, until you set it
              up again with the new code. This cannot be undone.
            </DialogDescription>
          ) : (
            <DialogDescription>
              This replaces the code this phone has now. A kit set up with the earlier code stops connecting, and a call on
              it ends, until you set the kit up again with the new code. This cannot be undone.
            </DialogDescription>
          )}
          {step.error ? (
            <p className="alert" role="alert">
              {step.error}
            </p>
          ) : null}
          <div className="dialog-actions">
            <Button ref={keepButton} variant="outline" disabled={step.busy} onClick={onDismiss}>
              {gentle ? "Not now" : "Keep the current code"}
            </Button>
            <Button aria-disabled={step.busy} aria-busy={step.busy} onClick={() => void onCreate()}>
              {step.busy ? "Creating" : gentle ? "Create and show the code" : "Replace and show the new code"}
            </Button>
          </div>
        </DialogContent>
      ) : (
        <DialogContent
          closeButton={false}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.preventDefault()}
        >
          <Confetti />
          <AddedTicker kitId={kit.kitId} name={kit.displayName} line={`★ ${kit.displayName} ★ Pair it to bring it online ★`} />
          <DialogTitle>Setup code for {kit.displayName}</DialogTitle>
          <p className="qb-note">Shown once. A phone that has not paired yet stays Unknown until the kit connects.</p>
          <DialogDescription>
            This code is a secret. Anyone who has it can connect to your Worker as this phone. It is shown this once and
            cannot be shown again: when you close this window it is gone, and you would create a new one.
          </DialogDescription>
          <label className="setup-code-label" htmlFor={codeId}>
            Setup code
          </label>
          <textarea
            ref={codeBox}
            id={codeId}
            className="setup-code"
            readOnly
            rows={4}
            autoComplete="off"
            spellCheck={false}
            value={step.setupCode}
            onFocus={(event) => event.currentTarget.select()}
          />
          {step.earlierConnectionEnded ? null : (
            <p className="alert" role="alert">
              The Worker could not confirm that this phone&apos;s earlier connection has ended. The earlier code no longer
              works for a new connection. Check the phone.
            </p>
          )}
          <p className="hint">Paste it into the Setup code box on the kit&apos;s Wi-Fi setup page. Do not send it in a message or keep it in a note.</p>
          <p className="hint" role="status">
            {step.copyNote ?? ""}
          </p>
          <div className="dialog-actions">
            <Button variant="outline" onClick={() => void onCopy()}>
              Copy code
            </Button>
            <Button onClick={onClose}>Done, forget the code</Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
