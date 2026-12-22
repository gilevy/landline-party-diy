import type { AgentMessageStep, ConnectAgentStep, BranchStep, CalendarStep, FlowStep, GatherStep, HangupStep, HoldKind, PlayStep, TextStep, WebhookStep } from "../../../shared/contracts/flow";

/**
 * The steps around a flow's Talk to AI step, as the Worker's step runner runs them. Before it, from the entry:
 * Send a text steps (sent when the call connects) and Say a message steps with typed words (spoken by the Worker, in
 * order), then an optional Read my calendar step (read out, or handed to Talk to AI), then optionally one question (Ask a question), the Send to a webhook steps that carry its answer, and words
 * spoken after it, then an optional keypad menu. Then either Talk to AI, after which more texts go out when the call ends, or no AI at all: the
 * Worker hangs up once it has spoken. This is the one shape the Texts and Spoken message editors read and write; other steps are kept
 * exactly as they are, and a Talk to AI step that is switched off stays in the flow, unused, so it can come back.
 */
export interface FlowText {
  /** The number, E.164, as the step stores it. */
  to: string;
  text: string;
}

export interface FlowTexts {
  before: FlowText[];
  after: FlowText[];
}

/** A Read my calendar step's own settings: which calendar, how many days, which events and what of each. */
export type CalendarSettings = Pick<CalendarStep, "calendarId" | "days" | "events" | "details" | "deliver">;

/**
 * Ask a question (a Gather step): the words that ask it, how it is answered, and how long the phone waits. The answer
 * is kept for the call, and the webhooks after it send it on.
 */
export interface FlowQuestion {
  /** A short name for the question, sent with the answer so the receiver can tell questions apart. Can be empty. */
  label: string;
  prompt: string;
  input: "dtmf" | "speech";
  /** Keys taken for a keypad answer (# ends sooner). Ignored for a spoken one. */
  maxDigits: number;
  /** How long the phone waits for the whole answer, in seconds. */
  waitSeconds: number;
}

/** What one key of a keypad menu does. The call then goes on the same way as with no key. */
export type MenuAction =
  | { does: "webhook"; address: string }
  | { does: "message"; agentId: string; requirePin: boolean }
  | { does: "connect"; agentId: string; requirePin: boolean; whileWaiting: HoldKind }
  | { does: "say"; text: string };

/** A keypad menu: the words that offer the keys, and what each key does. No key, or another one, just goes on. */
export interface FlowMenu {
  prompt: string;
  waitSeconds: number;
  keys: { key: string; action: MenuAction }[];
}

export interface FlowSteps extends FlowTexts {
  /** Words the Worker speaks when the call connects, one Say a message step each, in order. */
  says: string[];
  /** The Read my calendar step after those words, or null when the flow has none. */
  calendar: CalendarSettings | null;
  /** A question asked after those words, or null. */
  question: FlowQuestion | null;
  /** Addresses of Send to a webhook steps, each POSTed the answers so far: after the question, or after the words. */
  webhooks: string[];
  /** Words spoken once the question is answered, such as a thank-you. Only with a question. */
  thanks: string[];
  /** The keypad menu, the last thing before Talk to AI or the end, or null. */
  menu: FlowMenu | null;
  /** The call goes on to Talk to AI. False: it hangs up once the words are spoken. */
  ai: boolean;
}

interface FlowLike<S> {
  entryStepId: string;
  steps: S[];
}

type AnyStep = FlowStep & { label?: string };
type SayStep = Extract<PlayStep, { text: string }>;

const CHAIN_MAX = 16;

function isSay(step: AnyStep): step is AnyStep & SayStep {
  return step.type === "play" && typeof step.text === "string";
}

interface Chain<S extends AnyStep> {
  texts: (S & TextStep)[];
  says: (S & SayStep)[];
  webhooks: (S & WebhookStep)[];
  calendars: (S & CalendarStep)[];
  /** Every step taken, in flow order. */
  steps: S[];
  next: string | null;
}

interface Allow {
  texts: boolean;
  says: boolean;
  webhooks: boolean;
  calendars: boolean;
}

