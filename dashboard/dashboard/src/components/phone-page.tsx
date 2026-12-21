import { useEffect, useState } from "react";
import { Link, Navigate, Outlet, useLocation, useOutletContext, useParams, useSearchParams } from "react-router";
import { deriveStatus, initialKitState } from "../../../shared/contracts/index";
import { useDashboard } from "@/load-context";
import { phoneStatusLabel } from "@/port/flow-share";
import { mergeObservation, observeAfterLocalHangup } from "@/port/hangup";
import { emptyLedger } from "@/port/hangup-ledger";
import type { KitRow } from "@/port/types";
import { FlowCard } from "./flow-card";
import { PhoneCallLog } from "./call-log";
import { FlowPage } from "./flow-page";
import { GroupHeader, NewGroup, type GroupNote } from "./group-controls";
import { KitCard } from "./kit-card";
import { PhoneAlarms } from "./phone-alarms";
import { StatusPill } from "./status-pill";
import { useFlowClipboard } from "./paste-flow";

const UNOBSERVED_MACHINE = initialKitState();

/** What a phone's section reads from the page around it. */
interface PhoneOutlet {
  kit: KitRow;
  setToast: (text: string) => void;
}

/** The phone's sections, in order. `path` is under `/phones/:kitId`. */
export const PHONE_SECTIONS = [
  { key: "calls", label: "Call log", path: "" },
  { key: "flow", label: "Flow", path: "/flow" },
  { key: "alarms", label: "Alarms", path: "/alarms" },
  { key: "settings", label: "Settings", path: "/settings" },
] as const;

/** Which section a path under `/phones/:kitId` is in. */
function sectionOf(pathname: string, kitId: string): (typeof PHONE_SECTIONS)[number]["key"] {
  const rest = pathname.replace(/\/+$/, "").slice(`/phones/${kitId}`.length);
  // The flow preview and step editor are outside this layout, so "/flow" is the only Flow address here.
  if (rest === "/flow") return "flow";
  if (rest === "/settings") return "settings";
  if (rest === "/alarms") return "alarms";
  return "calls";
}

/**
 * One phone: its name, group, flow and status, then a section nav (Call log · Flow · Alarms · Settings) above the
 * section that is open. Each section is its own address, so a link or a reload lands on the same section.
 */
export function PhoneLayout() {
  const { kitId } = useParams();
  const location = useLocation();
  const { load, port, hangupLedgerByKit, observedMachineByKit } = useDashboard();
  const [toast, setToast] = useState<string | null>(null);
  const incoming =
    location.state && typeof location.state === "object" && location.state !== null && "flowToast" in location.state
      ? String(location.state.flowToast)
      : null;
  // A toast belongs to the navigation that brought it: the next one, to any section, clears it.
  useEffect(() => {
    setToast(incoming);
  }, [location.key, incoming]);

  if (load.status === "loading") return <p role="status">Loading the dashboard adapter…</p>;
  if (load.status === "error") {
    return (
      <div className="alert" role="alert">
        <h1>Phone unavailable</h1>
        <p>{load.failure.message}</p>
      </div>
    );
  }
  const kit = load.snapshot.kits.find((item) => item.kitId === kitId);
  if (!kit) {
    return (
      <div className="alert" role="alert">
        <h1>Phone not in this household</h1>
        <p>That phone is not in the loaded dashboard. Nothing was created in its place.</p>
        <p>
          <Link className="tap-link" to="/">
            ‹ Phones
          </Link>
        </p>
      </div>
    );
  }
  const machine = load.snapshot.presenceByKitId[kit.kitId] ?? UNOBSERVED_MACHINE;
  const ledger = hangupLedgerByKit[kit.kitId] ?? emptyLedger();
  const observed = mergeObservation(observedMachineByKit[kit.kitId], machine);
  const current = observeAfterLocalHangup(ledger.closedGeneration > 0 ? ledger.closedGeneration : null, observed);
  const machineStatus = deriveStatus(current);
  const status = phoneStatusLabel(machineStatus, current.presence);
  const flow = load.snapshot.flows.find((flow) => flow.flowId === kit.flowId)?.name ?? "No flow yet";
  const section = sectionOf(location.pathname, kit.kitId);
  const outlet: PhoneOutlet = { kit, setToast };

  return (
    <div className="phone-page stack">
      {toast ? (
        <p className="worker-note" role="status">
          {toast}
        </p>
      ) : null}
      <header className="qb-hed page-heading phone-heading">
        <div className="page-heading-text">
          <p className="crumbs">
            <Link className="crumb" to="/">
              ‹ Phones
            </Link>
          </p>
          <div className="phone-title">
            <h1>{kit.displayName}</h1>
            <StatusPill status={machineStatus} presence={current.presence} label={status} />
          </div>
          <p className="phone-meta">
            {kit.groupDisplayName} group · {flow}
          </p>
        </div>
      </header>
      <nav className="phone-sections" aria-label={kit.displayName}>
        {PHONE_SECTIONS.map((item) => (
          <Link
            key={item.key}
            to={`/phones/${kit.kitId}${item.path}`}
            className={section === item.key ? "phone-section active" : "phone-section"}
            aria-current={section === item.key ? "page" : undefined}
          >
            {item.label}
          </Link>
        ))}
      </nav>
      {kit.link === "never_linked" && port.createKitSetupCode && section !== "settings" ? (
        // A phone that has never connected needs its setup code first. That step is in Settings.
        <p className="qb-note">
          <strong>This phone isn&apos;t linked to a kit yet.</strong>{" "}
          <Link to={`/phones/${kit.kitId}/settings`}>Set it up in Settings</Link>
        </p>
      ) : null}
      <Outlet context={outlet} />
    </div>
  );
}

