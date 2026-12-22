import { describe, expect, it } from "vitest";
import type { FlowStep } from "../../shared/contracts/index";
import { validateFlow } from "../../shared/schema/flow";
import { flowTextsCoverAll, readFlowTexts, withFlowTexts } from "../src/port/flow-texts";

/* The Texts editor's one shape: Send a text steps chained before and after the call's Talk to AI step. */

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "bye" };
const BYE: FlowStep = { id: "bye", type: "hangup", reason: "completed" };
const base = { schemaVersion: "v0" as const, flowId: "flow_desk", name: "Desk", entryStepId: "agent_entry", steps: [AGENT, BYE] };
const GRANDMA = "+15550100199";

describe("flow texts", () => {
  it("reads none from a flow that opens on Talk to AI", () => {
    expect(readFlowTexts(base)).toEqual({ agentId: "agent_entry", ai: true, says: [], calendar: null, menu: null, question: null, webhooks: [], thanks: [], before: [], after: [] });
  });

  it("chains texts on either side of the AI and keeps what came after", () => {
    const next = withFlowTexts(base, {
      before: [
        { to: GRANDMA, text: "One" },
        { to: GRANDMA, text: "Two" },
      ],
      after: [{ to: GRANDMA, text: "Done" }],
    })!;
    expect(next.entryStepId).toBe("text_before_1");
    expect(next.steps.map((step) => [step.id, "nextStepId" in step ? step.nextStepId : "(ends)"])).toEqual([
      ["text_before_1", "text_before_2"],
      ["text_before_2", "agent_entry"],
      ["agent_entry", "text_after_1"],
      ["text_after_1", "bye"],
      ["bye", "(ends)"],
    ]);
    expect(readFlowTexts(next)).toEqual({
      agentId: "agent_entry",
      ai: true,
      says: [],
      calendar: null, menu: null,
      question: null,
      webhooks: [],
      thanks: [],
      before: [
        { to: GRANDMA, text: "One" },
        { to: GRANDMA, text: "Two" },
      ],
      after: [{ to: GRANDMA, text: "Done" }],
    });
    // The result is a valid flow for the shared schema the Worker also uses.
    const checked = validateFlow({ ...next, revision: 2 });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
  });

  it("replaces the old texts rather than adding to them, and can remove them all", () => {
    const once = withFlowTexts(base, { before: [{ to: GRANDMA, text: "One" }], after: [{ to: GRANDMA, text: "Done" }] })!;
    const cleared = withFlowTexts(once, { before: [], after: [] })!;
    expect(cleared.entryStepId).toBe("agent_entry");
    expect(cleared.steps).toEqual([AGENT, BYE]);
  });

  it("refuses a flow that opens on a step these editors do not change", () => {
    const menu = {
      ...base,
      entryStepId: "menu",
      steps: [{ id: "menu", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "agent_entry" }], defaultStepId: "bye" } as FlowStep, AGENT, BYE],
    };
    expect(readFlowTexts(menu)).toBeNull();
    expect(withFlowTexts(menu, { before: [], after: [] })).toBeNull();
  });

  it("reads a text with no number as an empty one, for the editor to ask for it", () => {
    const legacy = { ...base, entryStepId: "text_old", steps: [{ id: "text_old", type: "text", to: "", text: "Hi", nextStepId: "agent_entry" }, ...base.steps] } as typeof base;
    expect(readFlowTexts(legacy)?.before).toEqual([{ to: "", text: "Hi" }]);
  });

  it("speaks words before the AI, then can switch the AI off and on again without losing it", () => {
    const spoken = withFlowTexts(base, { before: [{ to: GRANDMA, text: "Up" }], after: [], says: ["Good morning!", "Time for school."] })!;
    expect(spoken.entryStepId).toBe("text_before_1");
    expect(spoken.steps.map((step) => [step.id, "nextStepId" in step ? step.nextStepId : "(ends)"])).toEqual([
      ["text_before_1", "say_before_1"],
      ["say_before_1", "say_before_2"],
      ["say_before_2", "agent_entry"],
      ["agent_entry", "bye"],
      ["bye", "(ends)"],
    ]);
    expect(readFlowTexts(spoken)).toMatchObject({ ai: true, says: ["Good morning!", "Time for school."] });
    expect(validateFlow({ ...spoken, revision: 2 }).ok).toBe(true);

    const off = withFlowTexts(spoken, { before: [{ to: GRANDMA, text: "Up" }], after: [], ai: false })!;
    // The words lead to a Hang up step; Talk to AI stays, unused.
    expect(off.steps.find((step) => step.id === "say_before_2")).toMatchObject({ nextStepId: "hang_end_1" });
    expect(off.steps.some((step) => step.id === "agent_entry")).toBe(true);
    expect(readFlowTexts(off)).toEqual({
      agentId: "agent_entry",
      ai: false,
      says: ["Good morning!", "Time for school."],
      calendar: null, menu: null,
      question: null,
      webhooks: [],
      thanks: [],
      before: [{ to: GRANDMA, text: "Up" }],
      after: [],
    });
    expect(validateFlow({ ...off, revision: 3 }).ok).toBe(true);

    const on = withFlowTexts(off, { before: [], after: [], says: [], ai: true })!;
    expect(on.entryStepId).toBe("agent_entry");
    expect(readFlowTexts(on)).toMatchObject({ ai: true, says: [] });
    // The Hang up step made for the switch goes when the AI comes back, so switching again does not pile them up.
    expect(on.steps.map((step) => step.id)).toEqual(["agent_entry", "bye"]);
    let flow = on;
    for (let round = 0; round < 3; round += 1) {
      flow = withFlowTexts(withFlowTexts(flow, { before: [], after: [], says: ["Hi"], ai: false })!, { before: [], after: [], ai: true })!;
    }
    expect(flow.steps.filter((step) => step.type === "hangup").map((step) => step.id)).toEqual(["bye"]);
  });

  it("reuses a spare Hang up step left by an earlier switch instead of adding another", () => {
    const spare: FlowStep = { id: "hang_end_3", type: "hangup", reason: "completed" };
    const off = withFlowTexts({ ...base, steps: [AGENT, BYE, spare] }, { before: [], after: [], says: ["Hi"], ai: false })!;
    expect(off.steps.filter((step) => step.type === "hangup").map((step) => step.id)).toEqual(["bye", "hang_end_3"]);
    expect(off.steps.find((step) => step.id === "say_before_1")).toMatchObject({ nextStepId: "hang_end_3" });
    expect(validateFlow({ ...off, revision: 2 }).ok).toBe(true);
  });

  it("reads and changes a flow with no Talk to AI at all, and cannot switch an AI on there", () => {
    const words = { ...base, entryStepId: "say_1", steps: [{ id: "say_1", type: "play", text: "Hello", nextStepId: "bye" } as FlowStep, BYE] };
    expect(readFlowTexts(words)).toEqual({ agentId: null, ai: false, says: ["Hello"], calendar: null, menu: null, question: null, webhooks: [], thanks: [], before: [], after: [] });
    const changed = withFlowTexts(words, { before: [], after: [], says: ["Goodbye"] })!;
    expect(changed.entryStepId).toBe("say_before_1");
    expect(changed.steps).toEqual([{ id: "say_before_1", type: "play", text: "Goodbye", nextStepId: "bye" }, BYE]);
    expect(withFlowTexts(words, { before: [], after: [], ai: true })).toBeNull();
  });

  it("adds a Read my calendar step after the words, keeps it through other saves, and removes it", () => {
    const calendar = { calendarId: "primary", days: 1, events: "all" as const, details: ["time" as const, "title" as const], deliver: "ai" as const };
    const withCal = withFlowTexts(base, { before: [], after: [], says: ["Good morning!"], calendar })!;
    expect(withCal.steps.map((step) => [step.id, "nextStepId" in step ? step.nextStepId : "(ends)"])).toEqual([
      ["say_before_1", "calendar_before_1"],
      ["calendar_before_1", "agent_entry"],
      ["agent_entry", "bye"],
      ["bye", "(ends)"],
    ]);
    expect(readFlowTexts(withCal)).toMatchObject({ says: ["Good morning!"], calendar });
    const checked = validateFlow({ ...withCal, revision: 2 });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    // The texts editor leaves it as it is.
    const texted = withFlowTexts(withCal, { before: [{ to: GRANDMA, text: "Up" }], after: [] })!;
    expect(readFlowTexts(texted)?.calendar).toEqual(calendar);
    // With the AI off, it leads to the Hang up step and is read out.
    const off = withFlowTexts(texted, { before: [], after: [], ai: false, calendar: { ...calendar, deliver: "say" } })!;
    expect(off.steps.find((step) => step.type === "calendar")).toMatchObject({ nextStepId: "hang_end_1", deliver: "say" });
    expect(validateFlow({ ...off, revision: 3 }).ok).toBe(true);
    // A calendar alone, with no words, is a call too: an alarm that reads your day and hangs up.
    const alone = withFlowTexts(off, { before: [], after: [], says: [] })!;
    expect(alone.entryStepId).toBe("calendar_before_1");
    const removed = withFlowTexts(alone, { before: [], after: [], calendar: null, menu: null, ai: true })!;
    expect(removed.steps.some((step) => step.type === "calendar")).toBe(false);
    expect(removed.entryStepId).toBe("agent_entry");
  });

  it("leaves alone a flow whose calendar step is not last before the AI, or that has two", () => {
    const cal = (id: string, nextStepId: string): FlowStep => ({ id, type: "calendar", calendarId: "primary", days: 1, events: "all", details: ["title"], deliver: "say", nextStepId });
    const early = { ...base, entryStepId: "cal_1", steps: [cal("cal_1", "say_1"), { id: "say_1", type: "play", text: "Hi", nextStepId: "agent_entry" } as FlowStep, AGENT, BYE] };
    expect(readFlowTexts(early)).toBeNull();
    expect(withFlowTexts(early, { before: [], after: [] })).toBeNull();
    const two = { ...base, entryStepId: "cal_1", steps: [cal("cal_1", "cal_2"), cal("cal_2", "agent_entry"), AGENT, BYE] };
    expect(readFlowTexts(two)).toBeNull();
  });

  it("asks a question after the words, sends the answer to webhooks, thanks the caller and hangs up", () => {
    const words = { ...base, entryStepId: "say_1", steps: [{ id: "say_1", type: "play", text: "Hi", nextStepId: "bye" } as FlowStep, BYE] };
    const question = { label: "Workout rating", prompt: "How was the workout? Press 1 to 9.", input: "dtmf" as const, maxDigits: 1, waitSeconds: 15 };
    const asked = withFlowTexts(words, { before: [], after: [], question, webhooks: ["https://maker.ifttt.com/trigger/workout/json/with/key/abc"], thanks: ["Thanks!"] })!;
    expect(asked.steps).toEqual([
      { id: "say_before_1", type: "play", text: "Hi", nextStepId: "ask_1" },
      { id: "ask_1", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 15000, promptText: "How was the workout? Press 1 to 9.", label: "Workout rating", nextStepId: "hook_1" },
      { id: "hook_1", type: "webhook", address: "https://maker.ifttt.com/trigger/workout/json/with/key/abc", nextStepId: "say_after_1" },
      { id: "say_after_1", type: "play", text: "Thanks!", nextStepId: "bye" },
      BYE,
    ]);
    expect(readFlowTexts(asked)).toEqual({
      agentId: null,
      ai: false,
      says: ["Hi"],
      calendar: null, menu: null,
      question,
      webhooks: ["https://maker.ifttt.com/trigger/workout/json/with/key/abc"],
      thanks: ["Thanks!"],
      before: [],
      after: [],
    });
    // The Worker's schema (labels are carried apart from it here) takes the flow as it is.
    const { label: _label, ...unlabelled } = asked.steps[1] as FlowStep & { label?: string };
    const checked = validateFlow({ ...asked, steps: asked.steps.map((step) => (step.id === "ask_1" ? unlabelled : step)), revision: 2 });
    expect(checked.ok ? [] : checked.errors).toEqual([]);

    // A spoken answer keeps the question's id, so a receiver sees the same question from call to call.
    const spoken = withFlowTexts(asked, { before: [], after: [], question: { ...question, input: "speech", waitSeconds: 30 } })!;
    expect(spoken.steps.find((step) => step.type === "gather")).toEqual({
      id: "ask_1",
      type: "gather",
      input: "speech",
      timeoutMs: 30000,
      promptText: "How was the workout? Press 1 to 9.",
      label: "Workout rating",
      nextStepId: "hook_1",
    });
    expect(readFlowTexts(spoken)?.webhooks).toHaveLength(1);

    // Removing the question drops the words after it; the webhooks stay, right after the words.
    const plain = withFlowTexts(spoken, { before: [], after: [], question: null })!;
    expect(plain.steps).toEqual([
      { id: "say_before_1", type: "play", text: "Hi", nextStepId: "hook_1" },
      { id: "hook_1", type: "webhook", address: "https://maker.ifttt.com/trigger/workout/json/with/key/abc", nextStepId: "bye" },
      BYE,
    ]);
    const cleared = withFlowTexts(plain, { before: [], after: [], webhooks: [] })!;
    expect(cleared.steps).toEqual([{ id: "say_before_1", type: "play", text: "Hi", nextStepId: "bye" }, BYE]);
  });

  it("puts a question before Talk to AI, and the texts editor keeps it", () => {
    const question = { label: "", prompt: "Ready?", input: "speech" as const, maxDigits: 1, waitSeconds: 10 };
    const asked = withFlowTexts(base, { before: [], after: [], question })!;
    expect(asked.entryStepId).toBe("ask_1");
    expect(asked.steps.find((step) => step.id === "ask_1")).toMatchObject({ nextStepId: "agent_entry" });
    const texted = withFlowTexts(asked, { before: [{ to: GRANDMA, text: "Up" }], after: [] })!;
    expect(readFlowTexts(texted)).toMatchObject({ ai: true, question, before: [{ to: GRANDMA, text: "Up" }] });
    expect(validateFlow({ ...texted, revision: 3 }).ok).toBe(true);
  });

  it("keeps the calendar before a question and its webhooks", () => {
    const calendar = { calendarId: "primary", days: 1, events: "next" as const, details: ["title" as const], deliver: "say" as const };
    const question = { label: "", prompt: "Ready?", input: "dtmf" as const, maxDigits: 1, waitSeconds: 10 };
    const both = withFlowTexts(base, { before: [], after: [], says: ["Morning"], calendar, question, webhooks: ["https://hooks.example.com/a"] })!;
    expect(both.steps.map((step) => [step.id, "nextStepId" in step ? step.nextStepId : "(ends)"])).toEqual([
      ["say_before_1", "calendar_before_1"],
      ["calendar_before_1", "ask_1"],
      ["ask_1", "hook_1"],
      ["hook_1", "agent_entry"],
      ["agent_entry", "bye"],
      ["bye", "(ends)"],
    ]);
    expect(readFlowTexts(both)).toMatchObject({ says: ["Morning"], calendar, question, webhooks: ["https://hooks.example.com/a"] });
    // Without the question, the webhooks follow the calendar, and the shape still reads back.
    const plain = withFlowTexts(both, { before: [], after: [], question: null })!;
    expect(readFlowTexts(plain)).toMatchObject({ calendar, question: null, webhooks: ["https://hooks.example.com/a"] });
  });

  it("puts a keypad menu last before the AI or the end, reads it back, and removes it", () => {
    const menu = {
      prompt: "Press 1 or 2.",
      waitSeconds: 8,
      keys: [
        { key: "1", action: { does: "webhook" as const, address: "https://hooks.example.com/one" } },
        { key: "2", action: { does: "message" as const, agentId: `agt_${"0".repeat(16)}`, requirePin: true } },
        { key: "3", action: { does: "say" as const, text: "Three." } },
        { key: "4", action: { does: "connect" as const, agentId: `agt_${"0".repeat(16)}`, requirePin: false, whileWaiting: "jokes" as const } },
      ],
    };
    const question = { label: "", prompt: "How are you?", input: "speech" as const, maxDigits: 1, waitSeconds: 10 };
    const made = withFlowTexts(base, { before: [], after: [], question, menu })!;
    expect(validateFlow({ schemaVersion: "v0", flowId: "flow_a", name: "A", revision: 1, ...made })).toMatchObject({ ok: true });
    expect(readFlowTexts(made)).toMatchObject({ question, menu, ai: true });
    expect(flowTextsCoverAll(made)).toBe(true);
    const branch = made.steps.find((step) => step.type === "branch")!;
    expect(branch).toMatchObject({ defaultStepId: "agent_entry" });
    // Every key's step goes on where no key goes on, and so does the end when the AI is switched off.
    const off = withFlowTexts(made, { before: [], after: [], ai: false })!;
    expect(readFlowTexts(off)).toMatchObject({ menu, ai: false });
    expect(off.steps.filter((step) => step.id.startsWith("menu_key_")).map((step) => "nextStepId" in step && step.nextStepId)).toEqual(["hang_end_1", "hang_end_1", "hang_end_1", "hang_end_1"]);
    const gone = withFlowTexts(off, { before: [], after: [], menu: null, question: null, ai: true })!;
    expect(gone.steps).toHaveLength(base.steps.length);
    // A key that goes its own way is not a menu this editor can draw.
    const stray = { ...made, steps: made.steps.map((step) => (step.id === "menu_key_3_1" ? { ...step, nextStepId: null } : step)) } as typeof made;
    expect(readFlowTexts(stray)).toBeNull();
  });
});
