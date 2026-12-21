import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Navigate, Outlet, useMatch, type RouteObject } from "react-router";
import { AgentEditorPage } from "@/components/agent-editor";
import { ChatsPage } from "@/components/chats-page";
import { FlowPreviewPage } from "@/components/flow-preview";
import { FlowLegacyRedirect } from "@/components/flow-redirect";
import { FlowsPage } from "@/components/flows-page";
import { KitSetupCodeDialog, type KitSetupCodeTarget } from "@/components/kit-setup-code";
import { IntegrationsPage, type IntegrationKeyForm } from "@/components/integrations-page";
import { KitsPage } from "@/components/kits-page";
import { OperatorsUnavailable } from "@/components/operators-unavailable";
import { CallsRedirect, PhoneAlarmsSection, PhoneFlowSection, PhoneCallLogSection, PhoneLayout, PhoneSettingsSection } from "@/components/phone-page";
import { FlowClipboardProvider } from "@/components/paste-flow";
import { Shell } from "@/components/shell";
import { DashboardProvider, type LoadState, type RefreshOutcome } from "@/load-context";
import { chatsOpen } from "@/port/chats";
import { beginRequest, isCurrentRequest } from "@/port/latest-request";
import { useHangupLedger } from "@/port/use-hangup-ledger";
import type { DashboardPort, PortFailure } from "@/port/types";

const READ_FAILED: PortFailure = {
  ok: false,
  error: "adapter_failed",
  message: "The dashboard adapter failed while reading. No kit assignment is shown.",
};

const EDITOR_REFRESH_FAILED =
  "This editor could not refresh. The text on this screen was kept. Nothing was applied to a kit.";

/**
 * Pages only the Worker-connected entry (`live/`) has. The app source never imports `live/`, so that entry passes
 * them in. `operators` holds a password field, which the client-only production bundle must not contain.
 */
export interface LivePages {
  operators?: ReactNode;
  /** The Firmware page. It has a file field, which the client-only production bundle must not contain. */
  firmware?: ReactNode;
  /** Shown at the foot of the sidebar: the live entry's Sign out button. */
  session?: ReactNode;
  /** The write-only key field on the Integrations page. It has a password-type input, so it lives in `live/`. */
  integrationKeyForm?: IntegrationKeyForm;
}

export function dashboardRouteObjects(port: DashboardPort, probe?: ReactNode, livePages: LivePages = {}): RouteObject[] {
  return [
    {
      path: "/",
      element: <RootLayout port={port} probe={probe} session={livePages.session} />,
      children: [
        { index: true, element: <KitsPage /> },
        { path: "kits", element: <Navigate to="/" replace /> },
        {
          // The phone's page: a header and section nav above the Call log, Flow or Settings.
          path: "phones/:kitId",
          element: <PhoneLayout />,
          children: [
            { index: true, element: <PhoneCallLogSection /> },
            { path: "calls", element: <Navigate to=".." relative="path" replace /> },
            { path: "flow", element: <PhoneFlowSection /> },
            { path: "alarms", element: <PhoneAlarmsSection /> },
            { path: "settings", element: <PhoneSettingsSection /> },
          ],
        },
        { path: "phones/:kitId/flow/preview", element: <FlowPreviewPage /> },
        { path: "phones/:kitId/flow/steps/:stepId", element: <AgentEditorPage /> },
        { path: "flows", element: <FlowsPage /> },
        { path: "flows/:flowId", element: <FlowLegacyRedirect /> },
        { path: "flows/:flowId/preview", element: <FlowLegacyRedirect /> },
        { path: "flows/:flowId/steps/:stepId", element: <FlowLegacyRedirect /> },
        { path: "calls", element: <CallsRedirect /> },
        { path: "chats", element: <ChatsPage /> },
        { path: "integrations", element: <IntegrationsPage keyForm={livePages.integrationKeyForm} /> },
        { path: "operators", element: livePages.operators ?? <OperatorsUnavailable /> },
        {
          path: "firmware",
          element: livePages.firmware ?? (
            <div className="alert" role="alert">
              <h1>Firmware</h1>
              <p>Firmware uploads need the dashboard connected to your Worker.</p>
            </div>
          ),
        },
        {
          path: "*",
          element: (
            <div className="alert" role="alert">
              <h1>Page not in this dashboard</h1>
              <p>That address is not a kits, flows, chats, integrations, operators, or firmware route.</p>
            </div>
          ),
        },
      ],
    },
  ];
}

function editorStepReady(load: LoadState, kitId: string | undefined, stepId: string | undefined): boolean {
  if (load.status !== "ready" || !kitId || !stepId) return false;
  const kit = load.snapshot.kits.find((item) => item.kitId === kitId);
  const flow = load.snapshot.flows.find((item) => item.flowId === kit?.flowId);
  return flow?.steps.some((item) => item.id === stepId) === true;
}