/** Steps from `from` that need nothing from the caller, of the kinds `allow` names. */
function chain<S extends AnyStep>(steps: S[], from: string | null, allow: Allow): Chain<S> {
  const out: Chain<S> = { texts: [], says: [], webhooks: [], calendars: [], steps: [], next: null };
  const seen = new Set<string>();
  let current = from;
  while (current !== null && seen.size < CHAIN_MAX) {
    const step = steps.find((item) => item.id === current);
    if (!step || seen.has(step.id)) break;
    if (allow.texts && step.type === "text") out.texts.push(step as S & TextStep);
    else if (allow.says && isSay(step)) out.says.push(step as S & SayStep);
    else if (allow.webhooks && step.type === "webhook") out.webhooks.push(step as S & WebhookStep);
    else if (allow.calendars && step.type === "calendar") out.calendars.push(step as S & CalendarStep);
    else break;
    out.steps.push(step);
    seen.add(step.id);
    current = step.nextStepId;
  }
  out.next = current;
  return out;
}

type KeyStep = WebhookStep | AgentMessageStep | ConnectAgentStep | SayStep;

interface Menu<S extends AnyStep> {
  gather: S & GatherStep;
  branch: S & BranchStep;
  keys: { key: string; step: S & KeyStep }[];
}

/** Whether this question is a keypad menu's: a branch follows it. */
function opensMenu<S extends AnyStep>(steps: S[], step: S | undefined): step is S & GatherStep {
  return step?.type === "gather" && steps.find((item) => item.id === step.nextStepId)?.type === "branch";
}

/** The menu this question opens. Null when a key does more than one thing, or goes somewhere the others do not. */
function menuOf<S extends AnyStep>(steps: S[], gather: S & GatherStep): Menu<S> | null {
  const branch = steps.find((item) => item.id === gather.nextStepId) as S & BranchStep;
  if (gather.input !== "dtmf" || gather.maxDigits !== 1) return null;
  const keys: Menu<S>["keys"] = [];
  for (const item of branch.cases) {
    const step = steps.find((candidate) => candidate.id === item.nextStepId);
    if (!step || (step.type !== "webhook" && step.type !== "agent_message" && step.type !== "connect_agent" && !isSay(step))) return null;
    if (step.nextStepId !== branch.defaultStepId || !/^[1-9]$/.test(item.equals)) return null;
    if (keys.some((known) => known.key === item.equals || known.step.id === step.id)) return null;
    keys.push({ key: item.equals, step: step as S & KeyStep });
  }
  return { gather, branch, keys };
}

const menuSteps = <S extends AnyStep>(menu: Menu<S> | undefined): S[] => (menu ? [menu.gather, menu.branch, ...menu.keys.map((item) => item.step)] : []);

interface Shape<S extends AnyStep> {
  before: Chain<S>;
  /** The question after the words, and the webhooks and words after it. */
  gather: (S & GatherStep) | undefined;
  answered: Chain<S> | undefined;
  menu: Menu<S> | undefined;
  agent: (S & { type: "agent" }) | undefined;
  ai: boolean;
  /** The Hang up step the flow ends on when it has no AI, if it has one. */
  end: (S & HangupStep) | undefined;
}

function shapeOf<S extends AnyStep>(flow: FlowLike<S>): Shape<S> | null {
  const before = chain(flow.steps, flow.entryStepId, { texts: true, says: true, webhooks: true, calendars: true });
  // These editors keep one Read my calendar step, after the words and before any question. With no question, only
  // webhooks may follow it in the chain. Any other placement is not theirs to rebuild, so nothing there is moved or dropped.
  if (before.calendars.length > 1) return null;
  const calendar = before.calendars[0];
  if (calendar && before.steps.slice(before.steps.indexOf(calendar) + 1).some((step) => step.type !== "webhook")) return null;
  const find = (id: string | null) => (id === null ? undefined : flow.steps.find((step) => step.id === id));
  let next = find(before.next);
  let gather: (S & GatherStep) | undefined;
  let answered: Chain<S> | undefined;
  if (next?.type === "gather" && !opensMenu(flow.steps, next)) {
    // The question comes after the calendar, so webhooks before it would be moved: not this shape.
    if (calendar && before.webhooks.length > 0) return null;
    const asked = next as S & GatherStep;
    gather = asked;
    answered = chain(flow.steps, asked.nextStepId, { texts: false, says: true, webhooks: true, calendars: false });
    next = find(answered.next);
  }
  let menu: Menu<S> | undefined;
  if (opensMenu(flow.steps, next)) {
    const read = menuOf(flow.steps, next);
    if (!read) return null;
    menu = read;
    next = find(read.branch.defaultStepId);
  }
  if (next?.type === "agent") return { before, gather, answered, menu, agent: next as S & { type: "agent" }, ai: true, end: undefined };
  // Anything else after the words and texts (a menu of another shape, a recording) is not a shape these editors can change.
  if (next !== undefined && next.type !== "hangup") return null;
  const agent = flow.steps.find((step) => step.type === "agent") as (S & { type: "agent" }) | undefined;
  return { before, gather, answered, menu, agent, ai: false, end: next as (S & HangupStep) | undefined };
}

