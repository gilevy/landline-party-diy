import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useDashboard, type RefreshOutcome } from "@/load-context";
import type { DashboardPort, DashboardSnapshot, KitSetupCodeResult, ReadResult } from "@/port/types";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/** A made-up code in the real shape. It is not a credential. */
const CODE = "yy1:phones.example.com:5:test-token-not-a-credential-0001";
const MADE: KitSetupCodeResult = { ok: true, setupCode: CODE, generation: 5, earlierConnectionEnded: true };

async function sampleSnapshot(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

async function portWith(create: (kitId: string) => Promise<KitSetupCodeResult>) {
  const snapshot = await sampleSnapshot();
  const createKitSetupCode = vi.fn(create);
  const port: DashboardPort = { ...snapshotPort(snapshot), createKitSetupCode };
  return { port, createKitSetupCode, kit: snapshot.kits[0]! };
}

/** Rendered inside the dashboard provider: lets a test ask for the same re-read the live poller asks for. */
function reloadProbe() {
  const handle: { current: (() => Promise<RefreshOutcome>) | null } = { current: null };
  function Probe() {
    handle.current = useDashboard().reload;
    return null;
  }
  return {
    Probe,
    run: () => {
      if (!handle.current) throw new Error("probe not mounted");
      return handle.current();
    },
  };
}

function everythingStored(): string {
  return JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, document.cookie, window.location.href, window.history.state]);
}

