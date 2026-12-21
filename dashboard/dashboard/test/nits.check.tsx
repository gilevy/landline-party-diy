import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { initialKitState, type KitMachineState } from "../../shared/contracts/index";
import { useDashboard } from "@/load-context";
import { relateStepDraft } from "@/port/flow-draft";
import { effectiveClosedGeneration, observeAfterLocalHangup } from "@/port/hangup";
import type { DashboardPort, DashboardSnapshot, ReadResult, SaveStepDraftResult } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { refusedEdits, snapshotPort } from "./support";

const editorPath = "/phones/kit_desk_handset/flow/steps/agent_entry";
const KEPT: SaveStepDraftResult = { ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" };

async function loadSample(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

function inCall(generation: number, presence: KitMachineState["presence"] = "never_observed"): KitMachineState {
  return {
    ...initialKitState(),
    status: "in_call",
    presence,
    generation,
    session: {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation,
      agentReady: false,
      providerReady: false,
      optedIn: false,
      pinnedFlow: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      execution: "not_run",
    },
  };
}

function ProbeRefresh() {
  const { reload } = useDashboard();
  return (
    <button type="button" onClick={() => void reload()}>
      Probe refresh
    </button>
  );
}

describe("hangup edge cases", () => {
  it("honors lastClosedGeneration on an incoming payload", async () => {
    const snapshot = await loadSample();
    const kit = snapshot.kits[0];
    if (!kit) throw new Error("missing kit");
    const machine = { ...inCall(1), lastClosedGeneration: 1 };
    expect(effectiveClosedGeneration(null, machine)).toBe(1);
    expect(observeAfterLocalHangup(null, machine).session).toBeNull();
    renderAt(snapshotPort({ ...snapshot, presenceByKitId: { [kit.kitId]: machine } }));
    expect(await screen.findByText("Offline")).toBeInTheDocument();
    expect(screen.queryByText("On a call")).not.toBeInTheDocument();
    expect(screen.queryByText("In call")).not.toBeInTheDocument();
  });
});

describe("editor nits", () => {
  it("calls unsaved typing unsaved changes and a successful save a saved local draft", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter(), editorPath);
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    expect(screen.queryByText(/Draft saved, not applied/)).not.toBeInTheDocument();
    expect(screen.getByText(/Unsaved changes/).getAttribute("role")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved, not applied/)).toBeInTheDocument();
    expect(screen.queryByText(/^Unsaved changes/)).not.toBeInTheDocument();
  });

  it("keeps a valid prompt valid when the adapter save fails", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft(): Promise<SaveStepDraftResult> {
          return { ok: false, error: "adapter_failed", applied: false, message: "The adapter failed before keeping a draft." };
        },
      }),
      editorPath,
    );
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/The adapter failed before keeping a draft/)).toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "false");
  });

  it("expands and collapses technical details", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter(), editorPath);
    const details = await screen.findByText("Technical details");
    const root = details.closest("details");
    expect(root?.open).toBe(false);
    expect(root?.querySelector(".disclosure-mark")).not.toBeNull();
    await user.click(details);
    expect(root?.open).toBe(true);
    await user.click(details);
    expect(root?.open).toBe(false);
  });

  it("returns focus to the edit link when the editor closes", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk");
    await user.click(await screen.findByRole("link", { name: "Edit Agent step 1" }));
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBe(document.activeElement);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
  });

  it("does not overwrite keystrokes typed while a save is in flight", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let release: (value: SaveStepDraftResult) => void = () => undefined;
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft() {
          return new Promise<SaveStepDraftResult>((resolve) => {
            release = resolve;
          });
        },
      }),
      editorPath,
    );
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    const pending = user.click(screen.getByRole("button", { name: "Save draft" }));
    const saving = await screen.findByRole("button", { name: "Saving draft" });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveAttribute("aria-busy", "true");
    expect((saving as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: "Hello from the desk. More." } });
    release(KEPT);
    await pending;
    expect(await screen.findByText(/still unsaved and were not overwritten/)).toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveValue("Hello from the desk. More.");
    expect(screen.getByText(/^Unsaved changes/)).toBeInTheDocument();
  });

  it("stays dirty when typing returns to the fixture text during a pending save", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let release: (value: SaveStepDraftResult) => void = () => undefined;
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft() {
          return new Promise<SaveStepDraftResult>((resolve) => {
            release = resolve;
          });
        },
      }),
      editorPath,
    );
    const prompt = await screen.findByLabelText("Step label");
    const fixture = (prompt as HTMLInputElement).value;
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    const pending = user.click(screen.getByRole("button", { name: "Save draft" }));
    const saving = await screen.findByRole("button", { name: "Saving draft" });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveAttribute("aria-busy", "true");
    expect((saving as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: fixture } });
    release(KEPT);
    await pending;
    expect(await screen.findByText(/^Unsaved changes/)).toBeInTheDocument();
    const unloading = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloading);
    expect(unloading.defaultPrevented).toBe(true);
  });

  it("does not mark unsaved when the field still matches the text that was saved", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let release: (value: SaveStepDraftResult) => void = () => undefined;
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft() {
          return new Promise<SaveStepDraftResult>((resolve) => {
            release = resolve;
          });
        },
      }),
      editorPath,
    );
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    const pending = user.click(screen.getByRole("button", { name: "Save draft" }));
    const saving = await screen.findByRole("button", { name: "Saving draft" });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveAttribute("aria-busy", "true");
    expect((saving as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: "Hello from the desk. More." } });
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    release(KEPT);
    await pending;
    expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
    expect(screen.queryByText(/^Unsaved changes/)).not.toBeInTheDocument();
    expect(screen.queryByText(/still unsaved and were not overwritten/)).not.toBeInTheDocument();
  });

  it("does not treat a superseded refresh as a failed refresh", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const pending: Array<(value: ReadResult) => void> = [];
    let calls = 0;
    const port: DashboardPort = {
      async read() {
        calls += 1;
        if (calls === 1) return { ok: true, snapshot };
        return new Promise<ReadResult>((resolve) => pending.push(resolve));
      },
      async ring() {
        return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
      },
      async hangup() {
        return { ok: false, error: "no_session", state: initialKitState(), resurrected: false, message: "No call was cleared." };
      },
      ...refusedEdits(),
    };
    renderAt(port, editorPath, 0, <ProbeRefresh />);
    await screen.findByLabelText("Step label");
    await user.click(screen.getByRole("button", { name: "Probe refresh" }));
    await user.click(screen.getByRole("button", { name: "Probe refresh" }));
    const newer = pending[1];
    const older = pending[0];
    if (!newer || !older) throw new Error("overlapping reads did not start");
    newer({ ok: true, snapshot });
    older({ ok: false, error: "adapter_failed", message: "stale failure" });
    await screen.findByLabelText("Step label");
    expect(screen.queryByText(/could not refresh/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No kit assignment is shown/)).not.toBeInTheDocument();
  });

  it("uses editor-specific copy when the current refresh fails and drops it after leaving", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let calls = 0;
    const port: DashboardPort = {
      async read() {
        calls += 1;
        if (calls === 1) return { ok: true, snapshot };
        throw new Error("refresh down");
      },
      async ring() {
        return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
      },
      async hangup() {
        return { ok: false, error: "no_session", state: initialKitState(), resurrected: false, message: "No call was cleared." };
      },
      ...refusedEdits(),
      async saveStepDraft(): Promise<SaveStepDraftResult> {
        return KEPT;
      },
    };
    renderAt(port, editorPath);
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/This editor could not refresh/)).toBeInTheDocument();
    expect(document.querySelectorAll("#editor-feedback [role=alert]")).toHaveLength(1);
    expect(document.body.textContent?.match(/could not refresh/g)).toHaveLength(1);
    expect(screen.queryByText(/No kit assignment is shown/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveValue("Hello from the desk.");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("aria-current", "page");
    await user.click(screen.getByRole("link", { name: "Edit Agent step 1" }));
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    expect(screen.queryByText(/could not refresh/)).not.toBeInTheDocument();
  });

  it("removes the beforeunload guard after the text is clean again", async () => {
    renderAt(new SamplePreviewAdapter(), editorPath);
    const prompt = await screen.findByLabelText("Step label");
    const original = (prompt as HTMLInputElement).value;
    fireEvent.change(prompt, { target: { value: "Unsaved desk note." } });
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: original } });
    const unloading = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloading);
    expect(unloading.defaultPrevented).toBe(false);
  });

  it("does not put prompt text into sessionStorage while editing and navigating", async () => {
    const user = userEvent.setup();
    const writes: string[] = [];
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key: string, value: string) {
      writes.push(`${key}=${value}`);
      return original.call(this, key, value);
    };
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
      await user.click(screen.getByRole("button", { name: "Save draft" }));
      await screen.findByText(/Draft saved, not applied/);
      await user.click(within(screen.getByRole("navigation", { name: "Dashboard" })).getByRole("link", { name: "Phones" }));
      expect(writes.join("\n")).not.toContain("Hello from the desk.");
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});

