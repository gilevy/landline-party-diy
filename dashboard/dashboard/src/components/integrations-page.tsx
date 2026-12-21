import { CompanionUI } from "./computer-companions";
import { useContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  BUILDER_STEPS,
  INTEGRATIONS,
  isAiVoiceId,
  INTEGRATION_CATEGORIES,
  integrationForInstance,
  type IntegrationEntry,
  type IntegrationState,
  type IntegrationStatus,
} from "../../../shared/contracts/integrations";
import { useDashboard } from "@/load-context";
import { beginRequest, isCurrentRequest } from "@/port/latest-request";
import { Button } from "@/components/ui/button";

/**
 * What the live entry's key form gets. The form itself lives in `live/`, because it has a password-type field and the
 * client-only production bundle has none.
 */
export interface IntegrationKeyFormProps {
  integration: IntegrationEntry;
  replacing: boolean;
  /**
   * Where the form saves: the entry's id, or an added instance's id (one SIP line among several). Null adds a new
   * instance of an entry that allows several. Absent means the entry's own id.
   */
  saveTo?: string | null;
  /** The non-secret fields as saved, to fill the form in with. Never a secret. */
  settings: Record<string, string> | null;
  onCancel(): void;
  onSaved(status: IntegrationStatus, message: string): void;
}

export type IntegrationKeyForm = (props: IntegrationKeyFormProps) => ReactNode;

type ListState =
  | { status: "loading" }
  | {
      status: "ready";
      byId: Map<string, IntegrationStatus>;
      /** Saved instances of entries that allow several, oldest first. Absent on a Worker from before several lines. */
      instances?: Map<string, IntegrationStatus[]>;
      keyStoreReady: boolean;
      returnAddresses?: Record<string, string>;
    }
  | { status: "catalog_only"; reason: string };

/** What the page says when Google sends the owner back after Connect Google account. */
const GOOGLE_RETURN: Record<string, Note> = {
  connected: { ok: true, text: "Google Calendar is connected and working." },
  check_failed: { ok: false, text: "Google Calendar is connected, but its check did not pass. See the card for why." },
  cancelled: { ok: false, text: "Google Calendar was not connected: the sign-in was cancelled." },
  no_calendar: { ok: false, text: "Google Calendar was not connected: calendar access was not allowed on Google's screen. Connect again and leave it ticked." },
  expired: { ok: false, text: "That sign-in link had expired or was already used. Press Connect Google account again." },
  failed: { ok: false, text: "Google Calendar could not be connected. Check the OAuth client ID, secret and return address, then try again." },
};

type Note = { ok: boolean; text: string };

const STATE_LABEL: Record<IntegrationState, string> = {
  not_available: "Coming soon",
  not_set_up: "Not set up",
  server_secret: "Set by the server owner",
  saved: "Key saved, not checked",
  working: "Working",
  not_working: "Not working",
  unreadable: "Save the key again",
};

const STATE_TONE: Record<IntegrationState, "ok" | "warn" | "off"> = {
  not_available: "off",
  not_set_up: "off",
  server_secret: "ok",
  saved: "warn",
  working: "ok",
  not_working: "warn",
  unreadable: "warn",
};

