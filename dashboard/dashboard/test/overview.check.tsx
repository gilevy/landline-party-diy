import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallLogEntry, CallLogResult, DashboardPort } from "@/port/types";
import { RECENT_CALLS_REFRESH_MS, startOfToday } from "@/components/overview";
import { useDashboard } from "@/load-context";
import { entry, sampleSnapshot } from "./call-support";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

const MINUTE = 60_000;

/** Two phones; the call log for each comes from `log`. */
async function homePort(log: (kitId: string, cursor: string | null | undefined) => CallLogResult | Promise<CallLogResult>) {
  const snapshot = await sampleSnapshot();
  const first = snapshot.kits[0]!;
  const second = { ...first, kitId: "kit_second_handset", displayName: "Second Handset" };
  const asked: { kitId: string; cursor: string | null | undefined }[] = [];
  const port: DashboardPort = {
    ...snapshotPort({ ...snapshot, kits: [first, second] }),
    listCallLog: async (kitId: string, cursor?: string | null) => {
      asked.push({ kitId, cursor });
      return log(kitId, cursor);
    },
  };
  return { port, asked, first, second };
}

function tile(label: string) {
  const tiles = screen.getByRole("region", { name: "At a glance" });
  return within(tiles).getByText(label).parentElement!;
}

/** `count` calls one minute apart, newest first, starting `startAgo` ms before now. */
function callsFrom(prefix: string, count: number, startAgo: number): CallLogEntry[] {
  const now = Date.now();
  return Array.from({ length: count }, (_, n) =>
    entry({ callId: `call_${prefix}${String(n).padStart(4, "0")}`, startedAt: now - startAgo - n * MINUTE, endedAt: now - startAgo - n * MINUTE + 30_000 }),
  );
}

