import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initialKitState } from "../../shared/contracts/index";
import { beginRequest, isCurrentRequest } from "@/port/latest-request";
import type { DashboardPort, DashboardSnapshot, SaveStepDraftResult } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { refusedEdits, snapshotPort } from "./support";

const editorPath = "/phones/kit_desk_handset/flow/steps/agent_entry";

async function loadSample(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("status and hangup regressions", () => {
  it("does not show idle when the payload says idle but presence was never observed", async () => {
    const snapshot = await loadSample();
    const kit = snapshot.kits[0];
    if (!kit) throw new Error("missing kit");
    const machine = { ...initialKitState(), status: "idle" as const };
    renderAt(
      snapshotPort({
        ...snapshot,
        kits: [kit],
        presenceByKitId: { [kit.kitId]: machine },
      }),
    );
    expect(await screen.findByText("Offline")).toBeInTheDocument();
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
    expect(screen.queryByText("Unknown")).not.toBeInTheDocument();
  });
});

describe("draft, save, and chats regressions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the fixture prompt and revision after a remount and shows the saved draft marker", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    const view = renderAt(adapter, editorPath);
    const before = await adapter.read();
    if (!before.ok) throw new Error("read failed");
    const fixtureText = before.snapshot.prompts[0]?.text;
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved, not applied/)).toBeInTheDocument();
    expect(screen.queryByText(/^Unsaved changes/)).not.toBeInTheDocument();
    view.unmount();
    renderAt(adapter, editorPath);
    expect(await screen.findByLabelText("Step label")).toHaveValue("Hello from the desk.");
    expect(screen.getByText(/Draft saved, not applied/)).toBeInTheDocument();
    const again = await adapter.read();
    if (!again.ok) throw new Error("read failed");
    expect(again.snapshot.prompts[0]?.text).toBe(fixtureText);
    expect(again.snapshot.flows[0]?.revision).toBe(1);
    expect(again.snapshot.stepAnnotations[0]?.steps).toEqual({});
  });

  it("keeps the editor and the typed text when the refresh after save fails", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let reads = 0;
    const port: DashboardPort = {
      async read() {
        reads += 1;
        if (reads > 1) throw new Error("refresh down");
        return { ok: true, snapshot };
      },
      async ring() {
        return { ok: false, error: "ring_unavailable", statusUnchanged: true, message: "Ring is unavailable." };
      },
      async hangup() {
        return { ok: false, error: "no_session", state: initialKitState(), resurrected: false, message: "No call was cleared." };
      },
      ...refusedEdits(),
      async saveStepDraft(): Promise<SaveStepDraftResult> {
        return { ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    };
    renderAt(port, editorPath);
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/This editor could not refresh/)).toBeInTheDocument();
    expect(document.querySelectorAll("#editor-feedback [role=alert]")).toHaveLength(1);
    expect(screen.getByLabelText("Step label")).toHaveValue("Hello from the desk.");
    expect(screen.queryByText(/nothing was saved/i)).not.toBeInTheDocument();
  });

  it("shows an alert when the first read rejects", async () => {
    const port: DashboardPort = {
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
    };
    renderAt(port, "/");
    expect(await screen.findByText(/failed while reading/)).toBeInTheDocument();
    expect(screen.queryByText("Loading the dashboard adapter…")).not.toBeInTheDocument();
  });

  it("ignores an older read once a newer request has started", () => {
    const counter = { current: 0 };
    const first = beginRequest(counter);
    const second = beginRequest(counter);
    expect(isCurrentRequest(counter, first)).toBe(false);
    expect(isCurrentRequest(counter, second)).toBe(true);
  });

  it("does not start a second save while one is in flight, and a rejected save keeps the text", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let calls = 0;
    let release: (value: SaveStepDraftResult) => void = () => undefined;
    const port = snapshotPort(snapshot, {
      async saveStepDraft() {
        calls += 1;
        if (calls === 1) {
          return new Promise<SaveStepDraftResult>((resolve) => {
            release = resolve;
          });
        }
        throw new Error("second save");
      },
    });
    renderAt(port, editorPath);
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    const pending = user.click(screen.getByRole("button", { name: "Save draft" }));
    const saving = await screen.findByRole("button", { name: "Saving draft" });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveAttribute("aria-busy", "true");
    expect((saving as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Saving draft" }));
    expect(calls).toBe(1);
    release({ ok: false, error: "adapter_failed", applied: false, message: "The adapter failed before keeping a draft." });
    expect(await screen.findByText(/The adapter failed before keeping a draft/)).toBeInTheDocument();
    expect(document.querySelectorAll("#editor-feedback [role=alert]")).toHaveLength(1);
    await pending;
    expect(screen.getByLabelText("Step label")).toHaveValue("Hello from the desk.");
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByLabelText("Step label").getAttribute("aria-describedby") ?? "").not.toContain("step-errors");
    fireEvent.change(screen.getByLabelText("Step label"), { target: { value: "Hello from the desk. More." } });
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "false");
  });

  it("sends one save when the form is submitted twice in the same turn", async () => {
    const snapshot = await loadSample();
    let calls = 0;
    const port = snapshotPort(snapshot, {
      async saveStepDraft() {
        calls += 1;
        return { ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    });
    renderAt(port, editorPath);
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
    const form = screen.getByLabelText("Step label").closest("form");
    if (!form) throw new Error("missing form");
    // One act, so setSaving has not flushed and only saveInFlight can stop the second submit.
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(calls).toBe(1);
    expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
    expect(calls).toBe(1);
  });

  it("warns before unload and before going back while the form is dirty", async () => {
    const user = userEvent.setup();
    const view = renderAt(new SamplePreviewAdapter(), ["/phones/kit_desk_handset/flow", editorPath], 1);
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Unsaved desk note." } });
    const unloading = new Event("beforeunload", { cancelable: true });
    Object.defineProperty(unloading, "returnValue", { writable: true, value: undefined });
    window.dispatchEvent(unloading);
    expect(unloading.defaultPrevented).toBe(true);
    expect((unloading as BeforeUnloadEvent).returnValue).toBe("");
    await view.router.navigate(-1);
    expect(await screen.findByRole("dialog", { name: /Discard unsaved changes/ })).toBeInTheDocument();
    expect(view.router.state.location.pathname).toBe(editorPath);
  });

  it("moves focus to the agent heading from the edit link", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk");
    await user.click(await screen.findByRole("link", { name: "Edit Agent step 1" }));
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBe(document.activeElement);
  });

  it("does not store or log the typed label while saving", async () => {
    const user = userEvent.setup();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const adapter = new SamplePreviewAdapter();
      renderAt(adapter, editorPath);
      fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Hello from the desk." } });
      await user.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
      expect(setItem).not.toHaveBeenCalled();
      const logged = [log, info, warn, error].flatMap((spy) => spy.mock.calls.flat().map(String)).join(" ");
      expect(logged).not.toContain("Hello from the desk.");
      expect(document.querySelectorAll("#editor-feedback [role=alert]")).toHaveLength(0);
    } finally {
      setItem.mockRestore();
      log.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("opens chats only when capture is implemented and the adapter agrees", async () => {
    const snapshot = await loadSample();
    const readiness = {
      ...snapshot.readiness,
      recording: { ...snapshot.readiness.recording, implemented: true },
      transcripts: { ...snapshot.readiness.transcripts, implemented: true },
    } as unknown as DashboardSnapshot["readiness"];
    renderAt(snapshotPort({ ...snapshot, chatsAvailable: true, readiness }), "/chats");
    expect(await screen.findByRole("heading", { name: "Chats" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Chats" })).toBeInTheDocument();
    expect(screen.getByText(/no transcript and no recording/i)).toBeInTheDocument();
  });
});
