import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { GROUP_LIMITS } from "../../../shared/contracts/group";
import { EVENT_FEATURES_BUILD, eventFeaturesEnabled } from "@/config/event-features";
import { useDashboard } from "@/load-context";
import { reachesAgent } from "@/port/agent-reach";
import { agentStepLabel } from "@/port/flow-share";
import type { DashboardSnapshot } from "@/port/types";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { AddedTicker, Confetti } from "./quiet-mark";
import { setupTargetOf, type KitSetupCodeTarget } from "./kit-setup-code";

/*
 * "Add a phone". The button is always on the Phones page
 * once the phones have loaded, even with no phone or group listed. A new phone needs a name, a group, and what
 * happens when someone picks up: the Worker adds it with that flow, so it shows on the page at once. The next
 * step is its setup code, which opens the existing setup-code dialog.
 */

type Step =
  | { name: "form"; busy: boolean; problem: string | null; stepIds?: string[]; refusedFlowId?: string; error?: string }
  | { name: "added"; kitId: string; displayName: string; note: string | null };

/** Google's Gemini API Additional Terms, "Age Requirements" (ai.google.dev/gemini-api/terms, checked Nov 18 2026). */
export const GEMINI_AGE_TERMS =
  "Google's Gemini API terms say its users must be 18 or older, and that it must not be used in an app likely to be used by anyone under 18.";

/** Said wherever AI calls are switched on for a phone that is not marked adults-only. A warning only: it blocks nothing. */
export const NOT_ADULTS_ONLY_WARNING =
  "This phone is not marked adults-only. If anyone under 18 uses it, switching AI calls on goes against Google's terms; that choice is yours.";

const TOO_OLD = "This Worker is too old to add phones. Update it, then reload.";

function tidyName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

/** The seeded starter. New flow copies this when it is on the Worker. Delete stays hidden for it. */
export const SEEDED_FLOW_ID = "flow_agent_first_desk";

