import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { GROUP_NAME_EMERGENCY_NUMBERS } from "../../../shared/contracts/group";
import { EXPORT_LIMITS } from "../../../shared/contracts/capture";
import type { CallLogEntry, CallSummary, DashboardPort, KitRow } from "@/port/types";
import { ONE_CALL_SAVED, selectedSaved, useZipSaver } from "./call-downloads";
import { CallPlayback } from "./call-playback";
import { clock } from "./call-player";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

/** How long the Worker keeps a recording, from the end of the call. */
export const RECORDINGS_KEPT_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why a call in the log has nothing to play. */
export type NotRecordedReason = "Nothing to record" | "No recording" | "Not saved" | "Deleted" | "Saved, but recording is off";

/**
 * Whether the Worker could have recorded this call. It records a call that was answered and became a session: an AI
 * call, or a ring between phones in either direction. A missed, refused or failed call, a non-agent pickup, and an
 * emergency refusal have no audio to keep.
 */
export function couldBeRecorded(call: CallLogEntry): boolean {
  return call.outcome === "answered" && (call.kind === "ai" || call.kind === "in_network");
}

/**
 * Why this call has no recording to play. For a call that could have been recorded and has none, the Worker keeps no
 * trace of why: recording off, a recording deleted, and a call that ended before any audio all look the same, so the
 * row says "No recording". `notSaved` comes from a Worker that reports a recording that failed to save.
 */
export function notRecordedReason(call: CallLogEntry, deleted: boolean, recordingOn = true): NotRecordedReason {
  if (deleted) return "Deleted";
  if (call.recording && !recordingOn) return "Saved, but recording is off";
  if (call.notSaved === true) return "Not saved";
  if (!couldBeRecorded(call)) return "Nothing to record";
  return "No recording";
}

/** A stored recording that has no call log row (its log write failed, or it predates the call log), as a row. */
function recordingRow(call: CallSummary): CallLogEntry {
  return {
    callId: call.callId,
    startedAt: call.startedAt,
    endedAt: call.startedAt + (call.durationMs ?? 0),
    durationMs: call.durationMs,
    direction: "out",
    kind: "ai",
    otherParty: null,
    outcome: "answered",
    recording: true,
  };
}

type Note = { ok: boolean; text: string };

/**
 * One phone's call log, on the phone's own page: every finished call, recorded or not, newest first. A recorded call
 * has Play, which opens the one call player (`call-player.tsx`) in place, with the transcript, Download and Delete.
 * One call is open at a time. A call with nothing to play says why.
 *
 * Two Worker lists are merged here by call id: the call log (every call, a page at a time) and the phone's stored
 * recordings (each with the day it is deleted). The recordings are read only while the phone's recording is on,
 * because the Worker lists none while it is off.
 */
