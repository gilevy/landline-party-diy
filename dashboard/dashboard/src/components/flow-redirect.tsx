import { Navigate, useLocation, useParams, useSearchParams } from "react-router";
import { useDashboard } from "@/load-context";

/**
 * Old /flows addresses. One phone using that flow goes to that phone's flow. None, or more than one, goes to Phones.
 * A step or preview path is kept when the phone is unambiguous.
 */
export function FlowLegacyRedirect() {
  const { flowId, stepId } = useParams();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const { load } = useDashboard();
  if (load.status === "loading") return <p role="status">Loading your phones…</p>;
  if (load.status !== "ready" || !flowId) return <Navigate to="/" replace />;
  const users = load.snapshot.kits.filter((kit) => kit.flowId === flowId);
  const named = users.find((kit) => kit.kitId === params.get("phone"));
  const phone = named ?? (users.length === 1 ? users[0] : null);
  if (!phone) return <Navigate to="/" replace />;
  const preview = /\/preview\/?$/.test(pathname);
  const tail = stepId ? `/steps/${encodeURIComponent(stepId)}` : preview ? "/preview" : "";
  return <Navigate to={`/phones/${phone.kitId}/flow${tail}`} replace />;
}
