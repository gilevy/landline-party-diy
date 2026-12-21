import { describe, expect, it } from "vitest";
import { CALLS_ALWAYS, EVENT_ONLY, eventFeatureProblems } from "../scripts/check-event-features.mjs";

const calls = CALLS_ALWAYS.join(" ");
const events = EVENT_ONLY.join(" ");

describe("event feature bundle check", () => {
  it("requires calls in the default build and refuses event-only controls", () => {
    expect(eventFeatureProblems(`yy-event-features:off ${calls}`, "off")).toEqual([]);
    expect(eventFeatureProblems(`yy-event-features:off ${calls} Ring group`, "off").join(" ")).toContain("Ring group");
    expect(eventFeatureProblems(`yy-event-features:off ${calls} Cancel ring`, "off").join(" ")).toContain("Cancel ring");
    for (const text of ["Use for every phone in this group", "Retry phones that did not change", "Does nothing when picked up until you pick a flow."]) {
      expect(eventFeatureProblems(`yy-event-features:off ${calls} ${text}`, "off").join(" ")).toContain(text);
      expect(EVENT_ONLY).toContain(text);
    }
    expect(eventFeatureProblems(`yy-event-features:off Show older calls`, "off").join(" ")).toContain("calls text missing");
    expect(eventFeatureProblems(`yy-event-features:on ${calls}`, "off").join(" ")).toContain("yy-event-features:on");
    expect(eventFeatureProblems(calls, "off").join(" ")).toContain("missing yy-event-features:off");
  });

  it("requires calls and the event-only controls in the test build", () => {
    expect(eventFeatureProblems(`yy-event-features:on ${calls} ${events}`, "on")).toEqual([]);
    expect(eventFeatureProblems(`yy-event-features:on ${calls}`, "on").join(" ")).toContain("event-only text missing");
    expect(eventFeatureProblems(`yy-event-features:on ${events}`, "on").join(" ")).toContain("calls text missing");
    expect(eventFeatureProblems(`yy-event-features:off ${calls} ${events}`, "on").join(" ")).toContain("yy-event-features:off");
  });
});
