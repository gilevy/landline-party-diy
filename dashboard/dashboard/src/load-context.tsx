import { createContext, useContext } from "react";
import type { KitSetupCodeTarget } from "@/components/kit-setup-code";
import type { HangupLedger } from "@/port/hangup-ledger";
import type { DashboardPort, DashboardSnapshot, KitMachineState, PortFailure } from "@/port/types";

export type LoadState =
  | { status: "loading" }
  | { status: "error"; failure: PortFailure }
  | { status: "ready"; snapshot: DashboardSnapshot };

/**
 * "paused": nothing was read, because a setup code dialog is open (see src/components/kit-setup-code.tsx).
 * "ok" carries the snapshot `reload` just stored, so a caller can use it without reading again.
 */
export type RefreshOutcome =
  | { outcome: "ok"; snapshot: DashboardSnapshot }
  | { outcome: "failed" | "superseded" | "paused" };

export interface DashboardContextValue {
  load: LoadState;
  port: DashboardPort;
  refreshWarning: string | null;
  clearRefreshWarning: () => void;
  reload: () => Promise<RefreshOutcome>;
  /**
   * Opens the setup code dialog for one phone, above the pages. Re-reads are paused until it closes. `returnFocusTo`
   * is where focus goes when the dialog closes; without it, whatever has focus when it opens.
   */
  openKitSetupCode: (kit: KitSetupCodeTarget, returnFocusTo?: Element | null) => void;
  hangupLedgerByKit: Readonly<Record<string, HangupLedger>>;
  requestHangup: (kitId: string, generation: number) => Promise<void>;
  observedMachineByKit: Readonly<Record<string, KitMachineState>>;
  noteKitObservation: (kitId: string, state: KitMachineState) => void;
}

const DashboardContext = createContext<DashboardContextValue | null>(null);

export function DashboardProvider({ value, children }: { value: DashboardContextValue; children: React.ReactNode }) {
  return <DashboardContext.Provider value={value}>{children}</DashboardContext.Provider>;
}

export function useDashboard(): DashboardContextValue {
  const value = useContext(DashboardContext);
  if (!value) throw new Error("missing dashboard context");
  return value;
}
