import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { deriveStatus } from "../../../shared/contracts/index";
import { useDashboard } from "@/load-context";
import { mergeObservation, observeAfterLocalHangup } from "@/port/hangup";
import { reachesAgent } from "@/port/agent-reach";
import { emptyLedger } from "@/port/hangup-ledger";
import { presenceLabel } from "@/port/status-label";
import type { DashboardPort, KitMachineState, KitRow } from "@/port/types";
import { PhoneGroup, type GroupNote } from "./group-controls";
import { IdText } from "./id-text";
import { GEMINI_AGE_TERMS, NOT_ADULTS_ONLY_WARNING } from "./add-phone";
import { KitRelink, KitSetupCode } from "./kit-setup-code";
import { KitRename } from "./kit-rename";
import { HandsetArt } from "./quiet-mark";
import { StatusPill } from "./status-pill";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

/** Said wherever recording or a Gemini key is switched on: the post-call transcript pass sends the recording to Google. */
export const GOOGLE_TRANSCRIPT_PASS =
  "If this Worker has a Gemini key, a recorded AI call is also sent to Google after the call for a better transcript, whichever AI provider took the call.";

/** In-memory flow clipboard for the Phones page. Not the system clipboard and not storage. */
export interface FlowClipboard {
  flowId: string;
  revision: number;
  fromKitId: string;
  fromName: string;
}

const PICKUP_FLOW: Record<KitRow["entryType"], string> = {
  agent: "Start a conversation with an AI",
  play: "Play a recorded message",
  gather: "Ask a question",
  branch: "Choose the next step using a rule",
  dial: "Call the configured destination",
  hangup: "End the call",
  text: "Send a text",
  webhook: "Send to a webhook",
  calendar: "Read my calendar",
  agent_message: "Leave a message for an agent",
  connect_agent: "Connect to my agent",
};

