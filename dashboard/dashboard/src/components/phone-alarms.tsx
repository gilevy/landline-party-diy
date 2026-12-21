import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import type { AlarmRow, KitRow } from "@/port/types";
import { useDashboard } from "@/load-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS = [1, 2, 3, 4, 5];
const LABEL_MAX = 40;

type ListState = { status: "loading" } | { status: "ready"; alarms: AlarmRow[]; timeZone: string } | { status: "failed"; message: string };

interface Draft {
  label: string;
  time: string;
  days: number[];
  flowId: string | null;
  enabled: boolean;
}

const EMPTY: Draft = { label: "", time: "07:00", days: WEEKDAYS, flowId: null, enabled: true };

/** "Weekdays", "Every day", "Sat and Sun", "Once" and so on. */
export function daysWords(days: number[]): string {
  const sorted = [...days].sort();
  if (sorted.length === 0) return "Once";
  if (sorted.length === 7) return "Every day";
  if (sorted.join() === WEEKDAYS.join()) return "Weekdays";
  if (sorted.join() === "0,6") return "Weekends";
  const names = sorted.map((day) => DAY_SHORT[day] ?? "");
  return names.length === 1 ? `${DAY_NAMES[sorted[0] ?? 0]}s` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "7:00 AM" from "07:00", in the viewer's own clock style. */
function clockWords(time: string): string {
  const [hours, minutes] = time.split(":").map(Number);
  const at = new Date(Date.UTC(2026, 0, 1, hours ?? 0, minutes ?? 0));
  return at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
}

function zoneWords(timeZone: string): string {
  return timeZone.replace(/_/g, " ");
}

function whenWords(iso: string | null, timeZone: string): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  try {
    return at.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone });
  } catch {
    return at.toLocaleString();
  }
}

const OUTCOME_WORDS: Record<NonNullable<AlarmRow["lastOutcome"]>, string> = {
  rang: "rang",
  busy: "did not ring: the phone was in a call",
  offline: "did not ring: the phone was offline",
  missed: "did not ring: the Worker was not running then",
};

function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}

function knownTimeZones(): string[] {
  try {
    const list = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
    if (list && list.length > 0) return list.includes("UTC") ? list : ["UTC", ...list];
  } catch {
    // Fall through to the short list.
  }
  return ["UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/London", "Europe/Paris", "Asia/Tokyo", "Australia/Sydney"];
}

/**
 * `/phones/:kitId/alarms`: this phone's alarms. An alarm rings the phone at a time in the household time zone, and
 * picking up runs the flow chosen for it, or the phone's own. Shown with its controls only on the live entry.
 */
