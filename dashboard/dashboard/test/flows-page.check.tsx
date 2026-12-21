import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";

async function sharedAdapter() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

/** A second flow on no phone: Desk gets its own copy, then goes back to the shared flow. */
async function withUnusedFlow() {
  const adapter = await sharedAdapter();
  const read = await adapter.read();
  if (!read.ok) throw new Error("read failed");
  const source = read.snapshot.flows.find((item) => item.flowId === FLOW)!;
  const made = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: { ...source, name: "Spare flow" } });
  expect(made.ok).toBe(true);
  expect((await adapter.assignFlowToKit({ kitId: DESK, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

describe("Flows page", () => {
  it("lists each flow with the phones that use it and links Edit to a phone's Flow tab", async () => {
    renderAt(await sharedAdapter(), "/flows");
    const item = await screen.findByRole("article", { name: "Agent first desk" });
    expect(within(item).getByText("Used by Desk Handset, Hall Handset")).toBeInTheDocument();
    expect(within(item).getByRole("link", { name: "Edit Agent first desk" })).toHaveAttribute("href", `/phones/${DESK}/flow`);
    expect(within(item).queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
  });

  it("renames a flow from the list", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    renderAt(adapter, "/flows");
    await user.click(await screen.findByRole("button", { name: "Rename Agent first desk" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename Agent first desk" });
    const input = within(dialog).getByLabelText("Flow name");
    await user.clear(input);
    await user.type(input, "Front desk");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("article", { name: "Front desk" })).toBeInTheDocument();
    expect(screen.getByText("Renamed to Front desk in preview memory.")).toBeInTheDocument();
  });

  it("deletes a flow no phone uses, after a confirm", async () => {
    const user = userEvent.setup();
    const adapter = await withUnusedFlow();
    const remove = vi.spyOn(adapter, "deleteFlow");
    renderAt(adapter, "/flows");
    const item = await screen.findByRole("article", { name: "Spare flow" });
    expect(within(item).getByText("Not on any phone")).toBeInTheDocument();
    await user.click(within(item).getByRole("button", { name: "Delete Spare flow" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Spare flow?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Spare flow" })).not.toBeInTheDocument());
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("offers no Delete for a flow a phone uses, and says to move the phone first", async () => {
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), "/flows");
    const used = await screen.findByRole("article", { name: "Schema sample all steps" });
    expect(within(used).queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
    expect(within(used).getByText("To delete it, move that phone to another flow first.")).toBeInTheDocument();
  });

  it("never offers Delete for the starter flow", async () => {
    renderAt(await withUnusedFlow(), "/flows");
    const starter = await screen.findByRole("article", { name: "Agent first desk" });
    expect(within(starter).queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
    expect(within(starter).getByText("The starter flow new phones begin with. It can't be deleted.")).toBeInTheDocument();
    expect(within(starter).queryByText(/To delete it/)).not.toBeInTheDocument();
  });
});
