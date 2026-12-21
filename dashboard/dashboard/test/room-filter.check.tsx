import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import type { DashboardPort } from "@/port/types";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/* Background noise filter (Dec 2 2026): a 0 to 100 strength per phone, sent to kits on firmware 0.2.3 or later. */

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

function body(roomFilter: unknown): WorkerDashboardBody {
  return {
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 1 }],
    kits: [
      {
        kitId: "kit_desk",
        displayName: "Desk Handset",
        groupId: "group_front_room",
        presence: { presence: "fresh", status: "idle" },
        deviceCredential: true,
        assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
        firmware: { version: "0.2.3", reportedAt: null },
        ...(roomFilter === "absent" ? {} : { roomFilter: roomFilter as never }),
      },
    ],
    flows: [{ flowId: "flow_agent_first_desk", applied: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, draft: null }],
    prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
    readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
  };
}

async function snapshotFor(roomFilter: unknown) {
  const port = new WorkerHttpAdapter({
    fetchImpl: async () => new Response(JSON.stringify(body(roomFilter)), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const read = await port.read();
  if (!read.ok) throw new Error(read.message);
  return read.snapshot;
}

describe("background noise filter", () => {
  it("maps the Worker's roomFilter block, and leaves it out when absent or malformed", async () => {
    expect((await snapshotFor({ strength: 30, set: true, takesSetting: true })).kits[0]?.roomFilter).toEqual({ strength: 30, set: true, takesSetting: true });
    expect((await snapshotFor({ strength: 50, set: false, takesSetting: false })).kits[0]?.roomFilter).toEqual({ strength: 50, set: false, takesSetting: false });
    for (const bad of ["absent", { strength: 101 }, { strength: 2.5 }, { strength: "50" }]) {
      expect((await snapshotFor(bad)).kits[0], JSON.stringify(bad)).not.toHaveProperty("roomFilter");
    }
  });

  it("posts the strength with the request header, and says whether the phone has it yet", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let reply: { status: number; body: unknown } = { status: 200, body: { kitId: "kit_desk", strength: 20, delivered: true } };
    const port = new WorkerHttpAdapter({
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
      },
    });
    expect(await port.setRoomFilter("kit_desk", 20)).toEqual({ ok: true, strength: 20, message: "Background noise filter set to 20. The phone has it now." });
    expect(calls[0]?.url).toBe("/v0/kits/kit_desk/room-filter");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ strength: 20 });
    expect((calls[0]?.init?.headers as Record<string, string>)["x-yy-request"]).toBe("1");
    reply = { status: 200, body: { kitId: "kit_desk", strength: 0, delivered: false } };
    expect((await port.setRoomFilter("kit_desk", 0)).message).toBe("Background noise filter off. The phone gets it the next time it connects.");
    reply = { status: 400, body: { error: "invalid_message" } };
    expect((await port.setRoomFilter("kit_desk", 20)).ok).toBe(false);
    reply = { status: 500, body: {} };
    expect((await port.setRoomFilter("kit_desk", 20)).message).toMatch(/not known whether the setting changed/);
  });

  it("shows the slider only for a phone whose firmware takes it, and saves when it is let go", async () => {
    const sent: [string, number][] = [];
    const port: DashboardPort = {
      ...snapshotPort(await snapshotFor({ strength: 50, set: false, takesSetting: true })),
      async setRoomFilter(kitId, strength) {
        sent.push([kitId, strength]);
        return { ok: true, strength, message: `Background noise filter set to ${strength}. The phone has it now.` };
      },
    };
    const shown = renderAt(port, "/phones/kit_desk/settings");
    const slider = (await screen.findByLabelText("Background noise filter")) as HTMLInputElement;
    expect(slider.value).toBe("50");
    fireEvent.change(slider, { target: { value: "70" } });
    fireEvent.change(slider, { target: { value: "75" } });
    expect(sent).toEqual([]);
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(sent).toEqual([["kit_desk", 75]]));
    expect(await screen.findByText("Background noise filter set to 75. The phone has it now.")).toBeInTheDocument();
    // Letting go again with no change sends nothing.
    fireEvent.blur(slider);
    expect(sent).toEqual([["kit_desk", 75]]);
    shown.unmount();

    // A refused save leaves the value retryable.
    let refuse = true;
    const tries: number[] = [];
    const flaky: DashboardPort = {
      ...snapshotPort(await snapshotFor({ strength: 50, set: false, takesSetting: true })),
      async setRoomFilter(_kitId, strength) {
        tries.push(strength);
        return refuse ? { ok: false, message: "Not changed. Try again." } : { ok: true, strength, message: "Saved again." };
      },
    };
    const again = renderAt(flaky, "/phones/kit_desk/settings");
    const second = (await screen.findByLabelText("Background noise filter")) as HTMLInputElement;
    fireEvent.change(second, { target: { value: "30" } });
    fireEvent.pointerUp(second);
    expect(await screen.findByText("Not changed. Try again.")).toBeInTheDocument();
    refuse = false;
    fireEvent.change(second, { target: { value: "30" } });
    fireEvent.pointerUp(second);
    await waitFor(() => expect(tries).toEqual([30, 30]));
    again.unmount();

    renderAt({ ...snapshotPort(await snapshotFor({ strength: 50, set: false, takesSetting: false })), setRoomFilter: port.setRoomFilter }, "/phones/kit_desk/settings");
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByLabelText("Background noise filter")).not.toBeInTheDocument();
  });
});