describe("home page calls", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads later pages while they still reach today, so Calls today counts past the first page", async () => {
    // Keep every made-up call inside today, whatever time the test runs.
    const sinceMidnight = Date.now() - startOfToday();
    const spacing = Math.max(1, Math.floor(sinceMidnight / 200));
    const now = Date.now();
    const today = Array.from({ length: 80 }, (_, n) => entry({ callId: `call_t${n}`, startedAt: now - n * spacing, endedAt: now - n * spacing + 1 }));
    const older = entry({ callId: "call_old", startedAt: startOfToday() - 3 * 60 * MINUTE, endedAt: startOfToday() - 3 * 60 * MINUTE + 1000 });
    const { port, asked, second } = await homePort((kitId, cursor) => {
      if (kitId === second.kitId) return { ok: true, calls: [], nextCursor: null };
      if (!cursor) return { ok: true, calls: today.slice(0, 50), nextCursor: "page-2" };
      return { ok: true, calls: [...today.slice(50), older], nextCursor: "page-3" };
    });
    renderAt(port);
    expect(await within(await screen.findByRole("region", { name: "At a glance" })).findByText("80")).toBeInTheDocument();
    expect(tile("Calls today")).toHaveTextContent("Across all phones");
    // The second page reached yesterday, so the third is never asked for.
    expect(asked.filter((item) => item.kitId !== second.kitId).map((item) => item.cursor ?? null)).toEqual([null, "page-2"]);
  });

  it("says a phone's calls could not be loaded instead of showing it with no calls", async () => {
    // Noon today, so both made-up calls are today whenever the suite runs.
    vi.spyOn(Date, "now").mockReturnValue(startOfToday() + 12 * 60 * MINUTE);
    const { port, first, second } = await homePort((kitId) =>
      kitId === first.kitId
        ? { ok: false, message: "This Worker's database is not ready for the call log yet." }
        : { ok: true, calls: callsFrom("b", 2, MINUTE), nextCursor: null },
    );
    renderAt(port);
    expect(await screen.findByText(`Couldn't load calls for ${first.displayName}. Open the phone to try again.`)).toBeInTheDocument();
    const firstRow = screen.getByRole("article", { name: first.displayName });
    expect(within(firstRow).getByText("Couldn't load")).toBeInTheDocument();
    expect(within(firstRow).queryByText("No calls yet")).not.toBeInTheDocument();
    expect(within(screen.getByRole("article", { name: second.displayName })).queryByText("Couldn't load")).not.toBeInTheDocument();
    expect(tile("Calls today")).toHaveTextContent("2+");
    expect(tile("Calls today")).toHaveTextContent("Missing 1 phone that couldn't load");
  });

  it("shows no count at all when every phone's call log fails", async () => {
    const { port } = await homePort(() => {
      throw new Error("network");
    });
    renderAt(port);
    expect(await screen.findByText(/^Couldn't load calls for /)).toBeInTheDocument();
    expect(tile("Calls today")).toHaveTextContent("—");
    expect(tile("Calls today")).toHaveTextContent("Couldn't load calls");
    expect(screen.queryByText(/^No calls yet\. Calls show up here/)).not.toBeInTheDocument();
  });

  it("reads the call logs again when the dashboard refreshes, at most every 30 seconds", async () => {
    let calls: CallLogEntry[] = [];
    const { port, asked, first } = await homePort((kitId) => ({ ok: true, calls: kitId === first.kitId ? calls : [], nextCursor: null }));
    let reload: (() => Promise<unknown>) | null = null;
    function Probe() {
      reload = useDashboard().reload;
      return null;
    }
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    renderAt(port, "/", 0, <Probe />);
    expect(await screen.findByText(/^No calls yet\. Calls show up here/)).toBeInTheDocument();
    const reads = asked.length;
    calls = callsFrom("n", 1, MINUTE).map((call) => ({ ...call, startedAt: start - MINUTE, endedAt: start - MINUTE + 1000 }));
    // A refresh 10 seconds later does not read the call logs again.
    clock.mockReturnValue(start + 10_000);
    await act(async () => {
      await reload!();
    });
    expect(asked.length).toBe(reads);
    // One 30 seconds after the last read does.
    clock.mockReturnValue(start + RECENT_CALLS_REFRESH_MS + 1);
    await act(async () => {
      await reload!();
    });
    const recent = screen.getByRole("region", { name: "Recent calls" });
    expect(await within(recent).findByText(first.displayName)).toBeInTheDocument();
    expect(asked.length).toBeGreaterThan(reads);
    clock.mockRestore();
  });

  it("lets a slow read finish instead of starting over on a refresh", async () => {
    const finish: (() => void)[] = [];
    let slow = false;
    const { port, asked, first } = await homePort((kitId) => {
      const result: CallLogResult = { ok: true, calls: kitId === first.kitId && slow ? callsFrom("s", 1, MINUTE) : [], nextCursor: null };
      if (!slow) return result;
      return new Promise<CallLogResult>((resolve) => {
        finish.push(() => resolve(result));
      });
    });
    let reload: (() => Promise<unknown>) | null = null;
    function Probe() {
      reload = useDashboard().reload;
      return null;
    }
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    renderAt(port, "/", 0, <Probe />);
    expect(await screen.findByText(/^No calls yet\. Calls show up here/)).toBeInTheDocument();
    // The second read hangs on the Worker.
    slow = true;
    clock.mockReturnValue(start + RECENT_CALLS_REFRESH_MS + 1);
    await act(async () => {
      await reload!();
    });
    const pending = asked.length;
    // Another refresh 30 seconds later waits for it rather than asking again.
    clock.mockReturnValue(start + 2 * RECENT_CALLS_REFRESH_MS + 2);
    await act(async () => {
      await reload!();
    });
    expect(asked.length).toBe(pending);
    await act(async () => {
      for (const done of finish) done();
    });
    const recent = screen.getByRole("region", { name: "Recent calls" });
    expect(await within(recent).findByText(first.displayName)).toBeInTheDocument();
  });
});
