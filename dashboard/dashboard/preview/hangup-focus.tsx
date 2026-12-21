import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { initialKitState } from "../../shared/contracts/index";
import { KitCard } from "@/components/kit-card";
import { DashboardProvider } from "@/load-context";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import { useHangupLedger } from "@/port/use-hangup-ledger";
import type { DashboardPort, HangupResult, KitMachineState, KitRow } from "@/port/types";
import "@/styles.css";

/** Preview-harness copy: the four edit methods refuse exactly as the production adapter does. */
function refusedEdits(): Pick<DashboardPort, "saveStepDraft" | "discardStepDraft" | "applyFlowDrafts" | "assignFlowToKit"> {
  const adapter = new UnconfiguredAdapter();
  return {
    saveStepDraft: (input) => adapter.saveStepDraft(input),
    discardStepDraft: (key) => adapter.discardStepDraft(key),
    applyFlowDrafts: (input) => adapter.applyFlowDrafts(input),
    assignFlowToKit: (input) => adapter.assignFlowToKit(input),
  };
}

const kit: KitRow = {
  kitId: "kit_desk_handset",
  displayName: "Desk Handset",
  groupId: "group_front_room",
  groupDisplayName: "Front Room",
  ringPolicy: "one_idle_kit",
  flowId: "flow_agent_first_desk",
  revision: 1,
  entryStepId: "agent_entry",
  entryType: "agent",
  menuOrGreetingBeforeAgent: false,
};

function inCall(generation: number): KitMachineState {
  return {
    ...initialKitState(),
    presence: "fresh",
    status: "in_call",
    generation,
    session: {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation,
      agentReady: false,
      providerReady: false,
      optedIn: false,
      pinnedFlow: { flowId: kit.flowId, revision: 1, entryStepId: kit.entryStepId, entryType: "agent" },
      execution: "not_run",
    },
  };
}

type Release = (kind: "fail" | "ok" | "newer") => void;

function Harness() {
  const [machine, setMachine] = useState(() => inCall(1));
  useEffect(() => {
    (window as Window & { __yyShowNewer?: () => void }).__yyShowNewer = () => setMachine(inCall(2));
  }, []);
  const port: DashboardPort = {
    async read() {
      return { ok: false, error: "unconfigured", message: "This harness does not load a dashboard." };
    },
    async ring() {
      return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
    },
    async hangup(_kitId, generation) {
      return new Promise<HangupResult>((resolve) => {
        const release: Release = (kind) => {
          if (kind === "fail") {
            resolve({
              ok: false,
              error: "unconfigured",
              message: "Hangup was not sent.",
              resurrected: false,
              state: { ...inCall(generation), session: null, lastClosedGeneration: 0 },
            });
            return;
          }
          if (kind === "newer") {
            resolve({
              ok: false,
              error: "stale_generation",
              message: "Hangup was not sent. That generation is not the kit's current call.",
              resurrected: false,
              state: inCall(generation + 1),
            });
            return;
          }
          resolve({
            ok: true,
            message: "down",
            resurrected: false,
            state: { ...inCall(generation), session: null, lastClosedGeneration: generation },
          });
        };
        (window as Window & { __yyRelease?: Release }).__yyRelease = release;
      });
    },
    ...refusedEdits(),
  };
  const hangups = useHangupLedger(port);
  return (
    <DashboardProvider
      value={{
        load: { status: "loading" },
        port,
        refreshWarning: null,
        clearRefreshWarning: () => undefined,
        reload: async () => ({ outcome: "superseded" }),
        openKitSetupCode: () => undefined,
        ...hangups,
      }}
    >
      <MemoryRouter>
        <KitCard kit={kit} machine={machine} port={port} />
      </MemoryRouter>
    </DashboardProvider>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Harness />);