describe("kit setup code on a phone's card", () => {
  it("has no setup code action on an adapter that cannot replace a credential", async () => {
    renderAt(snapshotPort(await sampleSnapshot()), "/phones/kit_desk_handset/settings");
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByRole("button", { name: /Create setup code|Re-link/ })).not.toBeInTheDocument();
    expect("createKitSetupCode" in new UnconfiguredAdapter()).toBe(false);
  });

  it("asks before replacing, and keeping the current code changes nothing", async () => {
    const user = userEvent.setup();
    const { port, createKitSetupCode, kit } = await portWith(async () => MADE);
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog", { name: `Create a setup code for ${kit.displayName}?` });
    expect(dialog).toHaveTextContent("This replaces the code this phone has now.");
    expect(dialog).toHaveTextContent("A kit set up with the earlier code stops connecting");
    expect(dialog).toHaveTextContent("This cannot be undone.");
    expect(createKitSetupCode).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Keep the current code" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(createKitSetupCode).not.toHaveBeenCalled();
  });

  it("shows the code once, copies it on request, and forgets it when the dialog closes", async () => {
    const user = userEvent.setup();
    const { port, createKitSetupCode, kit } = await portWith(async () => MADE);
    const logs = (["log", "debug", "info", "warn", "error"] as const).map((method) => vi.spyOn(console, method));
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    const dialog = await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    expect(createKitSetupCode).toHaveBeenCalledTimes(1);
    expect(createKitSetupCode).toHaveBeenCalledWith(kit.kitId, {});
    expect(within(dialog).getByLabelText("Setup code")).toHaveValue(CODE);
    expect(dialog).toHaveTextContent("This code is a secret.");
    expect(dialog).toHaveTextContent("cannot be shown again");
    // The code is in a labelled read-only box, so a screen reader reads the code and not just its name.
    expect(within(dialog).getByRole("textbox", { name: "Setup code" })).toHaveAttribute("readonly");
    // Focus is on the code itself when it appears, not on the bare dialog.
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Setup code" })).toHaveFocus());
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    // Not on the clipboard until asked for.
    expect(await navigator.clipboard.readText()).toBe("");
    await user.click(within(dialog).getByRole("button", { name: "Copy code" }));
    expect(await navigator.clipboard.readText()).toBe(CODE);
    expect(await within(dialog).findByText(/^Copied\./)).toBeInTheDocument();
    expect(everythingStored()).not.toContain("yy1:");

    await user.click(within(dialog).getByRole("button", { name: "Done, forget the code" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: `Re-link ${kit.displayName}` })).toHaveFocus());
    expect(document.body.innerHTML).not.toContain("yy1:");
    expect(everythingStored()).not.toContain("yy1:");
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain("yy1:");
      spy.mockRestore();
    }

    // Opening again asks again. The earlier code is not there to show.
    await user.click(screen.getByRole("button", { name: `Re-link ${kit.displayName}` }));
    expect(await screen.findByRole("dialog", { name: `Create a setup code for ${kit.displayName}?` })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("yy1:");
    expect(createKitSetupCode).toHaveBeenCalledTimes(1);
  });

  it("keeps the code through a click outside, a re-read and Escape, and has no corner X: only Done closes it", async () => {
    const user = userEvent.setup();
    const { port, kit } = await portWith(async () => MADE);
    const view = renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    const dialog = await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    await user.pointer({ keys: "[MouseLeft]", target: document.querySelector(".dialog-overlay")! });
    expect(within(dialog).getByLabelText("Setup code")).toHaveValue(CODE);
    await view.router.revalidate();
    expect(screen.getByLabelText("Setup code")).toHaveValue(CODE);
    await user.keyboard("{Escape}");
    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Setup code")).toHaveValue(CODE);
    expect(within(dialog).queryByRole("button", { name: "Close dialog" })).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("button").map((button) => button.textContent)).toEqual(["Copy code", "Done, forget the code"]);
    await user.click(within(dialog).getByRole("button", { name: "Done, forget the code" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain("yy1:");
  });

  it("says so when the Worker could not confirm the earlier connection ended", async () => {
    const user = userEvent.setup();
    const { port, kit } = await portWith(async () => ({ ...MADE, earlierConnectionEnded: false }));
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    const dialog = await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("could not confirm that this phone's earlier connection has ended");
    expect(within(dialog).getByLabelText("Setup code")).toHaveValue(CODE);
  });

  it("shows a refusal in the dialog with no code, and a thrown request as possibly replaced", async () => {
    const user = userEvent.setup();
    let reply: "refuse" | "throw" = "refuse";
    const { port, createKitSetupCode, kit } = await portWith(async () => {
      if (reply === "throw") throw new Error("boom");
      return { ok: false, replaced: false, message: "No setup code was made. Nothing was changed." };
    });
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Replace and show the new code" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("No setup code was made. Nothing was changed.");
    expect(screen.queryByLabelText("Setup code")).not.toBeInTheDocument();
    reply = "throw";
    await user.click(within(dialog).getByRole("button", { name: "Replace and show the new code" }));
    expect(await within(dialog).findByText(/may or may not have been replaced/)).toBeInTheDocument();
    expect(createKitSetupCode).toHaveBeenCalledTimes(2);
  });

  it("cannot be closed while the replace request is out, so the new code is always shown", async () => {
    const user = userEvent.setup();
    let answer: (result: KitSetupCodeResult) => void = () => undefined;
    const { port, createKitSetupCode, kit } = await portWith(() => new Promise<KitSetupCodeResult>((resolve) => (answer = resolve)));
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    const create = await screen.findByRole("button", { name: "Replace and show the new code" });
    await user.click(create);
    // A second press while the first is out sends nothing.
    await user.click(screen.getByRole("button", { name: "Creating" }));
    expect(createKitSetupCode).toHaveBeenCalledTimes(1);
    const waiting = screen.getByRole("dialog");
    expect(within(waiting).getByRole("button", { name: "Keep the current code" })).toBeDisabled();
    expect(within(waiting).queryByRole("button", { name: "Close dialog" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.pointer({ keys: "[MouseLeft]", target: document.querySelector(".dialog-overlay")! });
    await user.click(within(waiting).getByRole("button", { name: "Keep the current code" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    answer(MADE);
    const dialog = await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    expect(within(dialog).getByLabelText("Setup code")).toHaveValue(CODE);
  });

  it("reads nothing from the Worker while the dialog is open, and catches up when it closes", async () => {
    const user = userEvent.setup();
    const { port, kit } = await portWith(async () => MADE);
    const read = vi.fn(port.read.bind(port));
    const probe = reloadProbe();
    renderAt({ ...port, read }, "/phones/kit_desk_handset/settings", 0, <probe.Probe />);
    const open = await screen.findByRole("button", { name: `Re-link ${kit.displayName}` });
    expect(await probe.run()).toMatchObject({ outcome: "ok" });
    const before = read.mock.calls.length;
    await user.click(open);
    // The question is already enough: a re-read that found the session ended here would take the dialog away.
    expect(await probe.run()).toEqual({ outcome: "paused" });
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    const dialog = await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    expect(await probe.run()).toEqual({ outcome: "paused" });
    expect(read).toHaveBeenCalledTimes(before);
    await user.click(within(dialog).getByRole("button", { name: "Done, forget the code" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(before + 1));
    expect(await probe.run()).toMatchObject({ outcome: "ok" });
  });

  it("keeps the code on screen when the phone's card goes away under it", async () => {
    const user = userEvent.setup();
    const { port, kit } = await portWith(async () => MADE);
    const first = await port.read();
    if (!first.ok) throw new Error(first.message);
    // A read that started before the dialog opened and answers, without this phone, once the code is showing.
    let answerLate: (result: ReadResult) => void = () => undefined;
    let late = false;
    const read = async (): Promise<ReadResult> => (late ? new Promise<ReadResult>((resolve) => (answerLate = resolve)) : first);
    const probe = reloadProbe();
    renderAt({ ...port, read }, "/phones/kit_desk_handset/settings", 0, <probe.Probe />);
    const open = await screen.findByRole("button", { name: `Re-link ${kit.displayName}` });
    late = true;
    const pending = probe.run();
    await user.click(open);
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` });
    answerLate({ ok: true, snapshot: { ...first.snapshot, kits: first.snapshot.kits.filter((item) => item.kitId !== kit.kitId) } });
    await pending;
    await waitFor(() => expect(screen.queryByRole("button", { name: `Re-link ${kit.displayName}` })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: `Setup code for ${kit.displayName}` })).toBeInTheDocument();
    expect(screen.getByLabelText("Setup code")).toHaveValue(CODE);
  });

  it("lets the question be closed again after a refusal", async () => {
    const user = userEvent.setup();
    const { port, kit } = await portWith(async () => ({ ok: false, replaced: false, message: "No setup code was made. Nothing was changed." }));
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: `Re-link ${kit.displayName}` }));
    await user.click(await screen.findByRole("button", { name: "Replace and show the new code" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Keep the current code" })).toBeEnabled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("gives the sample preview a made-up code that says it is not a credential", async () => {
    const result = await new SamplePreviewAdapter().createKitSetupCode("kit_desk_handset");
    expect(result).toMatchObject({ ok: true, setupCode: "yy1:sample.invalid:1:sample-code-not-a-credential" });
    expect(await new SamplePreviewAdapter().createKitSetupCode("kit_nope")).toMatchObject({ ok: false, replaced: false });
  });
});
