import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { EXPORT_LIMITS } from "../../shared/contracts/capture";
import { setEventFeaturesForTest } from "@/config/event-features";
import type { CallLogEntry, DashboardSnapshot } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

async function sample(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

const call = (otherParty: string | null): CallLogEntry => ({
  callId: "call_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  startedAt: Date.UTC(2026, 10, 17, 16, 12),
  endedAt: Date.UTC(2026, 10, 17, 16, 14),
  durationMs: 120_000,
  direction: "in",
  kind: "phone",
  otherParty,
  outcome: "answered",
  recording: false,
});

describe("Quiet Bill calls", () => {
  it("keeps each phone's call log when the event flag is off, with no Calls link", async () => {
    setEventFeaturesForTest(false);
    renderAt(new SamplePreviewAdapter(), "/phones/kit_desk_handset");
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Call log" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("link", { name: "Calls" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Calls are off on this dashboard/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
  });

  it("masks a long number to the last four and names the zip cap", async () => {
    setEventFeaturesForTest(true);
    const snapshot = await sample();
    const recorded = { ...call("5551234567"), recording: true };
    const port = {
      ...snapshotPort({
        ...snapshot,
        kits: snapshot.kits.map((kit, index) => (index === 0 ? { ...kit, capture: { enabled: true, storesCalls: true } } : kit)),
      }),
      listCallLog: async () => ({ ok: true as const, calls: [recorded], nextCursor: null }),
      downloadCall: async () => ({ ok: false as const, message: "unused" }),
      downloadCalls: async () => ({ ok: false as const, message: "unused" }),
      listCalls: async () => ({
        ok: true as const,
        recording: true,
        calls: [{ callId: recorded.callId, startedAt: recorded.startedAt, durationMs: recorded.durationMs, expiresAt: recorded.startedAt + 30 * 86_400_000 }],
      }),
    };
    renderAt(port, "/phones/kit_desk_handset");
    expect(await screen.findByText(new RegExp(`at most ${EXPORT_LIMITS.maxCallsPerZip} calls: audio\\.wav and, when the call has one, transcript\\.json`))).toBeInTheDocument();
    expect(screen.getByText(/Recordings are kept 30 days\./)).toBeInTheDocument();
    const row = within(await screen.findByRole("list", { name: "Call log" })).getByRole("listitem");
    expect(row).toHaveTextContent("•••");
    expect(row).toHaveTextContent("ending 4567");
    expect(row).toHaveAttribute("aria-label", expect.stringContaining("ending 4567"));
    expect(row.getAttribute("aria-label")).not.toContain("•••");
    expect(row.querySelector("[aria-hidden='true']")).toHaveTextContent("•••");
    expect(screen.queryByText("5551234567")).not.toBeInTheDocument();
    const download = await within(row).findByRole("button", { name: /^Download / });
    expect(download.getAttribute("aria-label")).not.toContain("•••");
    expect(download.getAttribute("aria-label")).not.toContain("555");
  });

  it("masks a last-four the Worker already sent, and a punctuated number, the same way", async () => {
    setEventFeaturesForTest(true);
    const snapshot = await sample();
    const parties = ["4567", "+1 (555) 123-4567", "tel:alice", "Front Room", "12", "", "Room 12345", "911", null];
    const port = {
      ...snapshotPort({
        ...snapshot,
        kits: snapshot.kits.map((kit, index) => (index === 0 ? { ...kit, capture: { enabled: true, storesCalls: true } } : kit)),
      }),
      listCallLog: async () => ({
        ok: true as const,
        calls: parties.map((otherParty, index) => ({ ...call(otherParty), callId: `call_${"ab".repeat(16).slice(0, 31)}${index}` })),
        nextCursor: null,
      }),
    };
    renderAt(port, "/phones/kit_desk_handset");
    const rows = within(await screen.findByRole("list", { name: "Call log" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("ending 4567");
    expect(rows[1]).toHaveTextContent("ending 4567");
    expect(rows[1]).not.toHaveTextContent("555");
    expect(rows[2]).toHaveTextContent("Unknown");
    expect(rows[3]).toHaveTextContent("Front Room");
    expect(rows[4]).toHaveTextContent("Unknown");
    expect(rows[5]).toHaveTextContent("Unknown");
    expect(rows[6]).toHaveTextContent("ending 2345");
    expect(rows[6]).not.toHaveTextContent("12345");
    expect(rows[7]).toHaveTextContent("Unknown");
    expect(rows[8]).toHaveTextContent("Unknown");
  });

  it("does not link to the recording switch when this dashboard cannot save it", async () => {
    setEventFeaturesForTest(true);
    const snapshot = await sample();
    const kits = snapshot.kits.map((kit, index) => (index === 0 ? { ...kit, capture: { enabled: false, storesCalls: true } } : kit));
    renderAt(snapshotPort({ ...snapshot, kits }), "/phones/kit_desk_handset");
    expect(await screen.findByText(/Recordings are kept 30 days\./)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Change in Settings" })).not.toBeInTheDocument();
    expect(screen.queryByText(/written notice/)).not.toBeInTheDocument();
  });

  it("sends the old Calls address to a phone's call log, or to the phones list", async () => {
    setEventFeaturesForTest(true);
    const user = userEvent.setup();
    const snapshot = await sample();
    const hanging = { ...snapshotPort(snapshot), read: () => new Promise<never>(() => undefined) };
    const loading = renderAt(hanging, "/calls");
    expect(await screen.findByText("Loading your phones…")).toBeInTheDocument();
    loading.unmount();

    const failed = {
      ...snapshotPort(snapshot),
      read: async () => ({ ok: false as const, error: "adapter_failed" as const, message: "The Worker did not answer." }),
    };
    const error = renderAt(failed, "/calls");
    await waitFor(() => expect(error.router.state.location.pathname).toBe("/"));
    error.unmount();

    const empty = renderAt(snapshotPort({ ...snapshot, kits: [] }), "/calls");
    await waitFor(() => expect(empty.router.state.location.pathname).toBe("/"));
    empty.unmount();

    // One phone: its call log.
    const one = renderAt(snapshotPort({ ...snapshot, kits: [snapshot.kits[0]!] }), "/calls/");
    await waitFor(() => expect(one.router.state.location.pathname).toBe(`/phones/${snapshot.kits[0]!.kitId}`));
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
    one.unmount();

    // Several phones: the list, unless the address names one.
    const kits = [...snapshot.kits, { ...snapshot.kits[0]!, kitId: "kit_other_handset", displayName: "Kitchen" }];
    const several = renderAt(snapshotPort({ ...snapshot, kits }), "/calls");
    await waitFor(() => expect(several.router.state.location.pathname).toBe("/"));
    several.unmount();
    const named = renderAt(snapshotPort({ ...snapshot, kits }), "/calls?phone=kit_other_handset");
    await waitFor(() => expect(named.router.state.location.pathname).toBe("/phones/kit_other_handset"));
    expect(await screen.findByRole("heading", { name: "Kitchen", level: 1 })).toBeInTheDocument();
    const unknown = renderAt(snapshotPort({ ...snapshot, kits }), "/calls?phone=kit_not_loaded");
    await waitFor(() => expect(unknown.router.state.location.pathname).toBe("/"));
    named.unmount();
    unknown.unmount();

    // The recording line links to the switch in Settings, and an old link to the card's switch lands there too.
    const stored = snapshot.kits[0]!;
    const off = {
      ...snapshotPort({
        ...snapshot,
        kits: [{ ...stored, capture: { enabled: false, storesCalls: true } }],
      }),
      setCapture: async () => ({ ok: true as const, enabled: false, message: "Saved." }),
    };
    const view = renderAt(off, "/calls");
    await user.click(await screen.findByRole("link", { name: "Change in Settings" }));
    await waitFor(() => expect(document.getElementById(`capture-panel-${stored.kitId}`)).toHaveFocus());
    expect(view.router.state.location.pathname).toBe(`/phones/${stored.kitId}/settings`);
    await act(() => view.router.navigate(`/phones/${stored.kitId}#capture-panel-${stored.kitId}`));
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/phones/${stored.kitId}/settings`));
    expect(view.router.state.location.hash).toBe(`#capture-panel-${stored.kitId}`);
    await waitFor(() => expect(document.getElementById(`capture-panel-${stored.kitId}`)).toHaveFocus());
  });
});
