import { useDashboard } from "@/load-context";

/**
 * The Operators route when this view cannot manage operator accounts: the sample preview, the client-only build, or
 * a Worker without the operator routes. The working page is the live entry's (`live/operators-page.tsx`).
 */
export function OperatorsUnavailable() {
  const { load } = useDashboard();
  return (
    <div className="alert" role="alert">
      <h1>Operators unavailable</h1>
      <p>
        {load.status === "ready" && load.snapshot.mode === "local_worker"
          ? "This Worker does not have operator accounts yet. Deploy the current Worker to manage them here."
          : "Operator accounts are managed on a Worker. This view is not connected to one."}
      </p>
    </div>
  );
}