export function KitCard({
  kit,
  machine,
  displayNumber,
  mode = "card",
  clipboard = null,
  onGroupNote,
  onCopyFlow,
  onPasteFlow,
  onClearCopy,
}: {
  kit: KitRow;
  machine: KitMachineState;
  port: DashboardPort;
  /** `page` is the phone's own page: the list chrome stays on the phones list. */
  mode?: "card" | "page";
  /** Display-only "No. 01". Omitted when the card is rendered outside the phones list. */
  displayNumber?: number;
  clipboard?: FlowClipboard | null;
  /** Where the result of moving this phone to another group is announced. */
  onGroupNote?: (note: GroupNote) => void;
  onCopyFlow?: () => void;
  onPasteFlow?: () => void;
  onClearCopy?: () => void;
}) {
  const { hangupLedgerByKit, observedMachineByKit, noteKitObservation, load, port, reload } = useDashboard();
  const { hash } = useLocation();
  const capturePanel = useRef<HTMLDivElement>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  // A link to the recording switch or to the phone's settings scrolls to it and moves focus there.
  useEffect(() => {
    const target =
      hash === `#capture-panel-${kit.kitId}` ? capturePanel.current : hash === `#phone-settings-${kit.kitId}` ? settingsPanel.current : null;
    if (!target) return;
    if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "center" });
    target.focus();
  }, [hash, kit.kitId]);
  const ringAvailable = load.status === "ready" && load.snapshot.ringAvailable === true;
  const [aiNote, setAiNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiOverride, setAiOverride] = useState<boolean | null>(null);
  const [aiAsking, setAiAsking] = useState(false);
  const [termsTicked, setTermsTicked] = useState(false);
  const aiOn = aiOverride ?? kit.ai?.optedIn === true;
  // Every fresh read is the truth again, whether or not it changed the value: `kit` is a new object per read.
  useEffect(() => setAiOverride(null), [kit]);
  const [captureNote, setCaptureNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [captureOverride, setCaptureOverride] = useState<boolean | null>(null);
  const [captureAsking, setCaptureAsking] = useState(false);
  const [noticeTicked, setNoticeTicked] = useState(false);
  const captureOn = captureOverride ?? kit.capture?.enabled === true;
  // Every fresh read is the truth again, whether or not it changed the value: `kit` is a new object per read.
  useEffect(() => setCaptureOverride(null), [kit]);
  const [audienceNote, setAudienceNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [audienceBusy, setAudienceBusy] = useState(false);
  const [audienceOverride, setAudienceOverride] = useState<boolean | null>(null);
  // null means no local change yet. undefined means the read did not report an audience, which is not "not adults-only".
  const adultsOnly = audienceOverride ?? kit.adultsOnly;
  // Every fresh read is the truth again, whether or not it changed the value: `kit` is a new object per read.
  useEffect(() => setAudienceOverride(null), [kit]);
  const ledger = hangupLedgerByKit[kit.kitId] ?? emptyLedger();
  const incoming = mergeObservation(observedMachineByKit[kit.kitId], machine);
  // Nothing calls requestHangup, so the ledger's closedGeneration stays 0.
  // observeAfterLocalHangup still drops a session at or below a payload's lastClosedGeneration.
  // The merged observation is the phone's status. There is no hang-up control.
  const current = observeAfterLocalHangup(ledger.closedGeneration > 0 ? ledger.closedGeneration : null, incoming);
  const status = deriveStatus(current);
  useEffect(() => {
    noteKitObservation(kit.kitId, machine);
  }, [kit.kitId, machine, noteKitObservation]);

  function askCapture() {
    setNoticeTicked(false);
    setCaptureAsking(true);
  }

  /** Off is one press. On goes through the confirm, and is sent only with the notice tick made there. */
  async function sendCapture(enabled: boolean) {
    if (captureBusy || !port.setCapture) return;
    if (enabled && !noticeTicked) return;
    setCaptureBusy(true);
    try {
      const result = await port.setCapture(kit.kitId, {
        enabled,
        noticePosted: enabled && noticeTicked,
      });
      if (result.ok) setCaptureOverride(result.enabled);
      setCaptureNote({ ok: result.ok, text: result.message });
    } catch {
      setCaptureNote({ ok: false, text: "The request failed. The switch may not have changed." });
    } finally {
      setCaptureBusy(false);
      setCaptureAsking(false);
    }
    await reload();
  }

  /**
   * The "Only adults use this phone" mark. It locks and blocks nothing: it only decides whether
   * the AI confirm below adds its warning, so it changes in one press, with no confirm.
   */
  async function sendAudience(wanted: boolean) {
    if (audienceBusy || !port.setAudience) return;
    setAudienceBusy(true);
    try {
      const result = await port.setAudience(kit.kitId, wanted);
      if (result.ok) setAudienceOverride(result.adultsOnly);
      setAudienceNote({ ok: result.ok, text: result.message });
    } catch {
      setAudienceNote({ ok: false, text: "The request failed. It is not known whether the setting changed." });
    } finally {
      setAudienceBusy(false);
    }
    await reload();
  }

  function askAi() {
    if (aiBusy) return;
    setTermsTicked(false);
    setAiAsking(true);
  }

  /** Off is one press. On goes through the confirm, and is sent only with the provider-terms tick made there. */
  async function sendAi(optedIn: boolean) {
    if (aiBusy || !port.setAiOptIn) return;
    if (optedIn && !termsTicked) return;
    setAiBusy(true);
    try {
      const result = await port.setAiOptIn(kit.kitId, optedIn, optedIn && termsTicked);
      if (result.ok) setAiOverride(result.optedIn);
      setAiNote({ ok: result.ok, text: result.message });
    } catch {
      setAiNote({ ok: false, text: "The request failed. It is not known whether the switch changed." });
    } finally {
      setAiBusy(false);
      setAiAsking(false);
    }
    // Read again so the card shows what the Worker holds, as the recording switch does.
    await reload();
  }

  const pinned = current.session?.pinnedFlow ?? null;
  const pinMoved = pinned !== null && (pinned.flowId !== kit.flowId || pinned.revision !== kit.revision);

  /** The flow editor lives on this phone, even when the flow is shared. */
  const flowHref = `/phones/${kit.kitId}/flow`;
  const flowName =
    (load.status === "ready" ? load.snapshot.flows.find((flow) => flow.flowId === kit.flowId)?.name : undefined) ?? "Assigned flow";
  /** Other phones on the same shared flow. An applied edit reaches them too, so the card says so before the edit. */
  const sharedWith =
    load.status === "ready" ? load.snapshot.kits.filter((other) => other.flowId === kit.flowId && other.kitId !== kit.kitId).length : 0;
  /** Whether a call can reach an AI agent step, at pickup or later, on the flow this phone runs. */
  const kitFlow =
    load.status === "ready" ? load.snapshot.flows.find((flow) => flow.flowId === kit.flowId && flow.revision === kit.revision) : undefined;
  const agentAt = kitFlow ? reachesAgent(kitFlow) : kit.entryType === "agent" ? "entry" : null;
  const refused = agentAt === "entry" ? "a pickup is refused" : "its AI agent step is refused";
  /** Only claimed when the adapter reports this phone's AI switch; the same conditions the AI panel below states. */
  const aiRefusal =
    agentAt && kit.ai && port.setAiOptIn
      ? !aiOn
        ? `AI calls are off for this phone, so ${refused}.`
        : !kit.ai.configured
          ? `AI is not set up on the server yet, so ${refused}.`
          : null
      : null;

  const flagLine = [
    kit.ai ? (aiOn ? "AI on" : "AI off") : null,
    kit.capture ? (captureOn ? "Recording on" : "Recording off") : null,
  ].filter((part): part is string => part !== null).join(" · ");

  const onPage = mode === "page";
  return (
    <article className="kit-row qb-tile" style={{ ["--i" as string]: displayNumber ? displayNumber - 1 : 0 }} aria-labelledby={`kit-${kit.kitId}`}>
      {onPage ? <h3 id={`kit-${kit.kitId}`} className="sr-only">{kit.displayName}</h3> : <>
      <div className="qb-tcol">
        <HandsetArt ringing={status === "ringing"} />
        {displayNumber ? <span className="qb-no">No. {String(displayNumber).padStart(2, "0")}</span> : null}
      </div>
      <div className="qb-tbody">
        <h3 id={`kit-${kit.kitId}`} className="kit-name qb-tname" tabIndex={-1}>
          <Link className="kit-name-link" to={flowHref} tabIndex={-1}>
            {kit.displayName}
          </Link>
        </h3>
        <p className="qb-tflow">Plays “{flowName}”</p>
        {flagLine ? <p className="qb-tflags">{flagLine}</p> : null}
        {current.presence === "fresh" ? null : (
          <p className="hint">{current.presence === "never_observed" ? "Not connected yet" : "Not heard from recently"}</p>
        )}
        <div className="qb-trow">
          <StatusPill
            status={status}
            presence={current.presence}
            label={ringAvailable && status === "ringing" ? "Ring offered" : undefined}
          />
          <a className="qb-settings" href={`#phone-settings-${kit.kitId}`} aria-label={`Settings for ${kit.displayName}`}>
            Settings
          </a>
        </div>
      </div>
      </>}
      <div className="kit-main" id={`phone-settings-${kit.kitId}`} tabIndex={-1} ref={settingsPanel}>
        {onPage ? (
          <>
            <p className="eyebrow">When someone picks up</p>
            <p className="flow-summary">{PICKUP_FLOW[kit.entryType]}</p>
            {aiRefusal ? <p className="flow-caveat">{aiRefusal}</p> : null}
          </>
        ) : (
          <div className="assigned-flow">
            <p className="eyebrow">When someone picks up</p>
            <p className="flow-summary">{PICKUP_FLOW[kit.entryType]}</p>
            {aiRefusal ? <p className="flow-caveat">{aiRefusal}</p> : null}
            <p className="hint">
              Configured flow · {flowName}
              {sharedWith > 0 ? ` · shared with ${sharedWith} other ${sharedWith === 1 ? "phone" : "phones"}` : ""}
            </p>
            <Link className="flow-action" aria-label={`Edit flow for ${kit.displayName}`} to={flowHref}>
              Edit flow <span aria-hidden="true">→</span>
            </Link>
          </div>
        )}
        <KitRename kit={kit} />
        <PhoneGroup kit={kit} onNote={onGroupNote} />
        <KitRelink kit={kit} />
        <details className="tech-details">
          <summary><span className="disclosure-mark" aria-hidden="true" />Technical details</summary>
          <p className="hint">Revision {kit.revision}</p>
          <p className="hint">Presence {presenceLabel(current.presence)}</p>
          {kit.firmware ? (
            <p className="hint">
              Firmware {kit.firmware.version ?? "not reported yet"}
              {kit.firmware.version && kit.firmware.reportedAt ? ` · reported ${new Date(kit.firmware.reportedAt).toLocaleString()}` : ""}
            </p>
          ) : null}
          <p><span className="hint">Kit </span><IdText value={kit.kitId} /></p>
          <p><span className="hint">Group </span><IdText value={kit.groupId} /></p>
          <p><span className="hint">Ring policy </span><IdText value={kit.ringPolicy} /></p>
          <p><span className="hint">Flow </span><IdText value={kit.flowId} /></p>
          <p><span className="hint">Entry </span><IdText value={kit.entryStepId} />
            <span className="hint"> · {kit.entryType}{kit.menuOrGreetingBeforeAgent ? "" : " · no greeting or menu before it"}</span>
          </p>
        </details>
        {pinMoved && pinned ? (
          <p className="draft-marker">
            {pinned.flowId === kit.flowId ? (
              <>
                In a call on revision {pinned.revision}. Revision {kit.revision} starts on the next call.
              </>
            ) : (
              <>
                In a call on <IdText value={pinned.flowId} /> revision {pinned.revision}. <IdText value={kit.flowId} /> revision{" "}
                {kit.revision} starts on the next call.
              </>
            )}
          </p>
        ) : null}
        {onCopyFlow || onPasteFlow ? (
          <div className="flow-share">
            {onCopyFlow ? (
              <Button
                id={`copy-flow-${kit.kitId}`}
                variant="outline"
                aria-label={`Copy flow from ${kit.displayName}`}
                aria-describedby={`copy-status-${kit.kitId}`}
                onClick={onCopyFlow}
              >
                Copy flow
              </Button>
            ) : null}
            {clipboard?.fromKitId === kit.kitId && onClearCopy ? (
              <Button
                variant="outline"
                aria-label={`Clear copied flow from ${kit.displayName}`}
                onClick={() => {
                  onClearCopy();
                  document.getElementById(`copy-flow-${kit.kitId}`)?.focus();
                }}
              >
                Clear copied flow
              </Button>
            ) : null}
            {clipboard && clipboard.fromKitId !== kit.kitId && clipboard.flowId !== kit.flowId && onPasteFlow ? (
              <Button
                variant="outline"
                aria-label={`Paste flow from ${clipboard.fromName} onto ${kit.displayName}`}
                onClick={onPasteFlow}
              >
                Paste flow from {clipboard.fromName}
              </Button>
            ) : null}
            <p className="hint" role="status" id={`copy-status-${kit.kitId}`}>
              {clipboard?.fromKitId === kit.kitId
                ? "Ready to paste. Pasting assigns this same shared flow to another phone; nothing is forked."
                : clipboard && clipboard.fromKitId !== kit.kitId && clipboard.flowId === kit.flowId
                  ? `Already uses the flow copied from ${clipboard.fromName}. There is nothing to paste here.`
                  : ""}
            </p>
          </div>
        ) : null}
      </div>
      <div className="ring-panel" id={`phone-settings-controls-${kit.kitId}`}>
        {/* Quiet Bill v9 has no per-phone Ring: that route rings the first idle phone in the group. Ring group is on the header. */}
        <KitSetupCode kit={kit} />
        {kit.adultsOnly !== undefined && port.setAudience ? (
          <div className="audience-panel">
            <p className="dial-confirm">
              <input
                id={`adults-only-${kit.kitId}`}
                type="checkbox"
                checked={adultsOnly === true}
                aria-disabled={audienceBusy}
                aria-busy={audienceBusy}
                aria-describedby={`adults-only-hint-${kit.kitId}`}
                onChange={(event) => void sendAudience(event.target.checked)}
              />{" "}
              <label htmlFor={`adults-only-${kit.kitId}`}>Only adults use this phone</label>
            </p>
            <p className="hint" id={`adults-only-hint-${kit.kitId}`}>
              This changes no switch. It only decides whether turning AI calls on adds a warning about anyone under 18 using it.
            </p>
            <p className={audienceNote && !audienceNote.ok ? "hint" : undefined} role="status">{audienceNote?.text ?? ""}</p>
          </div>
        ) : null}
        {kit.roomFilter?.takesSetting && port.setRoomFilter ? <RoomFilterControl kitId={kit.kitId} filter={kit.roomFilter} /> : null}
        {kit.ai && port.setAiOptIn ? (
          <div className="ai-panel">
            <p className="qb-fixed-model">
              Voice model:{" "}
              {load.status === "ready" && load.snapshot.declaredPairs[0]
                ? `${load.snapshot.declaredPairs[0].providerId} · ${load.snapshot.declaredPairs[0].modelId}`
                : "not declared"}
            </p>
            <p id={`ai-reason-${kit.kitId}`}>
              AI agent calls are <strong>{aiOn ? "on" : "off"}</strong> for this phone.{" "}
              {!kit.ai.configured
                ? "The Worker has no AI provider key yet, so calls will be refused either way."
                : aiOn
                  ? "A call that reaches an Agent step talks to that step’s AI provider on your account."
                  : "A call that reaches an Agent step is refused."}
            </p>
            <Button
              variant="outline"
              aria-describedby={`ai-reason-${kit.kitId}`}
              aria-disabled={aiBusy}
              aria-busy={aiBusy}
              aria-pressed={aiOn}
              onClick={() => (aiOn ? void sendAi(false) : askAi())}
            >
              {aiOn ? "Turn AI calls off" : "Turn AI calls on"}
            </Button>
            <p className={aiNote && !aiNote.ok ? "hint" : undefined} role="status">{aiNote?.text ?? ""}</p>
            <Dialog open={aiAsking} onOpenChange={(open) => (open || aiBusy ? undefined : setAiAsking(false))}>
              <DialogContent>
                <DialogTitle>Turn AI calls on for {kit.displayName}?</DialogTitle>
                <DialogDescription asChild>
                  <div>
                    <p>
                      A call that reaches an Agent step sends callers&apos; voices on this phone to that step&apos;s AI provider
                      (Gemini, OpenAI or xAI), using your own account.
                    </p>
                    <p>
                      {GEMINI_AGE_TERMS} Checking that this fits the people who use this phone is up to you.
                    </p>
                    {adultsOnly === false ? <p>{NOT_ADULTS_ONLY_WARNING}</p> : null}
                  </div>
                </DialogDescription>
                <p className="dial-confirm">
                  <input
                    id={`ai-terms-${kit.kitId}`}
                    type="checkbox"
                    checked={termsTicked}
                    disabled={aiBusy}
                    onChange={(event) => setTermsTicked(event.target.checked)}
                  />{" "}
                  <label htmlFor={`ai-terms-${kit.kitId}`}>
                    I’ve checked my AI provider’s terms for the people who use this phone.
                  </label>
                </p>
                <div className="dialog-actions">
                  <Button variant="outline" disabled={aiBusy} onClick={() => setAiAsking(false)}>
                    Keep AI calls off
                  </Button>
                  <Button disabled={aiBusy || !termsTicked} aria-busy={aiBusy} onClick={() => void sendAi(true)}>
                    {aiBusy ? "Turning on" : "Turn on AI calls"}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        ) : null}
        {kit.capture && port.setCapture ? (
          <div className="capture-panel" id={`capture-panel-${kit.kitId}`} tabIndex={-1} ref={capturePanel}>
            <p id={`capture-reason-${kit.kitId}`}>
              Recording is <strong>{captureOn ? "on" : "off"}</strong> for this phone.{" "}
              {!captureOn
                ? kit.capture.storesCalls
                  ? "Recording stays off until you turn it on for this phone. Calls are not recorded. A call that started while recording was on is still recorded. Calls already recorded are kept for 30 days and come back if recording is turned on again."
                  : "Recording stays off until you turn it on for this phone. Calls are not recorded."
                : kit.capture.storesCalls
                  ? "Calls are recorded with a written transcript of both sides; both are deleted after 30 days."
                  : "This Worker can’t record yet (bucket or migration 0011 missing)."}
            </p>
            <Button
              variant="outline"
              aria-describedby={`capture-reason-${kit.kitId}`}
              aria-disabled={captureBusy}
              aria-busy={captureBusy}
              aria-pressed={captureOn}
              onClick={() => (captureOn ? void sendCapture(false) : askCapture())}
            >
              {captureOn ? "Turn recording off" : "Turn recording on"}
            </Button>
            <p className={captureNote && !captureNote.ok ? "hint" : undefined} role="status">{captureNote?.text ?? ""}</p>
            <Dialog open={captureAsking} onOpenChange={(open) => (open || captureBusy ? undefined : setCaptureAsking(false))}>
              <DialogContent>
                <DialogTitle>Record calls on {kit.displayName}?</DialogTitle>
                <DialogDescription asChild>
                  <div>
                    <p>
                      Put a written notice next to the phone, such as “Calls on this phone are recorded.” Nothing is
                      announced on the call.
                    </p>
                    <p>It starts with the next call. A call in progress is not affected.</p>
                    {kit.capture.storesCalls ? (
                      <p>Calls are recorded with a written transcript of both sides; both are deleted after 30 days.</p>
                    ) : (
                      <p>This Worker can’t record yet (bucket or migration 0011 missing).</p>
                    )}
                    <p>{GOOGLE_TRANSCRIPT_PASS}</p>
                  </div>
                </DialogDescription>
                <p className="dial-confirm">
                  <input
                    id={`capture-notice-${kit.kitId}`}
                    type="checkbox"
                    checked={noticeTicked}
                    disabled={captureBusy}
                    onChange={(event) => setNoticeTicked(event.target.checked)}
                  />{" "}
                  <label htmlFor={`capture-notice-${kit.kitId}`}>I’ve put the notice next to this phone.</label>
                </p>
                <div className="dialog-actions">
                  <Button variant="outline" disabled={captureBusy} onClick={() => setCaptureAsking(false)}>
                    Keep recording off
                  </Button>
                  <Button disabled={captureBusy || !noticeTicked} aria-busy={captureBusy} onClick={() => void sendCapture(true)}>
                    {captureBusy ? "Turning on" : "Turn on recording"}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/**
 * The background noise filter: 0 is off; higher keeps a voice across the room from interrupting the
 * agent and turns the room down more. Saved when the slider is let go (pointer up, a key released, or leaving it), and
 * sent to the phone at once.
 */
function RoomFilterControl({ kitId, filter }: { kitId: string; filter: NonNullable<KitRow["roomFilter"]> }) {
  const { port, reload } = useDashboard();
  const [value, setValue] = useState(filter.strength);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // The strength last saved or read, so letting go without a change sends nothing.
  const saved = useRef(filter.strength);
  const editing = useRef(false);
  // A fresh read is the truth again, unless the slider is being moved.
  useEffect(() => {
    saved.current = filter.strength;
    if (!editing.current) setValue(filter.strength);
  }, [filter.strength]);

  // Saves run one after another, so the last one let go is the one the Worker ends on.
  const queue = useRef<Promise<void>>(Promise.resolve());

  function commit() {
    editing.current = false;
    const strength = value;
    if (strength === saved.current || !port.setRoomFilter) return;
    const before = saved.current;
    saved.current = strength;
    const run = async () => {
      setBusy(true);
      try {
        const result = await port.setRoomFilter!(kitId, strength);
        // Not saved: let the same value be tried again.
        if (!result.ok && saved.current === strength) saved.current = before;
        setNote({ ok: result.ok, text: result.message });
      } catch {
        if (saved.current === strength) saved.current = before;
        setNote({ ok: false, text: "The request failed. It is not known whether the setting changed." });
      } finally {
        setBusy(false);
      }
      await reload();
    };
    queue.current = queue.current.then(run, run);
  }

  const id = `room-filter-${kitId}`;
  return (
    <div className="room-filter-panel">
      <p className="dial-confirm">
        <label htmlFor={id}>Background noise filter</label>{" "}
        <output htmlFor={id}>{value === 0 ? "Off" : value}</output>
      </p>
      <input
        id={id}
        type="range"
        min={0}
        max={100}
        step={5}
        value={value}
        aria-busy={busy}
        aria-describedby={`${id}-hint`}
        onChange={(event) => {
          editing.current = true;
          setValue(Number(event.target.value));
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <p className="hint" id={`${id}-hint`}>
        0 is off. Higher keeps a TV, podcast or other voices in the room from interrupting the AI, and turns them down
        more. Too high and a soft-spoken caller may be turned down too. 50 is the default.
      </p>
      <p className={note && !note.ok ? "hint" : undefined} role="status">{note?.text ?? ""}</p>
    </div>
  );
}