const textOf = (step: TextStep): FlowText => ({ to: typeof step.to === "string" ? step.to : "", text: step.text });

const calendarOf = (step: CalendarStep | undefined): CalendarSettings | null =>
  step ? { calendarId: step.calendarId, days: step.days, events: step.events, details: [...step.details], deliver: step.deliver } : null;

function questionOf(step: AnyStep & GatherStep): FlowQuestion {
  return {
    label: step.label ?? "",
    prompt: step.promptText ?? "",
    input: step.input,
    maxDigits: step.input === "dtmf" ? step.maxDigits : 1,
    waitSeconds: Math.round(step.timeoutMs / 1000),
  };
}

function readMenu(menu: Menu<AnyStep>): FlowMenu {
  const action = (step: KeyStep): MenuAction => {
    if (step.type === "webhook") return { does: "webhook", address: step.address };
    if (step.type === "agent_message") return { does: "message", agentId: step.agentId, requirePin: step.requirePin };
    if (step.type === "connect_agent") return { does: "connect", agentId: step.agentId, requirePin: step.requirePin, whileWaiting: step.whileWaiting };
    return { does: "say", text: step.text };
  };
  return {
    prompt: menu.gather.promptText ?? "",
    waitSeconds: Math.round(menu.gather.timeoutMs / 1000),
    keys: menu.keys.map((item) => ({ key: item.key, action: action(item.step) })),
  };
}

function keyStep(id: string, action: MenuAction, nextStepId: string): KeyStep {
  if (action.does === "webhook") return { id, type: "webhook", address: action.address, nextStepId };
  if (action.does === "connect") return { id, type: "connect_agent", agentId: action.agentId, requirePin: action.requirePin, whileWaiting: action.whileWaiting, nextStepId };
  if (action.does === "message") return { id, type: "agent_message", agentId: action.agentId, requirePin: action.requirePin, nextStepId };
  return { id, type: "play", text: action.text, nextStepId };
}

/**
 * What happens on a call: the texts and words before Talk to AI, a question and what follows its answer, whether the
 * AI runs, and the texts after it. Null when the flow is some other shape. `agentId` is null for a flow that has no
 * Talk to AI step at all.
 */
export function readFlowTexts<S extends AnyStep>(flow: FlowLike<S>): (FlowSteps & { agentId: string | null }) | null {
  const shape = shapeOf(flow);
  if (!shape) return null;
  const after = shape.agent ? chain(flow.steps, shape.agent.nextStepId, { texts: true, says: false, webhooks: false, calendars: false }) : null;
  return {
    agentId: shape.agent?.id ?? null,
    ai: shape.ai,
    says: shape.before.says.map((step) => step.text),
    calendar: calendarOf(shape.before.calendars[0]),
    question: shape.gather ? questionOf(shape.gather) : null,
    webhooks: [...shape.before.webhooks, ...(shape.answered?.webhooks ?? [])].map((step) => step.address),
    thanks: (shape.answered?.says ?? []).map((step) => step.text),
    menu: shape.menu ? readMenu(shape.menu) : null,
    before: shape.before.texts.map(textOf),
    after: after ? after.texts.map(textOf) : [],
  };
}

/** Whether any step other than `id` itself points at `id`, in any field. */
function referenced(steps: readonly AnyStep[], id: string): boolean {
  const points = (value: unknown): boolean =>
    value === id || (Array.isArray(value) ? value.some(points) : typeof value === "object" && value !== null && Object.values(value).some(points));
  return steps.some((step) => step.id !== id && Object.entries(step).some(([key, value]) => key !== "id" && points(value)));
}

/** A Hang up step these editors made for an earlier no-AI switch (`hang_end_N`) that nothing points at any more. */
const isSpareEnd = (steps: readonly AnyStep[], step: AnyStep): boolean =>
  step.type === "hangup" && /^hang_end_\d+$/.test(step.id) && !referenced(steps, step.id);

function freshId(taken: Set<string>, base: string): string {
  let n = 1;
  while (taken.has(`${base}_${n}`)) n += 1;
  const id = `${base}_${n}`;
  taken.add(id);
  return id;
}