function usePhoneOutlet(): PhoneOutlet {
  return useOutletContext<PhoneOutlet>();
}

/**
 * `/phones/:kitId`: the call log. An old link to a control on the phone card (`#capture-panel-…` or
 * `#phone-settings-…`) now lands on Settings, at that control.
 */
export function PhoneCallLogSection() {
  const { kit } = usePhoneOutlet();
  const { port } = useDashboard();
  const { hash } = useLocation();
  if (hash.startsWith("#capture-panel-") || hash.startsWith("#phone-settings-")) {
    return <Navigate to={{ pathname: `/phones/${kit.kitId}/settings`, hash }} replace />;
  }
  return <PhoneCallLog key={kit.kitId} kit={kit} port={port} />;
}

/** `/phones/:kitId/flow`: the flow this phone plays (its name, sharing, Change flow), then the flow itself. */
export function PhoneFlowSection() {
  const { kit, setToast } = usePhoneOutlet();
  return (
    <>
      <FlowCard kit={kit} onForked={setToast} />
      <FlowPage />
    </>
  );
}

/** `/phones/:kitId/alarms`: the times this phone rings by itself, and what picking up then runs. */
export function PhoneAlarmsSection() {
  const { kit } = usePhoneOutlet();
  return <PhoneAlarms key={kit.kitId} kit={kit} />;
}

/**
 * `/phones/:kitId/settings`: everything that was on the phone's card: rename, group and move, setup code and
 * re-link, adults-only, the AI and recording switches, copy and paste flow, and the group's Ring.
 */
export function PhoneSettingsSection() {
  const { kit } = usePhoneOutlet();
  const { load, port } = useDashboard();
  const clip = useFlowClipboard();
  const [groupNote, setGroupNote] = useState<GroupNote | null>(null);
  if (load.status !== "ready") return null;
  const machine = load.snapshot.presenceByKitId[kit.kitId] ?? UNOBSERVED_MACHINE;
  const canShare = load.snapshot.kits.length > 1;
  return (
    <section className="phone-settings stack" aria-labelledby={`phone-settings-title-${kit.kitId}`}>
      <h2 id={`phone-settings-title-${kit.kitId}`} className="sr-only">
        Settings
      </h2>
      {groupNote ? (
        <p className={groupNote.ok ? "worker-note" : "alert"} role={groupNote.ok ? "status" : "alert"}>
          {groupNote.text}
        </p>
      ) : null}
      <KitCard
        mode="page"
        kit={kit}
        machine={machine}
        port={port}
        onGroupNote={setGroupNote}
        clipboard={clip.clipboard}
        onCopyFlow={canShare ? () => clip.copy(kit) : undefined}
        onPasteFlow={canShare ? () => clip.paste(kit) : undefined}
        onClearCopy={canShare ? () => clip.clear() : undefined}
      />
      {load.snapshot.groups
        .filter((item) => item.groupId === kit.groupId || item.kitCount === 0)
        .map((item) => (
          <section key={item.groupId} className="group-card" aria-labelledby={`group-${item.groupId}`}>
            <GroupHeader group={item} onNote={setGroupNote} />
          </section>
        ))}
      <NewGroup onNote={setGroupNote} />
    </section>
  );
}

/**
 * The old top-level Calls page. A phone named with `?phone=` goes to that phone's call log, and so does a household
 * with one phone. Anything else goes to the phones list.
 */
export function CallsRedirect() {
  const [params] = useSearchParams();
  const { load } = useDashboard();
  if (load.status === "loading") return <p role="status">Loading your phones…</p>;
  if (load.status !== "ready") return <Navigate to="/" replace />;
  const kits = load.snapshot.kits;
  const named = kits.find((kit) => kit.kitId === params.get("phone"));
  const phone = named ?? (kits.length === 1 ? kits[0] : undefined);
  return <Navigate to={phone ? `/phones/${phone.kitId}` : "/"} replace />;
}
