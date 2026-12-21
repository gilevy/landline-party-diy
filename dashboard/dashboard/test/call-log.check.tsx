import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { CallLogEntry, CallLogResult, KitRow } from "@/port/types";
import { notRecordedReason } from "@/components/call-log";
import { WorkerHttpAdapter } from "../live/http-adapter";
import { entry, phonePort, sampleSnapshot, summaries } from "./call-support";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/** A port whose first phone has the given recording switch and the given call log behind it. No recordings list. */
async function logPort(capture: KitRow["capture"], calls: CallLogEntry[], recordingOn = true) {
  const snapshot = await sampleSnapshot();
  const asked = { list: [] as { kitId: string; cursor: string | null | undefined }[], downloads: [] as string[] };
  const port = {
    ...snapshotPort({
      ...snapshot,
      kits: snapshot.kits.map((kit, n) => (n === 0 ? { ...kit, capture } : kit)),
    }),
    listCallLog: async (kitId: string, cursor?: string | null): Promise<CallLogResult> => {
      asked.list.push({ kitId, cursor });
      return { ok: true, calls, nextCursor: null };
    },
    downloadCall: async (callId: string) => {
      asked.downloads.push(callId);
      return { ok: true as const, file: new Blob(["PK"], { type: "application/zip" }), filename: `${callId}.zip` };
    },
    ...(capture ? { setCapture: async () => ({ ok: true as const, enabled: recordingOn, message: "Saved." }) } : {}),
  };
  const kitId = snapshot.kits[0]!.kitId;
  return { port, asked, kitId, path: `/phones/${kitId}` };
}

/** A port whose first phone's log is paged by `pages`, keyed by cursor (null for the first page). */
async function pagedPort(pages: (cursor: string | null) => Promise<CallLogResult>) {
  const snapshot = await sampleSnapshot();
  const seen: (string | null | undefined)[] = [];
  const port = {
    ...snapshotPort(snapshot),
    listCallLog: async (_kitId: string, cursor?: string | null) => {
      seen.push(cursor);
      return pages(cursor ?? null);
    },
  };
  return { port, seen, path: `/phones/${snapshot.kits[0]!.kitId}` };
}

function gate() {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release: () => release() };
}

const row = (id: string, overrides: Partial<CallLogEntry> = {}) => entry({ callId: `call_${id.repeat(32)}`, ...overrides });
const list = () => screen.getByRole("list", { name: "Call log" });