/** The Gather step for a question, keeping the id it had so a receiver sees the same question id from call to call. */
function gatherStep(id: string, question: FlowQuestion): GatherStep & { label?: string } {
  const label = question.label.trim();
  const prompt = question.prompt.trim();
  const timeoutMs = Math.round(question.waitSeconds) * 1000;
  const common = { id, type: "gather" as const, timeoutMs, ...(prompt ? { promptText: prompt } : {}), nextStepId: null };
  const step: GatherStep = question.input === "speech" ? { ...common, input: "speech" } : { ...common, input: "dtmf", maxDigits: question.maxDigits };
  return label ? { ...step, label } : step;
}

type Lead = TextStep | SayStep | CalendarStep | WebhookStep | AgentMessageStep | ConnectAgentStep | BranchStep | (GatherStep & { label?: string });

/**
 * The same flow with what happens on a call replaced. The texts, words, question and webhooks that were there are
 * removed and new steps are made, chained entry → texts before → words → question → webhooks → words after the answer
 * → keypad menu → Talk to AI → texts after → whatever came after them before; or, with the AI off, the same ending in Hang up. With no
 * question, the webhooks come straight after the words. Parts left out of `input` keep what the flow has. Null when
 * the flow is not this shape, or the AI is asked for and it has no Talk to AI step.
 */
export function withFlowTexts<S extends AnyStep>(
  flow: FlowLike<S>,
  input: FlowTexts & { says?: string[]; ai?: boolean; calendar?: CalendarSettings | null; question?: FlowQuestion | null; webhooks?: string[]; thanks?: string[]; menu?: FlowMenu | null },
): FlowLike<S | Lead | HangupStep> | null {
  const shape = shapeOf(flow);
  if (!shape) return null;
  const current = readFlowTexts(flow);
  if (!current) return null;
  const ai = input.ai ?? shape.ai;
  const says = input.says ?? current.says;
  const calendar = input.calendar === undefined ? current.calendar : input.calendar;
  const question = input.question !== undefined ? input.question : current.question;
  const webhooks = input.webhooks ?? current.webhooks;
  const thanks = question ? (input.thanks ?? current.thanks) : [];
  const menu = input.menu === undefined ? current.menu : input.menu;
  const agent = shape.agent;
  if (ai && !agent) return null;
  const after = agent ? chain(flow.steps, agent.nextStepId, { texts: true, says: false, webhooks: false, calendars: false }) : null;
  const removed = new Set(
    [
      ...shape.before.texts,
      ...shape.before.says,
      ...shape.before.webhooks,
      ...shape.before.calendars,
      ...(shape.gather ? [shape.gather] : []),
      ...(shape.answered ? [...shape.answered.says, ...shape.answered.webhooks] : []),
      ...menuSteps(shape.menu),
      ...(after?.texts ?? []),
    ].map((step) => step.id),
  );
  const rest0 = flow.steps.filter((step) => !removed.has(step.id));
  // Switching the AI back on drops the Hang up step made for it, so switching back and forth does not pile them up.
  const kept = ai ? rest0.filter((step) => !isSpareEnd(rest0, step)) : rest0;
  const spare = ai || shape.end ? undefined : (kept.find((step) => isSpareEnd(kept, step)) as (S & HangupStep) | undefined);
  const taken = new Set(kept.map((step) => step.id));
  const afterIds = agent ? input.after.map(() => freshId(taken, "text_after")) : [];
  // The question keeps its id, which the webhook sends as the answer's step id.
  const gatherId = question ? (shape.gather?.id ?? freshId(taken, "ask")) : null;
  if (gatherId) taken.add(gatherId);
  // So does the menu's question: a webhook on a key sends it with the key pressed.
  const menuId = menu ? (shape.menu?.gather.id ?? freshId(taken, "menu")) : null;
  if (menuId) taken.add(menuId);
  // With the AI off, the call ends on a Hang up step: the one it had, or a new one.
  const end: HangupStep | null = ai ? null : (shape.end ?? spare ?? { id: freshId(taken, "hang_end"), type: "hangup", reason: "completed" });
  const target = ai ? agent!.id : end!.id;
  const rest = after?.next ?? null;
  const chained: Exclude<Lead, BranchStep>[] = [
    ...input.before.map((item): TextStep => ({ id: freshId(taken, "text_before"), type: "text", to: item.to, text: item.text, nextStepId: null })),
    ...says.map((text): SayStep => ({ id: freshId(taken, "say_before"), type: "play", text, nextStepId: null })),
    ...(calendar ? [{ id: freshId(taken, "calendar_before"), type: "calendar" as const, ...calendar, details: [...calendar.details], nextStepId: null }] : []),
    ...(question && gatherId ? [gatherStep(gatherId, question)] : []),
    ...webhooks.map((address): WebhookStep => ({ id: freshId(taken, "hook"), type: "webhook", address, nextStepId: null })),
    ...thanks.map((text): SayStep => ({ id: freshId(taken, "say_after"), type: "play", text, nextStepId: null })),
  ];
  chained.forEach((step, index) => {
    step.nextStepId = chained[index + 1]?.id ?? menuId ?? target;
  });
  const lead: Lead[] = [...chained];
  if (menu && menuId) {
    const pickId = freshId(taken, "menu_pick");
    const prompt = menu.prompt.trim();
    const keys = menu.keys.map((item) => ({ key: item.key, step: keyStep(freshId(taken, `menu_key_${item.key}`), item.action, target) }));
    lead.push(
      { id: menuId, type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: Math.round(menu.waitSeconds) * 1000, ...(prompt ? { promptText: prompt } : {}), nextStepId: pickId },
      { id: pickId, type: "branch", on: "gather_result", cases: keys.map((item) => ({ equals: item.key, nextStepId: item.step.id })), defaultStepId: target },
      ...keys.map((item) => item.step),
    );
  }
  const afterSteps: TextStep[] = input.after.slice(0, afterIds.length).map((item, index) => ({
    id: afterIds[index]!,
    type: "text",
    to: item.to,
    text: item.text,
    nextStepId: afterIds[index + 1] ?? rest,
  }));
  const steps: (S | Lead | HangupStep)[] = [];
  let placed = false;
  for (const step of kept) {
    if (agent && step.id === agent.id) {
      if (ai) {
        steps.push(...lead);
        placed = true;
      }
      steps.push({ ...step, nextStepId: afterIds[0] ?? rest } as S);
      steps.push(...afterSteps);
    } else if (end && step.id === end.id) {
      if (!placed) steps.push(...lead);
      placed = true;
      steps.push(step);
    } else steps.push(step);
  }
  if (!placed) steps.unshift(...lead);
  if (end && !kept.some((step) => step.id === end.id)) steps.push(end);
  return { ...flow, entryStepId: lead[0]?.id ?? target, steps };
}