export function PhoneAlarms({ kit }: { kit: KitRow }) {
  const { port, load } = useDashboard();
  const ids = useId();
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [editing, setEditing] = useState<{ alarmId: string | null; draft: Draft } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [zoneChoice, setZoneChoice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!port.listAlarms) return;
    try {
      const result = await port.listAlarms();
      setList(result.ok ? { status: "ready", alarms: result.alarms, timeZone: result.timeZone } : { status: "failed", message: result.message });
    } catch {
      setList({ status: "failed", message: "The alarms could not be read. Reload to try again." });
    }
  }, [port]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!port.listAlarms) {
    return (
      <section className="phone-alarms stack" aria-labelledby={`${ids}-title`}>
        <h2 id={`${ids}-title`}>Alarms</h2>
        <p className="hint">Alarms are set from the dashboard that is connected to your Worker.</p>
      </section>
    );
  }

  const flows = load.status === "ready" ? load.snapshot.flows : [];
  const flowName = (flowId: string | null) =>
    flowId === null ? "This phone's own flow" : (flows.find((flow) => flow.flowId === flowId)?.name ?? "A flow that is gone (runs this phone's own)");
  const mine = list.status === "ready" ? list.alarms.filter((alarm) => alarm.kitId === kit.kitId) : [];
  const timeZone = list.status === "ready" ? list.timeZone : "UTC";
  const suggested = browserTimeZone();

  async function saveZone(next: string) {
    if (!port.setTimeZone || busy) return;
    setBusy("zone");
    setNote(null);
    try {
      const result = await port.setTimeZone(next);
      setNote({ ok: result.ok, text: result.message });
      if (result.ok) {
        setZoneChoice(null);
        await refresh();
      }
    } catch {
      setNote({ ok: false, text: "The request failed. Reload to see the time zone as it is now." });
    } finally {
      setBusy(null);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || !port.saveAlarm || busy) return;
    const label = editing.draft.label.trim();
    if ([...label].length > LABEL_MAX || /[\u0000-\u001f\u007f]/.test(label)) {
      setNote({ ok: false, text: `Keep the name to one line of ${LABEL_MAX} characters.` });
      return;
    }
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(editing.draft.time)) {
      setNote({ ok: false, text: "Pick a time." });
      return;
    }
    setBusy("save");
    setNote(null);
    try {
      const result = await port.saveAlarm({ kitId: kit.kitId, ...editing.draft, label }, editing.alarmId ?? undefined);
      setNote({ ok: result.ok, text: result.message });
      if (result.ok) {
        setEditing(null);
        await refresh();
      }
    } catch {
      setNote({ ok: false, text: "The request failed. It is not known whether the alarm was saved. Reload to see the alarms." });
    } finally {
      setBusy(null);
    }
  }

  async function toggle(alarm: AlarmRow) {
    if (!port.saveAlarm || busy) return;
    setBusy(alarm.alarmId);
    setNote(null);
    try {
      const { alarmId, label, time, days, flowId } = alarm;
      const result = await port.saveAlarm({ kitId: kit.kitId, label, time, days, flowId, enabled: !alarm.enabled }, alarmId);
      setNote({ ok: result.ok, text: result.ok ? (alarm.enabled ? "Alarm switched off." : "Alarm switched on.") : result.message });
      if (result.ok) await refresh();
    } catch {
      setNote({ ok: false, text: "The request failed. Reload to see the alarms as they are now." });
    } finally {
      setBusy(null);
    }
  }

  async function remove(alarm: AlarmRow) {
    if (!port.removeAlarm || busy) return;
    setBusy(alarm.alarmId);
    setNote(null);
    try {
      const result = await port.removeAlarm(alarm.alarmId);
      setNote({ ok: result.ok, text: result.message });
      if (result.ok) await refresh();
    } catch {
      setNote({ ok: false, text: "The request failed. Reload to see the alarms as they are now." });
    } finally {
      setBusy(null);
    }
  }

  function setDraft(patch: Partial<Draft>) {
    setEditing((current) => (current ? { ...current, draft: { ...current.draft, ...patch } } : current));
  }

  return (
    <section className="phone-alarms stack" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`}>Alarms</h2>
      <p className="hint">
        {kit.displayName} rings at the time you set, for a minute. Picking it up runs the flow you choose for the alarm, so an alarm can
        talk with the AI or, once spoken steps run, just read something out and hang up. A phone that is in a call or offline then is not rung.
      </p>
      {list.status === "loading" ? <p className="hint">Reading alarms…</p> : null}
      {list.status === "failed" ? <p className="hint">{list.message}</p> : null}
      {list.status === "ready" ? (
        <>
          <div className="alarm-zone" role="group" aria-labelledby={`${ids}-zone`}>
            <p id={`${ids}-zone`}>
              Times are in <strong>{zoneWords(timeZone)}</strong>, for every phone. Talk to AI is told the time there too.
            </p>
            {zoneChoice === null ? (
              <div className="integration-actions">
                {suggested && suggested !== timeZone && port.setTimeZone ? (
                  <Button variant="outline" disabled={busy !== null} onClick={() => void saveZone(suggested)}>
                    Use {zoneWords(suggested)}
                  </Button>
                ) : null}
                {port.setTimeZone ? (
                  <Button variant="outline" disabled={busy !== null} onClick={() => setZoneChoice(timeZone)}>
                    Change time zone
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="integration-actions">
                <Label htmlFor={`${ids}-zone-select`}>Time zone</Label>
                <select id={`${ids}-zone-select`} className="field-control" value={zoneChoice} disabled={busy !== null} onChange={(event) => setZoneChoice(event.target.value)}>
                  {knownTimeZones().map((zone) => (
                    <option key={zone} value={zone}>
                      {zoneWords(zone)}
                    </option>
                  ))}
                </select>
                <Button className="yy-primary" disabled={busy !== null} onClick={() => void saveZone(zoneChoice)}>
                  {busy === "zone" ? "Saving…" : "Save time zone"}
                </Button>
                <Button variant="outline" disabled={busy !== null} onClick={() => setZoneChoice(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
          {mine.length === 0 ? <p className="hint">No alarms on {kit.displayName} yet.</p> : null}
          {mine.length > 0 ? (
            <ul className="alarm-list">
              {mine.map((alarm) => {
                const next = alarm.enabled ? whenWords(alarm.nextRingAt, timeZone) : null;
                const last = alarm.lastOutcome ? whenWords(alarm.lastRangAt, timeZone) : null;
                const name = alarm.label || "Alarm";
                return (
                  <li key={alarm.alarmId} className="alarm-row" data-enabled={alarm.enabled}>
                    <div className="alarm-head">
                      <span className="alarm-time">{clockWords(alarm.time)}</span>
                      <span className="alarm-label">{name}</span>
                      <label className="alarm-switch">
                        <input type="checkbox" checked={alarm.enabled} disabled={busy !== null} onChange={() => void toggle(alarm)} aria-label={`${name} at ${clockWords(alarm.time)} on`} />
                        {alarm.enabled ? "On" : "Off"}
                      </label>
                    </div>
                    <p className="hint">
                      {daysWords(alarm.days)} · {flowName(alarm.flowId)}
                      {next ? ` · Next: ${next}` : ""}
                    </p>
                    {last && alarm.lastOutcome ? <p className="hint">Last time ({last}) it {OUTCOME_WORDS[alarm.lastOutcome]}.</p> : null}
                    <div className="integration-actions">
                      <Button
                        variant="outline"
                        disabled={busy !== null}
                        aria-label={`Edit ${name}`}
                        onClick={() => setEditing({ alarmId: alarm.alarmId, draft: { label: alarm.label, time: alarm.time, days: alarm.days, flowId: alarm.flowId, enabled: alarm.enabled } })}
                      >
                        Edit
                      </Button>
                      <Button variant="outline" disabled={busy !== null} aria-label={`Remove ${name}`} onClick={() => void remove(alarm)}>
                        {busy === alarm.alarmId ? "Working…" : "Remove"}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {editing ? (
            <form className="alarm-form" onSubmit={(event) => void save(event)} aria-labelledby={`${ids}-form`}>
              <p id={`${ids}-form`} className="integration-key-title">
                {editing.alarmId ? "Change the alarm" : `New alarm on ${kit.displayName}`}
              </p>
              <div>
                <Label htmlFor={`${ids}-time`}>Time</Label>
                <Input id={`${ids}-time`} type="time" required value={editing.draft.time} readOnly={busy !== null} onChange={(event) => setDraft({ time: event.target.value })} />
              </div>
              <fieldset className="alarm-days">
                <legend>Days</legend>
                {DAY_SHORT.map((short, day) => (
                  <label key={short}>
                    <input
                      type="checkbox"
                      checked={editing.draft.days.includes(day)}
                      disabled={busy !== null}
                      aria-label={DAY_NAMES[day]}
                      onChange={(event) =>
                        setDraft({ days: event.target.checked ? [...editing.draft.days, day].sort() : editing.draft.days.filter((item) => item !== day) })
                      }
                    />
                    {short}
                  </label>
                ))}
                <p className="hint">{editing.draft.days.length === 0 ? "No days ticked: it rings once, then switches itself off." : daysWords(editing.draft.days)}</p>
              </fieldset>
              <div>
                <Label htmlFor={`${ids}-label`}>Name (optional)</Label>
                <Input
                  id={`${ids}-label`}
                  value={editing.draft.label}
                  maxLength={LABEL_MAX}
                  placeholder="School"
                  autoComplete="off"
                  readOnly={busy !== null}
                  onChange={(event) => setDraft({ label: event.target.value })}
                />
                <p className="hint">Talk to AI is told this name, so it knows what the alarm is for.</p>
              </div>
              <div>
                <Label htmlFor={`${ids}-flow`}>When picked up, run</Label>
                <select
                  id={`${ids}-flow`}
                  className="field-control"
                  value={editing.draft.flowId ?? ""}
                  disabled={busy !== null}
                  onChange={(event) => setDraft({ flowId: event.target.value === "" ? null : event.target.value })}
                >
                  <option value="">This phone's own flow</option>
                  {flows.map((flow) => (
                    <option key={flow.flowId} value={flow.flowId}>
                      {flow.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="integration-actions">
                <Button type="submit" className="yy-primary" aria-disabled={busy !== null}>
                  {busy === "save" ? "Saving…" : editing.alarmId ? "Save alarm" : "Add alarm"}
                </Button>
                <Button variant="outline" disabled={busy !== null} onClick={() => setEditing(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : port.saveAlarm ? (
            <div className="integration-actions">
              <Button className="yy-primary" disabled={busy !== null} onClick={() => setEditing({ alarmId: null, draft: EMPTY })}>
                Add an alarm
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      <p className={note && !note.ok ? "alert" : "hint"} aria-live="polite">
        {note?.text ?? ""}
      </p>
    </section>
  );
}
