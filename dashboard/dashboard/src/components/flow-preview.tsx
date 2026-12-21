import { useState } from "react";
import { Link, useParams } from "react-router";
import { useDashboard } from "@/load-context";
import type { FlowRevision } from "@/port/types";
import { STEP_KIND, startsOnEntryAgent } from "./flow-stack";
import { TextWithIds } from "./text-with-ids";
import { Button } from "./ui/button";

/**
 * A walk-through of the steps already on the flow. It never rings, never saves, and never calls the Worker.
 * The steps are the ones the dashboard read already returned.
 */
export function FlowPreviewPage() {
  const { kitId } = useParams();
  const { load } = useDashboard();
  if (load.status === "loading") return <p role="status">Loading the dashboard adapter…</p>;
  if (load.status === "error") {
    return (
      <div className="alert" role="alert">
        <h1>Preview unavailable</h1>
        <p>
          <TextWithIds text={load.failure.message} />
        </p>
      </div>
    );
  }
  const kit = load.snapshot.kits.find((item) => item.kitId === kitId);
  const flow = kit ? load.snapshot.flows.find((item) => item.flowId === kit.flowId) : undefined;
  if (!flow) {
    return (
      <div className="alert" role="alert">
        <h1>Flow not in this sample</h1>
        <p>That flow id is not in the loaded contract sample. Nothing was created in its place.</p>
      </div>
    );
  }
  return <Walkthrough flow={flow} kitId={kitId} />;
}

/** Walk order starts at the entry step and follows each step's next step, not the stored list order. */
function walkOrder(flow: FlowRevision): FlowRevision["steps"] {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const ordered = [];
  const seen = new Set<string>();
  let id: string | null = flow.entryStepId;
  while (id && !seen.has(id)) {
    const step = byId.get(id);
    if (!step) break;
    ordered.push(step);
    seen.add(id);
    if (step.type === "branch") id = step.defaultStepId;
    else if (step.type === "dial") id = step.onAnswerStepId;
    else if ("nextStepId" in step) id = step.nextStepId;
    else id = null;
  }
  for (const step of flow.steps) {
    if (!seen.has(step.id)) ordered.push(step);
  }
  return ordered;
}

function Walkthrough({ flow, kitId }: { flow: FlowRevision; kitId?: string }) {
  const steps = walkOrder(flow);
  const [index, setIndex] = useState(0);
  const step = steps[index];
  const agentFirst = startsOnEntryAgent(flow);
  if (!step) {
    return (
      <div className="alert" role="alert">
        <h1>Nothing to preview</h1>
        <p>This flow has no steps. Nothing was sent.</p>
      </div>
    );
  }
  const last = index >= steps.length - 1;
  return (
    <div className="stack qb-preview">
      <header className="qb-hed">
        <p className="eyebrow">Browser only</p>
        <h1>Preview: {flow.name}</h1>
        <i className="qb-rule" aria-hidden="true" />
        <p className="lede">Browser-only walk-through. Nothing rings. Nothing is sent.</p>
      </header>
      {agentFirst ? (
        <p className="qb-note">This flow starts with the agent, which is the only shape a call runs today.</p>
      ) : (
        <p className="qb-note" role="status">
          This flow does not start with an agent, so a real call would be refused. This preview still walks the steps.
        </p>
      )}
      <article className="step" aria-live="polite">
        <div className="step-body step-body-solo">
          <div>
            <p className="step-kind">
              <span className="num">{index + 1}</span>
              {STEP_KIND[step.type]}
            </p>
            <p>
              Step {index + 1} of {steps.length}. {step.id === flow.entryStepId ? "This is where a call would enter." : "Later in the flow."}
            </p>
            {last ? <p>End of the walk-through. Nothing was rung and nothing was saved.</p> : null}
          </div>
        </div>
      </article>
      <div className="btnrow dialog-actions">
        <Button
          variant="outline"
          aria-disabled={index === 0}
          onClick={() => {
            if (index === 0) return;
            setIndex((value) => Math.max(0, value - 1));
          }}
        >
          Back
        </Button>
        <Button
          variant="outline"
          aria-disabled={last}
          onClick={() => {
            if (last) return;
            setIndex((value) => Math.min(steps.length - 1, value + 1));
          }}
        >
          Next
        </Button>
      </div>
      <p>
        <Link className="tap-link" to={kitId ? `/phones/${kitId}/flow` : "/"}>
          Back to flow
        </Link>
      </p>
    </div>
  );
}