function RootLayout({ port, probe = null, session = null }: { port: DashboardPort; probe?: ReactNode; session?: ReactNode }) {
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);
  const loadRef = useRef(load);
  // Nothing calls requestHangup, so closedGeneration stays 0 and this ledger does not drop a session.
  // Observations are still merged for the phone's status. There is no hang-up control.
  const hangups = useHangupLedger(port);
  const requestRef = useRef(0);
  const editorMatch = useMatch("/phones/:kitId/flow/steps/:stepId");
  /**
   * The phone whose setup code dialog is open. It is held here, above the pages, and nothing is read from the Worker
   * while it is open: a re-read could move or remove the phone's card, or find the session ended, and any of those
   * would take a code that cannot be shown again off the screen. The ref is what `reload` checks, so a poll that fires
   * in the same tick as the button press is stopped too.
   */
  const [setupCodeFor, setSetupCodeFor] = useState<KitSetupCodeTarget | null>(null);
  const setupCodeOpen = useRef(false);
  /**
   * Where focus goes back to when the dialog closes: the element given as `returnFocusTo`, else whatever had focus
   * when the dialog opened. Radix's modal dialog cancels its focus scope's return on close and focuses its
   * Dialog.Trigger instead; this dialog has no Trigger, so without this nothing gets focus back. This returns it to
   * the opener, if that is still on the page.
   */
  const setupCodeOpener = useRef<Element | null>(null);
  loadRef.current = load;

  const clearRefreshWarning = useCallback(() => setRefreshWarning(null), []);

  const reload = useCallback(async (): Promise<RefreshOutcome> => {
    if (setupCodeOpen.current) return { outcome: "paused" };
    const token = beginRequest(requestRef);
    try {
      const result = await port.read();
      if (!isCurrentRequest(requestRef, token)) return { outcome: "superseded" };
      if (result.ok) {
        setLoad({ status: "ready", snapshot: result.snapshot });
        setRefreshWarning(null);
        return { outcome: "ok", snapshot: result.snapshot };
      }
      if (loadRef.current.status === "ready") {
        setRefreshWarning(EDITOR_REFRESH_FAILED);
        return { outcome: "failed" };
      }
      setRefreshWarning(null);
      setLoad({ status: "error", failure: result });
      return { outcome: "failed" };
    } catch {
      if (!isCurrentRequest(requestRef, token)) return { outcome: "superseded" };
      if (loadRef.current.status === "ready") {
        setRefreshWarning(EDITOR_REFRESH_FAILED);
        return { outcome: "failed" };
      }
      setRefreshWarning(null);
      setLoad({ status: "error", failure: READ_FAILED });
      return { outcome: "failed" };
    }
  }, [port]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const openKitSetupCode = useCallback((kit: KitSetupCodeTarget, returnFocusTo?: Element | null) => {
    setupCodeOpen.current = true;
    setupCodeOpener.current = returnFocusTo ?? document.activeElement;
    setSetupCodeFor(kit);
  }, []);

  useEffect(() => {
    if (setupCodeFor) return;
    const opener = setupCodeOpener.current;
    setupCodeOpener.current = null;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
  }, [setupCodeFor]);

  /** Closing forgets the code (the dialog unmounts) and catches up on what was not read while it was open. */
  const closeKitSetupCode = useCallback(() => {
    setupCodeOpen.current = false;
    setSetupCodeFor(null);
    void reload();
  }, [reload]);

  const value = useMemo(
    () => ({
      load,
      port,
      refreshWarning,
      clearRefreshWarning,
      reload,
      openKitSetupCode,
      ...hangups,
    }),
    [
      load,
      port,
      refreshWarning,
      clearRefreshWarning,
      reload,
      openKitSetupCode,
      hangups,
    ],
  );
  const chatsAvailable = load.status === "ready" && chatsOpen(load.snapshot);
  const editorOpen = editorStepReady(load, editorMatch?.params.kitId, editorMatch?.params.stepId);
  const screen = editorOpen ? "editor" : "page";

  return (
    <DashboardProvider value={value}>
      <Shell chatsAvailable={chatsAvailable} screen={screen} session={session}>
        {probe}
        <FlowClipboardProvider>
          <Outlet />
        </FlowClipboardProvider>
        {setupCodeFor ? <KitSetupCodeDialog key={setupCodeFor.kitId} port={port} kit={setupCodeFor} onClose={closeKitSetupCode} /> : null}
      </Shell>
    </DashboardProvider>
  );
}
