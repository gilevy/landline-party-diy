import { statusLabel } from "@/port/status-label";
import type { KitStatus, PresenceLink } from "@/port/types";

export function StatusPill({
  status,
  presence,
  label,
}: {
  status: KitStatus;
  presence: PresenceLink;
  label?: string;
}) {
  return (
    <span className={`status status-${status}`} data-presence={presence}>
      <span className="status-dot" aria-hidden="true" />
      <span>{label ?? statusLabel(status)}</span>
    </span>
  );
}
