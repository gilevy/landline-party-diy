import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { setEventFeaturesForTest } from "@/config/event-features";
import type { DashboardPort } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { phonePort, sampleSnapshot, summaries } from "./call-support";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESK = "kit_desk_handset";

afterEach(() => setEventFeaturesForTest(null));

function sections() {
  return screen.getByRole("navigation", { name: "Desk Handset" });
}

function current(): string[] {
  return within(sections())
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "page")
    .map((link) => link.textContent ?? "");
}

/** A port that can do everything the phone card used to offer, for a phone that has connected. */
async function everythingPort(): Promise<DashboardPort> {
  const snapshot = await sampleSnapshot();
  const desk = {
    ...snapshot.kits[0]!,
    capture: { enabled: false, storesCalls: true },
    ai: { optedIn: false, configured: true },
    adultsOnly: false,
    link: "linked" as const,
  };
  const hall = { ...desk, kitId: "kit_hall_handset", displayName: "Hall Handset" };
  const adapter = new SamplePreviewAdapter();
  return {
    ...snapshotPort({
      ...snapshot,
      kits: [desk, hall],
      groups: [...snapshot.groups, { ...snapshot.groups[0]!, groupId: "group_spare", displayName: "Spare", kitCount: 0 }],
      kitRename: true,
      groupsEditable: true,
      groupRingAvailable: true,
      ringAvailable: true,
    }),
    listCallLog: async () => ({ ok: true as const, calls: [], nextCursor: null }),
    setCapture: async () => ({ ok: true as const, enabled: true, message: "Saved." }),
    setAiOptIn: async () => ({ ok: true as const, optedIn: true, message: "Saved." }),
    setAudience: async () => ({ ok: true as const, adultsOnly: true, message: "Saved." }),
    renameKit: async () => ({ ok: true as const, displayName: "Desk", unchanged: false, message: "Renamed." }),
    createKitSetupCode: async () => ({ ok: false as const, replaced: false, message: "unused" }),
    createGroup: adapter.createGroup?.bind(adapter),
    updateGroup: adapter.updateGroup?.bind(adapter),
    deleteGroup: adapter.deleteGroup?.bind(adapter),
    moveKitToGroup: adapter.moveKitToGroup?.bind(adapter),
    ringGroup: async () => ({ ok: true as const, outcome: "no_answer" as const, rang: [], skipped: [], retry: false, message: "unused" }),
  } as DashboardPort;
}

