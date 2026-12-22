import { CompanionUI } from "@/components/computer-companions";
import { companionUI } from "./companions";
import { StrictMode, useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import { Button } from "@/components/ui/button";
import { dashboardRouteObjects } from "@/routes";
import "@/styles.css";
import { DEPLOYED_BANNER, LIVE_BANNER, WorkerHttpAdapter } from "./http-adapter";
import { LivePoller } from "./live-poller";
import { IntegrationKeyForm } from "./integration-key-form";
import { OperatorsPage } from "./operators-page";
import { FirmwarePage } from "./firmware-page";
import { CONNECT_PATH, ConnectAgent } from "./connect-agent";
import { checkSession, signOut, type SessionState } from "./session";
import { LOCAL_OPERATOR, SignIn } from "./sign-in";

/** True on the local dev server (`npm run dev:live`). False when a deployed Worker serves this page. */
const LOCAL = LOCAL_OPERATOR;

function LiveApp() {
  const [session, setSession] = useState<SessionState>("checking");
  const onSignedOut = useCallback(() => setSession("signed_out"), []);
  const port = useMemo(() => new WorkerHttpAdapter({ onSignedOut, banner: LOCAL ? LIVE_BANNER : DEPLOYED_BANNER }), [onSignedOut]);
  const signOutButton = useMemo(
    () => (
      <Button
        variant="outline"
        className="sign-out"
        onClick={() => {
          void signOut().then(() => setSession("signed_out"));
        }}
      >
        Sign out
      </Button>
    ),
    [],
  );
  const router = useMemo(
    () => createBrowserRouter(dashboardRouteObjects(port, <LivePoller />, { operators: <OperatorsPage />, firmware: <FirmwarePage />, session: signOutButton, integrationKeyForm: (props) => <IntegrationKeyForm {...props} /> })),
    [port, signOutButton],
  );

  useEffect(() => {
    void checkSession().then(setSession);
  }, []);

  if (session === "checking") {
    return (
      <div className="app" data-screen="page">
        <main id="content" className="content">
          <p role="status">Checking the operator session…</p>
        </main>
      </div>
    );
  }
  if (session !== "signed_in") return <SignIn onSignedIn={() => setSession("signed_in")} unreachable={session === "unreachable"} />;
  // An app sent the owner here to approve it. The page stands alone, so nothing else on the dashboard is one click away.
  if (window.location.pathname === CONNECT_PATH) return <ConnectAgent query={window.location.search} />;
  return <CompanionUI.Provider value={companionUI}><RouterProvider router={router} /></CompanionUI.Provider>;
}

const root = document.getElementById("root");
if (!root) throw new Error("missing root");

createRoot(root).render(
  <StrictMode>
    <LiveApp />
  </StrictMode>,
);
