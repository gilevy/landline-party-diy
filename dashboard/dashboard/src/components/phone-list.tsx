import { useState } from "react";
import { Link } from "react-router";
import { ChevronRight } from "lucide-react";
import { deriveStatus, initialKitState } from "../../../shared/contracts/index";
import { useDashboard } from "@/load-context";
import { phoneStatusLabel } from "@/port/flow-share";
import { mergeObservation, observeAfterLocalHangup } from "@/port/hangup";
import { emptyLedger } from "@/port/hangup-ledger";
import type { DashboardSnapshot, KitRow, KitStatus, PresenceLink } from "@/port/types";
import { dayLabel, formatTime } from "./call-log";
import type { RecentCall, RecentCallsState } from "./overview";
import { StatusPill } from "./status-pill";

const UNOBSERVED_MACHINE = initialKitState();

export interface PhoneStatus {
  machine: KitStatus;
  presence: PresenceLink;
  label: ReturnType<typeof phoneStatusLabel>;
}

/** What a phone's status line says: its observed state, after any hangup this screen made. */
export function usePhoneStatuses(snapshot: DashboardSnapshot): Map<string, PhoneStatus> {
  const { hangupLedgerByKit, observedMachineByKit } = useDashboard();
  const out = new Map<string, PhoneStatus>();
  for (const kit of snapshot.kits) {
    const machine = snapshot.presenceByKitId[kit.kitId] ?? UNOBSERVED_MACHINE;
    const ledger = hangupLedgerByKit[kit.kitId] ?? emptyLedger();
    const observed = mergeObservation(observedMachineByKit[kit.kitId], machine);
    const current = observeAfterLocalHangup(ledger.closedGeneration > 0 ? ledger.closedGeneration : null, observed);
    const status = deriveStatus(current);
    out.set(kit.kitId, { machine: status, presence: current.presence, label: phoneStatusLabel(status, current.presence) });
  }
  return out;
}

/**
 * The phones as one table: name, status, flow and last call. Each phone is an article named by its heading, so a
 * screen reader can jump between phones, and the name is the link to the phone's page.
 */
export function PhoneList({
  kits,
  snapshot,
  calls = null,
}: {
  kits: KitRow[];
  snapshot: DashboardSnapshot;
  numbers?: Map<string, number>;
  calls?: RecentCallsState;
}) {
  const statuses = usePhoneStatuses(snapshot);
  const showLast = calls !== null;
  return (
    <div className={showLast ? "phone-list phone-table with-last" : "phone-list phone-table"}>
      <div className="phone-table-head" aria-hidden="true">
        <span>Phone</span>
        <span>Status</span>
        <span>Flow</span>
        {showLast ? <span>Last call</span> : null}
      </div>
      {kits.map((kit) => (
        <PhoneRow
          key={kit.kitId}
          kit={kit}
          snapshot={snapshot}
          status={statuses.get(kit.kitId)!}
          last={
            calls === null
              ? undefined
              : calls.status === "loading"
                ? "loading"
                : calls.failedKitIds.has(kit.kitId)
                  ? "failed"
                  : (calls.calls.find((call) => call.kitId === kit.kitId) ?? null)
          }
        />
      ))}
    </div>
  );
}

function PhoneRow({
  kit,
  snapshot,
  status,
  last,
}: {
  kit: KitRow;
  snapshot: DashboardSnapshot;
  status: PhoneStatus;
  last: RecentCall | null | "loading" | "failed" | undefined;
}) {
  const flow = snapshot.flows.find((flow) => flow.flowId === kit.flowId)?.name;
  const shared = snapshot.kits.some((other) => other.kitId !== kit.kitId && other.flowId === kit.flowId && kit.flowId !== "");
  return (
    <article className="phone-row" aria-labelledby={`phone-${kit.kitId}`}>
      <div className="phone-row-cell phone-row-title">
        <h2 id={`phone-${kit.kitId}`} className="phone-row-name">
          <Link to={`/phones/${kit.kitId}`}>{kit.displayName}</Link>
        </h2>
        <span className="phone-row-group">{kit.groupDisplayName}</span>
        {kit.firmware ? (
          <span className="phone-row-group phone-row-firmware">
            {kit.firmware.version ? `Firmware ${kit.firmware.version}` : "Firmware not reported yet"}
            {kit.firmware.updateAvailable ? (
              <>
                {" · "}
                <span className="firmware-update">
                  Update available{snapshot.firmwareLatest ? ` (${snapshot.firmwareLatest.version})` : ""}
                </span>
                {" "}
                {kit.firmware.takesUpdates === false ? (
                  <span className="firmware-update-note">Needs one USB flash before it can update over Wi-Fi.</span>
                ) : (
                  <FirmwareUpdateButton kitId={kit.kitId} name={kit.displayName} />
                )}
              </>
            ) : null}
            {kit.firmware.updateAvailable && kit.firmware.update && kit.firmware.update.version !== kit.firmware.version ? (
              <span className="firmware-update-note">{updateReportLabel(kit.firmware.update)}</span>
            ) : null}
          </span>
        ) : null}
      </div>
      <div className="phone-row-cell">
        <StatusPill status={status.machine} presence={status.presence} label={status.label} />
      </div>
      <p className="phone-row-cell phone-row-meta">
        <span>{flow ?? "No flow yet"}</span>
        {shared ? <span className="share-tag">Shared</span> : null}
      </p>
      {last !== undefined ? (
        <p className="phone-row-cell phone-row-last">
          {last === "loading"
            ? "…"
            : last === "failed"
              ? "Couldn't load"
              : last === null
                ? "No calls yet"
                : `${dayLabel(last.startedAt)}, ${formatTime(last.startedAt)}`}
        </p>
      ) : null}
      <ChevronRight className="phone-row-go" aria-hidden="true" />
    </article>
  );
}

