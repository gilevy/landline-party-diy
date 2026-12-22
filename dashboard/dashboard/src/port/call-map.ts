import { AGENT_PROMPT_LIMITS, agentPromptText } from "../../../shared/contracts/agent-prompt";
import { AGENT_ID_PATTERN, CALENDAR_ID_PATTERN } from "../../../shared/contracts/flow";
import { ADDRESS_PROBLEMS, checkAddress } from "../../../shared/schema/address";
import type { CalendarSettings, FlowMenu, FlowQuestion, FlowSteps, FlowText, MenuAction } from "./flow-texts";

/**
 * The Call Map: one picture of what happens on a call, edited in place and saved with one Save. These are its rules
 * and limits, kept apart from the screen so they can be tested on their own. The order of the blocks is the engine's
 * fixed order: texts as the call connects, spoken messages, Read my calendar, a question, webhooks, a keypad menu, then Talk
 * to AI or Hang up, and texts after the call.
 */

export const TEXT_MAX = 500;
export const TEXTS_PER_SIDE = 4;
export const SAYS_MAX = 4;
/** The Worker's limit on spoken words (SPEECH_TEXT_LIMITS in the Worker's flow contract). */
export const SAY_MAX = 500;
export const WEBHOOKS_MAX = 3;
/** Words after the answer: a thank-you, mostly. */
export const THANKS_MAX = 2;
/** The Worker's limits on a question's wait: 1 to 120 seconds for keys, up to 60 for a spoken answer. */
export const WAIT_MAX = { dtmf: 120, speech: 60 } as const;
export const LABEL_MAX = 40;

export const NEW_QUESTION: FlowQuestion = { label: "", prompt: "", input: "dtmf", maxDigits: 1, waitSeconds: 15 };
/** Keys 1 to 9. The phone keeps # to end an answer. */
export const MENU_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
export const NEW_ACTION: { [K in MenuAction["does"]]: Extract<MenuAction, { does: K }> } = {
  webhook: { does: "webhook", address: "" },
  message: { does: "message", agentId: "", requirePin: false },
  connect: { does: "connect", agentId: "", requirePin: false, whileWaiting: "music" },
  say: { does: "say", text: "" },
};
export const NEW_MENU: FlowMenu = { prompt: "", waitSeconds: 8, keys: [{ key: "1", action: NEW_ACTION.webhook }] };
export const NEW_CALENDAR: CalendarSettings = { calendarId: "primary", days: 1, events: "all", details: ["time", "title"], deliver: "say" };

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Emergency short codes, alone or after a 1 to 3 digit country code. The Worker checks these and the owner's own. */
const EMERGENCY_SHORT_CODES = ["911", "112", "999", "000", "110", "119", "933", "100", "101", "102", "108", "190", "911911"];

/** The number as the step stores it: spaces, dashes, dots and brackets dropped. */
export function tidyNumber(raw: string): string {
  return raw.replace(/[\s().-]/g, "");
}

function emergencyNumber(e164: string): boolean {
  const digits = e164.replace(/^\+/, "");
  return EMERGENCY_SHORT_CODES.some((code) => digits === code || (digits.length <= code.length + 3 && digits.endsWith(code)));
}

/** Everything the Call Map edits. `prompt` is the Talk to AI step's instructions, or null when the flow has no such step. */
export interface CallPlan extends FlowSteps {
  prompt: string | null;
}

/**
 * One block on the map. `index` counts within its own kind, so "say 1" is the second spoken message. The trigger and
 * the Then block are always there; they are not removable.
 */
export type BlockRef =
  | { kind: "before"; index: number }
  | { kind: "say"; index: number }
  | { kind: "calendar" }
  | { kind: "question" }
  | { kind: "webhook"; index: number }
  | { kind: "menu" }
  | { kind: "then" }
  | { kind: "after"; index: number };

export function blockKey(ref: BlockRef): string {
  return "index" in ref ? `${ref.kind}-${ref.index}` : ref.kind;
}

export function sameBlock(a: BlockRef | null, b: BlockRef | null): boolean {
  return a !== null && b !== null && blockKey(a) === blockKey(b);
}

