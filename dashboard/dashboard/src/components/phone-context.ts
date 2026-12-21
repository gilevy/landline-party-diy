import { useParams } from "react-router";
import { useDashboard } from "@/load-context";
import type { KitRow } from "@/port/types";

/**
 * The phone this page was opened for, when that phone is loaded and still uses this flow.
 * The route is always under `/phones/:kitId`. Anything else is no phone context.
 */
export function usePhoneContext(flowId: string | undefined): { phone: KitRow | null } {
  const { kitId } = useParams();
  const { load } = useDashboard();
  const phone =
    kitId && load.status === "ready"
      ? (load.snapshot.kits.find((kit) => kit.kitId === kitId && (flowId === undefined || kit.flowId === flowId)) ?? null)
      : null;
  return { phone };
}