/** The firmware's reason words (firmware/src/ota.c), in plain words. Unknown ones are shown as they are. */
const UPDATE_REASONS: Record<string, string> = {
  busy: "it was busy with another update",
  unsupported: "its firmware cannot take updates over Wi-Fi",
  not_newer: "it already runs this version or a newer one",
  too_large: "the build does not fit",
  invalid_image: "the build is not signed with the key it trusts, or is damaged",
  wrong_version: "the build is not the version it was offered",
  download_failed: "the download did not finish",
};

/** An in-progress report older than this is stale: the phone forgets an update it was waiting on when it restarts. */
export const UPDATE_REPORT_STALE_MS = 60 * 60 * 1000;

/** The phone's latest report on an update it was sent, in plain words. */
export function updateReportLabel(update: { version: string; state: string; reason: string | null; at: string }, now: number = Date.now()): string {
  const v = update.version;
  const at = Date.parse(update.at);
  const stamp = Number.isNaN(at) ? "" : `${dayLabel(at, now)}, ${formatTime(at)}`;
  const when = stamp ? ` (${stamp})` : "";
  const why = update.reason ? `: ${UPDATE_REASONS[update.reason] ?? update.reason}` : "";
  const inProgress = update.state === "waiting" || update.state === "downloading" || update.state === "restarting";
  if (inProgress && !Number.isNaN(at) && now - at > UPDATE_REPORT_STALE_MS) {
    return `Update ${v}: no news from the phone (last report ${stamp}). Press Update to send it again.`;
  }
  switch (update.state) {
    case "waiting":
      return update.reason === "line_busy" ? `Update ${v}: waiting for the handset to be hung up.` : `Update ${v}: waiting for the line to be free.`;
    case "downloading":
      return `Update ${v}: downloading.`;
    case "restarting":
      return `Update ${v}: installed, restarting.`;
    case "failed":
      return `Update ${v} failed${why}${when}. The phone kept its current version.`;
    case "refused":
      return `Update ${v} refused by the phone${why}${when}.`;
    case "rolled_back":
      return `Update ${v} did not start properly${when}, so the phone went back to its previous version.`;
    default:
      return `Update ${v}: ${update.state}${when}.`;
  }
}

/**
 * Sends the newest uploaded build to this one phone. The phone decides when it is safe to install (handset on the
 * hook, no call or ring) and whether it trusts the signature; the note says the offer was sent, not installed.
 */
function FirmwareUpdateButton({ kitId, name }: { kitId: string; name: string }) {
  const { port } = useDashboard();
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  if (!port.updateKitFirmware) return null;
  const update = port.updateKitFirmware.bind(port);
  async function send() {
    setSending(true);
    setNote(null);
    try {
      const result = await update(kitId);
      setNote({ ok: result.ok, text: result.message });
    } catch {
      setNote({ ok: false, text: "The request failed. It is not known whether the update was sent. Try again." });
    } finally {
      setSending(false);
    }
  }
  return (
    <>
      <button type="button" className="text-link firmware-update-button" onClick={() => void send()}
        disabled={sending}
        aria-busy={sending}
        aria-label={sending ? `Sending update to ${name}` : `Update ${name}`}
      >
        {sending ? "Sending…" : "Update"}
      </button>
      {/* Mounted empty so screen readers announce the result when it is filled in. */}
      <span className={note && !note.ok ? "firmware-update-note firmware-update-error" : "firmware-update-note"} role="status" aria-live="polite">
        {note?.text ?? ""}
      </span>
    </>
  );
}
