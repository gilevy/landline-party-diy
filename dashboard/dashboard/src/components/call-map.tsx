import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useBlocker, useNavigate } from "react-router";
import { Bell, CalendarDays, CircleHelp, Grid3x3, MessageSquare, PhoneOff, Plus, Sparkles, Volume2, Webhook } from "lucide-react";
import { stepAgent } from "../../../shared/contracts/ai-voices";
import { CALENDAR_DETAILS, type CalendarDetail } from "../../../shared/contracts/flow";
import { integrationById, type IntegrationStatus } from "../../../shared/contracts/integrations";
import { useDashboard } from "@/load-context";
import {
  addOptions,
  blockEdited,
  blockKey,
  blockName,
  changeCount,
  LABEL_MAX,
  MENU_KEYS,
  NEW_ACTION,
  planProblem,
  sameBlock,
  SAY_MAX,
  saveLabel,
  SAYS_MAX,
  TEXT_MAX,
  THANKS_MAX,
  tidyPlan,
  WAIT_MAX,
  withAdded,
  withRemoved,
  withSayMoved,
  type AddChoice,
  type AddOption,
  type BlockRef,
  type CallPlan,
} from "@/port/call-map";
import { definitionForFork, forkName } from "@/port/flow-share";
import { flowTextsCoverAll, readFlowTexts, withAgentPrompt, withFlowTexts, type CalendarSettings, type FlowMenu, type FlowQuestion, type FlowText, type MenuAction } from "@/port/flow-texts";
import type { AlarmRow, FlowRevision, KitRow, PersonalAgentsResult } from "@/port/types";
import { setUnsavedFlowChanges } from "@/port/unsaved-flow";
import { AgentFields, agentBlocked } from "./agent-message";
import { WhoGetsDialog } from "./who-gets";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const CALENDAR_DAYS: { days: number; label: string }[] = [
  { days: 1, label: "Today" },
  { days: 2, label: "Today and tomorrow" },
  { days: 3, label: "The next 3 days" },
  { days: 7, label: "The next 7 days" },
];

const DETAIL_LABEL: Record<CalendarDetail, string> = {
  time: "Time",
  title: "Title",
  location: "Location",
  description: "Description (notes)",
};

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "7:00 weekday", "6:30 Saturday", "8:15 one-time": how an alarm reads on the trigger card. */
export function alarmPhrase(alarm: Pick<AlarmRow, "time" | "days" | "label">): string {
  const [hours, minutes] = alarm.time.split(":");
  const time = `${Number(hours)}:${minutes ?? "00"}`;
  const days = [...alarm.days].sort();
  let when: string;
  if (days.length === 0) when = "one-time";
  else if (days.length === 7) when = "daily";
  else if (days.join() === "1,2,3,4,5") when = "weekday";
  else if (days.join() === "0,6") when = "weekend";
  else if (days.length === 1) when = DAY_NAMES[days[0]!] ?? "";
  else when = days.map((day) => (DAY_NAMES[day] ?? "").slice(0, 3)).join(", ");
  return `${time} ${when}`.trim();
}

/** The Talk to AI step's own instructions: on the step itself, or in the prompt document it names. */
function savedPrompt(flow: FlowRevision, prompts: { promptId: string; text: string }[]): string | null {
  const agentId = readFlowTexts(flow)?.agentId;
  const step = flow.steps.find((item) => item.id === agentId);
  if (!step || step.type !== "agent") return null;
  if (typeof step.promptText === "string") return step.promptText;
  return prompts.find((item) => item.promptId === step.promptId)?.text ?? "";
}

function planOf(flow: FlowRevision, prompts: { promptId: string; text: string }[]): CallPlan | null {
  const read = readFlowTexts(flow);
  if (!read) return null;
  const { agentId: _agentId, ...steps } = read;
  return { ...steps, prompt: savedPrompt(flow, prompts) };
}

/** Whether the Call Map can show and save this flow: the live entry, with a flow in the shape the engine runs. */
export function callMapFits(flow: FlowRevision, canSave: boolean): boolean {
  return canSave && readFlowTexts(flow) !== null && flowTextsCoverAll(flow);
}

type Statuses = Map<string, IntegrationStatus> | null;

/** The block to highlight once. `seq` changes on every request, so the same block can be highlighted again. */
interface Flash {
  key: string;
  seq: number;
}

/** Steps the next call would skip, because the account they use is not set up. */
function skipped(plan: CallPlan, statuses: Statuses, provider: string | null): { what: string; integration: string }[] {
  if (!statuses) return [];
  const out: { what: string; integration: string }[] = [];
  const unusable = (id: string) => statuses.get(id) !== undefined && statuses.get(id)?.usable === false;
  if ((plan.before.length > 0 || (plan.ai && plan.after.length > 0)) && unusable("twilio")) out.push({ what: "Send a text", integration: "twilio" });
  if (plan.calendar && unusable("google_calendar")) out.push({ what: "Read my calendar", integration: "google_calendar" });
  if (plan.ai && provider && unusable(provider)) out.push({ what: "Talk to AI", integration: provider });
  return out;
}

const ICON: Record<BlockRef["kind"], ReactNode> = {
  before: <MessageSquare aria-hidden="true" />,
  after: <MessageSquare aria-hidden="true" />,
  say: <Volume2 aria-hidden="true" />,
  calendar: <CalendarDays aria-hidden="true" />,
  question: <CircleHelp aria-hidden="true" />,
  webhook: <Webhook aria-hidden="true" />,
  menu: <Grid3x3 aria-hidden="true" />,
  then: <Sparkles aria-hidden="true" />,
};

function hostOf(address: string): string {
  try {
    return new URL(address.trim()).host || address;
  } catch {
    return address;
  }
}

/**
 * The Call Map: the call drawn from top to bottom, from what starts it to the texts sent after it ends. Click a block
 * to change it right there, use + to add a message, and Save once. The order is the engine's fixed order, so a new
 * step goes into its place; nothing is dragged or wired.
 */
