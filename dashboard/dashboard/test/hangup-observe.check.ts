import { describe, expect, it } from "vitest";
import { initialKitState } from "../../shared/contracts/index";
import { observeAfterLocalHangup } from "@/port/hangup";

function inCall(generation: number) {
  return {
    ...initialKitState(),
    presence: "fresh" as const,
    status: "in_call" as const,
    generation,
    session: {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation,
      agentReady: false,
      providerReady: false,
      optedIn: false,
      pinnedFlow: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" as const },
      execution: "not_run" as const,
    },
  };
}

describe("observeAfterLocalHangup", () => {
  it("drops a session the local close or the payload already ended", () => {
    expect(observeAfterLocalHangup(1, inCall(1)).session).toBeNull();
    expect(observeAfterLocalHangup(null, { ...inCall(2), lastClosedGeneration: 2 }).session).toBeNull();
  });

  it("keeps a newer call than the one that was closed", () => {
    const next = observeAfterLocalHangup(1, inCall(2));
    expect(next.session?.generation).toBe(2);
    expect(next.status).toBe("in_call");
  });
});
