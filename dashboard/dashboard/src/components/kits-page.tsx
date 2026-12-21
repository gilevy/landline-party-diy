import { useEffect, useRef, useState } from "react";
import { useDashboard } from "@/load-context";
import type { DashboardSnapshot } from "@/port/types";
import { FactTable, yesNo } from "./fact-table";
import { IdText } from "./id-text";
import { TextWithIds } from "./text-with-ids";
import { AddPhone } from "./add-phone";
import { NewGroup } from "./group-controls";
import { PhoneList, usePhoneStatuses } from "./phone-list";
import { RecentCalls, StatTiles, useRecentCalls } from "./overview";

/** Display-only "No. 01" order: groups as listed, then phones in each group. Not a stored id. */
function phoneNumbers(snapshot: DashboardSnapshot): Map<string, number> {
  const numbers = new Map<string, number>();
  let n = 0;
  for (const group of snapshot.groups) {
    for (const kit of snapshot.kits) {
      if (kit.groupId !== group.groupId) continue;
      n += 1;
      numbers.set(kit.kitId, n);
    }
  }
  return numbers;
}

export function KitsPage() {
  const { load, port } = useDashboard();
  const [shareNote, setShareNote] = useState<{ ok: boolean; text: string } | null>(null);
  const shareNoteRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (shareNote) shareNoteRef.current?.focus();
  }, [shareNote]);

  const snapshot = load.status === "ready" ? load.snapshot : null;
  const setupChecks = snapshot
    ? [
        { label: "Server configured", ready: snapshot.capability.configured, note: "Provider configuration reported by the server." },
        { label: "AI consent", ready: snapshot.capability.optedIn, note: "Configuration alone does not grant consent." },
        { label: "Hardware ready", ready: snapshot.readiness.hardwareReady, note: "Requires verification with a physical phone." },
        { label: "Live provider verified", ready: snapshot.readiness.liveProviderProof, note: "Requires a verified live provider session." },
      ]
    : [];
  const setupOpen = setupChecks.filter((item) => !item.ready).length;
  const numbers = load.status === "ready" ? phoneNumbers(load.snapshot) : new Map<string, number>();

  return (
    <div className="kits-dashboard">
      <header className="qb-hed page-heading home-heading">
        <div className="page-heading-text">
          <h1>Phones</h1>
          {load.status === "ready" ? (
            load.snapshot.kits.length === 0 ? (
              <p className="lede">
                {/* The same tests as Add a phone and + New group, so the line never points at a control that is not there. */}
                {load.snapshot.kitCreation !== true || !port.createKit
                  ? "No phones yet."
                  : load.snapshot.flows.length === 0
                    ? "No phones yet. There is no published flow for a phone to use yet."
                    : load.snapshot.groups.length === 0
                      ? load.snapshot.groupsEditable === true && port.createGroup
                        ? "No phones yet. Make a group with + New group, then use Add a phone."
                        : "No phones yet."
                      : "No phones yet. Use Add a phone, then link your kit to it with its setup code."}
              </p>
            ) : (
              <p className="lede">
                {load.snapshot.kits.length} {load.snapshot.kits.length === 1 ? "phone" : "phones"}. Choose one to see its calls,
                flow and settings.
              </p>
            )
          ) : null}
        </div>
        {load.status === "ready" ? <AddPhone /> : null}
      </header>
      {load.status === "loading" ? <p role="status">Loading your phones…</p> : null}
      {load.status === "error" ? (
        <div className="alert" role="alert">
          <p>
            <TextWithIds text={load.failure.message} />
          </p>
          <p>No phone is shown as assigned, and no call was placed.</p>
        </div>
      ) : null}
      {load.status === "ready" ? (
        <div className="stack">
          <p className="banner" role="status">
            {load.snapshot.banner}
          </p>
          {shareNote ? (
            <p
              id="share-note"
              className={shareNote.ok ? "worker-note" : "alert"}
              role={shareNote.ok ? "status" : "alert"}
              tabIndex={-1}
              ref={shareNoteRef}
            >
              {shareNote.text}
            </p>
          ) : null}
          <PhonesOverview snapshot={load.snapshot} numbers={numbers} onNote={setShareNote} />
          <section aria-labelledby="setup-title">
            <details className="readiness-panel">
              <summary className="setup-summary">
                <span className="disclosure-mark" aria-hidden="true" />
                {/* Direct child of summary. A span may contain phrasing content only, so the heading cannot sit inside one. */}
                <h2 id="setup-title">Connection & setup</h2>
                <span className="hint" data-call-ready="false">
                  {setupOpen === 0
                    ? `Not call-ready. All ${setupChecks.length} setup checks report yes; this is not a call test.`
                    : `Not call-ready. ${setupOpen} of ${setupChecks.length} setup checks report no.`}
                </span>
              </summary>
              <p className="lede">Configuration, consent, and hardware readiness are separate. These checks do not place a call.</p>
              <ul className="readiness-list">
                {setupChecks.map((item) => (
                  <li key={item.label}>
                    <div><strong>{item.label}</strong><span className={item.ready ? "setup-state reported" : "setup-state"}>{item.ready ? "Yes" : "No"}</span></div>
                    <p className="hint">{item.note}</p>
                  </li>
                ))}
              </ul>
              <section className="emergency-panel" aria-labelledby="emergency-title">
                <h3 id="emergency-title">Emergency and capture</h3>
                <p className="hint">
                  Emergency calling is outside ordinary flows and is not editable here. Readiness is not emergency-ready.
                  Blocker: <IdText value={load.snapshot.readiness.emergency.blocker} />. No placeholder dial is offered.
                </p>
                <p className="hint">
                  Recordings and transcripts use public default {load.snapshot.readiness.recording.publicDefault}. They are not
                  implemented. Single and bulk export are not implemented. Full release retention is{" "}
                  {load.snapshot.readiness.retention.requiredDaysForFullRelease} days, with no default stored.
                </p>
              </section>
              <details className="tech-details">
                <summary><span className="disclosure-mark" aria-hidden="true" />Capability, consent, and readiness</summary>
                <FactTable
                  caption="Capability, consent, and readiness"
                  rows={factRows(load.snapshot.capability, load.snapshot.readiness)}
                />
              </details>
            </details>
          </section>
        </div>
      ) : null}
    </div>
  );
}

