import type { AgentMessageStep, AgentStep, CalendarStep, ConnectAgentStep, FlowRevision, FlowStep, GatherStep, PlayStep, TextStep, WebhookStep } from "../../shared/contracts/flow";
import { FLOW_LIMITS } from "../../shared/schema/flow";

/**
 * The step runner's walk. From one step, it follows `nextStepId` through the steps that need nothing from the caller:
 * Send a text, Send to a webhook, Say a message with typed words, and Read my calendar. It stops at Talk to AI, which the call then
 * runs; at Ask a question, where the Worker listens for an answer and then walks on from the step after it; at Leave a
 * message for an agent, where it takes the message and walks on the same way; at Connect to my agent; or at the
 * end of the flow (no next step, or Hang up). A Branch on the answer goes the way the last answer says. Any other step
 * type, a Say a message that plays a recording among them, stops the walk as `unsupported`, because the Worker does
 * not run it yet. A text, webhook or Say a message step reached twice in a call, or any step reached more than
 * `FLOW_LIMITS.maxVisitsPerCall` times, stops it as a loop.
 *
 * Pure: it sends and speaks nothing. The caller sends the returned texts and webhooks and speaks the returned words, in
 * order. `visits` counts steps across the walks of one call, so a question asked again counts toward the cap.
 */
export type WalkStop =
  | { kind: "agent"; step: AgentStep }
  | { kind: "gather"; step: GatherStep }
  | { kind: "agent_message"; step: AgentMessageStep }
  | { kind: "connect_agent"; step: ConnectAgentStep }
  | { kind: "end" }
  | { kind: "unsupported"; step: FlowStep }
  | { kind: "loop" };

/** A Say a message step with typed words, which the Worker speaks with text to speech. */
export type SayStep = Extract<PlayStep, { text: string }>;

/** A step whose words the Worker produces before Talk to AI or the end, in flow order. */
export type SpokenStep = SayStep | CalendarStep;

/**
 * One answer given on this call, kept in memory for the call only. `value` is the keys pressed, or the words heard;
 * null when the question timed out with nothing heard (or the words could not be made out).
 */
export interface FlowAnswer {
  stepId: string;
  label?: string;
  input: "dtmf" | "speech";
  value: string | null;
}

export interface Walk {
  texts: TextStep[];
  webhooks: WebhookStep[];
  says: SayStep[];
  /** Read my calendar steps, in order. Each is also in `spoken`. */
  calendars: CalendarStep[];
  /** Say a message and Read my calendar steps together, in the order the flow reaches them. */
  spoken: SpokenStep[];
  stop: WalkStop;
}

export function walkFrom(
  flow: FlowRevision,
  fromStepId: string | null,
  answers: readonly FlowAnswer[] = [],
  visits: Map<string, number> = new Map(),
): Walk {
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const texts: TextStep[] = [];
  const webhooks: WebhookStep[] = [];
  const says: SayStep[] = [];
  const calendars: CalendarStep[] = [];
  const spoken: SpokenStep[] = [];
  const done = (stop: WalkStop): Walk => ({ texts, webhooks, says, calendars, spoken, stop });
  let current = fromStepId;
  while (current !== null) {
    const step = byId.get(current);
    if (!step) return done({ kind: "end" });
    const seen = (visits.get(step.id) ?? 0) + 1;
    visits.set(step.id, seen);
    if (seen > FLOW_LIMITS.maxVisitsPerCall) return done({ kind: "loop" });
    if (step.type === "text") {
      // A text step is sent at most once a call: reaching one again is a loop.
      if (seen > 1) return done({ kind: "loop" });
      texts.push(step);
      current = step.nextStepId;
      continue;
    }
    if (step.type === "webhook") {
      // Sent at most once a call, like a text, so a loop cannot flood the receiver.
      if (seen > 1) return done({ kind: "loop" });
      webhooks.push(step);
      current = step.nextStepId;
      continue;
    }
    if (step.type === "play" && typeof step.text === "string") {
      // Spoken at most once a call, like a text.
      if (seen > 1) return done({ kind: "loop" });
      says.push(step as SayStep);
      spoken.push(step as SayStep);
      current = step.nextStepId;
      continue;
    }
    if (step.type === "calendar") {
      // Read at most once a call, like a spoken message.
      if (seen > 1) return done({ kind: "loop" });
      calendars.push(step);
      spoken.push(step);
      current = step.nextStepId;
      continue;
    }
    if (step.type === "branch") {
      const last = answers.at(-1)?.value ?? null;
      const match = last === null ? undefined : step.cases.find((item) => item.equals === last);
      current = match ? match.nextStepId : step.defaultStepId;
      continue;
    }
    if (step.type === "gather") return done({ kind: "gather", step });
    if (step.type === "agent_message") return done({ kind: "agent_message", step });
    if (step.type === "connect_agent") return done({ kind: "connect_agent", step });
    if (step.type === "agent") return done({ kind: "agent", step });
    if (step.type === "hangup") return done({ kind: "end" });
    return done({ kind: "unsupported", step });
  }
  return done({ kind: "end" });
}

/** The Talk to AI step a call on this flow opens, after any texts before it; null when the walk reaches none. */
export function firstAgentStep(flow: FlowRevision): AgentStep | null {
  const walk = walkFrom(flow, flow.entryStepId);
  return walk.stop.kind === "agent" ? walk.stop.step : null;
}