function dayLabel(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** The step is one this integration adds. Every named AI voice adds Talk to AI, whichever is in use. */
function adds(step: (typeof BUILDER_STEPS)[number], integrationId: string): boolean {
  return step.integrationId === integrationId || (step.id === "talk_to_ai" && isAiVoiceId(integrationId));
}

/** Builder steps this integration adds, by name. */
export function stepsUnlockedBy(integrationId: string): string[] {
  return BUILDER_STEPS.filter((step) => adds(step, integrationId)).map((step) => step.name);
}

/** Steps this integration adds that today's Worker does not run in a call yet. */
function stepsNotRunningYet(integrationId: string): string[] {
  return BUILDER_STEPS.filter((step) => adds(step, integrationId) && !step.runs).map((step) => step.name);
}

function listWords(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function IntegrationsPage({ keyForm }: { keyForm?: IntegrationKeyForm }) {
  const { port, load } = useDashboard();
  const ui = useContext(CompanionUI);
  const phones = load.status === "ready" ? load.snapshot.kits.flatMap(kit => {
    const flow = load.snapshot.flows.find(item => item.flowId === kit.flowId);
    const step = flow?.steps.find(item => item.type === "agent");
    return step ? [{
      name: kit.displayName, path: `/phones/${kit.kitId}/flow/steps/${step.id}#computer-actions`,
      shared: load.snapshot.kits.some(other => other.kitId !== kit.kitId && other.flowId === kit.flowId),
    }] : [];
  }) : [];
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [note, setNote] = useState<Note | null>(null);
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!port.listIntegrations) {
      setList({ status: "catalog_only", reason: "This dashboard is not connected to a Worker, so nothing can be set up from here." });
      return;
    }
    const token = beginRequest(requestRef);
    try {
      const result = await port.listIntegrations();
      if (!isCurrentRequest(requestRef, token)) return;
      if (result.ok) {
        setList({
          status: "ready",
          byId: new Map(result.integrations.map((row) => [row.id, row])),
          ...(result.instances ? { instances: new Map(Object.entries(result.instances)) } : {}),
          keyStoreReady: result.keyStoreReady,
          ...(result.returnAddresses ? { returnAddresses: result.returnAddresses } : {}),
        });
      }
      else setList({ status: "catalog_only", reason: result.message });
    } catch {
      if (!isCurrentRequest(requestRef, token)) return;
      setList({ status: "catalog_only", reason: "The integrations could not be read. Reload to try again." });
    }
  }, [port]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Back from Google's sign-in: say how it went, then take the word out of the address bar.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get("google");
    if (!outcome) return;
    setNote(GOOGLE_RETURN[outcome] ?? GOOGLE_RETURN.failed!);
    url.searchParams.delete("google");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);

  const update = useCallback(
    (status: IntegrationStatus, text: string) => {
      const entry = integrationForInstance(status.id);
      setList((current) => {
        if (current.status !== "ready") return current;
        const byId = new Map(current.byId);
        if (entry?.id === status.id) byId.set(status.id, status);
        return { ...current, byId };
      });
      setNote({ ok: true, text });
      // A line added, changed or removed among several: read the list again so it shows them as the Worker has them.
      if (entry?.multiple) void refresh();
    },
    [refresh],
  );

  const main = INTEGRATIONS.filter((entry) => !entry.advanced);
  const advanced = INTEGRATIONS.filter((entry) => entry.advanced);
  const availableNames = INTEGRATIONS.filter((entry) => entry.availability === "available").map((entry) => entry.name);

  return (
    <div className="integrations-page">
      <header className="qb-hed page-heading">
        <p className="eyebrow">Plug in outside services</p>
        <h1>Integrations</h1>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">
          Connect a service once for the whole account, and its steps appear in every phone's flow builder.{" "}
          {listWords(availableNames)} can be set up today. The rest are on the way.
        </p>
      </header>
      {port.companions && ui && <a className="tap-link" href="#companion">Set up Computer Companion ↓</a>}
      <p className="integrations-promise">
        Setting up a service never turns it on for a phone. AI, recording and outside calls are each phone's own switch,
        off until you turn them on.
      </p>
      {list.status === "catalog_only" ? <p className="hint">{list.reason}</p> : null}
      {list.status === "ready" && !list.keyStoreReady && port.saveIntegration ? (
        <p className="alert" role="alert">
          This Worker has no secret to encrypt saved keys with, so keys cannot be saved here yet.
        </p>
      ) : null}
      <p className={note && !note.ok ? "alert" : "hint"} role="status">
        {note?.text ?? ""}
      </p>
      {INTEGRATION_CATEGORIES.map((category) => {
        const entries = main.filter((entry) => entry.category === category.id);
        if (entries.length === 0) return null;
        return (
          <section key={category.id} className="integration-group" aria-labelledby={`integrations-${category.id}`}>
            <h2 id={`integrations-${category.id}`}>{category.title}</h2>
            <p className="hint">{category.note}</p>
            <ul className="integration-grid">
              {entries.map((entry) => (
                <IntegrationCard key={entry.id} entry={entry} list={list} keyForm={keyForm} onChanged={update} onProblem={(text) => setNote({ ok: false, text })} />
              ))}
            </ul>
          </section>
        );
      })}
      {port.companions && ui && <ui.Setup api={port.companions} phones={phones} />}
      <section className="integration-group" aria-labelledby="integrations-advanced">
        <h2 id="integrations-advanced">Advanced</h2>
        <p className="hint">Services at an address you supply. They need a server or gateway you run.</p>
        <ul className="integration-grid">
          {advanced.map((entry) => (
            <IntegrationCard key={entry.id} entry={entry} list={list} keyForm={keyForm} onChanged={update} onProblem={(text) => setNote({ ok: false, text })} />
          ))}
        </ul>
      </section>
      <p className="hint integrations-foot">
        Want another service? Integrations are declared in one list in the source, so a new one can be added by pull
        request.
      </p>
    </div>
  );
}

