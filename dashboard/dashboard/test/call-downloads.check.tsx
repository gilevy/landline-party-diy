import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPORT_LIMITS } from "../../shared/contracts/capture";
import type { CallDetailResult, CallSummary, CallTranscriptTurn } from "@/port/types";
import { WorkerHttpAdapter } from "../live/http-adapter";
import { DAY, entry, logFor, phonePort, summaries } from "./call-support";
import { renderAt } from "./render";

const ON = { enabled: true, storesCalls: true };

let saved: string[] = [];
let created = 0;
let revoked = 0;

beforeEach(() => {
  saved = [];
  created = 0;
  revoked = 0;
  // jsdom has no object URLs and no file saving: record what would have been saved instead.
  URL.createObjectURL = () => `blob:test/${++created}`;
  URL.revokeObjectURL = () => {
    revoked++;
  };
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function rows(): Promise<HTMLElement[]> {
  return within(await screen.findByRole("list", { name: "Call log" })).getAllByRole("listitem");
}

/** The focused element is this call's row in the log. */
function rowHasFocus(callId: string) {
  expect(document.activeElement).toHaveAttribute("data-call-id", callId);
}

describe("recordings in a phone's call log", () => {
  it("cannot play or download a stored recording while the switch is off, but can still delete it", async () => {
    const user = userEvent.setup();
    const recordings = summaries(2);
    const off = await phonePort({ enabled: false, storesCalls: true }, recordings);
    const removed: string[] = [];
    const view = renderAt(
      {
        ...off.port,
        deleteCall: async (callId: string) => {
          removed.push(callId);
          return { ok: true as const, message: "Deleted. The audio and the transcript are both gone." };
        },
      },
      off.path,
    );
    const listed = await rows();
    expect(listed[0]).toHaveTextContent("Saved, but recording is off");
    expect(within(listed[0]!).queryByRole("button", { name: /^Play / })).not.toBeInTheDocument();
    expect(within(listed[0]!).queryByRole("checkbox")).not.toBeInTheDocument();
    await user.click(within(listed[0]!).getByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(removed).toEqual([recordings[0]!.callId]);
    expect(await within(listed[0]!).findByText("Deleted")).toBeInTheDocument();
    expect(listed[0]).toHaveFocus();
    expect(screen.getByText(/Recording is/).textContent).toBe(
      "Recording is off for this phone. Recordings are kept 30 days. Change in Settings",
    );
    expect(screen.getByRole("link", { name: "Change in Settings" })).toHaveAttribute("href", `/phones/${off.kitId}/settings#capture-panel-${off.kitId}`);
    expect(screen.queryByRole("button", { name: /^Download / })).not.toBeInTheDocument();
    view.unmount();
    const notStoring = await phonePort({ enabled: true, storesCalls: false }, recordings);
    renderAt(notStoring.port, notStoring.path);
    expect(await screen.findByText(/This Worker can’t store recordings yet\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Download / })).not.toBeInTheDocument();
    expect(off.asked.list).toEqual([]);
    expect(notStoring.asked.list).toEqual([]);
  });

  it("offers nothing to play or download when the Worker reports the phone's recording off", async () => {
    const { port, path } = await phonePort(ON, summaries(2), { recording: false });
    renderAt(port, path);
    const listed = await rows();
    expect(listed[0]).toHaveTextContent("Saved, but recording is off");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Download / })).not.toBeInTheDocument();
  });

  it("has an empty state", async () => {
    const { port, path } = await phonePort(ON, []);
    renderAt(port, path);
    expect(await screen.findByText("No calls yet.")).toBeInTheDocument();
  });

  it("downloads one call and saves the zip under the Worker's name", async () => {
    const user = userEvent.setup();
    const calls = summaries(2);
    const { port, asked, released, kitId, path } = await phonePort(ON, calls);
    renderAt(port, path);
    const listed = await rows();
    expect(asked.list).toEqual([kitId]);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toHaveTextContent("2:40");
    await waitFor(() => expect(listed[0]).toHaveTextContent("Deletes"));
    await user.click(within(listed[1]!).getByRole("button", { name: /^Download / }));
    expect(asked.one).toEqual([calls[1]!.callId]);
    expect(saved).toEqual([`${calls[1]!.callId}.zip`]);
    expect(released).toEqual(["blob:test/1"]);
    expect(await screen.findByText("Downloaded. The zip holds the call's audio and, when there is one, transcript.json.")).toBeInTheDocument();
  });

  it("lists a recording that has no call log row, once the log has no more pages", async () => {
    const user = userEvent.setup();
    const calls = summaries(3);
    // The middle recording's log write failed, and the oldest predates the call log.
    const { port, asked, path } = await phonePort(ON, calls, { log: logFor([calls[0]!]) });
    renderAt(port, path);
    const listed = await rows();
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Call log" })).getAllByRole("listitem")).toHaveLength(3));
    const all = within(screen.getByRole("list", { name: "Call log" })).getAllByRole("listitem");
    expect(all.map((item) => item.getAttribute("data-call-id"))).toEqual(calls.map((call) => call.callId));
    expect(listed[0]).not.toHaveTextContent("Not in the call log");
    expect(all[1]).toHaveTextContent("Recorded call");
    expect(all[1]).toHaveTextContent("Not in the call log");
    expect(all[1]).toHaveAttribute("aria-label", expect.stringMatching(/^Recorded call, not in the call log, 2 min 40 s/));
    await user.click(within(all[2]!).getByRole("button", { name: /^Download / }));
    expect(asked.one).toEqual([calls[2]!.callId]);
    expect(within(all[2]!).getByRole("checkbox")).toBeInTheDocument();
  });

  it("waits for older log pages before placing a recording older than every row shown", async () => {
    const calls = summaries(2);
    const { port, path } = await phonePort(ON, calls);
    port.listCallLog = async () => ({ ok: true as const, calls: logFor([calls[0]!]), nextCursor: "cursor-2" });
    renderAt(port, path);
    await screen.findByRole("button", { name: "Show older calls" });
    const listed = await rows();
    await waitFor(() => expect(within(listed[0]!).getByRole("button", { name: /^Download / })).toBeInTheDocument());
    expect(within(screen.getByRole("list", { name: "Call log" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("still lists the phone's recordings when the call log cannot be read", async () => {
    const calls = summaries(2);
    const { port, path } = await phonePort(ON, calls);
    port.listCallLog = async () => ({ ok: false as const, message: "This Worker's database is not ready for the call log yet." });
    renderAt(port, path);
    expect(await screen.findByText("This Worker's database is not ready for the call log yet.")).toBeInTheDocument();
    const listed = await rows();
    expect(listed.map((item) => item.getAttribute("data-call-id"))).toEqual(calls.map((call) => call.callId));
    for (const item of listed) expect(within(item).getByRole("button", { name: /^Download / })).toBeInTheDocument();
  });

  it("treats a call the log marks recorded as recorded while recording is on, even when the recordings list missed it", async () => {
    const calls = summaries(2);
    // The list holds the 500 newest, or was read a moment before the second call was saved.
    const { port, path } = await phonePort(ON, [calls[0]!], { log: logFor(calls) });
    renderAt(port, path);
    const listed = await rows();
    await waitFor(() => expect(within(listed[1]!).getByRole("button", { name: /^Download / })).toBeInTheDocument());
    expect(listed[1]).not.toHaveTextContent("Saved, but recording is off");
    expect(within(listed[1]!).getByRole("checkbox")).toBeInTheDocument();
  });

  it("moves focus to the Recorded chip when a delete takes the last row out of the Recorded view", async () => {
    const user = userEvent.setup();
    const calls = summaries(1);
    const { port, path } = await phonePort(ON, calls);
    port.deleteCall = async () => ({ ok: true as const, message: "Deleted. The audio and the transcript are both gone." });
    renderAt(port, path);
    await rows();
    await user.click(screen.getByRole("button", { name: "Recorded" }));
    await user.click(screen.getByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("No recorded calls in this list.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recorded" })).toHaveFocus());
  });

  it("downloads the ticked calls as one zip, and Select all ticks every recorded call", async () => {
    const user = userEvent.setup();
    const calls = summaries(3);
    const log = [...logFor(calls), entry({ callId: "call_unrecorded", startedAt: calls[2]!.startedAt - 1000, outcome: "missed" })];
    const { port, asked, path } = await phonePort(ON, calls, { log });
    renderAt(port, path);
    const listed = await rows();
    // A call with no recording has no tick box.
    expect(within(listed[3]!).queryByRole("checkbox")).not.toBeInTheDocument();
    const none = await screen.findByRole("button", { name: "Download selected" });
    expect(none).toHaveAttribute("aria-disabled", "true");
    await user.click(within(listed[2]!).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Download 1 selected call" }));
    expect(await screen.findByText("Downloaded a zip of the 1 selected call. Any that could not be included are listed in skipped.txt.")).toBeInTheDocument();
    await user.click(within(listed[0]!).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Download 2 selected calls" }));
    expect(await screen.findByText("Downloaded a zip of the 2 selected calls. Any that could not be included are listed in skipped.txt.")).toBeInTheDocument();
    // In list order, not tick order.
    expect(asked.many).toEqual([[calls[2]!.callId], [calls[0]!.callId, calls[2]!.callId]]);
    expect(saved).toEqual(["recordings-2026-11-17.zip", "recordings-2026-11-17.zip"]);
    await user.click(screen.getByLabelText("Select all recorded calls"));
    for (const box of screen.getAllByRole("checkbox")) expect(box).toBeChecked();
    const over = screen.getByRole("button", { name: "Download 3 selected calls" });
    expect(over).toHaveAttribute("aria-disabled", "true");
    await user.click(over);
    expect(asked.many).toHaveLength(2);
    await user.click(screen.getByLabelText("Select all recorded calls"));
    for (const box of screen.getAllByRole("checkbox")) expect(box).not.toBeChecked();
    // Each save lets go of the one before.
    expect(created).toBe(2);
    expect(revoked).toBe(1);
  });

  it("will not send more calls than one zip holds, and says how many to untick", async () => {
    const user = userEvent.setup();
    const cap = EXPORT_LIMITS.maxCallsPerZip;
    const { port, asked, path } = await phonePort(ON, summaries(cap + 2));
    renderAt(port, path);
    await user.click(await screen.findByLabelText("Select all recorded calls"));
    const send = screen.getByRole("button", { name: `Download ${cap + 2} selected calls` });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(`One download holds at most ${cap} calls. Untick 2 to download, or download them in parts.`)).toBeInTheDocument();
    const boxes = screen.getAllByRole("checkbox", { name: /^Select call / });
    await user.click(boxes[0]!);
    await user.click(boxes[1]!);
    await user.click(screen.getByRole("button", { name: `Download ${cap} selected calls` }));
    expect(asked.many).toHaveLength(1);
    expect(asked.many[0]).toHaveLength(cap);
  });

  it("shows the Worker's refusal and saves nothing", async () => {
    const user = userEvent.setup();
    const { port, path } = await phonePort(ON, summaries(1));
    port.downloadCall = async () => ({ ok: false, message: "Nothing to download: the recording is gone." });
    renderAt(port, path);
    await user.click(within((await rows())[0]!).getByRole("button", { name: /^Download / }));
    expect(await screen.findByText("Nothing to download: the recording is gone.")).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it("confirms a delete in a dialog, then marks the row Deleted and focuses it", async () => {
    const user = userEvent.setup();
    const calls = summaries(1);
    const deleted: string[] = [];
    const { port, asked, path } = await phonePort(ON, calls);
    port.deleteCall = async (callId: string) => {
      deleted.push(callId);
      return { ok: true as const, message: "Deleted. The audio and the transcript are both gone." };
    };
    renderAt(port, path);
    const remove = await screen.findByRole("button", { name: /^Delete / });
    await user.click(remove);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/Delete /);
    const download = screen.getAllByRole("button", { hidden: true }).find((button) => button.getAttribute("aria-label")?.startsWith("Download "));
    fireEvent.click(download!);
    expect(asked.one).toEqual([]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleted).toEqual([]);
    expect(remove).toHaveFocus();
    await user.click(screen.getByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Keep" }));
    expect(deleted).toEqual([]);
    await user.click(screen.getByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(deleted).toEqual([calls[0]!.callId]);
    expect(await screen.findByText("Deleted. The audio and the transcript are both gone.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Delete / })).not.toBeInTheDocument();
    expect((await rows())[0]).toHaveTextContent("Deleted");
    rowHasFocus(calls[0]!.callId);
  });

  it("drops a recording that is already gone and keeps one the Worker refused", async () => {
    const user = userEvent.setup();
    const calls = summaries(2);
    const { port, path } = await phonePort(ON, calls);
    let mode: "gone" | "refused" | "down" | "unknown" = "gone";
    let listed = 0;
    const originalList = port.listCalls.bind(port);
    port.listCalls = async (kitId) => {
      listed += 1;
      return originalList(kitId);
    };
    port.deleteCall = async () => {
      if (mode === "down") throw new Error("network");
      if (mode === "gone") return { ok: false as const, gone: true, message: "That recording is already gone." };
      if (mode === "unknown") return { ok: false as const, unknown: true, message: "The request did not finish." };
      return { ok: false as const, message: "The Worker refused the request (503, capture_unavailable). Nothing was deleted." };
    };
    renderAt(port, path);
    const buttons = () => screen.getAllByRole("button", { name: /^Delete / });
    await user.click((await screen.findAllByRole("button", { name: /^Delete / }))[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("That recording is already gone.")).toBeInTheDocument();
    rowHasFocus(calls[0]!.callId);
    expect(screen.getAllByRole("button", { name: /^Delete / })).toHaveLength(1);
    mode = "refused";
    await user.click(buttons()[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText(/Nothing was deleted/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing was deleted/)?.textContent).not.toContain("Nothing was changed");
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Delete /));
    expect(screen.getAllByRole("button", { name: /^Delete / })).toHaveLength(1);
    mode = "down";
    await user.click(buttons()[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("The recording may or may not be deleted. The list was reloaded.")).toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Delete /));
    mode = "unknown";
    const before = listed;
    await user.click(buttons()[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("The request did not finish.")).toBeInTheDocument();
    expect(listed).toBeGreaterThan(before);
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Delete /));
  });

  it("keeps focus on a button when a delete is refused or fails while one has not finished", async () => {
    const user = userEvent.setup();
    const { port, path } = await phonePort(ON, summaries(2));
    const pending: Array<(value: { ok: false; message: string }) => void> = [];
    port.deleteCall = () => new Promise((resolve) => pending.push(resolve));
    renderAt(port, path);
    await user.click((await screen.findAllByRole("button", { name: /^Delete / }))[0]!);
    const confirm = await screen.findByRole("button", { name: "Delete recording" });
    await act(async () => {
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(pending).toHaveLength(1);
    expect(document.activeElement).not.toBe(document.body);
    pending[0]!({ ok: false, message: "The Worker refused the request (400, bad). Nothing was deleted." });
    expect(await screen.findByText(/Nothing was deleted/)).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Delete /));

    port.deleteCall = () => Promise.reject(new Error("network"));
    await user.click(screen.getAllByRole("button", { name: /^Delete / })[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("The recording may or may not be deleted. The list was reloaded.")).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveAttribute("aria-label", expect.stringMatching(/^Delete /));
  });

  it("keeps focus on the refused row when another recording shares its label", async () => {
    const user = userEvent.setup();
    const start = Date.UTC(2026, 10, 17, 16, 12, 20);
    const shared = [0, 1].map((n) => ({
      callId: n === 0 ? "call_first" : "call_second",
      startedAt: start - n * 5_000,
      durationMs: 5_000,
      expiresAt: start + 30 * DAY,
    }));
    const { port, kitId, path } = await phonePort(ON, shared);
    port.deleteCall = (callId) =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve({ ok: false, message: callId === "call_second" ? "The Worker refused the request (400, bad). Nothing was deleted." : "no" }),
          200,
        );
      });
    renderAt(port, path);
    const buttons = await screen.findAllByRole("button", { name: /^Delete / });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("aria-label", buttons[1]!.getAttribute("aria-label"));
    await user.click(buttons[1]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText(/Nothing was deleted/)).toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("id", `call-delete-${kitId}-call_second`);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("focuses the row when a reload no longer lists the deleted recording", async () => {
    const user = userEvent.setup();
    const calls = summaries(2);
    let stored = calls;
    const { port, path } = await phonePort(ON, calls);
    port.listCalls = async () => ({ ok: true as const, recording: true, calls: stored, truncated: false });
    port.deleteCall = async (callId) => {
      stored = stored.filter((call) => call.callId !== callId);
      return { ok: false as const, unknown: true, message: "The recording may or may not be deleted. The Worker did not confirm it." };
    };
    renderAt(port, path);
    const firstLabel = (await screen.findAllByRole("button", { name: /^Delete / }))[0]!.getAttribute("aria-label");
    await user.click(screen.getAllByRole("button", { name: /^Delete / })[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText(/The Worker did not confirm it/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: firstLabel ?? "" })).not.toBeInTheDocument();
    rowHasFocus(calls[0]!.callId);

    port.deleteCall = async (callId) => {
      stored = stored.filter((call) => call.callId !== callId);
      throw new Error("network");
    };
    const secondLabel = screen.getAllByRole("button", { name: /^Delete / })[0]!.getAttribute("aria-label");
    await user.click(screen.getAllByRole("button", { name: /^Delete / })[0]!);
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    expect(await screen.findByText("The recording may or may not be deleted. The list was reloaded.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: secondLabel ?? "" })).not.toBeInTheDocument();
    rowHasFocus(calls[1]!.callId);
  });

  it("does not download the call being deleted", async () => {
    const user = userEvent.setup();
    const { port, asked, path } = await phonePort(ON, summaries(1));
    port.deleteCall = () => new Promise(() => undefined);
    renderAt(port, path);
    await user.click(await screen.findByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    const download = screen.getAllByRole("button").find((button) => button.getAttribute("aria-label")?.startsWith("Download "));
    if (!download) throw new Error("missing download");
    expect(download).toHaveTextContent("Download");
    expect(download).not.toHaveTextContent("Downloading");
    await user.click(download);
    expect(asked.one).toEqual([]);
  });
});

describe("call downloads over HTTP", () => {
  type Seen = { method: string; path: string; headers: Headers; body: unknown };
  function worker(answer: (seen: Seen) => Response) {
    const seen: Seen[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const entry = {
        method: init?.method ?? "GET",
        path: String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      seen.push(entry);
      expect(init?.credentials).toBe("same-origin");
      return answer(entry);
    };
    return { seen, fetchImpl };
  }
  const zipReply = (name: string) =>
    new Response(new Uint8Array([0x50, 0x4b, 5, 6]), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      },
    });
  const jsonReply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("lists a phone's calls and keeps only well-formed rows", async () => {
    const { seen, fetchImpl } = worker(() =>
      jsonReply(200, {
        kitId: "kit_desk_handset",
        recording: true,
        calls: [{ callId: "call_a", startedAt: 1, durationMs: 2, expiresAt: 3 }, { callId: 5 }],
      }),
    );
    const result = await new WorkerHttpAdapter({ fetchImpl }).listCalls("kit_desk_handset");
    expect(result).toEqual({ ok: true, recording: true, truncated: false, calls: [{ callId: "call_a", startedAt: 1, durationMs: 2, expiresAt: 3 }] });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/v0/kits/kit_desk_handset/calls" });
  });

  it("passes truncated through when the Worker left older calls out", async () => {
    const { fetchImpl } = worker(() =>
      jsonReply(200, {
        kitId: "kit_desk_handset",
        recording: true,
        truncated: true,
        calls: [{ callId: "call_a", startedAt: 1, durationMs: 2, expiresAt: 3 }],
      }),
    );
    const result = await new WorkerHttpAdapter({ fetchImpl }).listCalls("kit_desk_handset");
    expect(result).toEqual({
      ok: true,
      recording: true,
      truncated: true,
      calls: [{ callId: "call_a", startedAt: 1, durationMs: 2, expiresAt: 3 }],
    });
  });

  it("shows a hint when the Worker says the list left older calls out", async () => {
    const calls = summaries(1);
    const { port, path } = await phonePort(ON, calls);
    port.listCalls = async () => ({ ok: true, recording: true, truncated: true, calls });
    renderAt(port, path);
    expect(await screen.findByText("The recordings list holds the 500 newest calls. Older recordings cannot be played here.")).toBeInTheDocument();
  });

  it("revokes a download URL 10 seconds after releaseDownload", () => {
    vi.useFakeTimers();
    const revoked: string[] = [];
    const previous = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      new WorkerHttpAdapter({ fetchImpl: async () => new Response(null) }).releaseDownload("blob:recording");
      vi.advanceTimersByTime(9_999);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revoked).toEqual(["blob:recording"]);
    } finally {
      URL.revokeObjectURL = previous;
      vi.useRealTimers();
    }
  });

  it("downloads one call with a GET and keeps the Worker's file name, UTF-8 included", async () => {
    const { seen, fetchImpl } = worker(() => zipReply("2026-11-17 16-12 UTC Küche.zip"));
    const result = await new WorkerHttpAdapter({ fetchImpl }).downloadCall("call_a");
    expect(result.ok && result.filename).toBe("2026-11-17 16-12 UTC Küche.zip");
    expect(result.ok && result.file.size).toBe(4);
    expect(seen[0]).toMatchObject({ method: "GET", path: "/v0/calls/call_a/export" });
  });

  it("posts the selected ids with the CSRF header, and refuses an empty or over-cap selection without asking", async () => {
    const { seen, fetchImpl } = worker(() => zipReply("recordings-2026-11-17.zip"));
    const port = new WorkerHttpAdapter({ fetchImpl });
    expect((await port.downloadCalls(["call_a", "call_b"])).ok).toBe(true);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/v0/calls/export", body: { callIds: ["call_a", "call_b"] } });
    expect(seen[0]!.headers.get("x-yy-request")).toBe("1");
    const over = Array.from({ length: EXPORT_LIMITS.maxCallsPerZip + 1 }, (_, n) => `call_${n}`);
    expect((await port.downloadCalls(over)).ok).toBe(false);
    expect((await port.downloadCalls([])).ok).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("says why nothing was downloaded, and signs out on 401", async () => {
    let status = 404;
    const { fetchImpl } = worker(() => jsonReply(status, { error: status === 404 ? "not_found" : status === 503 ? "capture_unavailable" : "unauthorized" }));
    const signedOut = vi.fn();
    const port = new WorkerHttpAdapter({ fetchImpl, onSignedOut: signedOut });
    const missing = await port.downloadCall("call_a");
    expect(missing).toEqual({ ok: false, message: expect.stringContaining("Nothing to download") });
    status = 401;
    expect((await port.downloadCalls(["call_a"])).ok).toBe(false);
    expect(signedOut).toHaveBeenCalled();
    status = 503;
    expect(await port.listCalls("kit_desk_handset")).toEqual({ ok: false, message: "This Worker's database is not ready for recordings yet." });
    const down = new WorkerHttpAdapter({
      fetchImpl: async () => {
        throw new TypeError("network");
      },
    });
    expect((await down.downloadCall("call_a")).ok).toBe(false);
  });

  it("deletes with DELETE, the request header and the session cookie", async () => {
    const seen: { method: string; path: string; credentials?: RequestCredentials; header: string | null; type: string | null; redirect?: RequestRedirect; hasBody: boolean }[] = [];
    let status = 200;
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({
        method: init?.method ?? "GET",
        path: String(input),
        credentials: init?.credentials,
        header: new Headers(init?.headers).get("x-yy-request"),
        type: new Headers(init?.headers).get("content-type"),
        redirect: init?.redirect,
        hasBody: init?.body !== undefined,
      });
      const body = status === 200 ? { deleted: true } : { error: status === 404 ? "not_found" : status === 401 ? "unauthorized" : "capture_unavailable" };
      return jsonReply(status, body);
    };
    const signedOut = vi.fn();
    const port = new WorkerHttpAdapter({ fetchImpl, onSignedOut: signedOut });
    expect(await port.deleteCall("call_a")).toEqual({ ok: true, message: "Deleted. The audio and the transcript are both gone." });
    expect(seen[0]).toEqual({ method: "DELETE", path: "/v0/calls/call_a", credentials: "same-origin", header: "1", type: null, redirect: "error", hasBody: false });
    status = 404;
    expect(await port.deleteCall("call_a")).toEqual({ ok: false, gone: true, message: "That recording is already gone." });
    status = 503;
    const refused = await port.deleteCall("call_a");
    expect(refused).toEqual({ ok: false, message: "The Worker refused the request (503, capture_unavailable). Nothing was deleted." });
    status = 401;
    expect(await port.deleteCall("call_a")).toEqual({ ok: false, message: "The operator session ended. Sign in again. Nothing was deleted." });
    expect(signedOut).toHaveBeenCalled();
    const down = new WorkerHttpAdapter({
      fetchImpl: async () => {
        throw new TypeError("network");
      },
    });
    expect(await down.deleteCall("call_a")).toEqual({
      ok: false,
      unknown: true,
      message: "The recording may or may not be deleted. The request did not finish.",
    });
    const purged = new WorkerHttpAdapter({ fetchImpl: async () => jsonReply(500, { error: "purge_failed" }) });
    expect(await purged.deleteCall("call_a")).toEqual({
      ok: false,
      unknown: true,
      message: "The recording may or may not be deleted. The Worker did not confirm it.",
    });
    const accepted = new WorkerHttpAdapter({ fetchImpl: async () => jsonReply(202, { accepted: true }) });
    expect(await accepted.deleteCall("call_a")).toEqual({
      ok: false,
      unknown: true,
      message: "The recording may or may not be deleted. The Worker did not confirm it.",
    });
    const odd = new WorkerHttpAdapter({ fetchImpl: async () => jsonReply(200, { deleted: false }) });
    expect(await odd.deleteCall("call_a")).toEqual({
      ok: false,
      unknown: true,
      message: "The recording may or may not be deleted. The Worker did not confirm it.",
    });
  });
});

/** The phone port plus playback: each call's transcript, or a refusal, by call id. */
async function playbackPort(calls: CallSummary[], details: Record<string, CallDetailResult | CallTranscriptTurn[] | null>, recording = true) {
  const base = await phonePort(ON, calls, { recording });
  const read: string[] = [];
  const port = {
    ...base.port,
    readCall: async (callId: string): Promise<CallDetailResult> => {
      read.push(callId);
      const found = details[callId];
      if (found && !Array.isArray(found)) return found;
      const call = calls.find((item) => item.callId === callId)!;
      return { ok: true, call: { ...call, transcript: found ? { turns: found, truncated: false, source: "live" } : null } };
    },
    callAudioUrl: (callId: string) => `/audio-for/${callId}`,
    readCallWaveform: async () => ({ ok: true as const, bars: [0, 50, 100, 25] }),
  };
  return { ...base, port, read };
}

const lines = (count: number): CallTranscriptTurn[] =>
  Array.from({ length: count }, (_, n) => ({ speaker: n % 2 === 0 ? "caller" : "agent", text: `synthetic line ${n + 1}`, startMs: n * 15_500 }));

describe("playing a call in the call log", () => {
  it("says when the transcript was made after the call", async () => {
    const user = userEvent.setup();
    const calls = summaries(1);
    const call = calls[0]!;
    const { port, path } = await playbackPort(calls, {
      [call.callId]: { ok: true, call: { ...call, transcript: { turns: lines(2), truncated: false, source: "post_call" } } },
    });
    renderAt(port, path);
    const listed = await rows();
    await user.click(within(listed[0]!).getByRole("button", { name: /^Play / }));
    expect(await within(listed[0]!).findByText("Transcribed after the call")).toBeInTheDocument();
  });

  it("opens one call at a time in place, with the player, Download, Delete and the speaker-labeled transcript", async () => {
    const user = userEvent.setup();
    const calls = summaries(2);
    const { port, read, path } = await playbackPort(calls, { [calls[0]!.callId]: lines(2), [calls[1]!.callId]: null });
    const withDelete = { ...port, deleteCall: async () => ({ ok: true as const, message: "Deleted." }) };
    const view = renderAt(withDelete, path);
    const listed = await rows();
    expect(view.container.querySelector("audio")).toBeNull();
    // Closed, a recorded row has Play and no Download or Delete of its own.
    expect(within(listed[0]!).queryByRole("button", { name: /^Download / })).not.toBeInTheDocument();
    const play = within(listed[0]!).getByRole("button", { name: /^Play / });
    expect(play).toHaveAttribute("aria-expanded", "false");
    await user.click(play);
    expect(read).toEqual([calls[0]!.callId]);
    const audio = await waitFor(() => {
      const found = view.container.querySelectorAll("audio");
      expect(found).toHaveLength(1);
      return found[0]!;
    });
    // The player opens inside the call's own row, below it.
    expect(listed[0]!.contains(audio)).toBe(true);
    expect(audio).toHaveAttribute("src", `/audio-for/${calls[0]!.callId}`);
    expect(audio).not.toHaveAttribute("autoplay");
    expect(audio).toHaveAttribute("preload", "metadata");
    const close = within(listed[0]!).getByRole("button", { name: /^Close / });
    expect(close).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(close.getAttribute("aria-controls")!)).toContainElement(audio);
    expect(within(listed[0]!).getByRole("button", { name: /^Download / })).toBeInTheDocument();
    expect(within(listed[0]!).getByRole("button", { name: /^Delete / })).toBeInTheDocument();
    expect(within(listed[0]!).getByRole("button", { name: "Back 15 seconds" })).toBeInTheDocument();
    const turns = within(listed[0]!).getAllByRole("term");
    expect(turns.map((term) => term.textContent)).toEqual(["Caller", "Agent"]);
    expect(within(listed[0]!).getByText("Full · 2 lines")).toBeInTheDocument();
    expect(within(listed[0]!).getByRole("heading", { name: "Transcript" })).toBeInTheDocument();
    // The second line arrived 15.5 s into the call.
    expect(within(listed[0]!).getByText("0:15", { exact: false })).toBeInTheDocument();
    expect(within(listed[0]!).getByText("synthetic line 1")).toBeInTheDocument();
    expect(within(listed[0]!).queryByRole("button", { name: /Show full transcript/ })).not.toBeInTheDocument();
    // A live transcript carries no "after the call" note.
    expect(within(listed[0]!).queryByText("Transcribed after the call")).not.toBeInTheDocument();
    // Opening another call closes the first: one player on the page.
    await user.click(within(listed[1]!).getByRole("button", { name: /^Play / }));
    expect(await within(listed[1]!).findByText("No transcript for this call.")).toBeInTheDocument();
    expect(view.container.querySelectorAll("audio")).toHaveLength(1);
    expect(view.container.querySelector("audio")).toHaveAttribute("src", `/audio-for/${calls[1]!.callId}`);
    expect(within(listed[0]!).getByRole("button", { name: /^Play / })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button", { name: /^Delete / })).toHaveLength(1);
    await user.click(within(listed[1]!).getByRole("button", { name: /^Close / }));
    expect(view.container.querySelector("audio")).toBeNull();
  });

  it("opens the full transcript on a click, and closes it again", async () => {
    const user = userEvent.setup();
    const calls = summaries(1);
    const { port, path } = await playbackPort(calls, { [calls[0]!.callId]: lines(5) });
    renderAt(port, path);
    await user.click(await screen.findByRole("button", { name: /^Play / }));
    const more = await screen.findByRole("button", { name: "Show full transcript (5 lines)" });
    expect(screen.getByText("First 3 of 5 lines")).toBeInTheDocument();
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("term")).toHaveLength(3);
    expect(screen.queryByText("synthetic line 4")).not.toBeInTheDocument();
    await user.click(more);
    expect(screen.getAllByRole("term")).toHaveLength(5);
    expect(screen.getByText("synthetic line 5")).toBeInTheDocument();
    expect(screen.getByText("Full · 5 lines")).toBeInTheDocument();
    const less = screen.getByRole("button", { name: "Show less" });
    expect(less).toHaveAttribute("aria-expanded", "true");
    await user.click(less);
    expect(screen.getAllByRole("term")).toHaveLength(3);
  });

  it("shows no player for a call that is gone, or whose audio cannot be played", async () => {
    const user = userEvent.setup();
    const calls = summaries(2);
    const { port, path } = await playbackPort(calls, {
      [calls[0]!.callId]: { ok: false, gone: true, message: "Nothing to play: the recording is gone, has expired, or recording is off for this phone." },
      [calls[1]!.callId]: lines(1),
    });
    const view = renderAt(port, path);
    const listed = await rows();
    await user.click(within(listed[0]!).getByRole("button", { name: /^Play / }));
    expect(await screen.findByText(/Nothing to play: the recording is gone/)).toBeInTheDocument();
    expect(view.container.querySelector("audio")).toBeNull();
    await user.click(within(listed[1]!).getByRole("button", { name: /^Play / }));
    const audio = await waitFor(() => view.container.querySelector("audio")!);
    fireEvent.error(audio);
    expect(await screen.findByText(/This recording could not be played/)).toBeInTheDocument();
    expect(view.container.querySelector("audio")).toBeNull();
  });

  it("has nothing to play for a phone with recording off, or on an adapter that cannot play", async () => {
    const off = await playbackPort(summaries(2), {}, false);
    const view = renderAt(off.port, off.path);
    expect((await rows())[0]).toHaveTextContent("Saved, but recording is off");
    expect(screen.queryByRole("button", { name: /^Play / })).not.toBeInTheDocument();
    expect(off.read).toEqual([]);
    view.unmount();
    const { port, path } = await phonePort(ON, summaries(2));
    renderAt(port, path);
    const listed = await rows();
    expect(screen.queryByRole("button", { name: /^Play / })).not.toBeInTheDocument();
    // Without a player, each row offers its Download directly.
    for (const row of listed) expect(within(row).getByRole("button", { name: /^Download / })).toBeInTheDocument();
  });

  it("closes the player when its call is deleted", async () => {
    const user = userEvent.setup();
    const calls = summaries(1);
    const { port, path } = await playbackPort(calls, { [calls[0]!.callId]: lines(1) });
    const withDelete = { ...port, deleteCall: async () => ({ ok: true as const, message: "Deleted. The audio and the transcript are both gone." }) };
    const view = renderAt(withDelete, path);
    await user.click(await screen.findByRole("button", { name: /^Play / }));
    await waitFor(() => expect(view.container.querySelector("audio")).not.toBeNull());
    await user.click(screen.getByRole("button", { name: /^Delete / }));
    await user.click(await screen.findByRole("button", { name: "Delete recording" }));
    await screen.findByText("Deleted. The audio and the transcript are both gone.");
    expect(view.container.querySelector("audio")).toBeNull();
    expect((await rows())[0]).toHaveTextContent("Deleted");
    expect(screen.queryByRole("button", { name: /^Play / })).not.toBeInTheDocument();
  });
});

describe("the call player", () => {
  let playing = false;
  beforeEach(() => {
    playing = false;
    // jsdom has no media playback: stand in for the browser's play and pause, and report a 160 s file.
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      playing = true;
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
      playing = false;
      this.dispatchEvent(new Event("pause"));
    });
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => !playing);
    vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockImplementation(() => 160);
  });

  async function openPlayer() {
    const user = userEvent.setup();
    const calls = summaries(1);
    const { port, path } = await playbackPort(calls, { [calls[0]!.callId]: lines(1) });
    const view = renderAt(port, path);
    await user.click(await screen.findByRole("button", { name: /^Play / }));
    const player = await screen.findByRole("group", { name: /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/ });
    return { user, view, player, audio: view.container.querySelector("audio")! };
  }

  it("stops the audio and lets go of the file when the player goes away mid-play", async () => {
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    const { user, view, player, audio } = await openPlayer();
    await user.click(within(player).getByRole("button", { name: /^Play/ }));
    expect(playing).toBe(true);
    view.unmount();
    expect(playing).toBe(false);
    expect(audio.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalled();
  });

  it("starts only when the owner presses play, and pauses on the same button", async () => {
    const { user, player, audio } = await openPlayer();
    expect(playing).toBe(false);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    fireEvent(audio, new Event("loadedmetadata"));
    expect(within(player).getByText("2:40")).toBeInTheDocument();
    await user.click(within(player).getByRole("button", { name: /^Play / }));
    expect(playing).toBe(true);
    await user.click(await within(player).findByRole("button", { name: /^Pause / }));
    expect(playing).toBe(false);
    expect(within(player).getByRole("button", { name: /^Play / })).toBeInTheDocument();
  });

  it("draws the Worker's bars, and moves 15 seconds back and forward within the call", async () => {
    const { user, player, audio } = await openPlayer();
    const wave = within(player).getByRole("slider", { name: "Position in the call" });
    const bars = wave.querySelectorAll("span");
    expect([...bars].map((bar) => (bar as HTMLElement).style.height)).toEqual(["8%", "50%", "100%", "25%"]);
    fireEvent(audio, new Event("loadedmetadata"));
    await user.click(within(player).getByRole("button", { name: "Forward 15 seconds" }));
    expect(audio.currentTime).toBe(15);
    expect(wave).toHaveAttribute("aria-valuetext", "0:15 of 2:40");
    await user.click(within(player).getByRole("button", { name: "Back 15 seconds" }));
    await user.click(within(player).getByRole("button", { name: "Back 15 seconds" }));
    expect(audio.currentTime).toBe(0);
    wave.focus();
    await user.keyboard("{End}");
    expect(audio.currentTime).toBe(160);
    expect(wave).toHaveAttribute("aria-valuetext", "2:40 of 2:40");
    expect([...bars].every((bar) => bar.classList.contains("played"))).toBe(true);
    await user.keyboard("{ArrowLeft}");
    expect(audio.currentTime).toBe(155);
    await user.keyboard("{Home}");
    expect(audio.currentTime).toBe(0);
    expect([...bars].some((bar) => bar.classList.contains("played"))).toBe(false);
    expect(playing).toBe(false);
  });

  it("has no speed control", async () => {
    const { player } = await openPlayer();
    expect(within(player).queryByRole("button", { name: /speed|rate|×|x$/i })).not.toBeInTheDocument();
    expect(within(player).queryByRole("combobox")).not.toBeInTheDocument();
  });
});

describe("playing a call over HTTP", () => {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("reads one call with a GET, keeps well-formed turns, and points the player at the audio route", async () => {
    const paths: string[] = [];
    const adapter = new WorkerHttpAdapter({
      fetchImpl: async (input, init) => {
        paths.push(`${init?.method} ${String(input)}`);
        expect(init?.credentials).toBe("same-origin");
        return reply(200, {
          callId: "call_a",
          startedAt: 1,
          durationMs: 2,
          expiresAt: 3,
          transcript: {
            turns: [
              { speaker: "caller", text: "synthetic hi", startMs: 4_000 },
              { speaker: "agent", text: "synthetic there" },
              { speaker: "robot", text: "x" },
              { speaker: "agent", text: "" },
            ],
            truncated: true,
          },
        });
      },
    });
    expect(await adapter.readCall("call_a")).toEqual({
      ok: true,
      call: {
        callId: "call_a",
        startedAt: 1,
        durationMs: 2,
        expiresAt: 3,
        transcript: {
          turns: [
            { speaker: "caller", text: "synthetic hi", startMs: 4_000 },
            { speaker: "agent", text: "synthetic there", startMs: null },
          ],
          truncated: true,
          // No `source` from the Worker reads as the live transcript.
          source: "live",
        },
      },
    });
    expect(paths).toEqual(["GET /v0/calls/call_a"]);
    const after = new WorkerHttpAdapter({
      fetchImpl: async () =>
        reply(200, { callId: "call_a", startedAt: 1, durationMs: 2, expiresAt: 3, transcript: { turns: [], truncated: false, source: "post_call" } }),
    });
    expect(await after.readCall("call_a")).toMatchObject({ ok: true, call: { transcript: { source: "post_call" } } });
    expect(adapter.callAudioUrl("call_a")).toBe("/v0/calls/call_a/audio");
    expect(adapter.callAudioUrl("call_a/../x")).toBe("/v0/calls/call_a%2F..%2Fx/audio");
  });

  it("reads the waveform, clamps it to 0..100, and answers not ok for anything else", async () => {
    const paths: string[] = [];
    const good = new WorkerHttpAdapter({
      fetchImpl: async (input) => {
        paths.push(String(input));
        return reply(200, { callId: "call_a", bars: [0, 140, -3, 55] });
      },
    });
    expect(await good.readCallWaveform("call_a")).toEqual({ ok: true, bars: [0, 100, 0, 55] });
    expect(paths).toEqual(["/v0/calls/call_a/waveform"]);
    for (const body of [{ bars: [] }, { bars: ["1"] }, {}]) {
      const odd = new WorkerHttpAdapter({ fetchImpl: async () => reply(200, body) });
      expect(await odd.readCallWaveform("call_a")).toEqual({ ok: false });
    }
    const gone = new WorkerHttpAdapter({ fetchImpl: async () => reply(404, { error: "not_found" }) });
    expect(await gone.readCallWaveform("call_a")).toEqual({ ok: false });
  });

  it("says a call is gone on 404, and has no transcript when the Worker sends none", async () => {
    const gone = new WorkerHttpAdapter({ fetchImpl: async () => reply(404, { error: "not_found" }) });
    expect(await gone.readCall("call_a")).toMatchObject({ ok: false, gone: true });
    const plain = new WorkerHttpAdapter({ fetchImpl: async () => reply(200, { callId: "call_a", startedAt: 1, durationMs: null, expiresAt: 3, transcript: null }) });
    expect(await plain.readCall("call_a")).toEqual({ ok: true, call: { callId: "call_a", startedAt: 1, durationMs: null, expiresAt: 3, transcript: null } });
    const signedOut: string[] = [];
    const out = new WorkerHttpAdapter({ fetchImpl: async () => reply(401, { error: "unauthorized" }), onSignedOut: () => signedOut.push("out") });
    expect((await out.readCall("call_a")).ok).toBe(false);
    expect(signedOut).toEqual(["out"]);
  });
});
