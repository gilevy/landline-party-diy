import { Bot, CalendarDays, MessageSquare, MessageSquareText, Phone, PhoneOff, Split, Voicemail, Volume2, Grid3x3, Webhook, type LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { STEP_EXECUTION, STEP_TYPES, type FlowStep, type StepType } from "../../../shared/contracts/index";
import { V1_READ_ONLY_PROPOSAL } from "../../../shared/contracts/proposals";
import type { FlowRevision, StepAnnotation } from "@/port/types";
import { IdText } from "./id-text";

/**
 * The step a call starts on, as the Worker's step runner sees it: the entry, or the step after any Send a text steps
 * at the start, which run silently. Null when there is none. Mirrors `runEntry` in the Worker's api.ts.
 */
export function runEntryStep<T extends { id: string; type: string; nextStepId?: string | null }>(flow: { entryStepId: string; steps: T[] }): T | null {
  let current: string | null = flow.entryStepId;
  for (let hops = 0; current !== null && hops < 32; hops += 1) {
    const step = flow.steps.find((item) => item.id === current);
    if (!step || step.type !== "text") return step ?? null;
    current = step.nextStepId ?? null;
  }
  return null;
}

/**
 * True when the call starts on an agent, after any Send a text steps. The Worker decides the same way: the step
 * runner walks from `entryStepId` (`steps.find(step => step.id === entryStepId)`, not the step stored first).
 */
export function startsOnEntryAgent(flow: { entryStepId: string; steps: { id: string; type: string; nextStepId?: string | null }[] }): boolean {
  return runEntryStep(flow)?.type === "agent";
}

export const STEP_KIND: Record<StepType, string> = {
  play: "Play",
  gather: "Gather",
  branch: "Branch",
  dial: "Dial",
  hangup: "Hang up",
  agent: "Agent",
  text: "Send a text",
  webhook: "Send to a webhook",
  calendar: "Read my calendar",
  agent_message: "Leave a message for an agent",
  connect_agent: "Connect to my agent",
};

const STEP_ICON: Record<StepType, LucideIcon> = {
  play: Volume2,
  gather: Grid3x3,
  branch: Split,
  dial: Phone,
  hangup: PhoneOff,
  agent: MessageSquare,
  text: MessageSquareText,
  webhook: Webhook,
  calendar: CalendarDays,
  agent_message: Voicemail,
  connect_agent: Bot,
};

/** The host of a web address, for display: the rest of it can hold a key. */
function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return "a web address";
  }
}

/** What a step does, in plain words. Ids stay in the step editor's Technical details. */
function stepDetail(step: FlowStep) {
  switch (step.type) {
    case "play":
      if (step.text !== undefined) return `Says: “${step.text}”`;
      return (
        <>
          Plays a recording (<IdText value={step.assetId} />).
        </>
      );
    case "gather": {
      const asks = step.promptText ? `Asks: “${step.promptText}” ` : "";
      if (step.input === "speech") return `${asks}Listens for a spoken answer.`;
      return `${asks}${step.maxDigits === 1 ? "Waits for the caller to press a key." : `Waits for the caller to press up to ${step.maxDigits} keys.`}`;
    }
    case "branch":
      return "Goes a different way depending on the key pressed.";
    case "dial":
      return (
        <>
          Calls <IdText value={step.targetId} />.
        </>
      );
    case "hangup":
      return "Ends the call.";
    case "agent":
      return "Talks with the caller using an AI.";
    case "text":
      return "Sends a text message through Twilio. The caller hears nothing.";
    case "webhook":
      return `Sends the call's answers to ${hostOf(step.address)}. The caller hears nothing.`;
    case "calendar": {
      const span = step.days === 1 ? "today" : `the next ${step.days} days`;
      const which = step.events === "next" ? `the next event ${step.days === 1 ? "today" : `in ${span}`}` : `the events ${span === "today" ? "today" : `for ${span}`}`;
      return step.deliver === "ai" ? `Gives Talk to AI ${which} from Google Calendar.` : `Reads out ${which} from Google Calendar.`;
    }
    case "agent_message":
      return `Takes a spoken message for a personal agent${step.requirePin ? ", after the PIN" : ""}.`;
    case "connect_agent":
      return `Starts a personal agent and talks with it${step.requirePin ? ", after the PIN" : ""}. Goes on only if the agent doesn't join.`;
  }
}

/** "step 4 (Dial)" for a step in this flow, or the id when it is not in it. */
function stepRef(flow: FlowRevision, stepId: string) {
  const index = flow.steps.findIndex((item) => item.id === stepId);
  if (index < 0) return <IdText value={stepId} />;
  return `step ${index + 1} (${STEP_KIND[flow.steps[index]!.type]})`;
}