/**
 * The same flow with the Talk to AI step's instructions replaced, so they are saved in the same revision as the rest
 * of the call. Null when the flow has no Talk to AI step to hold them.
 */
export function withAgentPrompt<F extends FlowLike<AnyStep>>(flow: F, text: string): F | null {
  const agentId = readFlowTexts(flow)?.agentId ?? flow.steps.find((step) => step.type === "agent")?.id;
  if (!agentId) return null;
  return { ...flow, steps: flow.steps.map((step) => (step.id === agentId && step.type === "agent" ? { ...step, promptText: text } : step)) };
}

/**
 * Whether every step of the flow is one the Call Map shows or keeps on purpose: the texts, words, calendar, question,
 * webhooks and keypad menu before the ending, the Talk to AI step (used or kept unused), the texts after it, and the Hang up step
 * the call ends on. A flow with anything else (a Dial after the AI, a menu whose keys go different ways, a recorded message) is not drawn by the
 * map, because the map would hide that step.
 */
export function flowTextsCoverAll<S extends AnyStep>(flow: FlowLike<S>): boolean {
  const shape = shapeOf(flow);
  if (!shape) return false;
  const shown = new Set<string>([...shape.before.steps, ...(shape.gather ? [shape.gather] : []), ...(shape.answered?.steps ?? []), ...menuSteps(shape.menu)].map((step) => step.id));
  if (shape.agent) {
    shown.add(shape.agent.id);
    const after = chain(flow.steps, shape.agent.nextStepId, { texts: true, says: false, webhooks: false, calendars: false });
    for (const step of after.steps) shown.add(step.id);
    if (after.next !== null) {
      // The texts after the call may end on a Hang up step, which the map keeps as it is. Anything else it can't show.
      const next = flow.steps.find((step) => step.id === after.next);
      if (next?.type !== "hangup") return false;
      shown.add(next.id);
    }
  }
  if (shape.end) shown.add(shape.end.id);
  // A Hang up step nothing points at any more (left behind when Talk to AI was switched back on) is harmless.
  return flow.steps.every((step) => shown.has(step.id) || (step.type === "hangup" && !referenced(flow.steps, step.id)));
}