/** The blocks in the order the call runs them. Texts after the call come last, past the Call ends line. */
export function blocksOf(plan: CallPlan): BlockRef[] {
  return [
    ...plan.before.map((_, index): BlockRef => ({ kind: "before", index })),
    ...plan.says.map((_, index): BlockRef => ({ kind: "say", index })),
    ...(plan.calendar ? [{ kind: "calendar" } as const] : []),
    ...(plan.question ? [{ kind: "question" } as const] : []),
    ...plan.webhooks.map((_, index): BlockRef => ({ kind: "webhook", index })),
    ...(plan.menu ? [{ kind: "menu" } as const] : []),
    { kind: "then" },
    ...plan.after.map((_, index): BlockRef => ({ kind: "after", index })),
  ];
}

/** The block's name as the owner reads it, used in messages and on each block. */
export function blockName(ref: BlockRef, plan: CallPlan): string {
  switch (ref.kind) {
    case "before":
      return plan.before.length > 1 ? `Text as the call connects ${ref.index + 1}` : "Text as the call connects";
    case "say":
      return `Message ${ref.index + 1}`;
    case "calendar":
      return "Read my calendar";
    case "question":
      return "Ask a question";
    case "webhook":
      return plan.webhooks.length > 1 ? `Webhook ${ref.index + 1}` : "Webhook";
    case "menu":
      return "Keypad menu";
    case "then":
      return "Then";
    case "after":
      return plan.after.length > 1 ? `Text after the call ${ref.index + 1}` : "Text after the call";
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether this block differs from the saved flow. A block that is new, or sits where another used to, counts. */
export function blockEdited(ref: BlockRef, saved: CallPlan, plan: CallPlan): boolean {
  switch (ref.kind) {
    case "before":
    case "after":
      return !same(saved[ref.kind][ref.index], plan[ref.kind][ref.index]);
    case "say":
      return saved.says[ref.index] !== plan.says[ref.index];
    case "webhook":
      return saved.webhooks[ref.index] !== plan.webhooks[ref.index];
    case "calendar":
      return !same(saved.calendar, plan.calendar);
    case "question":
      return !same(saved.question, plan.question) || !same(saved.thanks, plan.thanks);
    case "menu":
      return !same(saved.menu, plan.menu);
    case "then":
      return saved.ai !== plan.ai || saved.prompt !== plan.prompt;
  }
}

function listChanges<T>(saved: T[], now: T[]): number {
  let count = 0;
  for (let at = 0; at < Math.max(saved.length, now.length); at += 1) if (!same(saved[at], now[at])) count += 1;
  return count;
}

/** How many blocks were added, removed or changed since the last save. The Save button shows this. */
export function changeCount(saved: CallPlan, plan: CallPlan): number {
  return (
    listChanges(saved.before, plan.before) +
    listChanges(saved.says, plan.says) +
    (same(saved.calendar, plan.calendar) ? 0 : 1) +
    (same(saved.question, plan.question) && same(saved.thanks, plan.thanks) ? 0 : 1) +
    listChanges(saved.webhooks, plan.webhooks) +
    (same(saved.menu, plan.menu) ? 0 : 1) +
    (saved.ai !== plan.ai || saved.prompt !== plan.prompt ? 1 : 0) +
    listChanges(saved.after, plan.after)
  );
}

/** "Save 1 change", "Save 3 changes", or "Saved" when there is nothing to save. */
export function saveLabel(count: number): string {
  if (count === 0) return "Saved";
  return `Save ${count} ${count === 1 ? "change" : "changes"}`;
}

export interface PlanProblem {
  /** The block to open so the owner can fix it, or null when the problem is the call as a whole. */
  block: BlockRef | null;
  message: string;
}

function wordsProblem(where: string, item: string): string | null {
  const words = item.trim();
  if (!words) return `${where}: write what the phone should say.`;
  if ([...words].length > SAY_MAX) return `${where}: keep it to ${SAY_MAX} characters.`;
  if (CONTROL.test(item)) return `${where}: keep it on one line, as plain text.`;
  if (words.includes("://") || /^(https?|wss?|javascript):/i.test(words)) return `${where}: the phone cannot say a web link.`;
  return null;
}

function textProblem(where: string, item: FlowText): string | null {
  const to = tidyNumber(item.to);
  if (!/^\+[1-9]\d{7,14}$/.test(to)) return `${where}: give the number with + and its country code, such as +15551234567.`;
  if (emergencyNumber(to)) return `${where}: emergency numbers are never texted.`;
  const words = item.text.trim();
  if (!words) return `${where}: write the message.`;
  // The Worker's own rule for any words a step sends: trimmed, counted in characters, one line, no links.
  if ([...words].length > TEXT_MAX) return `${where}: keep it to ${TEXT_MAX} characters.`;
  if (CONTROL.test(item.text)) return `${where}: keep the message on one line.`;
  if (words.includes("://") || /^(https?|wss?|javascript):/i.test(words)) return `${where}: a text cannot include a web link.`;
  return null;
}

/**
 * The first thing the Worker would refuse, checked before anything is sent, in the order the blocks run.
 * `promptChanged` is false when the prompt is the one already saved: a saved prompt is never re-checked here, so an
 * older prompt the stricter rules would refuse does not stop an unrelated edit.
 */
export function planProblem(plan: CallPlan, promptChanged: boolean): PlanProblem | null {
  if (plan.says.length === 0 && !plan.question && !plan.calendar && !plan.menu && !plan.ai) {
    return { block: { kind: "then" }, message: "Say something, ask something, read your calendar, or let the AI answer: a call with none of them would only hang up." };
  }
  for (const [index, item] of plan.before.entries()) {
    const bad = textProblem(blockName({ kind: "before", index }, plan), item);
    if (bad) return { block: { kind: "before", index }, message: bad };
  }
  for (const [index, item] of plan.says.entries()) {
    const bad = wordsProblem(`Message ${index + 1}`, item);
    if (bad) return { block: { kind: "say", index }, message: bad };
  }
  if (plan.calendar) {
    const block: BlockRef = { kind: "calendar" };
    if (!CALENDAR_ID_PATTERN.test(plan.calendar.calendarId.trim())) {
      return { block, message: "Read my calendar: use primary, or a calendar ID from Google Calendar's settings, like abc123@group.calendar.google.com." };
    }
    if (plan.calendar.details.length === 0) return { block, message: "Read my calendar: choose at least one thing to read about each event." };
  }
  const question = plan.question;
  if (question) {
    const block: BlockRef = { kind: "question" };
    const bad = wordsProblem("Question", question.prompt);
    if (bad) return { block, message: bad };
    const label = question.label.trim();
    if ([...label].length > LABEL_MAX) return { block, message: `Question name: keep it to ${LABEL_MAX} characters.` };
    if (CONTROL.test(question.label) || label.includes("://")) return { block, message: "Question name: use plain text." };
    const wait = question.waitSeconds;
    const most = WAIT_MAX[question.input];
    if (!Number.isInteger(wait) || wait < 1 || wait > most) return { block, message: `Question: wait between 1 and ${most} seconds.` };
    if (question.input === "dtmf" && (!Number.isInteger(question.maxDigits) || question.maxDigits < 1 || question.maxDigits > 16)) {
      return { block, message: "Question: take between 1 and 16 keys." };
    }
    for (const [index, item] of plan.thanks.entries()) {
      const bad = wordsProblem(`After the answer, message ${index + 1}`, item);
      if (bad) return { block, message: bad };
    }
  }
  for (const [index, item] of plan.webhooks.entries()) {
    const checked = checkAddress(item.trim(), "https");
    if (!checked.ok) return { block: { kind: "webhook", index }, message: `${blockName({ kind: "webhook", index }, plan)}: ${ADDRESS_PROBLEMS[checked.reason]}` };
  }
  if (plan.menu) {
    const bad = menuProblem(plan.menu);
    if (bad) return { block: { kind: "menu" }, message: bad };
  }
  if (promptChanged && plan.prompt !== null) {
    const bad = promptProblem(plan.prompt);
    if (bad) return { block: { kind: "then" }, message: bad };
  }
  // Texts after the call are saved with the flow even while Talk to AI is off, so the Worker checks them either way.
  for (const [index, item] of plan.after.entries()) {
    const bad = textProblem(blockName({ kind: "after", index }, plan), item);
    if (bad) return { block: { kind: "after", index }, message: bad };
  }
  return null;
}

function menuProblem(menu: FlowMenu): string | null {
  const bad = wordsProblem("Keypad menu", menu.prompt);
  if (bad) return bad;
  const wait = menu.waitSeconds;
  if (!Number.isInteger(wait) || wait < 1 || wait > WAIT_MAX.dtmf) return `Keypad menu: wait between 1 and ${WAIT_MAX.dtmf} seconds.`;
  if (menu.keys.length === 0) return "Keypad menu: add at least one key.";
  for (const [index, { key, action }] of menu.keys.entries()) {
    if (menu.keys.findIndex((item) => item.key === key) !== index) return `Keypad menu: key ${key} is there twice.`;
    if (action.does === "webhook") {
      const checked = checkAddress(action.address.trim(), "https");
      if (!checked.ok) return `Key ${key}: ${ADDRESS_PROBLEMS[checked.reason]}`;
    } else if (action.does === "message") {
      if (!AGENT_ID_PATTERN.test(action.agentId)) return `Key ${key}: choose which agent the message is for.`;
    } else if (action.does === "connect") {
      if (!AGENT_ID_PATTERN.test(action.agentId)) return `Key ${key}: choose which agent to connect to.`;
    } else {
      const words = wordsProblem(`Key ${key}`, action.text);
      if (words) return words;
    }
  }
  return null;
}

function tidyAction(action: MenuAction): MenuAction {
  if (action.does === "webhook") return { ...action, address: action.address.trim() };
  return action.does === "say" ? { ...action, text: action.text.trim() } : action;
}

function promptProblem(text: string): string | null {
  if (agentPromptText(text) !== undefined) return null;
  const words = text.replace(/\r\n?/g, "\n").trim();
  if (!words) return "Talk to AI: write what the AI should do.";
  if ([...words].length > AGENT_PROMPT_LIMITS.maxChars) return `Talk to AI: keep the instructions to ${AGENT_PROMPT_LIMITS.maxChars.toLocaleString("en-US")} characters.`;
  return "Talk to AI: the instructions have a character the AI can't take, such as an invisible one. Use plain text.";
}

/** The plan as it is sent: numbers tidied, words trimmed, no thank-you without a question. */
export function tidyPlan(plan: CallPlan): CallPlan {
  const question = plan.question ? { ...plan.question, label: plan.question.label.trim(), prompt: plan.question.prompt.trim() } : null;
  const texts = (items: FlowText[]) => items.map((item) => ({ to: tidyNumber(item.to), text: item.text.trim() }));
  return {
    before: texts(plan.before),
    after: texts(plan.after),
    says: plan.says.map((item) => item.trim()),
    calendar: plan.calendar ? { ...plan.calendar, calendarId: plan.calendar.calendarId.trim() } : null,
    question,
    webhooks: plan.webhooks.map((item) => item.trim()),
    thanks: question ? plan.thanks.map((item) => item.trim()) : [],
    menu: plan.menu
      ? { ...plan.menu, prompt: plan.menu.prompt.trim(), keys: plan.menu.keys.map((item) => ({ key: item.key, action: tidyAction(item.action) })) }
      : null,
    ai: plan.ai,
    prompt: plan.prompt,
  };
}

/** A step the owner can add, and where it goes. Steps with a set place are put there, and the map scrolls to them. */
export type AddChoice = "before" | "say" | "calendar" | "question" | "menu" | "webhook" | "after";

export interface AddOption {
  choice: AddChoice;
  label: string;
  note: string;
  /** Why it cannot be added now, or null when it can. */
  blocked: string | null;
}

export function addOptions(plan: CallPlan, hasAgent: boolean): { heard: AddOption[]; silent: AddOption[] } {
  return {
    heard: [
      {
        choice: "say",
        label: "Say a message",
        note: `The phone speaks words you type · ${plan.says.length} of ${SAYS_MAX} used`,
        blocked: plan.says.length >= SAYS_MAX ? `A call can say up to ${SAYS_MAX} messages for now.` : null,
      },
      {
        choice: "calendar",
        label: "Read my calendar",
        note: "Today's events from Google Calendar, after the messages",
        blocked: plan.calendar ? "This call already reads your calendar." : null,
      },
      {
        choice: "question",
        label: "Ask a question",
        note: "Keypad or spoken answer, after the calendar",
        blocked: plan.question ? "A call can ask one question for now." : null,
      },
      {
        choice: "menu",
        label: "Keypad menu",
        note: "Press 1 for this, 2 for that, like speed dial. Last, before the call goes on",
        blocked: plan.menu ? "A call can have one menu for now." : null,
      },
    ],
    silent: [
      {
        choice: "before",
        label: "Send a text as the call connects",
        note: "Through Twilio, before anything is said",
        blocked: plan.before.length >= TEXTS_PER_SIDE ? `Up to ${TEXTS_PER_SIDE} texts as the call connects.` : null,
      },
      {
        choice: "webhook",
        label: "Send to a webhook",
        note: plan.question ? "Sends the answer, right after the question" : "Posts to an address as the call connects",
        blocked: plan.webhooks.length >= WEBHOOKS_MAX ? `Up to ${WEBHOOKS_MAX} webhooks for now.` : null,
      },
      {
        choice: "after",
        label: "Send a text after the call",
        note: "Once the call has ended",
        blocked: !hasAgent || !plan.ai
          ? "Texts after the call go out after Talk to AI for now."
          : plan.after.length >= TEXTS_PER_SIDE
            ? `Up to ${TEXTS_PER_SIDE} texts after the call.`
            : null,
      },
    ],
  };
}

/** The plan with a new, empty step of this kind, and the block it made. `at` places a spoken message. */
export function withAdded(plan: CallPlan, choice: AddChoice, at?: number): { plan: CallPlan; block: BlockRef } {
  switch (choice) {
    case "before":
      return { plan: { ...plan, before: [...plan.before, { to: "", text: "" }] }, block: { kind: "before", index: plan.before.length } };
    case "after":
      return { plan: { ...plan, after: [...plan.after, { to: "", text: "" }] }, block: { kind: "after", index: plan.after.length } };
    case "say": {
      const index = Math.max(0, Math.min(at ?? plan.says.length, plan.says.length));
      const says = [...plan.says];
      says.splice(index, 0, "");
      return { plan: { ...plan, says }, block: { kind: "say", index } };
    }
    case "calendar":
      return { plan: { ...plan, calendar: { ...NEW_CALENDAR, details: [...NEW_CALENDAR.details] } }, block: { kind: "calendar" } };
    case "question":
      return { plan: { ...plan, question: { ...NEW_QUESTION } }, block: { kind: "question" } };
    case "menu":
      return { plan: { ...plan, menu: { ...NEW_MENU, keys: [...NEW_MENU.keys] } }, block: { kind: "menu" } };
    case "webhook":
      return { plan: { ...plan, webhooks: [...plan.webhooks, ""] }, block: { kind: "webhook", index: plan.webhooks.length } };
  }
}

/** The plan without this block. The trigger and the Then block cannot be removed. */
export function withRemoved(plan: CallPlan, ref: BlockRef): CallPlan {
  const drop = <T>(items: T[], index: number) => items.filter((_, at) => at !== index);
  switch (ref.kind) {
    case "before":
    case "after":
      return { ...plan, [ref.kind]: drop(plan[ref.kind], ref.index) };
    case "say":
      return { ...plan, says: drop(plan.says, ref.index) };
    case "webhook":
      return { ...plan, webhooks: drop(plan.webhooks, ref.index) };
    case "calendar":
      return { ...plan, calendar: null };
    case "question":
      return { ...plan, question: null, thanks: [] };
    case "menu":
      return { ...plan, menu: null };
    case "then":
      return plan;
  }
}

/** Swaps a spoken message with the one before (-1) or after (+1) it. */
export function withSayMoved(plan: CallPlan, index: number, by: -1 | 1): CallPlan {
  const to = index + by;
  if (to < 0 || to >= plan.says.length) return plan;
  const says = [...plan.says];
  [says[index], says[to]] = [says[to]!, says[index]!];
  return { ...plan, says };
}
