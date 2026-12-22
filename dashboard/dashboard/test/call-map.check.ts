import { describe, expect, it } from "vitest";
import { addOptions, blocksOf, changeCount, planProblem, saveLabel, withAdded, withRemoved, withSayMoved, type CallPlan } from "../src/port/call-map";
import { alarmPhrase } from "../src/components/call-map";
import { flowTextsCoverAll } from "../src/port/flow-texts";

const EMPTY: CallPlan = { before: [], after: [], says: [], calendar: null, menu: null, question: null, webhooks: [], thanks: [], ai: true, prompt: "Be kind." };

describe("Call Map rules", () => {
  it("lays blocks out in the engine's order, with texts after the call last", () => {
    const plan: CallPlan = { ...EMPTY, before: [{ to: "+15550100199", text: "Hi" }], says: ["a", "b"], webhooks: ["https://example.com/x"], after: [{ to: "+15550100199", text: "Bye" }] };
    expect(blocksOf(plan).map((block) => block.kind)).toEqual(["before", "say", "say", "webhook", "then", "after"]);
  });

  it("counts each added, removed or changed block once", () => {
    const saved: CallPlan = { ...EMPTY, says: ["a", "b"] };
    expect(changeCount(saved, saved)).toBe(0);
    expect(changeCount(saved, { ...saved, says: ["a", "b", "c"] })).toBe(1);
    expect(changeCount(saved, withSayMoved(saved, 0, 1))).toBe(2);
    expect(changeCount(saved, { ...saved, ai: false, prompt: "Other" })).toBe(1);
    expect(saveLabel(0)).toBe("Saved");
    expect(saveLabel(1)).toBe("Save 1 change");
    expect(saveLabel(3)).toBe("Save 3 changes");
  });

  it("names the block to open for the first problem, and leaves a saved prompt alone", () => {
    expect(planProblem({ ...EMPTY, ai: false }, false)?.block).toEqual({ kind: "then" });
    expect(planProblem({ ...EMPTY, says: ["ok", " "] }, false)).toEqual({ block: { kind: "say", index: 1 }, message: "Message 2: write what the phone should say." });
    expect(planProblem({ ...EMPTY, prompt: "" }, false)).toBeNull();
    expect(planProblem({ ...EMPTY, prompt: "" }, true)?.message).toBe("Talk to AI: write what the AI should do.");
    // Texts after the call are kept in the flow without Talk to AI, and the Worker checks them, so they are checked too.
    expect(planProblem({ ...EMPTY, ai: false, says: ["Hi"], after: [{ to: "", text: "" }] }, false)?.block).toEqual({ kind: "after", index: 0 });
    // A prompt changed while Talk to AI is off is still saved, so it is still checked.
    expect(planProblem({ ...EMPTY, ai: false, says: ["Hi"], prompt: " " }, true)?.block).toEqual({ kind: "then" });
  });

  it("offers only steps that fit, and says why the others don't", () => {
    const full: CallPlan = { ...EMPTY, says: ["1", "2", "3", "4"], calendar: { calendarId: "primary", days: 1, events: "all", details: ["time"], deliver: "say" } };
    const options = addOptions(full, true);
    expect(options.heard.find((item) => item.choice === "say")?.blocked).toMatch(/up to 4/);
    expect(options.heard.find((item) => item.choice === "calendar")?.blocked).toMatch(/already/);
    expect(options.heard.find((item) => item.choice === "question")?.blocked).toBeNull();
    expect(addOptions({ ...EMPTY, ai: false }, true).silent.find((item) => item.choice === "after")?.blocked).toMatch(/after Talk to AI/);
  });

  it("adds a message where the + was, and removes a question with its replies", () => {
    const made = withAdded({ ...EMPTY, says: ["a", "b"] }, "say", 1);
    expect(made.plan.says).toEqual(["a", "", "b"]);
    expect(made.block).toEqual({ kind: "say", index: 1 });
    const asked = withAdded(EMPTY, "question").plan;
    expect(withRemoved({ ...asked, thanks: ["Thanks"] }, { kind: "question" })).toMatchObject({ question: null, thanks: [] });
  });

  it("reads alarms the way people say them", () => {
    expect(alarmPhrase({ time: "07:00", days: [1, 2, 3, 4, 5], label: "" })).toBe("7:00 weekday");
    expect(alarmPhrase({ time: "08:30", days: [6, 0], label: "" })).toBe("8:30 weekend");
    expect(alarmPhrase({ time: "06:15", days: [], label: "" })).toBe("6:15 one-time");
    expect(alarmPhrase({ time: "09:00", days: [3], label: "" })).toBe("9:00 Wednesday");
  });

  it("draws only flows whose every step it can show", () => {
    const agent = { id: "agent_entry", type: "agent" as const, promptId: "p", maxDurationMs: 300000, nextStepId: null };
    expect(flowTextsCoverAll({ entryStepId: "say_1", steps: [{ id: "say_1", type: "play" as const, text: "Hi", nextStepId: "agent_entry" }, agent] })).toBe(true);
    // A Dial after the AI would be hidden by the map, so such a flow keeps the step list.
    const dial = { id: "dial_1", type: "dial" as const, target: "+15550100199", nextStepId: null };
    expect(flowTextsCoverAll({ entryStepId: "agent_entry", steps: [{ ...agent, nextStepId: "dial_1" }, dial] as never })).toBe(false);
  });

  it("keeps drawing flows that end on a Hang up step, or keep one nothing points at", () => {
    const agent = { id: "agent_entry", type: "agent" as const, promptId: "p", maxDurationMs: 300000, nextStepId: "end" };
    const end = { id: "end", type: "hangup" as const, reason: "completed" as const };
    expect(flowTextsCoverAll({ entryStepId: "agent_entry", steps: [agent, end] as never })).toBe(true);
    const say = { id: "say_1", type: "play" as const, text: "Hi", nextStepId: "agent_entry" };
    expect(flowTextsCoverAll({ entryStepId: "say_1", steps: [say, { ...agent, nextStepId: null }, end] as never })).toBe(true);
  });

  it("checks each key of a menu, and that no key is there twice", () => {
    const added = withAdded(EMPTY, "menu");
    expect(added.block).toEqual({ kind: "menu" });
    const menu = { ...added.plan.menu!, prompt: "Press 1 or 2." };
    const problem = (keys: typeof menu.keys) => planProblem({ ...EMPTY, menu: { ...menu, keys } }, false)?.message;
    expect(planProblem(added.plan, false)).toEqual({ block: { kind: "menu" }, message: "Keypad menu: write what the phone should say." });
    expect(problem([])).toMatch(/at least one key/);
    expect(problem([{ key: "1", action: { does: "message", agentId: "", requirePin: false } }])).toBe("Key 1: choose which agent the message is for.");
    expect(problem([{ key: "1", action: { does: "connect", agentId: "", requirePin: false, whileWaiting: "music" } }])).toBe("Key 1: choose which agent to connect to.");
    expect(problem([{ key: "2", action: { does: "webhook", address: "http://example.com" } }])).toMatch(/^Key 2: /);
    const say = { key: "3", action: { does: "say" as const, text: "Hi" } };
    expect(problem([say, say])).toMatch(/twice/);
    expect(problem([say])).toBeUndefined();
    // A menu alone is a call: it is worth picking up for.
    expect(planProblem({ ...EMPTY, ai: false, menu: { ...menu, keys: [say] } }, false)).toBeNull();
    expect(withRemoved(added.plan, { kind: "menu" }).menu).toBeNull();
  });
});
