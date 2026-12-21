import type { FlowStep } from "../../../shared/contracts/flow";

/** Where a call can go after this step. A step with no way on (Hang up, or a missing next step) ends the call there. */
function nextIds(step: FlowStep): (string | null)[] {
  switch (step.type) {
    case "play":
    case "gather":
    case "agent":
      return [step.nextStepId];
    case "branch":
      return [...(step.cases ?? []).map((item) => item.nextStepId), step.defaultStepId];
    case "dial":
      return [step.onAnswerStepId, step.onNoAnswerStepId];
    case "hangup":
      return [];
    default:
      // A step type this dashboard does not know (a newer Worker): treat it as ending the call rather than throwing,
      // since this runs on every phone card.
      return [];
  }
}

/**
 * Whether a call on this flow can reach an AI agent step, at pickup or later. Only steps reachable from the entry
 * count, so a leftover agent step nothing leads to does not ask for AI calls.
 */
export function reachesAgent(flow: { entryStepId: string; steps: FlowStep[] }): "entry" | "later" | null {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const entry = byId.get(flow.entryStepId);
  if (!entry) return null;
  if (entry.type === "agent") return "entry";
  const seen = new Set<string>([entry.id]);
  const queue: FlowStep[] = [entry];
  while (queue.length > 0) {
    const step = queue.shift() as FlowStep;
    for (const id of nextIds(step)) {
      if (id === null || seen.has(id)) continue;
      seen.add(id);
      const next = byId.get(id);
      if (!next) continue;
      if (next.type === "agent") return "later";
      queue.push(next);
    }
  }
  return null;
}
