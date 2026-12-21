import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { checkFlowName, FLOW_NAME_MAX, publishedDefinition } from "../src/port/flow-share";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";

async function sharedAdapter() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

async function flowName(adapter: SamplePreviewAdapter, flowId = FLOW) {
  const read = await adapter.read();
  if (!read.ok) throw new Error("read failed");
  return read.snapshot.flows.find((item) => item.flowId === flowId)?.name;
}

describe("checkFlowName", () => {
  it("trims and collapses spaces", () => {
    expect(checkFlowName("  Night   desk ", "Agent first desk", [])).toEqual({ ok: true, name: "Night desk", unchanged: false });
  });

  it("reports an unchanged name", () => {
    expect(checkFlowName("Agent first desk ", "Agent first desk", [])).toEqual({ ok: true, name: "Agent first desk", unchanged: true });
  });

  it("refuses empty, too long, links, control characters and another flow's name", () => {
    expect(checkFlowName("   ", "A", [])).toMatchObject({ ok: false, message: "Type a name for the flow. Nothing was renamed." });
    expect(checkFlowName("x".repeat(FLOW_NAME_MAX + 1), "A", [])).toMatchObject({ ok: false, message: expect.stringContaining("80 characters") });
    expect(checkFlowName("https://example.com", "A", [])).toMatchObject({ ok: false, message: expect.stringContaining("web link") });
    expect(checkFlowName("Desk‮flow", "A", [])).toMatchObject({ ok: false, message: expect.stringContaining("plain text") });
    expect(checkFlowName("porch", "A", ["Porch"])).toMatchObject({ ok: false, message: expect.stringContaining("Another flow is already called Porch") });
  });
});

describe("Rename flow", () => {
  it("renames a shared flow on every phone that uses it", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename Agent first desk" });
    expect(within(dialog).getByText(/every phone that uses this flow: Desk Handset, Hall Handset/)).toBeInTheDocument();
    const input = within(dialog).getByLabelText("Flow name");
    await user.clear(input);
    await user.type(input, "Front desk");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await screen.findByText("Renamed to Front desk in preview memory.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByRole("heading", { name: "Front desk" })).toBeInTheDocument();
    expect(await flowName(adapter)).toBe("Front desk");
  });

  it("refuses a bad name in the dialog without calling the adapter", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const rename = vi.spyOn(adapter, "renameFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Flow name");
    await user.clear(input);
    await user.type(input, "see https://example.com");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A flow name cannot be a web link. Nothing was renamed.");
    expect(rename).not.toHaveBeenCalled();
  });

  it("closes without a request when the name is unchanged", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const rename = vi.spyOn(adapter, "renameFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(rename).not.toHaveBeenCalled();
  });

  it("is refused while step drafts are waiting, and shows why", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk agent" } })).ok).toBe(true);
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Flow name");
    await user.clear(input);
    await user.type(input, "Front desk");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This flow has step drafts waiting. Apply or discard them first. Nothing was renamed.");
    expect(await flowName(adapter)).toBe("Agent first desk");
  });

  it("starts from the new flow's name after the phone changes flow", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Schema sample all steps" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(await screen.findByRole("button", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename Schema sample all steps" });
    expect(within(dialog).getByLabelText("Flow name")).toHaveValue("Schema sample all steps");
  });

  it("renames a phone's own copy and keeps its prompt text", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read failed");
    const source = read.snapshot.flows.find((item) => item.flowId === FLOW)!;
    const made = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: publishedDefinition(source, "Desk copy", null, read.snapshot.prompts) });
    if (!made.ok) throw new Error("copy failed");
    const before = await adapter.read();
    if (!before.ok) throw new Error("read failed");
    const copy = before.snapshot.flows.find((item) => item.flowId === made.flowId)!;
    expect(copy.steps.some((step) => step.type === "agent" && typeof step.promptText === "string")).toBe(true);
    expect(await adapter.renameFlow({ flowId: made.flowId, baseRevision: copy.revision, name: "Front desk" })).toMatchObject({ ok: true });
    const after = await adapter.read();
    if (!after.ok) throw new Error("read failed");
    const renamed = after.snapshot.flows.find((item) => item.flowId === made.flowId)!;
    expect(renamed.name).toBe("Front desk");
    expect(renamed.steps).toEqual(copy.steps);
  });

  it("is refused after someone else changed the flow", async () => {
    const adapter = await sharedAdapter();
    const result = await adapter.renameFlow({ flowId: FLOW, baseRevision: 0, name: "Front desk" });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("changed since the page loaded") });
  });
});