describe("a phone's section nav", () => {
  it("shows the phone's name, group, flow and status above Call log · Flow · Alarms · Settings", async () => {
    renderAt(new SamplePreviewAdapter(), `/phones/${DESK}`);
    expect(await screen.findByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    const snapshot = await sampleSnapshot();
    const desk = snapshot.kits[0]!;
    const flow = snapshot.flows.find((flow) => flow.flowId === desk.flowId)!.name;
    expect(screen.getByText(`${desk.groupDisplayName} group · ${flow}`)).toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();
    const links = within(sections()).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Call log", `/phones/${DESK}`],
      ["Flow", `/phones/${DESK}/flow`],
      ["Alarms", `/phones/${DESK}/alarms`],
      ["Settings", `/phones/${DESK}/settings`],
    ]);
    expect(current()).toEqual(["Call log"]);
    expect(screen.getByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
  });

  it("moves between sections with real links, and marks only the open one", async () => {
    const user = userEvent.setup();
    const view = renderAt(new SamplePreviewAdapter(), `/phones/${DESK}`);
    await screen.findByRole("heading", { name: "Call log", level: 2 });
    await user.click(within(sections()).getByRole("link", { name: "Flow" }));
    expect(view.router.state.location.pathname).toBe(`/phones/${DESK}/flow`);
    expect(await screen.findByText("Desk Handset · when someone picks up")).toBeInTheDocument();
    expect(current()).toEqual(["Flow"]);
    expect(screen.queryByRole("heading", { name: "Call log", level: 2 })).not.toBeInTheDocument();
    await user.click(within(sections()).getByRole("link", { name: "Settings" }));
    expect(view.router.state.location.pathname).toBe(`/phones/${DESK}/settings`);
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    expect(current()).toEqual(["Settings"]);
    await user.click(within(sections()).getByRole("link", { name: "Call log" }));
    expect(view.router.state.location.pathname).toBe(`/phones/${DESK}`);
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
    expect(current()).toEqual(["Call log"]);
    // The Dashboard nav keeps Phones marked as the place this page is in, and has no Calls link.
    const dashboard = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(dashboard).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
    expect(within(dashboard).queryByRole("link", { name: "Calls" })).not.toBeInTheDocument();
  });

  it("opens each section from its own address, as a reload would, trailing slash included", async () => {
    for (const [path, open] of [
      [`/phones/${DESK}/`, "Call log"],
      [`/phones/${DESK}/flow/`, "Flow"],
      [`/phones/${DESK}/settings/`, "Settings"],
    ] as const) {
      const view = renderAt(new SamplePreviewAdapter(), path);
      await screen.findByRole("heading", { name: "Desk Handset", level: 1 });
      expect(current()).toEqual([open]);
      view.unmount();
    }
  });

  it("shows a flow note from the navigation that brought it, and drops it on the next one", async () => {
    const user = userEvent.setup();
    const view = renderAt(new SamplePreviewAdapter(), `/phones/${DESK}`);
    await screen.findByRole("heading", { name: "Call log", level: 2 });
    await act(() => view.router.navigate(`/phones/${DESK}/flow`, { state: { flowToast: "Desk Handset now has its own flow." } }));
    expect(await screen.findByText("Desk Handset now has its own flow.")).toBeInTheDocument();
    await user.click(within(sections()).getByRole("link", { name: "Settings" }));
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByText("Desk Handset now has its own flow.")).not.toBeInTheDocument();
  });

  it("keeps the flow preview and step editor under the Flow address, outside the section nav", async () => {
    const preview = renderAt(new SamplePreviewAdapter(), `/phones/${DESK}/flow/preview`);
    await waitFor(() => expect(document.querySelector(".content")?.textContent).toMatch(/\S/));
    expect(screen.queryByRole("navigation", { name: "Desk Handset" })).not.toBeInTheDocument();
    preview.unmount();
    renderAt(new SamplePreviewAdapter(), `/phones/${DESK}/flow/steps/agent_entry`);
    expect(await screen.findByLabelText("Step label")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Desk Handset" })).not.toBeInTheDocument();
  });

  it("says a phone that is not loaded is not in this household, with no section nav", async () => {
    renderAt(new SamplePreviewAdapter(), "/phones/kit_not_loaded/settings");
    expect(await screen.findByRole("heading", { name: "Phone not in this household" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings" })).not.toBeInTheDocument();
  });
});

describe("old links", () => {
  it("sends /phones/:kitId/calls to the call log", async () => {
    const view = renderAt(new SamplePreviewAdapter(), `/phones/${DESK}/calls`);
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/phones/${DESK}`));
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
  });

  it("sends an old link to a control on the phone card to that control in Settings", async () => {
    for (const hash of [`#capture-panel-${DESK}`, `#phone-settings-${DESK}`]) {
      const view = renderAt(new SamplePreviewAdapter(), `/phones/${DESK}${hash}`);
      await waitFor(() => expect(view.router.state.location.pathname).toBe(`/phones/${DESK}/settings`));
      expect(view.router.state.location.hash).toBe(hash);
      expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
      // The control the old link named is scrolled to and focused, as the card used to do.
      await waitFor(() => expect(document.activeElement?.id).toBe(hash.slice(1)));
      view.unmount();
    }
  });

  it("sends /calls to the phones list when there is more than one phone", async () => {
    const view = renderAt(new SamplePreviewAdapter({ scenario: "shared" }), "/calls");
    await waitFor(() => expect(view.router.state.location.pathname).toBe("/"));
    expect(await screen.findByRole("heading", { name: "Phones", level: 1 })).toBeInTheDocument();
  });

  it("still sends an old flow address to that phone's Flow section", async () => {
    const snapshot = await sampleSnapshot();
    const view = renderAt(snapshotPort(snapshot), `/flows/${snapshot.kits[0]!.flowId}`);
    await waitFor(() => expect(view.router.state.location.pathname).toBe(`/phones/${DESK}/flow`));
    expect(await screen.findByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    expect(current()).toEqual(["Flow"]);
  });
});

describe("a phone's Settings", () => {
  it("holds every control that was on the phone card, and the call log holds none of them", async () => {
    setEventFeaturesForTest(true);
    const port = await everythingPort();
    const controls = [
      { role: "button", name: "Rename Desk Handset" },
      { role: "button", name: "Move Desk Handset to another group" },
      { role: "button", name: "Re-link Desk Handset" },
      { role: "checkbox", name: "Only adults use this phone" },
      { role: "button", name: "Turn AI calls on" },
      { role: "button", name: "Turn recording on" },
      { role: "button", name: "Copy flow from Desk Handset" },
      { role: "button", name: /^Ring group / },
      { role: "button", name: /^Edit group / },
      { role: "button", name: "+ New group" },
    ] as const;
    const view = renderAt(port, `/phones/${DESK}/settings`);
    await screen.findByRole("article", { name: "Desk Handset" });
    for (const control of controls) expect(screen.getAllByRole(control.role, { name: control.name }).length).toBeGreaterThan(0);
    expect(screen.getByText("Technical details")).toBeInTheDocument();
    view.unmount();

    renderAt(port, `/phones/${DESK}`);
    await screen.findByRole("heading", { name: "Call log", level: 2 });
    for (const control of controls) expect(screen.queryByRole(control.role, { name: control.name })).not.toBeInTheDocument();
    expect(screen.queryByText("Technical details")).not.toBeInTheDocument();
  });

  it("asks for the provider-terms tick and the notice tick before switching AI calls or recording on", async () => {
    const user = userEvent.setup();
    renderAt(await everythingPort(), `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Turn AI calls on" }));
    const ai = await screen.findByRole("dialog", { name: "Turn AI calls on for Desk Handset?" });
    const terms = within(ai).getByRole("checkbox", { name: "I’ve checked my AI provider’s terms for the people who use this phone." });
    expect(within(ai).getByRole("button", { name: "Turn on AI calls" })).toBeDisabled();
    await user.click(terms);
    expect(within(ai).getByRole("button", { name: "Turn on AI calls" })).toBeEnabled();
    await user.click(within(ai).getByRole("button", { name: "Keep AI calls off" }));
    await user.click(screen.getByRole("button", { name: "Turn recording on" }));
    const recording = await screen.findByRole("dialog", { name: "Record calls on Desk Handset?" });
    const notice = within(recording).getByRole("checkbox", { name: "I’ve put the notice next to this phone." });
    expect(within(recording).getByRole("button", { name: "Turn on recording" })).toBeDisabled();
    await user.click(notice);
    expect(within(recording).getByRole("button", { name: "Turn on recording" })).toBeEnabled();
  });

  it("has Copy, Clear copied and Paste flow on Settings", async () => {
    const user = userEvent.setup();
    const view = renderAt(new SamplePreviewAdapter({ scenario: "shared" }), `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    expect(screen.getByRole("button", { name: "Clear copied flow from Desk Handset" })).toBeInTheDocument();
    await act(() => view.router.navigate("/phones/kit_hall_handset/settings"));
    expect(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" })).toBeInTheDocument();
    await act(() => view.router.navigate("/phones/kit_hall_handset"));
    await screen.findByRole("heading", { name: "Call log", level: 2 });
    expect(screen.queryByRole("button", { name: /^Paste flow/ })).not.toBeInTheDocument();
  });

  it("has the setup code step for a phone that has never connected, and the call log links to it", async () => {
    const user = userEvent.setup();
    const port = await everythingPort();
    const read = await port.read();
    if (!read.ok) throw new Error("read");
    const never = {
      ...port,
      read: async () => ({
        ...read,
        snapshot: { ...read.snapshot, kits: read.snapshot.kits.map((kit) => (kit.kitId === DESK ? { ...kit, link: "never_linked" as const } : kit)) },
      }),
    };
    renderAt(never, `/phones/${DESK}`);
    await screen.findByRole("heading", { name: "Call log", level: 2 });
    expect(screen.queryByRole("button", { name: "Create setup code for Desk Handset" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Set it up in Settings" }));
    expect(await screen.findByRole("button", { name: "Create setup code for Desk Handset" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Set it up in Settings" })).not.toBeInTheDocument();
  });

  it("puts Change flow on Flow, not on Settings or the call log", async () => {
    const port = await everythingPort();
    const view = renderAt(port, `/phones/${DESK}/flow`);
    expect(await screen.findByRole("button", { name: "Change flow" })).toBeInTheDocument();
    view.unmount();
    for (const path of [`/phones/${DESK}/settings`, `/phones/${DESK}`]) {
      const other = renderAt(port, path);
      await screen.findByRole("heading", { name: "Desk Handset", level: 1 });
      expect(screen.queryByRole("button", { name: "Change flow" })).not.toBeInTheDocument();
      other.unmount();
    }
  });

  it("scrolls the recording switch into view from the call log's link", async () => {
    const user = userEvent.setup();
    const { port, kitId, path } = await phonePort({ enabled: false, storesCalls: true }, summaries(1));
    const view = renderAt(port, path);
    await user.click(await screen.findByRole("link", { name: "Change in Settings" }));
    await waitFor(() => expect(document.getElementById(`capture-panel-${kitId}`)).toHaveFocus());
    expect(current()).toEqual(["Settings"]);
    await act(() => view.router.navigate(-1));
    expect(await screen.findByRole("heading", { name: "Call log", level: 2 })).toBeInTheDocument();
  });
});

describe("at phone width", () => {
  const css = readFileSync(join(root, "src/styles.css"), "utf8");
  const phone = css.slice(css.indexOf("/* Phone width: the section nav is three equal buttons"));
  const rule = (selector: string) => {
    const start = phone.indexOf(`  ${selector} {`);
    expect(start, selector).toBeGreaterThan(-1);
    return phone.slice(start, phone.indexOf("}", start));
  };

  it("makes the section nav four equal buttons", async () => {
    expect(phone).toMatch(/^\/\*[^*]*\*\/\n@media \(max-width: 700px\) \{/);
    expect(rule(".phone-sections")).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(rule(".phone-section")).toContain("text-align: center");
    renderAt(new SamplePreviewAdapter(), `/phones/${DESK}`);
    await screen.findByRole("heading", { name: "Desk Handset", level: 1 });
    expect(sections()).toHaveClass("phone-sections");
    const links = within(sections()).getAllByRole("link");
    expect(links).toHaveLength(4);
    for (const link of links) expect(link).toHaveClass("phone-section");
  });

  it("turns each call into a card, with the column heads hidden", async () => {
    expect(rule(".call-table-head")).toContain("display: none");
    expect(rule(".call-row")).toContain("border-radius: 14px");
    expect(rule(".call-rows")).toContain("flex-direction: column");
    const { port, path } = await phonePort({ enabled: true, storesCalls: true }, summaries(2));
    renderAt(port, path);
    const rows = within(await screen.findByRole("list", { name: "Call log" })).getAllByRole("listitem");
    for (const row of rows) {
      expect(row).toHaveClass("call-row");
      expect(row.querySelector(".call-row-main .call-when")).not.toBeNull();
      expect(row.querySelector(".call-row-main .call-rec")).not.toBeNull();
    }
  });
});