/** The home page's body once the dashboard has loaded: the numbers, the phones, and the newest calls. */
function PhonesOverview({
  snapshot,
  numbers,
  onNote,
}: {
  snapshot: DashboardSnapshot;
  numbers: Map<string, number>;
  onNote: (note: { ok: boolean; text: string } | null) => void;
}) {
  const statuses = usePhoneStatuses(snapshot);
  const calls = useRecentCalls(snapshot.kits);
  const online = [...statuses.values()].filter((item) => item.label !== "Offline").length;
  return (
    <>
      {snapshot.kits.length > 0 ? <StatTiles snapshot={snapshot} online={online} calls={calls} /> : null}
      <div className="overview-grid">
        <section className="panel phones-panel" aria-labelledby="phones-panel-title">
          <div className="panel-head">
            <h2 id="phones-panel-title">Your phones</h2>
            <NewGroup onNote={onNote} />
          </div>
          {snapshot.kits.length > 0 ? (
            <PhoneList kits={snapshot.kits} snapshot={snapshot} numbers={numbers} calls={calls} />
          ) : (
            <p className="panel-empty">Phones you add show up here.</p>
          )}
        </section>
        {snapshot.kits.length > 0 ? <RecentCalls calls={calls} kits={snapshot.kits} /> : null}
      </div>
    </>
  );
}

function adapterFact(adapter: string): string {
  return adapter === "test_only_not_a_live_client" ? `${adapter} · test only, not a live client` : adapter;
}

function modelFact(model: string, binding: string): string {
  if (binding !== "allowlisted" || model === "none declared") return `${model} · ${binding}`;
  return `${model} · ${binding} · unverified development configuration`;
}

function factRows(
  capability: {
    providerId: string;
    adapter: string;
    liveTransport: string;
    configured: boolean;
    optedIn: boolean;
    configuredIsConsent: boolean;
    model: { id: string | null; callerSelectable: boolean; binding: string; resourceName: string | null };
    otherRealtimeProviders: string;
  },
  readiness: {
    contractVersion: string;
    milestone: string;
    deployed: boolean;
    hardwareReady: boolean;
    sixKitReady: boolean;
    liveProviderProof: boolean;
    emergency: { ready: boolean };
    publicAi: { optedIn: boolean };
  },
): { label: string; value: string }[] {
  const model = capability.model.id ?? "none declared";
  // Server configured, AI consent, hardware ready and live provider verified are the four setup checks listed above
  // this table, so they are not repeated here.
  return [
    { label: "Contract", value: `${readiness.contractVersion} · ${readiness.milestone}` },
    { label: "Provider", value: capability.providerId },
    { label: "Adapter", value: adapterFact(capability.adapter) },
    { label: "Live transport", value: capability.liveTransport },
    {
      label: "Model",
      value: modelFact(model, capability.model.binding),
    },
    { label: "Model resource", value: capability.model.resourceName ?? "none" },
    { label: "Caller can select model", value: yesNo(capability.model.callerSelectable) },
    { label: "Other realtime providers", value: capability.otherRealtimeProviders },
    { label: "Public AI opt-in", value: yesNo(readiness.publicAi.optedIn) },
    { label: "Configured is consent", value: yesNo(capability.configuredIsConsent) },
    { label: "Deployed", value: yesNo(readiness.deployed) },
    { label: "Six-kit ready", value: yesNo(readiness.sixKitReady) },
    { label: "Emergency ready", value: yesNo(readiness.emergency.ready) },
  ];
}
