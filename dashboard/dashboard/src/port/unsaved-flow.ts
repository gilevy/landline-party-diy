import { useSyncExternalStore } from "react";

/**
 * How many unsaved changes the Call Map holds. Controls outside the map that would swap or rename the flow under it
 * (Change flow, Use a different flow, Rename) read this and wait until the changes are saved or discarded.
 */
let count = 0;
const listeners = new Set<() => void>();

export function setUnsavedFlowChanges(next: number): void {
  if (next === count) return;
  count = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUnsavedFlowChanges(): number {
  return useSyncExternalStore(subscribe, () => count, () => 0);
}

export const UNSAVED_FLOW_HINT = "Save or discard your changes to the call first.";