describe("chats denial reasons and draft relations", () => {
  it("names the prerequisite that failed", async () => {
    const snapshot = await loadSample();
    const recordingOnly = {
      ...snapshot.readiness,
      recording: { ...snapshot.readiness.recording, implemented: true },
    } as unknown as DashboardSnapshot["readiness"];
    const transcriptsOnly = {
      ...snapshot.readiness,
      transcripts: { ...snapshot.readiness.transcripts, implemented: true },
    } as unknown as DashboardSnapshot["readiness"];
    const both = {
      ...snapshot.readiness,
      recording: { ...snapshot.readiness.recording, implemented: true },
      transcripts: { ...snapshot.readiness.transcripts, implemented: true },
    } as unknown as DashboardSnapshot["readiness"];

    const recordingView = renderAt(snapshotPort({ ...snapshot, chatsAvailable: true, readiness: recordingOnly }), "/chats");
    expect((await screen.findByRole("alert")).textContent).toMatch(/denied\. [A-Z]/);
    expect(screen.getByRole("alert").textContent).toMatch(/Transcripts are not implemented/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/recordings are not implemented/i);
    recordingView.unmount();

    const transcriptView = renderAt(snapshotPort({ ...snapshot, chatsAvailable: true, readiness: transcriptsOnly }), "/chats");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Recordings are not implemented/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/transcripts are not implemented/i);
    transcriptView.unmount();

    const flagView = renderAt(snapshotPort({ ...snapshot, chatsAvailable: false, readiness: both }), "/chats");
    expect((await screen.findByRole("alert")).textContent).toMatch(/This view has not turned chats on/);
    expect(screen.getByRole("alert").textContent).not.toMatch(/recordings are not implemented/i);
    flagView.unmount();

    const bothOff = renderAt(snapshotPort(snapshot), "/chats");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Recordings are not implemented/);
    expect(screen.getByRole("alert").textContent).toMatch(/transcripts are not implemented/i);
    expect(screen.getByRole("alert").textContent).toMatch(/has not turned chats on/i);
    bothOff.unmount();

    const recordingAndFlag = renderAt(
      snapshotPort({ ...snapshot, chatsAvailable: false, readiness: transcriptsOnly }),
      "/chats",
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/Recordings are not implemented/);
    expect(screen.getByRole("alert").textContent).toMatch(/has not turned chats on/i);
    expect(screen.getByRole("alert").textContent).not.toMatch(/transcripts are not implemented/i);
    recordingAndFlag.unmount();

    const transcriptsAndFlag = renderAt(
      snapshotPort({ ...snapshot, chatsAvailable: false, readiness: recordingOnly }),
      "/chats",
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/Transcripts are not implemented/);
    expect(screen.getByRole("alert").textContent).toMatch(/has not turned chats on/i);
    expect(screen.getByRole("alert").textContent).not.toMatch(/recordings are not implemented/i);
    transcriptsAndFlag.unmount();

    const loading = renderAt(
      {
        async read() {
          return new Promise<ReadResult>(() => undefined);
        },
        async ring() {
          return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
        },
        async hangup() {
          return { ok: false, error: "adapter_failed", state: initialKitState(), resurrected: false, message: "No call was cleared." };
        },
        ...refusedEdits(),
      },
      "/chats",
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Loading chats");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    loading.unmount();

    renderAt(
      {
        async read() {
          throw new Error("nope");
        },
        async ring() {
          return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
        },
        async hangup() {
          return { ok: false, error: "adapter_failed", state: initialKitState(), resurrected: false, message: "No call was cleared." };
        },
        ...refusedEdits(),
      },
      "/chats",
    );
    expect(await screen.findByText(/did not load/)).toBeInTheDocument();
  });

  it("relates a draft by flow id, base revision, and step id only", async () => {
    const snapshot = await loadSample();
    const flow = snapshot.flows[0];
    if (!flow) throw new Error("missing flow");
    const onBase = { flowId: flow.flowId, baseRevision: 1, stepId: "agent_entry", changes: { label: "Saved." } };
    expect(relateStepDraft(flow, [onBase], "agent_entry")).toEqual({ current: onBase, conflicts: [] });
    const moved = { ...flow, revision: 2 };
    expect(relateStepDraft(moved, [onBase], "agent_entry")).toEqual({ current: null, conflicts: [onBase] });
    const otherStep = { ...onBase, stepId: "step_other" };
    const otherFlow = { ...onBase, flowId: "flow_other" };
    expect(relateStepDraft(flow, [otherStep, otherFlow], "agent_entry")).toEqual({ current: null, conflicts: [] });
  });

  it("derives kit notes from the capability instead of hard-coding them", async () => {
    const snapshot = await loadSample();
    const sample = renderAt(snapshotPort(snapshot));
    const adapterRow = await screen.findByRole("row", { name: /^Adapter/ });
    expect(adapterRow.textContent).toMatch(/test only, not a live client/);
    expect(adapterRow.querySelector(".id")?.textContent).toContain("test_only_not_a_live_client");
    expect(document.body.textContent).toMatch(/unverified development configuration/);
    sample.unmount();

    const quiet = renderAt(
      snapshotPort({
        ...snapshot,
        capability: {
          ...snapshot.capability,
          adapter: "unconfigured" as unknown as DashboardSnapshot["capability"]["adapter"],
          model: { ...snapshot.capability.model, id: null, binding: "rejected_not_allowlisted" },
        },
        declaredPairs: [],
      }),
    );
    expect((await screen.findByRole("row", { name: /^Adapter/ })).textContent).not.toMatch(/test only, not a live client/);
    expect(document.body.textContent).not.toMatch(/unverified development configuration/);
    quiet.unmount();
  });
});