describe("call log on a phone's page", () => {
  it("is available when recording is off, and the empty state is No calls yet", async () => {
    const off = await logPort({ enabled: false, storesCalls: true }, []);
    renderAt(off.port, off.path);
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText("No calls yet.")).toHaveLength(2));
    expect(screen.getByText(/This phone can't call 911 or any emergency number\. Emergency on a row/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show recordings" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show call log" })).not.toBeInTheDocument();
    expect(off.asked.list).toEqual([{ kitId: off.kitId, cursor: null }]);
  });

  it("loads the next page once, and moves focus onto the new row", async () => {
    const user = userEvent.setup();
    const first = row("a");
    const second = row("b", { kind: "phone", otherParty: null, outcome: "rejected" });
    const held = gate();
    const { port, seen, path } = await pagedPort(async (cursor) => {
      if (!cursor) return { ok: true, calls: [first], nextCursor: "cursor-2" };
      await held.wait;
      return { ok: true, calls: [second], nextCursor: null };
    });
    renderAt(port, path);
    const older = await screen.findByRole("button", { name: "Show older calls" });
    await user.click(older);
    await user.click(older);
    held.release();
    expect(seen).toHaveLength(2);
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(2));
    const rows = within(list()).getAllByRole("listitem");
    expect(rows[1]).toHaveTextContent("Phone");
    expect(rows[1]).toHaveTextContent("Rejected");
    await waitFor(() => expect(within(list()).getAllByRole("listitem")[1]).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Show older calls" })).not.toBeInTheDocument();
  });

  it("leaves focus on Show older calls when the next page fails", async () => {
    const user = userEvent.setup();
    const held = gate();
    const { port, path } = await pagedPort(async (cursor) => {
      if (!cursor) return { ok: true, calls: [entry()], nextCursor: "cursor-2" };
      await held.wait;
      return { ok: false, message: "Could not load the call log. Try again." };
    });
    renderAt(port, path);
    const older = await screen.findByRole("button", { name: "Show older calls" });
    await user.click(older);
    // Hold the request open for longer than a frame. A disabled button would lose focus here.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(older).toHaveFocus();
    held.release();
    await waitFor(() => {
      expect(document.querySelector(".call-log [aria-live='polite']")).toHaveTextContent("Could not load the call log. Try again.");
    });
    expect(older).toHaveFocus();
    expect(list()).not.toHaveFocus();
  });

  it("announces a download", async () => {
    const user = userEvent.setup();
    const on = await logPort({ enabled: true, storesCalls: true }, [entry({ recording: true })]);
    renderAt(on.port, on.path);
    await user.click(await screen.findByRole("button", { name: /^Download / }));
    await waitFor(() =>
      expect(screen.getByText("Downloaded. The zip holds the call's audio and, when there is one, transcript.json.")).toHaveAttribute("role", "status"),
    );
    expect(on.asked.downloads).toEqual(["call_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  });

  it("is there even when the phone has no recording switch", async () => {
    const { port, path } = await logPort(undefined, []);
    renderAt(port, path);
    await waitFor(() => expect(screen.getAllByText("No calls yet.")).toHaveLength(2));
    expect(screen.getByText(/This phone has no recording switch\./)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Change in Settings" })).not.toBeInTheDocument();
  });

  it("shows when, what happened, who, length and outcome, and offers a recording only while recording is on", async () => {
    const calls = [
      entry(),
      entry({
        callId: "call_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        direction: "in",
        kind: "in_network",
        otherParty: "Front Room",
        outcome: "missed",
        durationMs: 0,
        recording: true,
      }),
      entry({ callId: "call_cccccccccccccccccccccccccccccccc", durationMs: null }),
    ];
    const on = await logPort({ enabled: true, storesCalls: true }, calls);
    const view = renderAt(on.port, on.path);
    const rows = within(await screen.findByRole("list", { name: "Call log" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("AI");
    expect(rows[0]).toHaveAttribute("aria-label", expect.stringMatching(/^Out AI call with AI, Answered/));
    expect(rows[0]).toHaveTextContent("2:05");
    expect(rows[0]).toHaveTextContent("Answered");
    expect(rows[0]).toHaveAttribute("aria-label", expect.stringContaining("2 min 5 s"));
    expect(within(rows[0]!).queryByRole("button", { name: /^Download/ })).not.toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("Incoming");
    expect(rows[1]).toHaveTextContent("In network");
    expect(rows[1]).toHaveTextContent("Front Room");
    expect(rows[1]).toHaveTextContent("0:00");
    expect(rows[1]).toHaveTextContent("Missed");
    expect(within(rows[1]!).getByRole("button", { name: /^Download / })).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent("Length unknown");
    view.unmount();

    const off = await logPort({ enabled: false, storesCalls: true }, calls, false);
    renderAt(off.port, off.path);
    const hidden = await screen.findByRole("list", { name: "Call log" });
    expect(within(hidden).getAllByRole("listitem")[1]).toHaveTextContent("Missed");
    expect(within(hidden).queryByRole("button", { name: /^Download/ })).not.toBeInTheDocument();
  });

  it("says why each call that is not recorded has nothing to play", async () => {
    const recordings = summaries(1);
    const calls = [
      entry({ callId: recordings[0]!.callId, startedAt: recordings[0]!.startedAt, recording: true }),
      row("b", { outcome: "missed", kind: "in_network", otherParty: "Front Room" }),
      row("c"),
      row("d", { notSaved: true }),
      row("e", { kind: "ai", outcome: "failed" }),
      row("f", { kind: "phone", outcome: "answered", otherParty: "Grandma" }),
      // An answered ring between phones, either way, is recorded like an AI call, so it is not "Nothing to record".
      row("g", { kind: "in_network", direction: "in", outcome: "answered", otherParty: "Front Room" }),
      row("h", { kind: "emergency", outcome: "rejected", otherParty: null }),
    ];
    const { port, path } = await phonePort({ enabled: true, storesCalls: true }, recordings, { log: calls });
    renderAt(port, path);
    const rows = within(await screen.findByRole("list", { name: "Call log" })).getAllByRole("listitem");
    expect(within(rows[0]!).getByRole("button", { name: /^Download / })).toBeInTheDocument();
    expect(rows[0]).not.toHaveTextContent(/Nothing to record|No recording|Not saved/);
    expect(within(rows[1]!).getByText("Nothing to record")).toBeInTheDocument();
    // Recording off, a deleted recording and a call with no audio leave the same trace, so the row does not guess.
    expect(within(rows[2]!).getByText("No recording")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("Not saved")).toBeInTheDocument();
    expect(within(rows[4]!).getByText("Nothing to record")).toBeInTheDocument();
    expect(within(rows[5]!).getByText("Nothing to record")).toBeInTheDocument();
    expect(within(rows[6]!).getByText("No recording")).toBeInTheDocument();
    expect(within(rows[7]!).getByText("Nothing to record")).toBeInTheDocument();
    expect(screen.queryByText("Recording was off")).not.toBeInTheDocument();
    for (const item of rows.slice(1)) {
      expect(within(item).queryByRole("checkbox")).not.toBeInTheDocument();
      expect(within(item).queryByRole("button")).not.toBeInTheDocument();
    }
    expect(notRecordedReason(row("g"), true)).toBe("Deleted");
    expect(notRecordedReason(row("h", { recording: true }), false, false)).toBe("Saved, but recording is off");
  });

  it("filters to recorded calls and back to all calls", async () => {
    const user = userEvent.setup();
    const recordings = summaries(2);
    const calls = [
      entry({ callId: recordings[0]!.callId, startedAt: recordings[0]!.startedAt, recording: true }),
      row("b", { outcome: "missed" }),
      entry({ callId: recordings[1]!.callId, startedAt: recordings[1]!.startedAt, recording: true }),
      row("d", { notSaved: true }),
    ];
    const { port, path } = await phonePort({ enabled: true, storesCalls: true }, recordings, { log: calls });
    renderAt(port, path);
    await screen.findByRole("list", { name: "Call log" });
    const chips = screen.getByRole("group", { name: "Show" });
    const all = within(chips).getByRole("button", { name: "All calls" });
    const recorded = within(chips).getByRole("button", { name: "Recorded" });
    expect(all).toHaveAttribute("aria-pressed", "true");
    expect(recorded).toHaveAttribute("aria-pressed", "false");
    expect(within(list()).getAllByRole("listitem")).toHaveLength(4);
    await user.click(recorded);
    expect(recorded).toHaveAttribute("aria-pressed", "true");
    expect(all).toHaveAttribute("aria-pressed", "false");
    const shown = within(list()).getAllByRole("listitem");
    expect(shown.map((item) => item.getAttribute("data-call-id"))).toEqual([recordings[0]!.callId, recordings[1]!.callId]);
    await user.click(all);
    expect(within(list()).getAllByRole("listitem")).toHaveLength(4);
  });

  it("says Recorded has nothing when no call in the list is recorded", async () => {
    const user = userEvent.setup();
    const { port, path } = await logPort({ enabled: true, storesCalls: true }, [row("a", { outcome: "missed" })]);
    renderAt(port, path);
    await screen.findByRole("list", { name: "Call log" });
    await user.click(screen.getByRole("button", { name: "Recorded" }));
    expect(screen.getByText("No recorded calls in this list.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Call log" })).not.toBeInTheDocument();
  });

  it("does not fetch a third time when a click lands in the stale cursor window", async () => {
    const user = userEvent.setup();
    const held = gate();
    const { port, seen, path } = await pagedPort(async (cursor) => {
      if (!cursor) return { ok: true, calls: [entry()], nextCursor: "cursor-2" };
      await held.wait;
      return { ok: true, calls: [row("d")], nextCursor: null };
    });
    renderAt(port, path);
    const older = await screen.findByRole("button", { name: "Show older calls" });
    await user.click(older);
    await act(async () => {
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      older.click();
    });
    expect(seen).toHaveLength(2);
  });

  it("focuses the first new row when a stale click loads a middle page", async () => {
    const user = userEvent.setup();
    const held = gate();
    const { port, path } = await pagedPort(async (cursor) => {
      if (!cursor) return { ok: true, calls: [row("a")], nextCursor: "cursor-2" };
      if (cursor === "cursor-2") {
        await held.wait;
        return { ok: true, calls: [row("b")], nextCursor: "cursor-3" };
      }
      return { ok: true, calls: [row("c")], nextCursor: null };
    });
    renderAt(port, path);
    const older = await screen.findByRole("button", { name: "Show older calls" });
    await user.click(older);
    await act(async () => {
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      older.click();
    });
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(3));
    const items = within(list()).getAllByRole("listitem");
    expect(items.indexOf(document.activeElement as HTMLElement)).toBe(2);
  });

  it("starts again from the first page when the phone's call log is opened again", async () => {
    const user = userEvent.setup();
    let holdFirst = false;
    const held = gate();
    const { port, seen, path } = await pagedPort(async (cursor) => {
      if (!cursor) {
        if (holdFirst) await held.wait;
        return { ok: true, calls: [row("a")], nextCursor: "cursor-2" };
      }
      return { ok: true, calls: [row("b")], nextCursor: "cursor-3" };
    });
    renderAt(port, path);
    await user.click(await screen.findByRole("button", { name: "Show older calls" }));
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(2));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    holdFirst = true;
    await user.click(await screen.findByRole("link", { name: "Call log" }));
    expect(screen.queryByRole("list", { name: "Call log" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show older calls" })).not.toBeInTheDocument();
    expect(seen.at(-1)).toBeNull();
    held.release();
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(1));
  });

  it("drops an older page that was still in flight when the call log was left", async () => {
    const user = userEvent.setup();
    const held = gate();
    const { port, path } = await pagedPort(async (cursor) => {
      if (!cursor) return { ok: true, calls: [row("a")], nextCursor: "cursor-2" };
      await held.wait;
      return { ok: true, calls: [row("b")], nextCursor: null };
    });
    renderAt(port, path);
    await user.click(await screen.findByRole("button", { name: "Show older calls" }));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await user.click(await screen.findByRole("link", { name: "Call log" }));
    await waitFor(() => expect(within(list()).getAllByRole("listitem")).toHaveLength(1));
    await act(async () => {
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(within(list()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("does not keep phone A's calls or recordings on screen after opening phone B", async () => {
    const snapshot = await sampleSnapshot();
    const first = { ...snapshot.kits[0]!, capture: { enabled: true as const, storesCalls: true as const } };
    const kits = [first, { ...first, kitId: "kit_second_probe", displayName: "Second probe phone" }];
    const idFor = (kitId: string) => (kitId === kits[0]!.kitId ? `call_${"a".repeat(32)}` : `call_${"b".repeat(32)}`);
    const asked = { log: [] as string[], list: [] as string[] };
    const port = {
      ...snapshotPort({ ...snapshot, kits }),
      downloadCall: async () => ({ ok: false as const, message: "unused" }),
      downloadCalls: async () => ({ ok: false as const, message: "unused" }),
      listCallLog: async (kitId: string): Promise<CallLogResult> => {
        asked.log.push(kitId);
        return { ok: true, calls: [entry({ callId: idFor(kitId), recording: true })], nextCursor: null };
      },
      listCalls: async (kitId: string) => {
        asked.list.push(kitId);
        return { ok: true as const, recording: true, calls: [{ callId: idFor(kitId), startedAt: Date.UTC(2026, 10, 18, 15, 4), durationMs: 1000, expiresAt: Date.UTC(2026, 11, 17) }] };
      },
    };
    const view = renderAt(port, `/phones/${kits[0]!.kitId}`);
    await waitFor(() => expect(within(list()).getAllByRole("listitem")[0]).toHaveAttribute("data-call-id", idFor(kits[0]!.kitId)));
    await act(() => view.router.navigate(`/phones/${kits[1]!.kitId}`));
    expect(await screen.findByRole("heading", { name: kits[1]!.displayName, level: 1 })).toBeInTheDocument();
    await waitFor(() => expect(within(list()).getAllByRole("listitem")[0]).toHaveAttribute("data-call-id", idFor(kits[1]!.kitId)));
    expect(within(list()).getAllByRole("listitem")).toHaveLength(1);
    expect(asked.log).toEqual([kits[0]!.kitId, kits[1]!.kitId]);
    expect(asked.list).toEqual([kits[0]!.kitId, kits[1]!.kitId]);
  });
});

describe("call log adapter", () => {
  it("reads a page and drops a row that is not a call", async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      seen.push(String(input));
      return new Response(
        JSON.stringify({
          kitId: "kit_desk_handset",
          nextCursor: "20|call_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          calls: [
            entry(),
            { callId: "not-a-call", startedAt: 1, endedAt: 2, durationMs: 1, direction: "out", kind: "ai", otherParty: null, outcome: "answered", recording: false },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const result = await new WorkerHttpAdapter({ fetchImpl }).listCallLog("kit_desk_handset", "10|call_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.calls).toEqual([{ ...entry(), notSaved: false }]);
      expect(result.nextCursor).toBe("20|call_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    }
    expect(seen).toEqual(["/v0/kits/kit_desk_handset/call-log?cursor=10%7Ccall_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
  });

  it("passes notSaved through, and reads it as false from a Worker that does not send it", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({ kitId: "kit_desk_handset", nextCursor: null, calls: [{ ...entry(), notSaved: true }, { ...entry({ callId: `call_${"b".repeat(32)}` }), notSaved: "yes" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const result = await new WorkerHttpAdapter({ fetchImpl }).listCallLog("kit_desk_handset");
    expect(result.ok && result.calls.map((call) => call.notSaved)).toEqual([true, false]);
  });

  it("says when the call log table is not there yet", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "call_log_unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
    expect(await new WorkerHttpAdapter({ fetchImpl }).listCallLog("kit_desk_handset")).toEqual({
      ok: false,
      message: "This Worker's database is not ready for the call log yet.",
    });
  });
});