function IntegrationCard({
  entry,
  list,
  keyForm,
  onChanged,
  onProblem,
}: {
  entry: IntegrationEntry;
  list: ListState;
  keyForm?: IntegrationKeyForm;
  onChanged(status: IntegrationStatus, text: string): void;
  onProblem(text: string): void;
}) {
  const { port } = useDashboard();
  const [adding, setAdding] = useState(false);
  const comingSoon = entry.availability !== "available";
  const status = list.status === "ready" ? list.byId.get(entry.id) : undefined;
  const lines = !comingSoon && entry.multiple && list.status === "ready" ? list.instances?.get(entry.id) : undefined;
  const state: IntegrationState | null = comingSoon
    ? "not_available"
    : lines
      ? lines.length === 0
        ? "not_set_up"
        : lines.some((line) => line.state === "working")
          ? "working"
          : (lines[0]?.state ?? null)
      : (status?.state ?? null);
  const unlocks = stepsUnlockedBy(entry.id);
  const waiting = comingSoon ? [] : stepsNotRunningYet(entry.id);
  const canWrite = !comingSoon && list.status === "ready" && list.keyStoreReady && Boolean(keyForm && port.saveIntegration);
  const headingId = `integration-${entry.id}`;
  const canAdd = Boolean(lines && entry.multiple && lines.length < entry.multiple && canWrite && port.addIntegrationInstance);
  const unit = entry.name.toLowerCase().includes("line") ? entry.name : `${entry.name} account`;

  return (
    <li className="integration-card" data-integration={entry.id} data-availability={entry.availability} aria-labelledby={headingId}>
      <div className="integration-card-head">
        <h3 id={headingId}>{entry.name}</h3>
        {state ? (
          <span className="integration-state" data-tone={STATE_TONE[state]}>
            {lines && lines.length > 1 ? `${lines.length} lines` : STATE_LABEL[state]}
          </span>
        ) : list.status === "loading" ? (
          <span className="integration-state" data-tone="off">
            Checking…
          </span>
        ) : null}
      </div>
      <p className="integration-summary">{entry.summary}</p>
      {unlocks.length > 0 ? (
        <p className="integration-unlocks">
          <span className="sr-only">Adds steps: </span>
          {unlocks.map((name) => (
            <span key={name} className="integration-step">
              {name}
            </span>
          ))}
        </p>
      ) : null}
      {!comingSoon && entry.today ? <p className="integration-facts">{entry.today}</p> : null}
      {!comingSoon && entry.connect && list.status === "ready" ? (
        <ConnectAccount entry={entry} status={status} returnAddress={list.returnAddresses?.[entry.id]} canWrite={canWrite} onProblem={onProblem} />
      ) : null}
      {waiting.length > 0 ? (
        <p className="integration-facts">
          The {listWords(waiting)} {waiting.length === 1 ? "step does" : "steps do"} not run in calls yet.
          {entry.today ? null : ` Setting ${entry.name} up now gets it ready for ${waiting.length === 1 ? "it" : "them"}.`}
        </p>
      ) : null}
      {lines ? (
        <>
          {lines.length > 0 ? (
            <ul className="integration-lines" aria-label={`Your ${unit}s`}>
              {lines.map((line, index) => (
                <li key={line.id} className="integration-line" aria-labelledby={`${headingId}-${line.id}`}>
                  <div className="integration-card-head">
                    <h4 id={`${headingId}-${line.id}`}>{instanceName(entry, line, index)}</h4>
                    <span className="integration-state" data-tone={STATE_TONE[line.state]}>
                      {STATE_LABEL[line.state]}
                    </span>
                  </div>
                  <InstanceControls
                    entry={entry}
                    status={line}
                    name={instanceName(entry, line, index)}
                    canWrite={canWrite}
                    keyForm={keyForm}
                    listLoading={false}
                    named
                    onChanged={onChanged}
                    onProblem={onProblem}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {adding && keyForm ? (
            keyForm({
              integration: entry,
              replacing: false,
              saveTo: null,
              settings: null,
              onCancel: () => setAdding(false),
              onSaved: (saved, message) => {
                setAdding(false);
                onChanged(saved, saved.state === "working" ? `${message} ${instanceName(entry, saved, lines.length)} is working.` : message);
              },
            })
          ) : canAdd ? (
            <div className="integration-actions">
              <Button className={lines.length === 0 ? "yy-primary" : undefined} variant={lines.length === 0 ? "default" : "outline"} onClick={() => setAdding(true)}>
                {lines.length === 0 ? "Set up" : `Add another ${unit}`}
              </Button>
            </div>
          ) : lines.length > 0 && entry.multiple && lines.length >= entry.multiple ? (
            <p className="hint">That is {entry.multiple}, as many as can be set up. Remove one to add another.</p>
          ) : !canWrite && !port.saveIntegration ? (
            <p className="hint">Set up from the dashboard that is connected to your Worker.</p>
          ) : null}
        </>
      ) : !comingSoon ? (
        <>
          {status ? <StatusFacts entry={entry} status={status} /> : null}
          <InstanceControls
            entry={lines === undefined && entry.multiple ? withoutNameField(entry) : entry}
            status={status}
            name={entry.name}
            canWrite={canWrite}
            keyForm={keyForm}
            listLoading={list.status === "loading"}
            onChanged={onChanged}
            onProblem={onProblem}
            factsShown
          />
        </>
      ) : null}
    </li>
  );
}

/**
 * Connect Google account: the return address to register in Google Cloud, and the button that sends the browser to
 * Google's sign-in once the OAuth client is saved. Google sends the owner back to the Worker, which saves the
 * connection and returns to this page.
 */
function ConnectAccount({
  entry,
  status,
  returnAddress,
  canWrite,
  onProblem,
}: {
  entry: IntegrationEntry;
  status: IntegrationStatus | undefined;
  returnAddress: string | undefined;
  canWrite: boolean;
  onProblem(text: string): void;
}) {
  const { port } = useDashboard();
  const [busy, setBusy] = useState(false);
  const connectedAt = status?.settings?.connectedAt ?? null;
  const saved = Boolean(status?.savedAt);

  async function connect() {
    if (!port.connectIntegration || busy) return;
    setBusy(true);
    try {
      const result = await port.connectIntegration(entry.id);
      if (result.ok) {
        window.location.assign(result.url);
        return;
      }
      onProblem(result.message);
    } catch {
      onProblem("The request failed. Nothing was changed.");
    }
    setBusy(false);
  }

  return (
    <div className="integration-connect">
      {returnAddress ? (
        <p className="integration-facts">
          In Google Cloud, add this as an Authorized redirect URI of your OAuth client: <code>{returnAddress}</code>
        </p>
      ) : null}
      {connectedAt ? <p className="integration-facts">Google account connected {dayLabel(connectedAt)}.</p> : null}
      {saved && canWrite && port.connectIntegration ? (
        <div className="integration-actions">
          <Button className={connectedAt ? undefined : "yy-primary"} variant={connectedAt ? "outline" : "default"} aria-busy={busy} disabled={busy} onClick={() => void connect()}>
            {busy ? "Opening Google…" : connectedAt ? "Connect again" : "Connect Google account"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The entry as a Worker from before several lines knows it: without the line-name field, which that Worker refuses.
 * Its one line is shown and set up as before.
 */
function withoutNameField(entry: IntegrationEntry): IntegrationEntry {
  const first = entry.fields?.[0];
  return first && !first.secret && first.optional ? { ...entry, fields: entry.fields?.slice(1) } : entry;
}

/** A saved instance's name: its first field (a SIP line's name), else the entry's name and its place in the list. */
function instanceName(entry: IntegrationEntry, status: IntegrationStatus, index: number): string {
  const nameField = entry.fields?.[0];
  const named = nameField && !nameField.secret ? status.settings?.[nameField.id] : undefined;
  return named || `${entry.name} ${index + 1}`;
}

/** The set-up form and the Change, Check and Remove buttons for one saved integration, or one of several. */
function InstanceControls({
  entry,
  status,
  name,
  canWrite,
  keyForm,
  listLoading,
  onChanged,
  onProblem,
  factsShown,
  named,
}: {
  entry: IntegrationEntry;
  status: IntegrationStatus | undefined;
  name: string;
  canWrite: boolean;
  keyForm?: IntegrationKeyForm;
  listLoading: boolean;
  onChanged(status: IntegrationStatus, text: string): void;
  onProblem(text: string): void;
  /** The card already shows this status's facts above the buttons. */
  factsShown?: boolean;
  /** One of several, told apart by `name` in messages and button labels. */
  named?: boolean;
}) {
  const { port } = useDashboard();
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState<null | "check" | "remove">(null);
  const id = status?.id ?? entry.id;
  const state = status?.state ?? null;
  const single = (entry.fields?.length ?? 1) === 1;
  const hasSavedKey = Boolean(status?.savedAt);
  const checkable = state !== null && ["server_secret", "saved", "working", "not_working"].includes(state) && Boolean(port.checkIntegration);
  const several = named === true;

  async function run(kind: "check" | "remove") {
    const call = kind === "check" ? port.checkIntegration : port.removeIntegrationKey;
    if (!call || busy) return;
    setBusy(kind);
    try {
      const result = await call.call(port, id);
      if (result.ok) {
        onChanged(result.integration, kind === "check" ? checkMessage(entry, result.integration, several ? name : undefined) : `${several ? name : entry.name} ${single ? "key" : "set-up"} removed.`);
      } else onProblem(result.message);
    } catch {
      onProblem("The request failed. Reload to see the integration as it is now.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {!factsShown && status ? <StatusFacts entry={entry} status={status} /> : null}
      {formOpen && keyForm ? (
        keyForm({
          integration: entry,
          replacing: hasSavedKey,
          saveTo: id,
          settings: status?.settings ?? null,
          onCancel: () => setFormOpen(false),
          onSaved: (saved, message) => {
            setFormOpen(false);
            onChanged(saved, saved.state === "working" ? `${message} ${several ? instanceName(entry, saved, 0) : entry.name} is working.` : message);
          },
        })
      ) : (
        <div className="integration-actions">
          {canWrite ? (
            <Button className={hasSavedKey ? undefined : "yy-primary"} variant={hasSavedKey ? "outline" : "default"} disabled={busy !== null} onClick={() => setFormOpen(true)}>
              {hasSavedKey ? (single ? "Replace key" : "Change details") : status?.state === "server_secret" ? "Use my own key" : "Set up"}
            </Button>
          ) : null}
          {checkable ? (
            <Button variant="outline" aria-busy={busy === "check"} disabled={busy !== null} onClick={() => void run("check")}>
              {busy === "check" ? "Checking…" : "Check"}
            </Button>
          ) : null}
          {hasSavedKey && port.removeIntegrationKey ? (
            <Button
              variant="outline"
              aria-busy={busy === "remove"}
              aria-label={several ? `Remove ${name}` : undefined}
              disabled={busy !== null}
              onClick={() => void run("remove")}
            >
              {single ? "Remove key" : "Remove"}
            </Button>
          ) : null}
          {!canWrite && !listLoading && !port.saveIntegration ? <p className="hint">Set up from the dashboard that is connected to your Worker.</p> : null}
        </div>
      )}
    </>
  );
}

function checkMessage(entry: IntegrationEntry, status: IntegrationStatus, name?: string): string {
  if (status.state === "working" || status.state === "server_secret") return `${name ?? entry.name} answered. It is working.`;
  return status.problem ?? `${name ?? entry.name} did not accept the key.`;
}

function StatusFacts({ entry, status }: { entry: IntegrationEntry; status: IntegrationStatus }) {
  const saved = dayLabel(status.savedAt);
  const checked = dayLabel(status.checkedAt);
  const parts: string[] = [];
  if (saved) parts.push(`${(entry.fields?.length ?? 1) === 1 ? "Key saved" : "Saved"} ${saved}`);
  if (checked) parts.push(`checked ${checked}`);
  // Settings as saved, plus the host of any secret address, which is all the card ever shows of one.
  const shown = (entry.fields ?? []).flatMap((field, index) => {
    // A line among several shows its name as its heading, not again here.
    if (entry.multiple && index === 0) return [];
    const key = field.secret ? (field.showHost ? `${field.id}Host` : null) : field.id;
    const value = key ? status.settings?.[key] : undefined;
    return value ? [{ id: field.id, label: field.secret ? "Sends to" : field.label, value }] : [];
  });
  return (
    <>
      {shown.length > 0 ? (
        <dl className="integration-settings">
          {shown.map((item) => (
            <div key={item.id}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {parts.length > 0 ? <p className="integration-facts">{parts.join(" · ")}</p> : null}
      {status.state === "server_secret" ? (
        <p className="integration-facts">The Worker's own secret is in use. Saving a key here takes over from it.</p>
      ) : null}
      {status.problem ? <p className="integration-problem">{status.problem}</p> : null}
    </>
  );
}