export function PhoneCallLog({ kit, port }: { kit: KitRow; port: DashboardPort }) {
  const kitId = kit.kitId;
  const recordingOn = kit.capture?.enabled === true && kit.capture.storesCalls === true;
  const [calls, setCalls] = useState<CallLogEntry[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  /** The next page token, read at click time. State is stale until the render after this request. */
  const cursorRef = useRef<string | null>(null);
  const [logNote, setLogNote] = useState<string | null>(null);
  const [paging, setPaging] = useState(false);
  const pagingGuard = useRef(false);
  /** The first row of a page that just arrived, focused once it is on screen. "list" when the page was empty. */
  const focusRow = useRef<string | null>(null);
  /** False once the log has gone away, so a page still in flight cannot land. */
  const alive = useRef(true);
  const [recordings, setRecordings] = useState<Map<string, CallSummary> | null>(null);
  const [recordingsNote, setRecordingsNote] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  /** False when the recordings list says this phone's recording is off, whatever the snapshot read before it said. */
  const [workerRecording, setWorkerRecording] = useState<boolean | null>(null);
  const [deleted, setDeleted] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<"all" | "recorded">("all");
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const [openId, setOpenId] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [live, setLive] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const deleteButton = useRef<HTMLButtonElement | null>(null);
  const deletesInFlight = useRef(0);
  /** After a delete: focus that call's Delete button ("button") or, when the recording is gone, its row ("row"). */
  const focusAfterDelete = useRef<{ callId: string; target: "button" | "row" } | null>(null);
  const save = useZipSaver(port);

  const listCallLog = port.listCallLog?.bind(port);
  const listCalls = port.listCalls?.bind(port);
  const readsRecordings = recordingOn && listCalls !== undefined;

  async function loadPage(nextCursor: string | null, replace: boolean): Promise<number | null> {
    if (!listCallLog) return null;
    setLogNote(null);
    try {
      const result = await listCallLog(kitId, nextCursor);
      if (!alive.current) return null;
      if (result.ok) {
        if (!replace) focusRow.current = result.calls[0]?.callId ?? null;
        setCalls((previous) => (replace || previous === null ? result.calls : [...previous, ...result.calls]));
        cursorRef.current = result.nextCursor;
        setCursor(result.nextCursor);
        return result.calls.length;
      }
      if (replace) setCalls(null);
      setLogNote(result.message);
      return null;
    } catch {
      if (!alive.current) return null;
      if (replace) setCalls(null);
      setLogNote("Could not load the call log. Try again.");
      return null;
    }
  }

  async function loadRecordings(): Promise<Map<string, CallSummary> | null> {
    if (!readsRecordings || !listCalls) return null;
    setRecordingsNote(null);
    try {
      const result = await listCalls(kitId);
      if (!alive.current) return null;
      if (result.ok) {
        const byId = new Map(result.calls.map((call) => [call.callId, call]));
        setRecordings(byId);
        setWorkerRecording(result.recording);
        setTruncated(result.truncated === true);
        setOpenId((current) => (current && byId.has(current) ? current : null));
        setTicked((previous) => new Set([...previous].filter((id) => byId.has(id))));
        return byId;
      }
      setRecordings(null);
      setRecordingsNote(result.message);
      return null;
    } catch {
      if (!alive.current) return null;
      setRecordings(null);
      setRecordingsNote("Could not list recordings. Try again.");
      return null;
    }
  }

  useEffect(() => {
    alive.current = true;
    void loadPage(null, true);
    void loadRecordings();
    return () => {
      alive.current = false;
    };
    // The log is keyed by phone, so this runs once per phone page.
  }, []);

  // The live region is mounted empty and filled after the text is known, so a screen reader hears the change.
  useEffect(() => {
    if (logNote) {
      setLive(logNote);
      return;
    }
    if (calls === null) {
      setLive("Loading call log.");
      return;
    }
    setLive(calls.length === 0 ? "No calls yet." : `${calls.length} ${calls.length === 1 ? "call" : "calls"} in the log.`);
  }, [logNote, calls]);

  useEffect(() => {
    if (focusRow.current === null) return;
    const id = focusRow.current;
    focusRow.current = null;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(id)}"]`);
    (row ?? listRef.current)?.focus();
  }, [calls]);

  // `remove()` commits its list change after it returns. Focus once that commit is on screen.
  useLayoutEffect(() => {
    const after = focusAfterDelete.current;
    if (!after || deletesInFlight.current > 0) return;
    focusAfterDelete.current = null;
    focusDeleteOrRow(after.callId, after.target);
  });

  if (!listCallLog) {
    return (
      <section className="call-log" aria-labelledby={`call-log-title-${kitId}`}>
        <CallLogHeading kit={kit} canChange={port.setCapture !== undefined} />
        <p className="hint">This dashboard cannot read the call log.</p>
      </section>
    );
  }

  function focusDeleteOrRow(callId: string, target: "button" | "row") {
    if (target === "button") {
      const button = deleteButton.current?.isConnected ? deleteButton.current : document.getElementById(deleteId(callId));
      if (button) {
        button.focus();
        return;
      }
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(callId)}"]`);
    if (row) {
      row.focus();
      return;
    }
    // The row is gone from view (the Recorded filter hides a deleted call): the filter chip that is on is always there.
    document.getElementById(filterId(filterRef.current))?.focus();
  }

  function filterId(value: "all" | "recorded") {
    return `call-filter-${value}-${kitId}`;
  }

  function deleteId(callId: string) {
    return `call-delete-${kitId}-${callId}`;
  }

  async function older() {
    const next = cursorRef.current;
    if (pagingGuard.current || !next) return;
    pagingGuard.current = true;
    setPaging(true);
    const added = await loadPage(next, false);
    if (!alive.current) return;
    if (added === 0) focusRow.current = "";
    pagingGuard.current = false;
    setPaging(false);
  }

  const busy = busyId !== null || deletingId !== null || pendingDelete !== null;

  async function run(id: string, work: () => Promise<Parameters<typeof save>[0]>, done: string) {
    if (busy) return;
    setBusyId(id);
    setNote(null);
    try {
      setNote(save(await work(), done));
    } catch {
      setNote({ ok: false, text: "The download failed. Nothing was saved." });
    } finally {
      setBusyId(null);
    }
  }

  function forget(callId: string) {
    // The recordings list keeps the call, so a row that came only from it stays on screen, marked Deleted.
    setDeleted((previous) => new Set(previous).add(callId));
    setOpenId((current) => (current === callId ? null : current));
    setTicked((previous) => {
      const next = new Set(previous);
      next.delete(callId);
      return next;
    });
  }

  function confirmDelete() {
    const id = pendingDelete;
    const remove = port.deleteCall?.bind(port);
    if (!id || !remove || busyId || deletingId || deletesInFlight.current > 0) return;
    deletesInFlight.current += 1;
    setPendingDelete(null);
    setDeletingId(id);
    void remove(id)
      .then(async (result) => {
        let target: "button" | "row" = "button";
        if (result.ok || result.gone === true) {
          forget(id);
          target = "row";
        } else if (result.unknown) {
          const listed = await loadRecordings();
          if (listed && !listed.has(id)) {
            forget(id);
            target = "row";
          }
        }
        setNote({ ok: result.ok, text: result.message });
        focusAfterDelete.current = { callId: id, target };
      })
      .catch(async () => {
        const listed = await loadRecordings();
        let target: "button" | "row" = "button";
        if (listed && !listed.has(id)) {
          forget(id);
          target = "row";
        }
        setNote({ ok: false, text: "The recording may or may not be deleted. The list was reloaded." });
        focusAfterDelete.current = { callId: id, target };
      })
      .finally(() => {
        deletesInFlight.current = Math.max(0, deletesInFlight.current - 1);
        if (deletesInFlight.current === 0) setDeletingId(null);
      });
  }

  const playableNow = recordingOn && workerRecording !== false;
  const logged = calls ?? [];
  const loggedIds = new Set(logged.map((call) => call.callId));
  const oldestLogged = logged.at(-1)?.startedAt;
  /**
   * Recordings with no call log row get their own row: all of them once the log has no more pages or could not be
   * read, and otherwise those inside the span of the pages shown so far.
   */
  const logSettled = (calls !== null && cursor === null) || (calls === null && logNote !== null);
  const recordingOnly = [...(recordings?.values() ?? [])]
    .filter((call) => !loggedIds.has(call.callId))
    .filter((call) => logSettled || (oldestLogged !== undefined && call.startedAt >= oldestLogged))
    .map(recordingRow);
  const onlyRecordingIds = new Set(recordingOnly.map((call) => call.callId));
  const all = mergeNewestFirst(logged, recordingOnly);
  /**
   * A row can be played and downloaded when the recordings list has it. While recording is on, the log's own flag
   * counts too: the list holds the 500 newest, and the two reads can cross a call that was just saved.
   */
  const recordedIds = new Set(
    all
      .filter((call) => !deleted.has(call.callId) && (recordings?.has(call.callId) === true || (playableNow && call.recording)))
      .map((call) => call.callId),
  );
  const shown = filter === "recorded" ? all.filter((call) => recordedIds.has(call.callId)) : all;
  const selectable = shown.filter((call) => recordedIds.has(call.callId));
  const selected = all.filter((call) => recordedIds.has(call.callId) && ticked.has(call.callId)).map((call) => call.callId);
  const allTicked = selectable.length > 0 && selectable.every((call) => ticked.has(call.callId));
  const cap = EXPORT_LIMITS.maxCallsPerZip;
  const overCap = selected.length > cap;
  const canPlay = Boolean(port.readCall && port.callAudioUrl);
  const downloadOne = port.downloadCall?.bind(port);
  const downloadMany = port.downloadCalls?.bind(port);
  const canSelect = downloadMany !== undefined && recordedIds.size > 0;
  const pendingCall = all.find((call) => call.callId === pendingDelete);

  function tick(callId: string, on: boolean) {
    setTicked((previous) => {
      const next = new Set(previous);
      if (on) next.add(callId);
      else next.delete(callId);
      return next;
    });
  }

  function callActions(call: CallLogEntry, label: string, expires: number | undefined, deleteOnly = false): ReactNode {
    return (
      <div className="call-actions">
        {downloadOne && !deleteOnly ? (
          <Button
            variant="outline"
            aria-label={`Download ${label}`}
            aria-disabled={busy}
            aria-busy={busyId === call.callId}
            onClick={() => void run(call.callId, () => downloadOne(call.callId), ONE_CALL_SAVED)}
          >
            {busyId === call.callId ? "Downloading" : "Download"}
          </Button>
        ) : null}
        {port.deleteCall ? (
          <Button
            id={deleteId(call.callId)}
            variant="outline"
            className="call-delete"
            aria-label={`Delete ${label}`}
            aria-disabled={busy}
            onClick={(event) => {
              if (busy || deletesInFlight.current > 0) return;
              deleteButton.current = event.currentTarget;
              setPendingDelete(call.callId);
            }}
          >
            Delete
          </Button>
        ) : null}
        {expires !== undefined ? <span className="hint">Deletes {formatDay(expires)}</span> : null}
      </div>
    );
  }

  return (
    <section className="call-log" aria-labelledby={`call-log-title-${kitId}`}>
      <div className="call-log-head">
        <CallLogHeading kit={kit} canChange={port.setCapture !== undefined} />
        <div className="qb-chips call-filter" role="group" aria-label="Show">
          {(
            [
              ["all", "All calls"],
              ["recorded", "Recorded"],
            ] as const
          ).map(([value, text]) => (
            <button
              key={value}
              id={filterId(value)}
              type="button"
              className={filter === value ? "nav-link active" : "nav-link"}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      <p className="sr-only" aria-live="polite">
        {live}
      </p>
      {logNote || calls === null ? (
        <p aria-hidden="true" className={logNote ? "hint" : undefined}>
          {logNote ?? "Loading call log…"}
        </p>
      ) : null}
      {recordingsNote ? <p className="hint">{recordingsNote}</p> : null}
      <p role="status" className={note && !note.ok ? "hint" : undefined}>
        {note?.text ?? ""}
      </p>
      {calls !== null && all.length === 0 && !logNote ? <p>No calls yet.</p> : null}
      {all.length > 0 && shown.length === 0 ? <p>No recorded calls in this list.</p> : null}
      {shown.length > 0 ? (
        <div className="call-table">
          <div className="call-table-head" aria-hidden="true">
            <span />
            <span>When</span>
            <span>What happened</span>
            <span>Length</span>
            <span>Recording</span>
          </div>
          {canSelect && selectable.length > 0 ? (
            <p className="call-select-all">
              <input
                id={`call-tick-all-${kitId}`}
                type="checkbox"
                checked={allTicked}
                disabled={busy}
                onChange={(event) =>
                  setTicked(event.target.checked ? new Set([...ticked, ...selectable.map((call) => call.callId)]) : new Set())
                }
              />{" "}
              <label htmlFor={`call-tick-all-${kitId}`}>Select all recorded calls</label>
            </p>
          ) : null}
          <ul className="call-rows" aria-label="Call log" tabIndex={-1} ref={listRef}>
            {shown.map((call) => {
              const label = callLabel(call);
              const onlyRecording = onlyRecordingIds.has(call.callId);
              /** Recording is off now, so the Worker will not list or play this call, but it can still delete it. */
              const keptWhileOff = !playableNow && call.recording && !deleted.has(call.callId) && port.deleteCall !== undefined;
              const recorded = recordedIds.has(call.callId);
              const open = recorded && canPlay && openId === call.callId;
              const panel = `call-play-${kitId}-${call.callId}`;
              const expires = recordings?.get(call.callId)?.expiresAt;
              return (
                <li key={call.callId} className="call-row" data-call-row="" data-call-id={call.callId} tabIndex={-1} aria-label={onlyRecording ? recordingSentence(call) : callSentence(call)}>
                  <div className={(recorded && !canPlay) || keptWhileOff ? "call-row-main inline-actions" : "call-row-main"}>
                    <span className="call-pick">
                      {recorded && canSelect ? (
                        <input
                          type="checkbox"
                          aria-label={`Select call ${label}`}
                          checked={ticked.has(call.callId)}
                          disabled={busy}
                          onChange={(event) => tick(call.callId, event.target.checked)}
                        />
                      ) : null}
                    </span>
                    <span className="call-when">
                      <strong>{formatTime(call.startedAt)}</strong>
                      <span>{dayLabel(call.startedAt)}</span>
                    </span>
                    <span className="call-what">
                      {onlyRecording ? (
                        <>
                          <span>Recorded call</span>
                          <span className="call-who">Not in the call log</span>
                        </>
                      ) : (
                        <span>
                          {outcomeLabel(call.outcome)} · {kindLabel(call.kind)}
                        </span>
                      )}
                      {call.kind === "ai" || onlyRecording ? null : (
                        // An AI call's other party is the AI itself, already named on the line above.
                        <span className="call-who">
                          {call.direction === "in" ? "Incoming" : "Outgoing"} · {partyName(call)}
                        </span>
                      )}
                    </span>
                    <span className="call-length">
                      {call.durationMs === null ? (
                        <>
                          <span aria-hidden="true">–</span>
                          <span className="sr-only">Length unknown</span>
                        </>
                      ) : (
                        clock(call.durationMs / 1000)
                      )}
                    </span>
                    <span className="call-rec">
                      {recorded && canPlay ? (
                        <>
                          <Button
                            variant="outline"
                            className={open ? "call-toggle open" : "call-toggle"}
                            aria-label={`${open ? "Close" : "Play"} ${label}`}
                            aria-expanded={open}
                            aria-controls={open ? panel : undefined}
                            onClick={() => setOpenId(open ? null : call.callId)}
                          >
                            {open ? "Close" : "Play"}
                          </Button>
                          {expires !== undefined && !open ? <span className="hint">Deletes {formatDay(expires)}</span> : null}
                        </>
                      ) : recorded ? (
                        callActions(call, label, expires)
                      ) : (
                        <>
                          <span className="call-reason">{notRecordedReason(call, deleted.has(call.callId), playableNow)}</span>
                          {keptWhileOff ? callActions(call, label, undefined, true) : null}
                        </>
                      )}
                    </span>
                  </div>
                  {open ? (
                    <div id={panel} className="call-play-panel">
                      <CallPlayback callId={call.callId} label={label} port={port} actions={callActions(call, label, expires)} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {(canSelect && all.length > 0) || cursor ? (
        <div className="call-list-actions">
          {canSelect ? (
            <Button
              variant="outline"
              aria-disabled={busy || selected.length === 0 || overCap}
              aria-busy={busyId === "bulk"}
              aria-describedby={overCap ? `call-cap-${kitId}` : undefined}
              onClick={() => {
                if (busy || selected.length === 0 || overCap || !downloadMany) return;
                void run("bulk", () => downloadMany(selected), selectedSaved(selected.length));
              }}
            >
              {busyId === "bulk"
                ? "Downloading"
                : selected.length === 0
                  ? "Download selected"
                  : `Download ${selected.length === 1 ? "1 selected call" : `${selected.length} selected calls`}`}
            </Button>
          ) : null}
          {cursor ? (
            // aria-disabled, not disabled, while a request is out: a disabled control drops keyboard focus.
            <Button variant="outline" aria-busy={paging} aria-disabled={paging} onClick={() => void older()}>
              {paging ? "Loading older calls" : "Show older calls"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {canSelect ? (
        <p className="qb-caption">
          A zip holds at most {cap} calls: audio.wav and, when the call has one, transcript.json.
        </p>
      ) : null}
      {overCap ? (
        <p id={`call-cap-${kitId}`} className="hint">
          One download holds at most {cap} calls. Untick {selected.length - cap} to download, or download them in parts.
        </p>
      ) : null}
      {truncated ? <p className="hint">The recordings list holds the 500 newest calls. Older recordings cannot be played here.</p> : null}
      <p className="hint">
        This phone can't call 911 or any emergency number. Emergency on a row means this phone's flow named an
        emergency number, and the Worker refused it.
      </p>
      <Dialog open={pendingDelete !== null} onOpenChange={(next) => (next || deletingId !== null ? undefined : setPendingDelete(null))}>
        <DialogContent
          closeButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // Back to the Delete button that opened this. A confirmed delete moves focus again once it answers.
            if (deleteButton.current?.isConnected) deleteButton.current.focus();
          }}
        >
          <DialogTitle>Delete {pendingCall ? callLabel(pendingCall) : "this recording"}?</DialogTitle>
          <DialogDescription>The audio and the transcript are deleted together. This cannot be undone.</DialogDescription>
          <div className="dialog-actions">
            <Button variant="outline" onClick={() => setPendingDelete(null)}>
              Keep
            </Button>
            <Button onClick={confirmDelete}>Delete recording</Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** "Call log", and whether this phone records and for how long, with a link to the switch in Settings. */
function CallLogHeading({ kit, canChange }: { kit: KitRow; canChange: boolean }) {
  return (
    <div>
      <h2 id={`call-log-title-${kit.kitId}`}>Call log</h2>
      <p className="call-log-recording">
        {kit.capture ? (
          <>
            Recording is <strong>{kit.capture.enabled ? "on" : "off"}</strong> for this phone.{" "}
            {kit.capture.storesCalls ? `Recordings are kept ${RECORDINGS_KEPT_DAYS} days.` : "This Worker can’t store recordings yet."}
          </>
        ) : (
          "This phone has no recording switch."
        )}{" "}
        {kit.capture && canChange ? (
          <Link to={{ pathname: `/phones/${kit.kitId}/settings`, hash: `#capture-panel-${kit.kitId}` }}>Change in Settings</Link>
        ) : null}
      </p>
    </div>
  );
}

const EMERGENCY_WORDS = ["emergency", "pstn", "sos", "police", "ambulance", "fire_dept"];
const PREFIX_EXCLUDED = new Set(["000", "100", "101", "110"]);
const NAME_MAX = 40;

/** Same party rules as the Worker: a name, the last four digits, or unknown. A full number is never shown. */
function maskParty(value: string | null | undefined): { kind: "text"; text: string } | { kind: "number"; last4: string } {
  const unknown = { kind: "text" as const, text: "Unknown" };
  if (typeof value !== "string") return unknown;
  const stripped = asciiDigits(value.replace(/\p{Cf}/gu, "").replace(/[\u0000-\u001f\u007f]/g, "")).trim();
  if (!stripped) return unknown;
  const digits = stripped.replace(/\D/g, "");
  if (isEmergencyDigits(digits)) return unknown;
  const uri = /^(?:sip|sips|tel):/i.test(stripped);
  if (uri && digits.length === 0) return unknown;
  const phonePunctuation = /[+\-().]/.test(stripped);
  const onlyPhoneChars = /^[+\d\s().\-]+$/.test(stripped);
  const looksLikeNumber = uri || onlyPhoneChars || (phonePunctuation && digits.length >= 4) || /^[+\d]/.test(stripped);
  if (looksLikeNumber && digits.length > 0 && digits.length < 4) return unknown;
  if (digits.length >= 5 || (looksLikeNumber && digits.length >= 4)) return { kind: "number", last4: digits.slice(-4) };
  if (stripped.includes("@")) return unknown;
  if (isEmergencyName(stripped)) return unknown;
  const name = [...stripped].slice(0, NAME_MAX).join("").trim();
  return name.length > 0 ? { kind: "text", text: name } : unknown;
}

function partySpoken(call: CallLogEntry): string {
  const masked = maskParty(call.otherParty);
  return masked.kind === "number" ? `ending ${masked.last4}` : masked.text;
}

function partyName(call: CallLogEntry): ReactNode {
  const masked = maskParty(call.otherParty);
  if (masked.kind === "number") {
    return (
      <>
        <span aria-hidden="true">•••</span>
        <span className="sr-only">ending </span>
        {masked.last4}
      </>
    );
  }
  return masked.text;
}

function isEmergencyDigits(digits: string): boolean {
  if (digits.length === 0) return false;
  const codes = GROUP_NAME_EMERGENCY_NUMBERS as readonly string[];
  if (codes.includes(digits)) return true;
  if (digits.length > 6) return false;
  return codes.some((code) => !PREFIX_EXCLUDED.has(code) && digits.endsWith(code) && digits.length - code.length <= 3 && digits.length > code.length);
}

function isEmergencyName(value: string): boolean {
  const tokens = value.toLowerCase().split(/[^a-z]+/).filter((token) => token.length > 0);
  return EMERGENCY_WORDS.some((word) => word.split("_").every((part) => tokens.includes(part)));
}

function asciiDigits(value: string): string {
  let out = "";
  for (const char of value.normalize("NFKC")) {
    if (char >= "0" && char <= "9") {
      out += char;
      continue;
    }
    const code = char.codePointAt(0);
    if (code === undefined || !/\p{Nd}/u.test(char)) {
      out += char;
      continue;
    }
    let start = code;
    while (start > 0 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    const digit = code - start;
    out += digit >= 0 && digit <= 9 ? String(digit) : "";
  }
  return out;
}

export function kindLabel(kind: CallLogEntry["kind"]): string {
  switch (kind) {
    case "ai":
      return "AI";
    case "in_network":
      return "In network";
    case "phone":
      return "Phone";
    case "emergency":
      return "Emergency";
  }
}

export function outcomeLabel(outcome: CallLogEntry["outcome"]): string {
  switch (outcome) {
    case "answered":
      return "Answered";
    case "missed":
      return "Missed";
    case "rejected":
      return "Rejected";
    case "failed":
      return "Failed";
  }
}

/** The log's rows in the Worker's order, with each extra row placed before the first logged call older than it. */
function mergeNewestFirst(logged: CallLogEntry[], extra: CallLogEntry[]): CallLogEntry[] {
  const out: CallLogEntry[] = [];
  const pending = [...extra].sort((a, b) => b.startedAt - a.startedAt);
  for (const call of logged) {
    while (pending.length > 0 && pending[0]!.startedAt > call.startedAt) out.push(pending.shift()!);
    out.push(call);
  }
  return [...out, ...pending];
}

function recordingSentence(call: CallLogEntry): string {
  const duration = call.durationMs === null ? "duration unknown" : formatDuration(call.durationMs);
  return `Recorded call, not in the call log, ${duration}, ${formatWhen(call.startedAt)}`;
}

function callSentence(call: CallLogEntry): string {
  const duration = call.durationMs === null ? "duration unknown" : formatDuration(call.durationMs);
  return `${call.direction === "in" ? "In" : "Out"} ${kindLabel(call.kind)} call with ${partySpoken(call)}, ${outcomeLabel(call.outcome)}, ${duration}, ${formatWhen(call.startedAt)}`;
}

function formatWhen(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

/** The row's name for its buttons: when it started and how long it lasted. */
function callLabel(call: CallLogEntry): string {
  return call.durationMs === null ? formatWhen(call.startedAt) : `${formatWhen(call.startedAt)} · ${formatDuration(call.durationMs)}`;
}

export function formatTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(ms));
}

/** Today, Yesterday, or the date. */
export function dayLabel(ms: number, now = Date.now()): string {
  const day = (value: number) => {
    const date = new Date(value);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  };
  const back = Math.round((day(now) - day(ms)) / DAY_MS);
  if (back === 0) return "Today";
  if (back === 1) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(new Date(ms));
}

function formatDay(ms: number): string {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(ms));
}
