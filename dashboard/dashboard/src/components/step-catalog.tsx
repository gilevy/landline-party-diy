import { useEffect, useState } from "react";
import { Link } from "react-router";
import { AI_VOICE_IDS, BUILDER_STEPS, integrationById, type IntegrationStatus } from "../../../shared/contracts/integrations";
import { useDashboard } from "@/load-context";

type StatusMap = Map<string, IntegrationStatus> | null;

/** Which steps exist and which integration each needs, under the flow. Runnable only where the Worker runs it. */
export function StepCatalog({ hasAgentStep }: { hasAgentStep: boolean }) {
  const { port } = useDashboard();
  const [statuses, setStatuses] = useState<StatusMap>(null);

  useEffect(() => {
    let live = true;
    if (!port.listIntegrations) return;
    void port
      .listIntegrations()
      .then((result) => {
        if (live && result.ok) setStatuses(new Map(result.integrations.map((row) => [row.id, row])));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [port]);

  return (
    <details className="step-catalog">
      <summary>
        <span className="disclosure-mark" aria-hidden="true" />
        Steps and the integrations they need
      </summary>
      <ul className="step-catalog-list">
        {BUILDER_STEPS.map((step) => {
          // Talk to AI works with any AI agent that is set up (each step picks its own): name the first that is.
          const needs = step.id === "talk_to_ai" ? (AI_VOICE_IDS.find((id) => statuses?.get(id)?.usable) ?? step.integrationId) : step.integrationId;
          const entry = needs ? integrationById(needs) : undefined;
          const status = needs ? statuses?.get(needs) : undefined;
          // Only steps the Worker runs today are offered as ready; the rest wait on the step runner.
          const runs = step.runs;
          return (
            <li key={step.id} className="step-catalog-row" data-step={step.id} data-runs={runs ? "yes" : "no"}>
              <div className="step-catalog-name">
                <strong>{step.name}</strong>
                <span className="hint">{step.summary}</span>
              </div>
              <p className="step-catalog-need">{needLine(runs, hasAgentStep, entry?.name, entry?.availability, status)}</p>
              {runs && entry && status && !status.usable ? (
                <Link className="tap-link" to="/integrations">
                  Set up {entry.name}
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function needLine(
  runs: boolean,
  hasAgentStep: boolean,
  integrationName: string | undefined,
  availability: "available" | "coming_soon" | undefined,
  status: IntegrationStatus | undefined,
): string {
  if (!integrationName) return runs ? "Ready" : "Coming soon";
  if (availability !== "available") return `Coming soon · needs ${integrationName}`;
  if (!runs) {
    if (!status) return `Coming soon · uses ${integrationName}`;
    return `Coming soon · ${integrationName} is ${status.usable ? "set up and ready for it" : "not set up yet"}`;
  }
  if (!status) return `Uses ${integrationName}`;
  if (!status.usable) return `Needs ${integrationName}, which is not set up yet`;
  const where = hasAgentStep ? "In this flow" : "Ready";
  return `${where} · uses ${integrationName}${status.state === "not_working" ? ", which did not pass its last check" : ""}`;
}
