import { useCallback, useRef, useState } from "react";
import { mergeObservation, sameMachine, sessionGeneration } from "./hangup";
import {
  applyObservation,
  beginHangup,
  classifyHangupReply,
  emptyLedger,
  settleHangup,
  type HangupEvent,
  type HangupLedger,
} from "./hangup-ledger";
import type { DashboardPort, KitMachineState } from "./types";

export function useHangupLedger(port: DashboardPort) {
  const [hangupLedgerByKit, setLedgers] = useState<Record<string, HangupLedger>>({});
  const [observedMachineByKit, setObserved] = useState<Record<string, KitMachineState>>({});
  const ledgersRef = useRef(hangupLedgerByKit);
  const observedRef = useRef(observedMachineByKit);
  ledgersRef.current = hangupLedgerByKit;
  observedRef.current = observedMachineByKit;

  const publishLedgers = (next: Record<string, HangupLedger>) => {
    ledgersRef.current = next;
    setLedgers(next);
  };
  const publishObserved = (next: Record<string, KitMachineState>) => {
    observedRef.current = next;
    setObserved(next);
  };

  const noteKitObservation = useCallback((kitId: string, incoming: KitMachineState) => {
    const previous = observedRef.current[kitId];
    const merged = mergeObservation(previous, incoming);
    if (!sameMachine(merged, previous)) {
      publishObserved({ ...observedRef.current, [kitId]: merged });
    }
    const ledger = ledgersRef.current[kitId];
    if (!ledger) return;
    const next = applyObservation(ledger, sameMachine(merged, previous) && previous ? previous : merged);
    if (next === ledger) return;
    publishLedgers({ ...ledgersRef.current, [kitId]: next });
  }, []);

  const requestHangup = useCallback(
    async (kitId: string, generation: number) => {
      const begun = beginHangup(ledgersRef.current[kitId] ?? emptyLedger(), generation);
      if (!begun.started) return;
      publishLedgers({ ...ledgersRef.current, [kitId]: begun.ledger });
      let event: HangupEvent = { type: "malformed" };
      try {
        event = classifyHangupReply(await port.hangup(kitId, generation));
        if (event.type === "reply") {
          const merged = mergeObservation(observedRef.current[kitId], event.remote.state);
          publishObserved({ ...observedRef.current, [kitId]: merged });
        }
      } catch {
        event = { type: "throw" };
      } finally {
        const observed = observedRef.current[kitId];
        const visible = observed ? sessionGeneration(observed) : 0;
        const current = ledgersRef.current[kitId] ?? emptyLedger();
        let next: HangupLedger;
        try {
          next = settleHangup(current, generation, event, visible);
        } catch {
          try {
            next = settleHangup(current, generation, { type: "malformed" }, visible);
          } catch {
            next = {
              ...current,
              outstanding: current.outstanding.filter((item) => item !== generation),
              unconfirmed:
                current.unconfirmed && current.unconfirmed.generation > generation
                  ? current.unconfirmed
                  : { generation, message: "The hangup was not confirmed. The phone may still be in a call." },
            };
          }
        }
        publishLedgers({ ...ledgersRef.current, [kitId]: next });
      }
    },
    [port],
  );

  return { hangupLedgerByKit, observedMachineByKit, noteKitObservation, requestHangup };
}