export function CallMap({
  flow,
  phone,
  others,
  hasDrafts,
}: {
  flow: FlowRevision;
  phone: KitRow;
  /** Other phones on the same flow, asked about before a save. */
  others: KitRow[];
  hasDrafts: boolean;
}) {
  const { port, reload, load } = useDashboard();
  const navigate = useNavigate();
  const ids = useId();
  const prompts = load.status === "ready" ? load.snapshot.prompts : [];
  // `base` is the flow as it was when these edits started. It moves on only when there is nothing unsaved, or after
  // this map's own save, so a change made elsewhere never replaces edits in progress without asking.
  const [base, setBase] = useState<CallPlan | null>(() => planOf(flow, prompts));
  const [plan, setPlan] = useState<CallPlan | null>(base);
  const [revision, setRevision] = useState(flow.revision);
  /** The revision `base` was read from: a save is based on it, so a change made elsewhere since is never overwritten. */
  const [baseRevision, setBaseRevision] = useState(flow.revision);
  const [stale, setStale] = useState(false);
  const [selected, setSelected] = useState<BlockRef | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  /** The revision this map's own last save published. When the page reads it back, it becomes the new base. */
  const ownRevision = useRef<number | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [statuses, setStatuses] = useState<Statuses>(null);
  const [alarms, setAlarms] = useState<AlarmRow[] | null>(null);
  const [agents, setAgents] = useState<PersonalAgentsResult | null>(null);
  const [ring, setRing] = useState<{ busy: boolean; result: { ok: boolean; message: string } | null }>({ busy: false, result: null });

  const count = base && plan ? changeCount(base, plan) : 0;
  const dirty = count > 0;

  function loadLatest() {
    const latest = planOf(flow, prompts);
    setBase(latest);
    setBaseRevision(flow.revision);
    setPlan(latest);
    setStale(false);
    setSelected(null);
    setAdding(false);
    setConfirming(false);
    setFlash(null);
  }

  if (revision !== flow.revision) {
    setRevision(flow.revision);
    if (!dirty || ownRevision.current === flow.revision) loadLatest();
    else {
      setStale(true);
      setConfirming(false);
    }
  }

  useEffect(() => {
    setUnsavedFlowChanges(count);
  }, [count]);
  useEffect(() => () => setUnsavedFlowChanges(0), []);

  useEffect(() => {
    let live = true;
    if (port.listIntegrations) {
      void port
        .listIntegrations()
        .then((result) => {
          if (live && result.ok) setStatuses(new Map(result.integrations.map((row) => [row.id, row])));
        })
        .catch(() => undefined);
    }
    if (port.listAlarms) {
      void port
        .listAlarms()
        .then((result) => {
          if (live && result.ok) setAlarms(result.alarms);
        })
        .catch(() => undefined);
    }
    if (port.listPersonalAgents) {
      void port
        .listPersonalAgents()
        .then((result) => {
          if (live) setAgents(result);
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [port]);

  useEffect(() => {
    if (!flash) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    document.querySelector(`[data-block="${flash.key}"]`)?.scrollIntoView?.({ block: "center", behavior: still ? "auto" : "smooth" });
  }, [flash]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const blocker = useBlocker(({ currentLocation, nextLocation }) => (dirty || busy) && currentLocation.pathname !== nextLocation.pathname);

  if (!base || !plan) return null;
  const saved = base;

  const agentStep = flow.steps.find((step) => step.id === readFlowTexts(flow)?.agentId);
  const hasAgent = agentStep?.type === "agent";
  const provider = agentStep?.type === "agent" ? stepAgent(agentStep) : null;
  const skips = skipped(plan, statuses, provider);
  const triggerAlarms = (alarms ?? []).filter((alarm) => alarm.kitId === phone.kitId && alarm.enabled && (alarm.flowId === null || alarm.flowId === flow.flowId));
  const promptChanged = plan.prompt !== saved.prompt;
  const editable = !busy && !hasDrafts && !stale;

  function highlight(ref: BlockRef) {
    setFlash((current) => ({ key: blockKey(ref), seq: (current?.seq ?? 0) + 1 }));
  }

  function update(next: (value: CallPlan) => CallPlan) {
    setNote(null);
    setPlan((value) => (value ? next(value) : value));
  }

  function open(ref: BlockRef) {
    setSelected((current) => (sameBlock(current, ref) ? null : ref));
    setAdding(false);
  }

  function add(choice: AddChoice, at?: number) {
    if (!plan || !editable) return;
    const made = withAdded(plan, choice, at);
    setNote(null);
    setPlan(made.plan);
    setSelected(made.block);
    highlight(made.block);
    setAdding(false);
  }

  function remove(ref: BlockRef) {
    update((value) => withRemoved(value, ref));
    setSelected(null);
    setFlash(null);
    addButton.current?.focus();
  }

  function moveSay(index: number, by: -1 | 1) {
    if (!plan) return;
    const to = index + by;
    if (to < 0 || to >= plan.says.length) return;
    update((value) => withSayMoved(value, index, by));
    setSelected({ kind: "say", index: to });
    highlight({ kind: "say", index: to });
  }

  function discard() {
    if (stale) {
      loadLatest();
      return;
    }
    setPlan(saved);
    setSelected(null);
    setNote(null);
    setAdding(false);
    setFlash(null);
  }

  async function save() {
    if (inFlight.current || busy || !plan || !saved || stale) return;
    setAdding(false);
    const bad = planProblem(plan, promptChanged);
    if (bad) {
      setNote({ ok: false, text: bad.message });
      if (bad.block) {
        setSelected(bad.block);
        highlight(bad.block);
      }
      return;
    }
    setNote(null);
    if (others.length > 0) setConfirming(true);
    else await publish("all");
  }

  /** Reads the flow again after this map's own save, so the new revision becomes the base. */
  async function reloadOwn(revision: number | null): Promise<boolean> {
    ownRevision.current = revision;
    const refreshed = await reload();
    return refreshed.outcome === "ok";
  }

  async function publish(who: "all" | "just") {
    if (inFlight.current || !plan || !saved || stale || baseRevision !== flow.revision) return;
    inFlight.current = true;
    const tidy = tidyPlan(plan);
    const { prompt, ...steps } = tidy;
    const agentPrompt = promptChanged && prompt !== null ? prompt : undefined;
    setBusy(true);
    setNote(null);
    try {
      if (who === "just") {
        if (!port.forkFlow || load.status !== "ready") {
          setConfirming(false);
          setNote({ ok: false, text: "This Worker cannot give one phone its own copy. Nothing was saved." });
          return;
        }
        const snapshot = load.snapshot;
        const name = forkName(flow.name, phone.displayName, snapshot.flows.map((item) => item.name));
        const annotations = snapshot.stepAnnotations.find((item) => item.flowId === flow.flowId && item.revision === flow.revision);
        const shaped = withFlowTexts(definitionForFork(flow, undefined, name, undefined, annotations), steps);
        const definition = shaped && agentPrompt !== undefined ? withAgentPrompt(shaped, agentPrompt) : shaped;
        if (!definition) {
          setConfirming(false);
          setNote({ ok: false, text: "This flow is not a shape the dashboard can change here. Nothing was saved." });
          return;
        }
        // A revision written after the applied one (a save whose publish failed) is named, or the Worker refuses the copy.
        const pending = snapshot.draftRevisionByFlowId?.[flow.flowId] ?? null;
        const result = await port.forkFlow({
          kitId: phone.kitId,
          sourceFlowId: flow.flowId,
          baseRevision: flow.revision,
          ...(pending !== null && pending > flow.revision ? { sourceDraftRevision: pending } : {}),
          definition: definition as FlowRevision,
        });
        setConfirming(false);
        if (!result.ok) {
          setNote({ ok: false, text: result.message });
          await reload();
          return;
        }
        setUnsavedFlowChanges(0);
        await reloadOwn(null);
        // The phone now has another flow, so this map is replaced: the phone page says how it went.
        void navigate(`/phones/${phone.kitId}/flow`, {
          replace: true,
          state: { flowToast: `${phone.displayName} now has its own copy, ${name}, with these changes. The other phones are unchanged.` },
        });
        return;
      }
      if (!port.saveFlowTexts) return;
      const result = await port.saveFlowTexts({
        flowId: flow.flowId,
        baseRevision: flow.revision,
        ...steps,
        ...(agentPrompt !== undefined ? { agentPrompt } : {}),
      });
      setConfirming(false);
      if (!result.ok) {
        setNote({ ok: false, text: result.message });
        // A save whose publish failed can leave a waiting change, which the page shows above once it reads it.
        await reload();
        return;
      }
      setSelected(null);
      setRing((value) => ({ ...value, result: null }));
      const fresh = await reloadOwn(result.revision);
      setNote(
        fresh
          ? { ok: true, text: "Saved. It applies from the next call." }
          : { ok: false, text: "Saved. It applies from the next call, but this page could not read it back. Reload the page before changing anything else." },
      );
    } catch {
      setConfirming(false);
      setNote({ ok: false, text: "The request failed. It is not known whether anything was saved. Reload to see the flow as it is now." });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function ringNow() {
    if (ring.busy) return;
    setRing({ busy: true, result: null });
    try {
      const result = await port.ring(phone.kitId);
      setRing({ busy: false, result: { ok: result.ok, message: result.message } });
    } catch {
      setRing({ busy: false, result: { ok: false, message: "Ring was not sent. The request failed before the Worker replied." } });
    }
  }

  const phones = [phone, ...others].map((item) => item.displayName);
  const whoSees = phones.length === 1 ? phones[0] : `${phones.slice(0, -1).join(", ")} and ${phones[phones.length - 1]}`;
  const aiSettingsTo = hasAgent && agentStep ? `/phones/${phone.kitId}/flow/steps/${agentStep.id}` : null;
  const blocks = {
    plan,
    saved,
    selected,
    flash,
    editable,
    open,
    update,
    remove,
    moveSay,
    ids,
    aiSettingsTo,
    agents,
    kitId: phone.kitId,
    agentId: hasAgent && agentStep ? agentStep.id : null,
    onFlashEnd: () => setFlash(null),
  };
  const emptyCall = plan.before.length === 0 && plan.says.length === 0 && !plan.calendar && !plan.question && !plan.menu && plan.webhooks.length === 0;
  const ringLine = ring.result
    ? `${ring.result.message}${ring.result.ok ? ` Picking up runs the saved flow${dirty ? ", not your unsaved changes" : ""}.` : ""}`
    : dirty
      ? "Ringing uses the saved flow. Save first to hear your changes."
      : "Rings this phone. Pick up to hear the saved flow.";

  const block = (ref: BlockRef, extra?: ReactNode) => <MapBlock key={blockKey(ref)} refBlock={ref} {...blocks} extra={extra} />;
  const sayPlus = (at: number) =>
    plan.says.length < SAYS_MAX ? (
      <PlusButton label={`Add a message ${at === 0 ? "before message 1" : `after message ${at}`}`} disabled={!editable} onClick={() => add("say", at)} />
    ) : (
      <Wire />
    );
  const afterSent = plan.ai && hasAgent;

  return (
    <section className="cm" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="sr-only">
        What happens on a call
      </h2>
      <div className="cm-bar">
        <p className="cm-bar-note">
          Saving changes this flow for <strong>{whoSees}</strong>, from the next call.
        </p>
        <div className="cm-bar-actions">
          <Button variant="outline" disabled={ring.busy} aria-describedby={`${ids}-ring-hint`} onClick={() => void ringNow()}>
            Ring this phone now
          </Button>
          {dirty ? (
            <Button variant="outline" disabled={busy} onClick={discard}>
              Discard changes
            </Button>
          ) : null}
          <Button className="yy-primary" disabled={!dirty || hasDrafts || busy || stale} aria-busy={busy} onClick={() => void save()}>
            {busy ? "Saving…" : saveLabel(count)}
          </Button>
        </div>
        <p id={`${ids}-ring-hint`} className="hint cm-ring-hint" role="status">
          {ringLine}
        </p>
        {hasDrafts ? <p className="hint">This flow has AI settings waiting to be applied. Apply or discard them above before changing the call.</p> : null}
        {stale ? (
          <div className="alert cm-stale">
            <p>This flow was changed somewhere else while you were editing. Your changes were not saved.</p>
            <Button variant="outline" onClick={loadLatest}>
              Load the latest (drop my changes)
            </Button>
          </div>
        ) : null}
        <p className="cm-live" role="status">
          {note?.ok ? note.text : ""}
        </p>
        <p className={note && !note.ok ? "alert cm-live" : "cm-live"} role="alert">
          {note && !note.ok ? note.text : ""}
        </p>
      </div>

      {skips.length > 0 ? (
        <div className="cm-skip" role="status">
          <strong>{skips.length === 1 ? "1 step will be skipped:" : `${skips.length} steps will be skipped:`}</strong>{" "}
          {skips.map((item) => `${item.what} needs ${integrationById(item.integration)?.name ?? item.integration}, which isn't set up`).join(". ")}.{" "}
          <Link className="tap-link" to="/integrations">
            Set it up
          </Link>
        </div>
      ) : null}

      <ol className="cm-track" aria-label="The call, in order">
        <li className="cm-trigger" data-block="trigger">
          <span className="cm-icon cm-icon-trigger">
            <Bell aria-hidden="true" />
          </span>
          <div>
            <p className="cm-kicker">Starts the call</p>
            <p className="cm-trigger-line">
              This call starts when someone picks up <strong>{phone.displayName}</strong>
              {triggerAlarms.length > 0 ? (
                <>
                  , or when the <strong>{triggerAlarms.map((alarm) => alarmPhrase(alarm)).join(", ")}</strong>{" "}
                  {triggerAlarms.length === 1 ? "alarm is" : "alarms are"} answered
                </>
              ) : null}
              .
              <Link className="tap-link cm-trigger-link" to={`/phones/${phone.kitId}/alarms`}>
                {triggerAlarms.length > 0 ? "Change alarms" : "Add an alarm"}
              </Link>
            </p>
            {others.length > 0 ? <p className="hint">Also used by {others.map((item) => item.displayName).join(", ")}.</p> : null}
          </div>
        </li>
        {plan.before.length > 0 || plan.says.length === 0 ? <Wire /> : null}
        {plan.before.map((_, index) => (
          <Frag key={`before-${index}`}>
            {block({ kind: "before", index })}
            {index < plan.before.length - 1 || plan.says.length === 0 ? <Wire /> : null}
          </Frag>
        ))}
        {emptyCall ? (
          <li className="cm-empty">
            <p>
              <strong>Nothing else happens yet.</strong> Add something for the phone to say, or a text to send as the call connects.
            </p>
            <div className="cm-empty-actions">
              <Button variant="outline" disabled={!editable} onClick={() => add("say")}>
                Say a message
              </Button>
              <Button variant="outline" disabled={!editable} onClick={() => add("question")}>
                Ask a question
              </Button>
              <Button variant="outline" disabled={!editable} onClick={() => add("before")}>
                Send a text
              </Button>
            </div>
          </li>
        ) : null}
        {plan.says.length > 0 ? sayPlus(0) : null}
        {plan.says.map((_, index) => (
          <Frag key={`say-${index}`}>
            {block({ kind: "say", index })}
            {sayPlus(index + 1)}
          </Frag>
        ))}
        {plan.says.length === 0 && emptyCall ? <Wire /> : null}
        {plan.calendar ? (
          <>
            {block({ kind: "calendar" })}
            <Wire />
          </>
        ) : null}
        {plan.question ? (
          <>
            {block({ kind: "question" })}
            <Wire />
          </>
        ) : null}
        {plan.webhooks.map((_, index) => (
          <Frag key={`webhook-${index}`}>
            {block({ kind: "webhook", index })}
            <Wire />
          </Frag>
        ))}
        {plan.menu ? (
          <>
            {block({ kind: "menu" })}
            <Wire />
          </>
        ) : null}
        <li className="cm-then-label" aria-hidden="true">
          Then
        </li>
        {block(
          { kind: "then" },
          <div className="cm-switch" role="group" aria-label="How the call ends">
            <button type="button" aria-pressed={plan.ai} disabled={!editable || !hasAgent} onClick={() => update((value) => ({ ...value, ai: true }))}>
              <Sparkles aria-hidden="true" /> Talk to AI
            </button>
            <button type="button" aria-pressed={!plan.ai} disabled={!editable} onClick={() => update((value) => ({ ...value, ai: false }))}>
              <PhoneOff aria-hidden="true" /> Hang up
            </button>
          </div>,
        )}
        <li className="cm-ends">
          <span>Call ends · runs after hang-up</span>
          {afterSent && plan.after.length < 4 ? <PlusIcon label="Add a text after the call" disabled={!editable} onClick={() => add("after")} /> : null}
        </li>
        {!afterSent ? (
          <li className="hint cm-ends-note">
            {plan.after.length > 0 ? "Texts after the call only go out after Talk to AI, so these are kept but not sent." : "Texts after the call go out after Talk to AI."}
          </li>
        ) : null}
        {plan.after.map((_, index) => (
          <Frag key={`after-${index}`}>
            {index > 0 ? <Wire /> : null}
            {block({ kind: "after", index })}
          </Frag>
        ))}
      </ol>

      <div className="cm-add">
        <Button ref={addButton} variant="outline" className="cm-add-btn" aria-expanded={adding} disabled={!editable} onClick={() => setAdding((value) => !value)}>
          <Plus aria-hidden="true" /> Add a step
        </Button>
        <p className="hint">Each step goes into its set place in the call. The order is fixed for now.</p>
        {adding && editable ? (
          <AddMenu
            plan={plan}
            hasAgent={hasAgent}
            onPick={(choice) => add(choice)}
            onClose={() => {
              setAdding(false);
              addButton.current?.focus();
            }}
          />
        ) : null}
      </div>

      {others.length > 0 ? (
        <WhoGetsDialog
          open={confirming}
          phone={phone}
          others={others}
          applying={busy}
          forkAvailable={load.status === "ready" && load.snapshot.flowFork === true && port.forkFlow !== undefined}
          inCallNote="It applies from the next call. A call in progress keeps the flow it started with."
          onJust={() => void publish("just")}
          onAll={() => void publish("all")}
          onCancel={() => setConfirming(false)}
        />
      ) : null}

      <Dialog open={blocker.state === "blocked"} onOpenChange={(value) => (value ? undefined : blocker.reset?.())}>
        <DialogContent>
          <DialogTitle>{busy ? "Still saving" : "Leave without saving?"}</DialogTitle>
          <DialogDescription>
            {busy
              ? "Your changes are being saved. Leaving now means you won't see whether it worked."
              : `You have ${count} unsaved ${count === 1 ? "change" : "changes"} to this call. Leaving throws ${count === 1 ? "it" : "them"} away.`}
          </DialogDescription>
          <div className="dialog-actions">
            <Button variant="outline" onClick={() => blocker.reset?.()}>
              {busy ? "Stay" : "Keep editing"}
            </Button>
            <Button className="yy-primary" onClick={() => blocker.proceed?.()}>
              {busy ? "Leave anyway" : "Leave without saving"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function Frag({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

function Wire() {
  return <li className="cm-wire" aria-hidden="true" />;
}

function PlusIcon({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="cm-plus" aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      <Plus aria-hidden="true" />
    </button>
  );
}

function PlusButton(props: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <li className="cm-wire cm-wire-plus">
      <PlusIcon {...props} />
    </li>
  );
}

function AddMenu({ plan, hasAgent, onPick, onClose }: { plan: CallPlan; hasAgent: boolean; onPick: (choice: AddChoice) => void; onClose: () => void }) {
  const groups = addOptions(plan, hasAgent);
  const row = (option: AddOption) => (
    <li key={option.choice}>
      <button type="button" className="cm-add-row" disabled={option.blocked !== null} onClick={() => onPick(option.choice)}>
        <strong>{option.label}</strong>
        <span className="hint">{option.blocked ?? option.note}</span>
      </button>
    </li>
  );
  return (
    <div className="cm-add-menu" role="group" aria-label="Add a step" onKeyDown={(event) => (event.key === "Escape" ? onClose() : undefined)}>
      <p className="cm-kicker">Heard on the call</p>
      <ul>{groups.heard.map(row)}</ul>
      <p className="cm-kicker">Silent</p>
      <ul>{groups.silent.map(row)}</ul>
    </div>
  );
}

interface BlockProps {
  refBlock: BlockRef;
  plan: CallPlan;
  saved: CallPlan;
  selected: BlockRef | null;
  flash: Flash | null;
  editable: boolean;
  ids: string;
  aiSettingsTo: string | null;
  /** The Talk to AI step's id, so the AI settings page can hand focus back to the Then block. */
  agentId: string | null;
  /** The personal agents a menu key can take a message for or connect to, once read, and the phone this map is of. */
  agents: PersonalAgentsResult | null;
  kitId: string;
  extra?: ReactNode;
  open: (ref: BlockRef) => void;
  update: (next: (value: CallPlan) => CallPlan) => void;
  remove: (ref: BlockRef) => void;
  moveSay: (index: number, by: -1 | 1) => void;
  onFlashEnd: () => void;
}

/** What a block says about itself, closed: a title, the words it uses, and a line of detail. */
function summary(ref: BlockRef, plan: CallPlan, agents: PersonalAgentsResult | null, kitId: string): { title: string; quote: string | null; detail: string | null; extraNote?: string } {
  switch (ref.kind) {
    case "before":
    case "after": {
      const item = plan[ref.kind][ref.index]!;
      const when = ref.kind === "before" ? "as the call connects" : "after the call";
      return { title: "Send a text", quote: item.text.trim() || null, detail: item.to.trim() ? `To ${item.to.trim()} · ${when}` : `No number yet · ${when}` };
    }
    case "say":
      return { title: blockName(ref, plan), quote: plan.says[ref.index]!.trim() || null, detail: null };
    case "calendar": {
      const calendar = plan.calendar!;
      const days = CALENDAR_DAYS.find((item) => item.days === calendar.days)?.label ?? `${calendar.days} days`;
      const what = calendar.details.map((detail) => DETAIL_LABEL[detail].toLowerCase().replace(" (notes)", "")).join(", ");
      return {
        title: "Read my calendar",
        quote: `${days}, ${calendar.events === "all" ? "every event" : "only the next event"}`,
        detail: `${what || "nothing chosen"} · ${calendar.deliver === "ai" && plan.ai ? "handed to the AI" : "read out loud"}`,
      };
    }
    case "question": {
      const question = plan.question!;
      const how = question.input === "dtmf" ? `Keypad, ${question.maxDigits} ${question.maxDigits === 1 ? "key" : "keys"}` : "Spoken answer";
      const thanks = plan.thanks.filter((item) => item.trim()).map((item) => `“${item.trim()}”`);
      return {
        title: "Ask a question",
        quote: question.prompt.trim() || null,
        detail: `${how} · waits ${Number.isNaN(question.waitSeconds) ? "?" : question.waitSeconds} seconds${thanks.length > 0 ? ` · then says ${thanks.join(" ")}` : ""}`,
        extraNote: "No answer? The call carries on.",
      };
    }
    case "webhook": {
      const address = plan.webhooks[ref.index]!;
      return {
        title: "Send to a webhook",
        quote: address.trim() ? hostOf(address) : null,
        detail: plan.question ? "Sends the answer" : "Posts as the call connects",
      };
    }
    case "menu": {
      const menu = plan.menu!;
      const blocked = menu.keys.flatMap(({ key, action }) => {
        const why = (action.does === "message" || action.does === "connect") && action.agentId ? agentBlocked(action, agents, kitId) : null;
        return why ? [`Key ${key}: ${why}`] : [];
      });
      return {
        title: "Keypad menu",
        quote: menu.prompt.trim() || null,
        detail: menu.keys.map(({ key, action }) => `${key}: ${keyDoes(action, agents)}`).join(" · ") || "No keys yet",
        extraNote: blocked.length > 0 ? blocked.join(" ") : "No key pressed? The call carries on.",
      };
    }
    case "then":
      return plan.ai
        ? { title: "Talk to AI", quote: plan.prompt?.trim() || null, detail: "The AI talks with the caller until they hang up" }
        : { title: "Hang up", quote: null, detail: "The call ends once everything above has been said" };
  }
}

/** What a menu key does, in a few words. */
function keyDoes(action: MenuAction, agents: PersonalAgentsResult | null): string {
  if (action.does === "webhook") return action.address.trim() ? `webhook to ${hostOf(action.address)}` : "webhook";
  if (action.does === "say") return "says something";
  const name = agents?.ok ? agents.agents.find((agent) => agent.agentId === action.agentId)?.name : undefined;
  return `${action.does === "connect" ? "connects to" : "message for"} ${name ?? "an agent"}${action.requirePin ? ", with the PIN" : ""}`;
}

function MapBlock({ refBlock: ref, plan, saved, selected, flash, editable, ids, aiSettingsTo, agentId, agents, kitId, extra, open, update, remove, moveSay, onFlashEnd }: BlockProps) {
  const key = blockKey(ref);
  const isOpen = sameBlock(selected, ref);
  const edited = blockEdited(ref, saved, plan);
  const info = summary(ref, plan, agents, kitId);
  const panelId = `${ids}-${key}-panel`;
  const main = useRef<HTMLButtonElement>(null);
  const flashing = flash?.key === key;
  const placeholder = ref.kind === "then" ? "No instructions yet" : ref.kind === "say" ? "Nothing to say yet" : "Not filled in yet";
  const unsent = ref.kind === "after" && !(plan.ai && saved.prompt !== null);
  return (
    <li
      // Two names for the same highlight, swapped on each request, so the same block can be highlighted again.
      className={`cm-block cm-kind-${ref.kind}${isOpen ? " is-open" : ""}${flashing ? ` is-flash is-flash-${(flash?.seq ?? 0) % 2}` : ""}${unsent ? " is-unsent" : ""}`}
      data-block={key}
      onAnimationEnd={flashing ? onFlashEnd : undefined}
    >
      <div className="cm-card">
        <button
          ref={main}
          id={ref.kind === "then" && agentId ? `edit-${agentId}` : undefined}
          type="button"
          className="cm-card-main"
          aria-expanded={isOpen}
          aria-controls={isOpen ? panelId : undefined}
          onClick={() => open(ref)}
        >
          <span className={`cm-icon cm-icon-${ref.kind}`}>{ref.kind === "then" && !plan.ai ? <PhoneOff aria-hidden="true" /> : ICON[ref.kind]}</span>
          <span className="cm-card-text">
            <span className="cm-card-title">
              {info.title}
              {edited ? <span className="cm-chip cm-chip-edited">Edited</span> : null}
            </span>
            {ref.kind === "then" && !plan.ai ? null : (
              <span className={info.quote ? "cm-quote" : "cm-quote cm-quote-empty"}>
                {info.quote ? (ref.kind === "webhook" || ref.kind === "calendar" ? info.quote : `“${info.quote}”`) : placeholder}
              </span>
            )}
            {info.detail ? <span className="cm-detail">{info.detail}</span> : null}
            {info.extraNote ? <span className="cm-detail cm-carry">{info.extraNote}</span> : null}
          </span>
        </button>
        {extra ? <div className="cm-card-extra">{extra}</div> : null}
      </div>
      {isOpen ? (
        <div className="cm-panel" id={panelId} role="group" aria-label={`Change ${blockName(ref, plan).toLowerCase()}`} tabIndex={-1}>
          <BlockEditor refBlock={ref} plan={plan} editable={editable} ids={`${ids}-${key}`} aiSettingsTo={aiSettingsTo} agents={agents} kitId={kitId} focusSeq={flashing ? flash?.seq ?? 0 : 0} update={update} />
          <div className="cm-panel-foot">
            {ref.kind === "say" ? (
              <span className="cm-move">
                <Button variant="outline" disabled={!editable || ref.index === 0} onClick={() => moveSay(ref.index, -1)}>
                  Move up
                </Button>
                <Button variant="outline" disabled={!editable || ref.index === plan.says.length - 1} onClick={() => moveSay(ref.index, 1)}>
                  Move down
                </Button>
              </span>
            ) : null}
            {ref.kind !== "then" ? (
              <Button variant="outline" disabled={!editable} onClick={() => remove(ref)}>
                Remove this step
              </Button>
            ) : null}
            <Button
              variant="outline"
              onClick={() => {
                open(ref);
                main.current?.focus();
              }}
            >
              Close
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function TextFields({ ids, item, editable, onChange }: { ids: string; item: FlowText; editable: boolean; onChange: (patch: Partial<FlowText>) => void }) {
  return (
    <>
      <Label htmlFor={`${ids}-to`}>To</Label>
      <Input
        id={`${ids}-to`}
        type="tel"
        className="field-control"
        value={item.to}
        maxLength={24}
        placeholder="+15551234567"
        autoComplete="off"
        readOnly={!editable}
        onChange={(event) => onChange({ to: event.target.value })}
      />
      <Label htmlFor={`${ids}-text`}>Message</Label>
      <textarea
        id={`${ids}-text`}
        className="field-control"
        value={item.text}
        maxLength={TEXT_MAX}
        readOnly={!editable}
        onChange={(event) => onChange({ text: event.target.value })}
      />
      <p className="hint">Sent through the Twilio account on the Integrations page. Emergency numbers are never texted.</p>
    </>
  );
}

function BlockEditor({
  refBlock: ref,
  plan,
  editable,
  ids,
  aiSettingsTo,
  agents,
  kitId,
  focusSeq,
  update,
}: {
  refBlock: BlockRef;
  plan: CallPlan;
  editable: boolean;
  ids: string;
  aiSettingsTo: string | null;
  agents: PersonalAgentsResult | null;
  kitId: string;
  /** Changes when this block is pointed at again (a save found a problem here), so its first field takes focus again. */
  focusSeq: number;
  update: (next: (value: CallPlan) => CallPlan) => void;
}) {
  const first = useRef<HTMLElement | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    // Focus on opening, and again only when a save points here again; never when a highlight ends (focusSeq back to 0).
    if (!mounted.current || focusSeq !== 0) first.current?.focus();
    mounted.current = true;
  }, [focusSeq]);
  const focusFirst = (element: HTMLElement | null) => {
    if (!first.current) first.current = element;
  };

  switch (ref.kind) {
    case "before":
    case "after": {
      const side = ref.kind;
      return (
        <div className="cm-fields" ref={(element) => focusFirst(element?.querySelector("input") ?? null)}>
          <TextFields
            ids={ids}
            item={plan[side][ref.index]!}
            editable={editable}
            onChange={(patch) => update((value) => ({ ...value, [side]: value[side].map((item, at) => (at === ref.index ? { ...item, ...patch } : item)) }))}
          />
        </div>
      );
    }
    case "say": {
      const words = plan.says[ref.index]!;
      return (
        <div className="cm-fields">
          <Label htmlFor={`${ids}-text`}>What the phone says</Label>
          <textarea
            ref={focusFirst}
            id={`${ids}-text`}
            className="field-control"
            value={words}
            maxLength={SAY_MAX}
            readOnly={!editable}
            placeholder="Good morning! It's time to get up."
            onChange={(event) => update((value) => ({ ...value, says: value.says.map((item, at) => (at === ref.index ? event.target.value : item)) }))}
          />
          <p className="hint">
            {[...words].length} of {SAY_MAX} characters · {plan.says.length} of {SAYS_MAX} messages used. Spoken in a natural voice made on your own Cloudflare
            account.
          </p>
        </div>
      );
    }
    case "calendar":
      return <CalendarEditor ids={ids} calendar={plan.calendar!} ai={plan.ai} editable={editable} focusFirst={focusFirst} update={update} />;
    case "question":
      return <QuestionEditor ids={ids} question={plan.question!} thanks={plan.thanks} editable={editable} focusFirst={focusFirst} update={update} />;
    case "webhook":
      return (
        <div className="cm-fields" ref={(element) => focusFirst(element?.querySelector("input") ?? null)}>
          <Label htmlFor={`${ids}-address`}>Address</Label>
          <Input
            id={`${ids}-address`}
            type="url"
            className="field-control"
            value={plan.webhooks[ref.index]!}
            maxLength={500}
            readOnly={!editable}
            placeholder="https://maker.ifttt.com/trigger/workout/json/with/key/…"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => update((value) => ({ ...value, webhooks: value.webhooks.map((item, at) => (at === ref.index ? event.target.value : item)) }))}
          />
          <p className="hint">
            Gets a POST with the call&apos;s answers as JSON, {plan.question ? "right after the answer" : "as the call connects"}. The newest answer is also in
            value1, so an IFTTT Webhooks applet can use it as it is.
          </p>
        </div>
      );
    case "menu":
      return <MenuEditor ids={ids} menu={plan.menu!} agents={agents} kitId={kitId} editable={editable} focusFirst={focusFirst} update={update} />;
    case "then":
      return <ThenEditor ids={ids} plan={plan} editable={editable} aiSettingsTo={aiSettingsTo} focusFirst={focusFirst} update={update} />;
  }
}

function ThenEditor({
  ids,
  plan,
  editable,
  aiSettingsTo,
  focusFirst,
  update,
}: {
  ids: string;
  plan: CallPlan;
  aiSettingsTo: string | null;
  editable: boolean;
  focusFirst: (element: HTMLElement | null) => void;
  update: (next: (value: CallPlan) => CallPlan) => void;
}) {
  if (!plan.ai) {
    return (
      <div className="cm-fields">
        <p>The call ends once everything above has been said.</p>
        {plan.prompt !== null ? <p className="hint">The AI&apos;s instructions are kept, unused, so you can switch Talk to AI back on.</p> : <p className="hint">This flow has no Talk to AI step.</p>}
      </div>
    );
  }
  return (
    <div className="cm-fields">
      <Label htmlFor={`${ids}-prompt`}>What the AI should do</Label>
      <textarea
        ref={focusFirst}
        id={`${ids}-prompt`}
        className="field-control cm-prompt"
        value={plan.prompt ?? ""}
        readOnly={!editable || plan.prompt === null}
        onChange={(event) => update((value) => ({ ...value, prompt: event.target.value }))}
      />
      <p className="hint">
        The AI talks with the caller until they hang up.{" "}
        {aiSettingsTo ? (
          <Link className="tap-link" to={aiSettingsTo}>
            Voice, language, AI and computer actions
          </Link>
        ) : null}
      </p>
    </div>
  );
}

function CalendarEditor({
  ids,
  calendar,
  ai,
  editable,
  focusFirst,
  update,
}: {
  ids: string;
  calendar: CalendarSettings;
  ai: boolean;
  editable: boolean;
  focusFirst: (element: HTMLElement | null) => void;
  update: (next: (value: CallPlan) => CallPlan) => void;
}) {
  const edit = (patch: Partial<CalendarSettings>) => update((value) => (value.calendar ? { ...value, calendar: { ...value.calendar, ...patch } } : value));
  const toggle = (detail: CalendarDetail, on: boolean) =>
    update((value) => {
      if (!value.calendar) return value;
      const chosen = new Set(value.calendar.details);
      if (on) chosen.add(detail);
      else chosen.delete(detail);
      return { ...value, calendar: { ...value.calendar, details: CALENDAR_DETAILS.filter((item) => chosen.has(item)) } };
    });
  return (
    <fieldset className="cm-fields" disabled={!editable}>
      <Label htmlFor={`${ids}-days`}>Days</Label>
      <select ref={focusFirst} id={`${ids}-days`} className="field-control" value={calendar.days} onChange={(event) => edit({ days: Number(event.target.value) })}>
        {CALENDAR_DAYS.map((item) => (
          <option key={item.days} value={item.days}>
            {item.label}
          </option>
        ))}
      </select>
      <div role="radiogroup" aria-label="Which events" className="cm-choices">
        <label>
          <input type="radio" name={`${ids}-events`} checked={calendar.events === "all"} onChange={() => edit({ events: "all" })} /> Every event
        </label>
        <label>
          <input type="radio" name={`${ids}-events`} checked={calendar.events === "next"} onChange={() => edit({ events: "next" })} /> Only the next one
        </label>
      </div>
      <div role="group" aria-label="What to read about each event" className="cm-choices">
        <span className="hint">Read about each event:</span>
        {CALENDAR_DETAILS.map((detail) => (
          <label key={detail}>
            <input type="checkbox" checked={calendar.details.includes(detail)} onChange={(event) => toggle(detail, event.target.checked)} /> {DETAIL_LABEL[detail]}
          </label>
        ))}
      </div>
      {ai ? (
        <div role="radiogroup" aria-label="How the calendar is used" className="cm-choices">
          <label>
            <input type="radio" name={`${ids}-deliver`} checked={calendar.deliver === "say"} onChange={() => edit({ deliver: "say" })} /> Read it out, then Talk to AI
          </label>
          <label>
            <input type="radio" name={`${ids}-deliver`} checked={calendar.deliver === "ai"} onChange={() => edit({ deliver: "ai" })} /> Let the AI talk me through it
          </label>
        </div>
      ) : null}
      <Label htmlFor={`${ids}-id`}>Calendar</Label>
      <Input
        id={`${ids}-id`}
        className="field-control"
        value={calendar.calendarId}
        maxLength={300}
        autoComplete="off"
        aria-describedby={`${ids}-id-hint`}
        onChange={(event) => edit({ calendarId: event.target.value })}
      />
      <p id={`${ids}-id-hint`} className="hint">
        primary is your own calendar. For another one, paste its Calendar ID from Google Calendar, Settings, Integrate calendar. Events are read fresh each call and are not kept by this step. They may be passed to the AI provider, and a
        recorded call can contain them.
      </p>
    </fieldset>
  );
}

/** A number field's value while it is typed: an empty box stays empty instead of jumping to 0. */
function numberOf(text: string): number {
  return text.trim() === "" ? Number.NaN : Number(text);
}

function numberText(value: number): string | number {
  return Number.isNaN(value) ? "" : value;
}

function QuestionEditor({
  ids,
  question,
  thanks,
  editable,
  focusFirst,
  update,
}: {
  ids: string;
  question: FlowQuestion;
  thanks: string[];
  editable: boolean;
  focusFirst: (element: HTMLElement | null) => void;
  update: (next: (value: CallPlan) => CallPlan) => void;
}) {
  const edit = (patch: Partial<FlowQuestion>) => update((value) => (value.question ? { ...value, question: { ...value.question, ...patch } } : value));
  return (
    <div className="cm-fields">
      <Label htmlFor={`${ids}-prompt`}>Question</Label>
      <textarea
        ref={focusFirst}
        id={`${ids}-prompt`}
        className="field-control"
        value={question.prompt}
        maxLength={SAY_MAX}
        readOnly={!editable}
        placeholder="How was the workout? Press 1 to 9."
        onChange={(event) => edit({ prompt: event.target.value })}
      />
      <fieldset className="cm-choices" disabled={!editable}>
        <legend>Answer with</legend>
        <label>
          <input type="radio" name={`${ids}-input`} checked={question.input === "dtmf"} onChange={() => edit({ input: "dtmf" })} /> The keypad
        </label>
        <label>
          <input
            type="radio"
            name={`${ids}-input`}
            checked={question.input === "speech"}
            onChange={() => edit({ input: "speech", waitSeconds: Math.min(question.waitSeconds, WAIT_MAX.speech) })}
          />{" "}
          A spoken reply
        </label>
      </fieldset>
      <div className="cm-pair">
        {question.input === "dtmf" ? (
          <div>
            <Label htmlFor={`${ids}-digits`}>Keys to take</Label>
            <Input
              id={`${ids}-digits`}
              type="number"
              min={1}
              max={16}
              className="field-control"
              value={numberText(question.maxDigits)}
              readOnly={!editable}
              onChange={(event) => edit({ maxDigits: numberOf(event.target.value) })}
            />
          </div>
        ) : null}
        <div>
          <Label htmlFor={`${ids}-wait`}>Wait up to (seconds)</Label>
          <Input
            id={`${ids}-wait`}
            type="number"
            min={1}
            max={WAIT_MAX[question.input]}
            className="field-control"
            value={numberText(question.waitSeconds)}
            readOnly={!editable}
            onChange={(event) => edit({ waitSeconds: numberOf(event.target.value) })}
          />
        </div>
      </div>
      <p className="hint">
        {question.input === "dtmf" ? "The answer ends at this many keys, or sooner when # is pressed." : "The reply ends when the caller stops talking."} If nobody
        answers, the call carries on.
      </p>
      {thanks.map((item, index) => (
        <div key={index} className="cm-thanks">
          <Label htmlFor={`${ids}-thanks-${index}`}>After the answer, say{thanks.length > 1 ? ` (${index + 1})` : ""}</Label>
          <textarea
            id={`${ids}-thanks-${index}`}
            className="field-control"
            value={item}
            maxLength={SAY_MAX}
            readOnly={!editable}
            placeholder="Thanks, got it."
            onChange={(event) => update((value) => ({ ...value, thanks: value.thanks.map((old, at) => (at === index ? event.target.value : old)) }))}
          />
          <Button
            variant="outline"
            disabled={!editable}
            onClick={(event) => {
              // The button goes away with the reply, so focus stays in this step's panel.
              (event.currentTarget.closest(".cm-panel") as HTMLElement | null)?.focus();
              update((value) => ({ ...value, thanks: value.thanks.filter((_, at) => at !== index) }));
            }}
          >
            Remove this reply
          </Button>
        </div>
      ))}
      {thanks.length < THANKS_MAX ? (
        <Button variant="outline" disabled={!editable} onClick={() => update((value) => ({ ...value, thanks: [...value.thanks, ""] }))}>
          {thanks.length === 0 ? "Say something after the answer" : "Say something else after the answer"}
        </Button>
      ) : null}
      <Label htmlFor={`${ids}-label`}>Name (sent with the answer)</Label>
      <Input
        id={`${ids}-label`}
        className="field-control"
        value={question.label}
        maxLength={LABEL_MAX}
        readOnly={!editable}
        placeholder="Workout rating"
        autoComplete="off"
        onChange={(event) => edit({ label: event.target.value })}
      />
    </div>
  );
}

function MenuEditor({
  ids,
  menu,
  agents,
  kitId,
  editable,
  focusFirst,
  update,
}: {
  ids: string;
  menu: FlowMenu;
  agents: PersonalAgentsResult | null;
  kitId: string;
  editable: boolean;
  focusFirst: (element: HTMLElement | null) => void;
  update: (next: (value: CallPlan) => CallPlan) => void;
}) {
  const edit = (next: (menu: FlowMenu) => FlowMenu) => update((value) => (value.menu ? { ...value, menu: next(value.menu) } : value));
  const editKey = (index: number, patch: Partial<FlowMenu["keys"][number]>) =>
    edit((value) => ({ ...value, keys: value.keys.map((item, at) => (at === index ? { ...item, ...patch } : item)) }));
  const free = MENU_KEYS.find((key) => !menu.keys.some((item) => item.key === key));
  return (
    <div className="cm-fields">
      <Label htmlFor={`${ids}-prompt`}>What the phone says</Label>
      <textarea
        ref={focusFirst}
        id={`${ids}-prompt`}
        className="field-control"
        value={menu.prompt}
        maxLength={SAY_MAX}
        readOnly={!editable}
        placeholder="Press 1 to start my assistant, or 2 to leave it a message."
        onChange={(event) => edit((value) => ({ ...value, prompt: event.target.value }))}
      />
      {menu.keys.map(({ key, action }, index) => (
        <fieldset key={index} className="cm-key" disabled={!editable}>
          <legend>Key {key}</legend>
          <div className="cm-pair">
            <div>
              <Label htmlFor={`${ids}-key-${index}`}>Key</Label>
              <select id={`${ids}-key-${index}`} className="field-control" value={key} onChange={(event) => editKey(index, { key: event.target.value })}>
                {MENU_KEYS.map((item) => (
                  <option key={item} value={item} disabled={item !== key && menu.keys.some((other) => other.key === item)}>
                    {item}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor={`${ids}-does-${index}`}>What it does</Label>
              <select
                id={`${ids}-does-${index}`}
                className="field-control"
                value={action.does}
                onChange={(event) => editKey(index, { action: NEW_ACTION[event.target.value as MenuAction["does"]] })}
              >
                <option value="webhook">Send to a webhook</option>
                <option value="connect">Connect to my agent</option>
                <option value="message">Leave a message</option>
                <option value="say">Say something</option>
              </select>
            </div>
          </div>
          {action.does === "webhook" ? (
            <>
              <Label htmlFor={`${ids}-address-${index}`}>Address</Label>
              <Input
                id={`${ids}-address-${index}`}
                type="url"
                className="field-control"
                value={action.address}
                maxLength={500}
                placeholder="https://"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => editKey(index, { action: { ...action, address: event.target.value } })}
              />
            </>
          ) : action.does === "message" || action.does === "connect" ? (
            <AgentFields ids={`${ids}-agent-${index}`} value={action} agents={agents} kitId={kitId} onChange={(next) => editKey(index, { action: next })} />
          ) : (
            <>
              <Label htmlFor={`${ids}-say-${index}`}>Words</Label>
              <textarea
                id={`${ids}-say-${index}`}
                className="field-control"
                value={action.text}
                maxLength={SAY_MAX}
                onChange={(event) => editKey(index, { action: { ...action, text: event.target.value } })}
              />
            </>
          )}
          <Button
            variant="outline"
            onClick={(event) => {
              // The button goes away with the key, so focus stays in this step's panel.
              (event.currentTarget.closest(".cm-panel") as HTMLElement | null)?.focus();
              edit((value) => ({ ...value, keys: value.keys.filter((_, at) => at !== index) }));
            }}
          >
            Remove key {key}
          </Button>
        </fieldset>
      ))}
      {free ? (
        <Button variant="outline" disabled={!editable} onClick={() => edit((value) => ({ ...value, keys: [...value.keys, { key: free, action: NEW_ACTION.webhook }] }))}>
          Add a key
        </Button>
      ) : null}
      <Label htmlFor={`${ids}-wait`}>Wait up to (seconds)</Label>
      <Input
        id={`${ids}-wait`}
        type="number"
        min={1}
        max={WAIT_MAX.dtmf}
        className="field-control"
        value={numberText(menu.waitSeconds)}
        readOnly={!editable}
        onChange={(event) => edit((value) => ({ ...value, waitSeconds: numberOf(event.target.value) }))}
      />
      <p className="hint">
        The phone listens once it has finished speaking. After a key has done its job, or when nobody presses one, the call carries on to what comes next. A webhook
        gets the key pressed in value1.
      </p>
    </div>
  );
}