/** The flow most phones use, so a new phone starts like the others. With no phone yet, the first flow. */
export function usualFlowId(snapshot: DashboardSnapshot): string | null {
  const counts = new Map<string, number>();
  for (const kit of snapshot.kits) counts.set(kit.flowId, (counts.get(kit.flowId) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const flow of snapshot.flows) {
    const count = counts.get(flow.flowId) ?? 0;
    if (best === null || count > bestCount) {
      best = flow.flowId;
      bestCount = count;
    }
  }
  return best;
}

/** New flow's starter. The seeded flow when it is present, otherwise the flow most phones use. */
export function starterFlowId(snapshot: DashboardSnapshot): string | null {
  if (snapshot.flows.some((flow) => flow.flowId === SEEDED_FLOW_ID)) return SEEDED_FLOW_ID;
  return usualFlowId(snapshot);
}

export function AddPhone() {
  const { load, port, reload, openKitSetupCode } = useDashboard();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ name: "form", busy: false, problem: null });
  const [name, setName] = useState("");
  const [groupId, setGroupId] = useState("");
  const [flowId, setFlowId] = useState("");
  // Who uses the phone. It never limits AI calls; a phone not marked adults-only gets the plain
  // Gemini age-terms warning before AI is switched on.
  const [adultsOnly, setAdultsOnly] = useState(false);
  // The flow and revision the owner ticked "Switch AI calls on" for, as `flowId@revision`. The tick is cleared as
  // soon as the chosen flow or its revision is anything else, so it never comes back on its own.
  const [aiTickedFor, setAiTickedFor] = useState<string | null>(null);
  const ids = useId();
  const nextButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const added = step.name === "added";
  // The form's button goes away when the phone is added, so focus moves to the next step's main button.
  useEffect(() => {
    if (added) nextButton.current?.focus();
  }, [added]);
  if (load.status !== "ready") return null;
  const snapshot = load.snapshot;
  const available = snapshot.kitCreation === true && port.createKit !== undefined;
  const busy = step.name === "form" && step.busy;
  const chosenGroup = snapshot.groups.some((group) => group.groupId === groupId) ? groupId : (snapshot.groups[0]?.groupId ?? "");
  const chosenFlow = snapshot.flows.some((flow) => flow.flowId === flowId) ? flowId : (usualFlowId(snapshot) ?? "");
  // A choice the owner made that a re-read no longer lists falls back, and the form says so rather than switching quietly.
  const groupGone = groupId !== "" && groupId !== chosenGroup;
  const flowGone = flowId !== "" && flowId !== chosenFlow;
  // An AI agent step, at pickup or later, is refused on a phone with AI calls off. AI calls start off on every phone,
  // whoever uses it (no special cases for kids). The form says so and lets the owner switch them on
  // with an explicit tick, after saying where callers' voices go.
  const chosenFlowRevision = snapshot.flows.find((flow) => flow.flowId === chosenFlow);
  const agentAt = chosenFlowRevision ? reachesAgent(chosenFlowRevision) : null;
  const canSwitchAi = port.setAiOptIn !== undefined;
  const chosenKey = chosenFlowRevision ? `${chosenFlowRevision.flowId}@${chosenFlowRevision.revision}` : "";
  // Clearing during render, not in an effect, so a stale tick is never drawn for even one frame.
  if (aiTickedFor !== null && aiTickedFor !== chosenKey) setAiTickedFor(null);
  const aiOn = aiTickedFor !== null && aiTickedFor === chosenKey;
  const aiWanted = agentAt !== null && canSwitchAi && aiOn;
  // Whether the Worker has its Gemini key, from the dashboard read itself, so it is known before the first phone exists.
  const aiNotSetUp = !snapshot.capability.configured;
  const NOT_SET_UP = "AI is not set up on the server yet (it has no Gemini key), so AI calls are refused until it is.";
  const offEffect = agentAt === "entry" ? "picking up this phone plays nothing" : "its AI agent step is refused";
  const aiParts =
    agentAt === null
      ? []
      : [
          !canSwitchAi
            ? `This flow ${agentAt === "entry" ? "starts with" : "reaches"} the AI agent, and AI calls start off. This dashboard cannot switch them on, so ${offEffect}. Choose another flow.`
            : !aiOn
              ? `Until AI calls are on, ${offEffect}.`
              : "",
          canSwitchAi && !adultsOnly
            ? NOT_ADULTS_ONLY_WARNING
            : "",
          aiNotSetUp ? NOT_SET_UP : "",
        ].filter((part) => part.length > 0);
  const chosenGroupName = snapshot.groups.find((group) => group.groupId === chosenGroup)?.displayName;
  const chosenFlowName = snapshot.flows.find((flow) => flow.flowId === chosenFlow)?.name;
  const changedNote = [
    groupGone ? (chosenGroupName ? `The group you chose is gone, so ${chosenGroupName} is chosen now.` : "The group you chose is gone.") : "",
    flowGone ? (chosenFlowName ? `The flow you chose is gone, so ${chosenFlowName} is chosen now.` : "The flow you chose is gone.") : "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  const missing =
    snapshot.flows.length === 0
      ? "There is no published flow for a phone to use yet."
      : snapshot.groups.length === 0
        ? snapshot.groupsEditable === true && port.createGroup
          ? "There is no group to put a phone in. Make a group first with “+ New group”."
          : "There is no group to put a phone in."
        : null;
  const canSubmit = !busy && missing === null && tidyName(name).length > 0;
  const eventOn = import.meta.env.VITEST ? eventFeaturesEnabled() : EVENT_FEATURES_BUILD;

  function begin() {
    setName("");
    setGroupId("");
    setFlowId("");
    setAdultsOnly(false);
    setAiTickedFor(null);
    setStep({ name: "form", busy: false, problem: null });
    setOpen(true);
  }

  function close() {
    if (busy) return;
    setOpen(false);
  }

  async function onAdd() {
    if (!canSubmit || !port.createKit) return;
    setStep({ name: "form", busy: true, problem: null });
    try {
      const result = await port.createKit({ displayName: tidyName(name), groupId: chosenGroup, flowId: chosenFlow, adultsOnly });
      if (result.ok) {
        const added = result.kit.displayName;
        const effect = agentAt === "entry" ? `picking up ${added} plays nothing` : `its AI agent step is refused`;
        let note: string | null = null;
        if (aiWanted && port.setAiOptIn) {
          // The phone exists now whatever happens here, so a failure is said on the next step, not as a refusal.
          // The tick in this form is the provider-terms confirmation, so it is sent as one.
          let switched: Awaited<ReturnType<NonNullable<typeof port.setAiOptIn>>>;
          try {
            switched = await port.setAiOptIn(result.kit.kitId, true, true);
          } catch {
            switched = { ok: false, unknown: true, message: "The request failed." };
          }
          if (switched.ok) {
            note = aiNotSetUp ? `AI calls are on for ${added}.` : null;
          } else if ("unknown" in switched && switched.unknown) {
            note = `It is not known whether AI calls were switched on for ${added}: ${switched.message} Check its card, where you can switch them on or off.`;
          } else {
            note = `AI calls were not switched on: ${switched.message} Until they are, ${effect}. You can switch them on from its card.`;
          }
        } else if (agentAt !== null) {
          note = canSwitchAi
            ? `AI calls are off for ${added}, so ${effect} until you switch them on from its card or give it another flow.`
            : `AI calls are off for ${added}, and this dashboard cannot switch them on, so ${effect}. Give it another flow.`;
        }
        // The form said the server is not set up; every note that talks about AI calls says it again.
        if (note !== null && aiNotSetUp) note = `${note} ${NOT_SET_UP}`;
        // Read again first, so the new phone's card is on the page behind the next step.
        await reload();
        setStep({ name: "added", kitId: result.kit.kitId, displayName: added, note });
        return;
      }
      // The Worker may have added it after all: show the phones as they are.
      if (result.error === "result_unknown") await reload();
      const aboutSelection = result.error === "invalid_message" || result.error === "unknown_flow";
      setStep({
        name: "form",
        busy: false,
        problem: result.message,
        stepIds: result.stepIds,
        error: result.error,
        ...(aboutSelection ? { refusedFlowId: chosenFlow } : {}),
      });
    } catch {
      setStep({ name: "form", busy: false, problem: "The request failed. Reload to see whether the phone was added." });
    }
  }

  function onSetupCode() {
    if (step.name !== "added") return;
    // The phone as the page read it after adding, so its state is current. The dialog also asks the Worker to replace
    // nothing if a kit has connected since.
    const row = snapshot.kits.find((kit) => kit.kitId === step.kitId);
    const target: KitSetupCodeTarget = row
      ? setupTargetOf(row)
      : { kitId: step.kitId, displayName: step.displayName, neverLinked: true, earlierCode: false };
    setOpen(false);
    // The setup-code dialog returns focus to whatever had it when it opened, which here is this dialog's button and
    // about to go. Focus cannot be moved out first (this dialog holds it while open), so name "+ Add a phone" instead.
    openKitSetupCode(target, addButton.current);
  }

  return (
    <div className="page-heading-actions">
      <Button
        ref={addButton}
        className="add-phone"
        aria-disabled={!available}
        aria-describedby={available ? undefined : `${ids}-too-old`}
        onClick={() => (available ? begin() : undefined)}
      >
        + Add a phone
      </Button>
      {available ? null : (
        <p className="hint" id={`${ids}-too-old`}>
          {TOO_OLD}
        </p>
      )}
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
        {/* One dialog panel for both steps. Swapping panels would move focus out of the dialog, which closes it. */}
        <DialogContent className="group-dialog" closeButton={!busy}>
          {step.name === "form" ? (
          <>
            <DialogTitle>Add a phone</DialogTitle>
            <DialogDescription>
              Give the phone a name and choose what happens when someone picks up. Next you make its setup code, which links
              your kit to it.
            </DialogDescription>
            <form
              className="add-phone-form"
              onSubmit={(event) => {
                event.preventDefault();
                void onAdd();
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
                  placeholder="Kitchen phone"
                  readOnly={busy}
                  aria-disabled={busy}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              {snapshot.groups.length > 1 ? (
                <div>
                  <Label htmlFor={`${ids}-group`}>Group</Label>
                  <select
                    id={`${ids}-group`}
                    className="field-control"
                    value={chosenGroup}
                    aria-disabled={busy}
                    aria-describedby={`${ids}-group-help`}
                    onChange={(event) => {
                      if (busy) return;
                      setGroupId(event.target.value);
                      setStep((current) =>
                        current.name === "form" && (current.refusedFlowId || current.error === "group_full" || current.error === "unknown_group")
                          ? { ...current, problem: null, stepIds: undefined, refusedFlowId: undefined, error: undefined }
                          : current,
                      );
                    }}
                  >
                    {snapshot.groups.map((group) => (
                      <option key={group.groupId} value={group.groupId}>
                        {group.displayName}
                      </option>
                    ))}
                  </select>
                  <p className="hint" id={`${ids}-group-help`}>
                    Phones in a group ring together.
                  </p>
                </div>
              ) : null}
              {snapshot.flows.length > 0 ? (
                <div>
                  <Label htmlFor={`${ids}-flow`}>When someone picks up</Label>
                  <select
                    id={`${ids}-flow`}
                    className="field-control"
                    value={chosenFlow}
                    aria-disabled={busy}
                    aria-describedby={`${ids}-flow-help`}
                    onChange={(event) => {
                      if (busy) return;
                      setFlowId(event.target.value);
                      setAiTickedFor(null);
                      setStep((current) =>
                        current.name === "form" && (current.refusedFlowId || current.error === "flow_too_large")
                          ? { ...current, problem: null, stepIds: undefined, refusedFlowId: undefined, error: undefined }
                          : current,
                      );
                    }}
                  >
                    {snapshot.flows.map((flow) => (
                      <option key={flow.flowId} value={flow.flowId}>
                        {flow.name}
                      </option>
                    ))}
                  </select>
                  <p className="hint" id={`${ids}-flow-help`}>
                    It starts like your other phones. You can change it later.
                  </p>
                </div>
              ) : null}
              {eventOn ? (
                <div className="hint">
                  <p>Does nothing when picked up until you pick a flow.</p>
                  <Button type="button" variant="outline" disabled>
                    Coming soon
                  </Button>
                </div>
              ) : null}
              {changedNote ? (
                <p className="hint" role="status">
                  {changedNote}
                </p>
              ) : null}
              <p className="dial-confirm">
                <input
                  id={`${ids}-adults`}
                  type="checkbox"
                  checked={adultsOnly}
                  aria-disabled={busy}
                  aria-describedby={`${ids}-adults-help`}
                  onChange={(event) => (busy ? undefined : setAdultsOnly(event.target.checked))}
                />{" "}
                <label htmlFor={`${ids}-adults`}>Only adults use this phone</label>
              </p>
              <p className="hint" id={`${ids}-adults-help`}>
                Who uses the phone does not limit AI calls. They start off either way.
              </p>
              {agentAt !== null && canSwitchAi ? (
                <div className="add-phone-ai">
                  {/* Said before the tick, so the owner knows what switching on means before choosing it. */}
                  <p id={`${ids}-ai-about`}>
                    This flow {agentAt === "entry" ? "starts with" : "reaches"} the AI agent, and AI calls start off.
                    With them on, callers&apos; voices on this phone go to the AI provider its Talk to AI step uses (Gemini,
                    OpenAI or xAI), using your own account. {GEMINI_AGE_TERMS} The switch belongs to this phone: it stays on if you later give the phone
                    another flow that uses the AI agent.
                  </p>
                  <p className="dial-confirm">
                    <input
                      id={`${ids}-ai`}
                      type="checkbox"
                      checked={aiOn}
                      aria-disabled={busy}
                      aria-describedby={`${ids}-ai-about ${ids}-ai-help`}
                      onChange={(event) => (busy ? undefined : setAiTickedFor(event.target.checked ? chosenKey : null))}
                    />{" "}
                    <label htmlFor={`${ids}-ai`}>
                      Switch AI calls on for this phone. I’ve checked my AI provider’s terms for the people who use it.
                    </label>
                  </p>
                </div>
              ) : null}
              {/* Always mounted, so a change of its text is announced; empty when the flow does not use AI. */}
              <p className={aiParts.length > 0 ? "alert" : "hint"} id={`${ids}-ai-help`} role="status">
                {agentAt === null ? "" : aiParts.length > 0 ? aiParts.join(" ") : "AI calls will be switched on when the phone is added."}
              </p>
              {missing ? (
                <p className="alert" role="alert">
                  {missing}
                </p>
              ) : null}
              {step.problem ? (
                <p className="alert" role="alert">
                  {step.problem}
                  {step.stepIds?.map((stepId) => {
                    const sourceId = step.refusedFlowId;
                    const source = snapshot.flows.find((item) => item.flowId === sourceId);
                    const phone = snapshot.kits.find((item) => item.flowId === sourceId);
                    if (!source || !phone || !sourceId) return null;
                    const label = agentStepLabel(source, snapshot.stepAnnotations.find((item) => item.flowId === sourceId), stepId);
                    return (
                      <Link key={stepId} to={`/phones/${phone.kitId}/flow/steps/${encodeURIComponent(stepId)}`}>
                        {" "}
                        Open {label}
                      </Link>
                    );
                  })}
                </p>
              ) : null}
              <div className="dialog-actions">
                <Button variant="outline" aria-disabled={busy} onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" aria-disabled={!canSubmit} aria-busy={busy}>
                  {busy ? "Adding" : "Add phone"}
                </Button>
              </div>
            </form>
          </>
        ) : (
          <>
            <Confetti />
            <AddedTicker kitId={step.kitId} name={step.displayName} />
            <DialogTitle>{step.displayName} is added</DialogTitle>
            {step.note ? (
              <p className="alert" role="alert">
                {step.note}
              </p>
            ) : null}
            <DialogDescription>
              {port.createKitSetupCode
                ? "Next, make its setup code: you paste it into the kit's Wi-Fi setup page, and the kit connects as this phone."
                : "It is on the Phones page now. This dashboard cannot make setup codes."}
            </DialogDescription>
            <div className="dialog-actions">
              <Button variant="outline" onClick={close}>
                {port.createKitSetupCode ? "Later" : "Done"}
              </Button>
              {port.createKitSetupCode ? (
                <Button ref={nextButton} onClick={onSetupCode}>
                  Create setup code
                </Button>
              ) : null}
            </div>
          </>
        )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