export function FlowStack({
  flow,
  annotations = {},
  draftStepIds = [],
  kitId,
}: {
  /** The phone whose setup this stack belongs to. Step links stay under that phone. */
  kitId: string;
  flow: FlowRevision;
  annotations?: Record<string, StepAnnotation>;
  draftStepIds?: string[];
}) {
  return (
    <ol className="steps" aria-label="Flow steps">
      {flow.steps.map((step, index) => {
        const Icon = STEP_ICON[step.type];
        const entry = step.id === flow.entryStepId;
        return (
          <li key={step.id}>
            <article className="step" aria-label={`${STEP_KIND[step.type]} step ${index + 1}`}>
              <div className="step-body">
                <span className="tile" aria-hidden="true">
                  <Icon size={20} />
                </span>
                <div>
                  <p className="step-kind">
                    <span className="num">{index + 1}</span>
                    <span className="step-kind-name">{STEP_KIND[step.type]}</span>
                    {entry ? " · Entry" : ""}
                  </p>
                  {annotations[step.id]?.label ? <p className="step-label">{annotations[step.id]?.label}</p> : null}
                  {draftStepIds.includes(step.id) ? <p className="draft-marker">Draft saved, not applied</p> : null}
                  <p className="step-detail">{stepDetail(step)}</p>
                </div>
                <Link
                  id={`edit-${step.id}`}
                  className="tap-link"
                  aria-label={`Edit ${STEP_KIND[step.type]} step ${index + 1}`}
                  to={`/phones/${kitId}/flow/steps/${step.id}`}
                >
                  Edit
                </Link>
              </div>
              {step.type === "branch" ? (
                <div className="paths">
                  {step.cases.map((item) => (
                    <div key={`${item.equals}-${item.nextStepId}`} className="path">
                      <p>
                        If they press {item.equals}, go to {stepRef(flow, item.nextStepId)}.
                      </p>
                    </div>
                  ))}
                  <p className="hint">
                    {step.defaultStepId ? <>Any other key: go to {stepRef(flow, step.defaultStepId)}.</> : "Any other key: the call stops here."}
                  </p>
                </div>
              ) : null}
            </article>
            {index < flow.steps.length - 1 ? <div className="connector" aria-hidden="true" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

const V1_EDITS: Record<StepType, string> = {
  play: "label only",
  gather: "added, changed and removed under Spoken message on the flow page",
  branch: "label, and targets to other existing steps that are not Dial steps",
  dial: "label only",
  hangup: "label only",
  agent: "label, and the agent prompt",
  text: "added, changed and removed under Texts on the flow page",
  webhook: "added, changed and removed under Spoken message on the flow page",
  calendar: "added, changed and removed under Spoken message on the flow page",
  agent_message: "added, changed and removed under Keypad menu on the flow page",
  connect_agent: "added, changed and removed under Keypad menu on the flow page",
};

const READ_ONLY_COPY: Record<(typeof V1_READ_ONLY_PROPOSAL)[number], string> = {
  agent_prompt: "The agent prompt",
  agent_model: "The agent model and API",
  dial_target: "Every dialed number and dial target",
  branch_path_to_or_from_dial: "A branch path whose current or new target is a Dial step",
};

export function FutureStepScope() {
  return (
    <>
      <section className="scope-note" aria-labelledby="v1-edit-title">
        <h2 id="v1-edit-title">Editable in v1</h2>
        <p className="lede">
          Saved as a draft, then published by Apply as a new revision of this same flow. Each step type keeps its contract
          execution status below. Nothing here runs a call.
        </p>
        <ul>
          {STEP_TYPES.map((type) => (
            <li key={type}>
              {STEP_KIND[type]} — <IdText value={STEP_EXECUTION[type]} /> — {V1_EDITS[type]}
            </li>
          ))}
        </ul>
        <h3 id="v1-read-only-title">Read-only in v1</h3>
        <ul aria-labelledby="v1-read-only-title">
          {V1_READ_ONLY_PROPOSAL.filter((field) => field !== "agent_prompt").map((field) => (
            <li key={field}>{READ_ONLY_COPY[field]}</li>
          ))}
        </ul>
      </section>
      <section className="scope-note" aria-labelledby="future-scope-title">
        <h2 id="future-scope-title">Future release scope</h2>
        <p className="lede">Not built in this slice, and not dropped from the contract.</p>
        <ul>
          <li>Adding, removing, or reordering steps, and creating a flow</li>
          <li>Group Ring — chooser and answer runtime are not implemented</li>
          <li>
            Recordings, speaker-labeled transcripts, single and bulk export, and 30-day deletion — unimplemented, public
            default off
          </li>
        </ul>
      </section>
    </>
  );
}
