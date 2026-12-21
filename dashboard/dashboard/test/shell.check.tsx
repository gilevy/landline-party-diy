import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import allSteps from "../../fixtures/adult/all-steps-schema.json";
import { buildReadiness, initialKitState } from "../../shared/contracts/index";
import { validateFlow } from "../../shared/schema/flow";
import { declaredPairsFromCapability } from "@/port/models";
import type { AudienceResult, DashboardSnapshot, KitMachineState, KitRow } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { expectNoOperatorHangup, failurePort, snapshotPort } from "./support";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";

async function sampleSnapshot(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("capability navigation and direct routes", () => {
  it("hides chats and denies the direct route when capture is unavailable", async () => {
    renderAt(new UnconfiguredAdapter(), "/chats");
    expect(await screen.findByRole("heading", { name: "Chats unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Chats" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Phones" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
    expect(screen.queryByText(/transcript excerpt/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/api key/i)).not.toBeInTheDocument();
  });

  it("keeps chats hidden for the contract sample and shows the agent-first kit", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter());
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Chats" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Desk Handset" })).toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
    expect(screen.getByText(/Sample preview/)).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Desk Handset" }));
    await user.click(await screen.findByRole("link", { name: "Settings" }));
    expect(await screen.findByText("Offline")).toBeInTheDocument();
    expect(screen.getAllByText(/never observed/i)).toHaveLength(1);
    const card = screen.getByRole("article", { name: "Desk Handset" });
    // IdText splits an id into spans so it can wrap at underscores; match the whole id on its wrapper.
    const id = (value: string) => within(card).getByText((_, el) => el?.classList.contains("id") === true && el.textContent === value);
    expect(id("kit_desk_handset")).not.toBeVisible();
    await user.click(within(card).getByText("Technical details"));
    for (const value of ["kit_desk_handset", "group_front_room", "flow_agent_first_desk", "agent_entry"]) {
      expect(id(value)).toBeVisible();
    }
    expect(within(card).getByText("Revision 1")).toBeVisible();
    // Quiet Bill v9: no per-phone Ring. That route rings the first idle phone in the group.
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Ringing")).not.toBeInTheDocument();
  });

  it("tells the user how to add a phone only when the dashboard loaded and there are none", async () => {
    const snapshot = await sampleSnapshot();
    const createKit = async () => ({ ok: false as const, error: "adapter_failed" as const, message: "unused" });
    const empty = renderAt({ ...snapshotPort({ ...snapshot, kits: [], kitCreation: true }), createKit });
    expect(await screen.findByText("No phones yet. Use Add a phone, then link your kit to it with its setup code.")).toBeInTheDocument();
    empty.unmount();
    const createGroup = async () => ({ ok: false as const, error: "adapter_failed" as const, message: "unused" });
    const noGroup = renderAt({
      ...snapshotPort({ ...snapshot, kits: [], groups: [], kitCreation: true, groupsEditable: true }),
      createKit,
      createGroup,
    });
    expect(await screen.findByText("No phones yet. Make a group with + New group, then use Add a phone.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ New group" })).toBeInTheDocument();
    noGroup.unmount();
    // No + New group on this port, so the line does not point at it.
    const noCreateGroup = renderAt({ ...snapshotPort({ ...snapshot, kits: [], groups: [], kitCreation: true, groupsEditable: true }), createKit });
    expect(await screen.findByText("No phones yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New group" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Make a group/)).not.toBeInTheDocument();
    noCreateGroup.unmount();
    // The method is present, but + New group stays hidden until groups are editable.
    const notEditable = renderAt({
      ...snapshotPort({ ...snapshot, kits: [], groups: [], kitCreation: true, groupsEditable: false }),
      createKit,
      createGroup,
    });
    expect(await screen.findByText("No phones yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New group" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Make a group/)).not.toBeInTheDocument();
    notEditable.unmount();
    // A group exists, but nothing is published, and Add a phone refuses without one.
    const noFlow = renderAt({ ...snapshotPort({ ...snapshot, kits: [], flows: [], kitCreation: true }), createKit });
    expect(await screen.findByText("No phones yet. There is no published flow for a phone to use yet.")).toBeInTheDocument();
    noFlow.unmount();
    // No flow is checked first, even when there is also no group and + New group could be shown.
    const neither = renderAt({
      ...snapshotPort({ ...snapshot, kits: [], groups: [], flows: [], kitCreation: true, groupsEditable: true }),
      createKit,
      createGroup,
    });
    expect(await screen.findByText("No phones yet. There is no published flow for a phone to use yet.")).toBeInTheDocument();
    expect(screen.queryByText(/Make a group/)).not.toBeInTheDocument();
    neither.unmount();
    // A Worker that cannot add phones: the line does not point at the disabled button.
    const tooOld = renderAt(snapshotPort({ ...snapshot, kits: [], kitCreation: false }));
    expect(await screen.findByText("No phones yet.")).toBeInTheDocument();
    expect(screen.queryByText(/Use Add a phone/)).not.toBeInTheDocument();
    tooOld.unmount();
    renderAt(failurePort({ ok: false, error: "adapter_failed", message: "The adapter failed while reading." }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The adapter failed while reading.");
    expect(screen.queryByText(/No phones yet/)).not.toBeInTheDocument();
  });

  it("keeps chats closed when the adapter flag is set but capture is not implemented", async () => {
    const snapshot = await sampleSnapshot();
    renderAt(snapshotPort({ ...snapshot, chatsAvailable: true }), "/chats");
    expect(await screen.findByRole("heading", { name: "Chats unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Chats" })).not.toBeInTheDocument();
    expect(screen.queryByText(/excerpt/i)).not.toBeInTheDocument();
  });

  it("denies direct chats access for the sample preview", async () => {
    renderAt(new SamplePreviewAdapter(), "/chats");
    expect(await screen.findByRole("heading", { name: "Chats unavailable" })).toBeInTheDocument();
    expect(screen.getByText(/Direct access is denied/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Chats" })).not.toBeInTheDocument();
  });
});

describe("configured, opted in, and readiness", () => {
  it("shows configuration separately from consent and does not claim ready", async () => {
    const snapshot = await sampleSnapshot();
    const readiness = buildReadiness({
      secretPresent: true,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
    });
    renderAt(
      snapshotPort({
        ...snapshot,
        readiness,
        capability: readiness.capability,
        declaredPairs: declaredPairsFromCapability(readiness.capability),
      }),
    );
    const check = (label: string) => screen.getByText(label, { selector: "strong" }).closest("li");
    expect(await screen.findByRole("row", { name: /^Public AI opt-in/ })).toBeInTheDocument();
    expect(check("Server configured")).toHaveTextContent("Yes");
    expect(check("AI consent")).toHaveTextContent("No");
    expect(check("Hardware ready")).toHaveTextContent("No");
    expect(check("Live provider verified")).toHaveTextContent("No");
    // The four setup checks are listed once, not repeated in the table below them.
    for (const name of [/^Server configured/, /^Opted in/, /^Hardware ready/, /^Live provider proof/]) {
      expect(screen.queryByRole("row", { name })).not.toBeInTheDocument();
    }
    expect(screen.getByRole("row", { name: /^Public AI opt-in/ })).toHaveTextContent("No");
    expect(screen.getByRole("row", { name: /^Configured is consent/ })).toHaveTextContent("No");
    expect(screen.getByRole("row", { name: /^Deployed/ })).toHaveTextContent("No");
    expect(screen.getByRole("row", { name: /^Emergency ready/ })).toHaveTextContent("No");
    expect(screen.getByRole("region", { name: "Connection & setup" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Connection & setup", level: 2 })).toBeInTheDocument();
    expect(screen.getByText("Not call-ready. 3 of 4 setup checks report no.")).toBeInTheDocument();
    expect(document.querySelector("[data-call-ready='true']")).toBeNull();
    expect(document.body.textContent).toContain("ata_and_pstn_emergency_provisioning_unproven");
  });

  it("derives the setup summary from the four checks and never claims call-ready, even when all report yes", async () => {
    const snapshot = await sampleSnapshot();
    renderAt(
      snapshotPort({
        ...snapshot,
        capability: { ...snapshot.capability, configured: true, optedIn: true },
        // The v0 contract types both as literal false. The cast stands in for a later contract that can report yes.
        readiness: { ...snapshot.readiness, hardwareReady: true, liveProviderProof: true } as unknown as typeof snapshot.readiness,
      }),
    );
    expect(await screen.findByText("Not call-ready. All 4 setup checks report yes; this is not a call test.")).toBeInTheDocument();
    expect(screen.getByText(/^Not call-ready\./)).toBeInTheDocument();
    expect(document.querySelector("[data-call-ready='true']")).toBeNull();
  });

  it("says a pickup is refused when the phone starts on an agent and its AI switch is off or unconfigured", async () => {
    const snapshot = await sampleSnapshot();
    const withAi = (ai: { optedIn: boolean; configured: boolean }) => ({
      ...snapshotPort({ ...snapshot, kits: snapshot.kits.map((kit) => ({ ...kit, ai })) }),
      setAiOptIn: async () => ({ ok: false as const, optedIn: ai.optedIn, message: "not changed" }),
    });
    const off = renderAt(withAi({ optedIn: false, configured: true }), "/phones/kit_desk_handset/settings");
    expect(await screen.findByText("AI calls are off for this phone, so a pickup is refused.")).toBeInTheDocument();
    off.unmount();
    const unconfigured = renderAt(withAi({ optedIn: true, configured: false }), "/phones/kit_desk_handset/settings");
    expect(await screen.findByText("AI is not set up on the server yet, so a pickup is refused.")).toBeInTheDocument();
    unconfigured.unmount();
    renderAt(withAi({ optedIn: true, configured: true }), "/phones/kit_desk_handset/settings");
    expect(await screen.findByText("Start a conversation with an AI")).toBeInTheDocument();
    expect(screen.queryByText(/so a pickup is refused/)).not.toBeInTheDocument();
  });

  it("opens a phone's flow from its name, keeps the phone in view through the step editor, and returns to Phones", async () => {
    const user = userEvent.setup();
    const snapshot = await sampleSnapshot();
    const first = snapshot.kits[0]!;
    const port = snapshotPort({ ...snapshot, kits: [first, { ...first, kitId: "kit_second_handset", displayName: "Second Handset" }] });
    const view = renderAt(port);
    const name = await screen.findByRole("link", { name: first.displayName });
    expect(name).toHaveAttribute("href", `/phones/${first.kitId}`);
    await user.click(name);
    expect(await screen.findByRole("heading", { name: first.displayName, level: 1 })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Flow" }));
    expect(await screen.findByText(`${first.displayName} · when someone picks up`)).toBeInTheDocument();
    expect(screen.getByText("Shared with Second Handset")).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(nav).getByRole("link", { name: "Phones" })).toHaveClass("active");
    expect(within(nav).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
    expect(within(nav).getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
    const steps = screen.getByRole("list", { name: "Flow steps" });
    const about = screen.getByText("About this flow");
    expect(steps.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const edit = within(steps).getAllByRole("link", { name: /^Edit / })[0]!;
    expect(edit.getAttribute("href")).toBe(`/phones/${first.kitId}/flow/steps/${edit.getAttribute("href")?.split("/").pop()}`);
    await user.click(edit);
    await screen.findByLabelText("Step label");
    expect(screen.getByText(new RegExp(`^${first.displayName} · .* · revision ${first.revision} · step`))).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Dashboard" })).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
    expect(within(screen.getByRole("navigation", { name: "Dashboard" })).getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: first.displayName, level: 1 })).toBeInTheDocument();
    await user.click(within(screen.getByRole("main")).getByRole("link", { name: "‹ Phones" }));
    expect(await screen.findByRole("heading", { name: "Phones" })).toBeInTheDocument();
    view.unmount();
  });

  it("ignores a phone in the address that is not loaded or does not use that flow", async () => {
    const snapshot = await sampleSnapshot();
    const first = snapshot.kits[0]!;
    renderAt(snapshotPort(snapshot), `/flows/${first.flowId}?phone=kit_not_loaded`);
    expect(await screen.findByText(`${first.displayName} · when someone picks up`)).toBeInTheDocument();
    expect(screen.queryByText("Edit phone flow")).not.toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(nav).getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
    expect(within(nav).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
  });

  it("opens the Flows page at /flows and keeps a step editor inside Phones", async () => {
    const nav = () => screen.getByRole("navigation", { name: "Dashboard" });
    const list = renderAt(new SamplePreviewAdapter(), "/flows");
    expect(await screen.findByRole("heading", { name: "Flows", level: 1 })).toBeInTheDocument();
    expect(within(nav()).getByRole("link", { name: "Flows" })).toHaveAttribute("aria-current", "page");
    expect(within(nav()).getByRole("link", { name: "Phones" })).not.toHaveAttribute("aria-current");
    list.unmount();

    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk/steps/agent_entry");
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    expect(within(nav()).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
    expect(within(nav()).getByRole("link", { name: "Phones" })).toHaveClass("active");
  });

  it("marks Phones as the current page when the address is //", async () => {
    renderAt(new SamplePreviewAdapter(), "//");
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(nav).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Phones" })).toHaveClass("active");
    expect(within(nav).getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
  });

  it("opens the Flows page at /flows/", async () => {
    renderAt(new SamplePreviewAdapter(), "/flows/");
    expect(await screen.findByRole("heading", { name: "Flows", level: 1 })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(nav).getByRole("link", { name: "Flows" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Phones" })).not.toHaveAttribute("aria-current");
  });

  it("names every phone on a shared flow when it was not opened from one phone", async () => {
    const snapshot = await sampleSnapshot();
    const first = snapshot.kits[0]!;
    const names = [first.displayName, "Second Handset", "Third Handset"];
    renderAt(
      snapshotPort({
        ...snapshot,
        kits: names.map((displayName, index) => ({
          ...first,
          kitId: index === 0 ? first.kitId : `kit_handset_${index}`,
          displayName,
        })),
      }),
      `/phones/${first.kitId}/flow`,
    );
    expect(await screen.findByText("Shared with 2 other phones")).toBeInTheDocument();
    expect(screen.queryByText(/also reaches/)).not.toBeInTheDocument();
  });

  it("says on the phone card when its flow is shared with other phones", async () => {
    const snapshot = await sampleSnapshot();
    const first = snapshot.kits[0]!;
    const solo = renderAt(snapshotPort(snapshot));
    expect(await screen.findByRole("link", { name: first.displayName })).toBeInTheDocument();
    expect(screen.queryByText("Shared")).not.toBeInTheDocument();
    solo.unmount();
    renderAt(snapshotPort({ ...snapshot, kits: [first, { ...first, kitId: "kit_second_handset", displayName: "Second Handset" }] }));
    expect(await screen.findAllByText("Shared")).toHaveLength(2);
  });
});

describe("unknown is not idle", () => {
  it("renders unknown, idle, and offline as different states", async () => {
    const snapshot = await sampleSnapshot();
    const base = snapshot.kits[0];
    if (!base) throw new Error("missing kit");
    const kits: KitRow[] = [
      { ...base },
      {
        ...base,
        kitId: "kit_status_fresh",
        displayName: "Fresh observation sample",
      },
      {
        ...base,
        kitId: "kit_status_stale",
        displayName: "Stale observation sample",
      },
    ];
    const presenceByKitId: DashboardSnapshot["presenceByKitId"] = {
      kit_desk_handset: { ...initialKitState(), status: "unknown", presence: "never_observed" },
      kit_status_fresh: { ...initialKitState(), status: "idle", presence: "fresh" },
      kit_status_stale: { ...initialKitState(), status: "offline", presence: "stale" },
    };
    renderAt(
      snapshotPort({
        ...snapshot,
        kits,
        presenceByKitId,
        groups: snapshot.groups.map((group) => ({ ...group, kitCount: kits.length })),
      }),
    );
    expect(await screen.findByText("Online")).toBeInTheDocument();
    expect(screen.getAllByText("Offline")).toHaveLength(2);
    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
    expect(screen.queryByText("Unknown")).not.toBeInTheDocument();
    expect(screen.queryByText(/Presence never observed/)).not.toBeInTheDocument();
  });
});

describe("empty, unsupported, and failed adapters", () => {
  it("does not show a phone assignment when the adapter is unconfigured, unsupported, missing, or failed", async () => {
    const cases: Array<{ path?: string; failure: PortFailure }> = [
      {
        failure: {
          ok: false,
          error: "unsupported",
          message: "This capability is unsupported. No other realtime provider is offered.",
        },
      },
      {
        failure: {
          ok: false,
          error: "missing_capability",
          message: "No capability was declared. There is nothing to configure.",
        },
      },
      {
        failure: {
          ok: false,
          error: "adapter_failed",
          message: "The dashboard adapter failed. No phone assignment, flow save, or call is shown as successful.",
        },
      },
    ];
    for (const item of cases) {
      const view = renderAt(failurePort(item.failure));
      expect(await screen.findByText(item.failure.message)).toBeInTheDocument();
      expect(screen.queryByText("Desk Handset")).not.toBeInTheDocument();
      expect(screen.queryByText(/Kept in this preview/)).not.toBeInTheDocument();
      expect(screen.queryByText("In call")).not.toBeInTheDocument();
      view.unmount();
    }
  });
});

describe("agent-first flow", () => {
  it("starts on the agent step with no menu ahead of it", async () => {
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk");
    expect(await screen.findByRole("heading", { name: "Agent first desk" })).toBeInTheDocument();
    const flowPill = screen.getByText((_, node) => node?.classList.contains("pill") === true && (node.textContent ?? "").includes("revision 1"));
    expect(flowPill.textContent).toMatch(/desk\s·\srevision 1/);
    expect(screen.getByText(/No greeting, menu, or gather step comes before the agent/)).toBeInTheDocument();
    const steps = screen.getByRole("list", { name: "Flow steps" });
    expect(within(steps).getByText("Agent")).toBeInTheDocument();
    expect(within(steps).queryByText("Play")).not.toBeInTheDocument();
    expect(within(steps).queryByText("Gather")).not.toBeInTheDocument();
    expect(within(steps).queryByText("Branch")).not.toBeInTheDocument();
    expect(document.body.textContent ?? "").toContain("flow_agent_first_desk");
    expect(screen.getByText(/revision 1/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add step" })).toBeDisabled();
    expect(document.body.textContent).toContain("Play");
    expect(document.body.textContent).toContain("schema_only");
    // REV-r1-A-5 = B-1: the v1 edit list sits under its own heading, apart from future scope.
    const editable = screen.getByRole("region", { name: "Editable in v1" });
    expect(editable).toHaveTextContent("Agent — schema_only — label, and the agent prompt");
    expect(editable).toHaveTextContent("Branch — runs_before_agent — label, and targets to other existing steps that are not Dial steps");
    expect(editable).not.toHaveTextContent(/spoken line/i);
    expect(within(editable).getByRole("list", { name: "Read-only in v1" })).toHaveTextContent(
      "The agent model and APIEvery dialed number and dial targetA branch path whose current or new target is a Dial step",
    );
    expect(within(editable).getByRole("list", { name: "Read-only in v1" })).not.toHaveTextContent("The agent prompt");
    const future = screen.getByRole("region", { name: "Future release scope" });
    expect(future).not.toHaveTextContent(/\blabel\b|Every step type stays schema only/);
    expect(future).toHaveTextContent("Adding, removing, or reordering steps, and creating a flow");
    expect(within(future).getByText(/30-day deletion/)).toBeInTheDocument();
  });

  it("keeps the shell on an editor address that is not a step in the flow", async () => {
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk/steps/no_such_step");
    expect(await screen.findByRole("heading", { name: "Step not in this sample" })).toBeInTheDocument();
    expect(document.querySelector(".app")?.getAttribute("data-screen")).toBe("page");
    expect(screen.getByRole("link", { name: "Back to the phone" })).toHaveAttribute("href", "/phones/kit_desk_handset/flow");
    expect(screen.getByRole("link", { name: "Phones" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Dashboard" })).toBeInTheDocument();
  });

  it("can stack the other schema step types without running or assigning them", async () => {
    const snapshot = await sampleSnapshot();
    const validated = validateFlow(allSteps);
    if (!validated.ok) throw new Error("all-steps fixture invalid");
    const phone = { ...snapshot.kits[0]!, flowId: validated.flow.flowId };
    renderAt(snapshotPort({ ...snapshot, kits: [phone], flows: [validated.flow] }), `/phones/${phone.kitId}/flow`);
    expect(await screen.findByText(/^Assigned to 1 phone\. It does not start on an agent\./)).toHaveTextContent(
      "The steps are schema only and do not run in this slice.",
    );
    const steps = screen.getByRole("list", { name: "Flow steps" });
    for (const label of ["Play", "Gather", "Branch", "Dial", "Hang up", "Agent"]) {
      expect(within(steps).getByText(label)).toBeInTheDocument();
    }
    expect(within(steps).queryByText("No editor")).not.toBeInTheDocument();
    expect(within(steps).getAllByRole("link", { name: /^Edit / }).map((link) => link.getAttribute("aria-label"))).toEqual([
      "Edit Play step 1",
      "Edit Gather step 2",
      "Edit Branch step 3",
      "Edit Dial step 4",
      "Edit Agent step 5",
      "Edit Hang up step 6",
    ]);
    const dial = renderAt(
      snapshotPort({ ...snapshot, kits: [phone], flows: [validated.flow] }),
      `/phones/${phone.kitId}/flow/steps/dial_desk`,
    );
    expect(await screen.findByRole("heading", { name: "Dial step" })).toBeInTheDocument();
    expect(document.getElementById("dial-target")?.textContent).toMatch(
      /^Target target_front_desk\. Read-only\. This dashboard cannot set or change a dialed number or dial target\.$/,
    );
    expect(dial.container.querySelector(".app")?.getAttribute("data-screen")).toBe("editor");
    expect(screen.getAllByRole("textbox").map((box) => box.id)).toEqual(["step-label"]);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    dial.unmount();
    const ids = [...steps.querySelectorAll(".id")].map((node) => node.textContent);
    expect(ids).toEqual(expect.arrayContaining(["asset_notice", "target_front_desk"]));
    expect(screen.getByText(/If they press 1/)).toBeInTheDocument();
    expect(screen.queryByText(/\(555\)/)).not.toBeInTheDocument();
  });
});

describe("ring and hangup on the kit", () => {
  it("does not turn ring into ringing", async () => {
    // Quiet Bill v9 removes the per-phone Ring control, so the sample phone stays Unknown and is not Ringing.
    renderAt(new SamplePreviewAdapter());
    expect(await screen.findByText("Offline")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.queryByText("Ringing")).not.toBeInTheDocument();
  });

  it("does not show operator hang-up on an in-call phone", async () => {
    // Quiet Bill v9: no operator hang-up. The Worker has no hang-up route, so a control the adapter refuses is not shown.
    const snapshot = await sampleSnapshot();
    const machine: KitMachineState = {
      ...initialKitState(),
      status: "in_call",
      presence: "never_observed",
      generation: 1,
      session: {
        sessionId: "11111111-1111-4111-8111-111111111111",
        generation: 1,
        agentReady: false,
        providerReady: false,
        optedIn: false,
        pinnedFlow: {
          flowId: "flow_agent_first_desk",
          revision: 1,
          entryStepId: "agent_entry",
          entryType: "agent",
        },
        execution: "not_run",
      },
    };
    const kit = snapshot.kits[0];
    if (!kit) throw new Error("missing kit");
    renderAt(
      snapshotPort(
        {
          ...snapshot,
          kits: [kit],
          presenceByKitId: { [kit.kitId]: machine },
        },
        {
          async hangup() {
            return {
              ok: true,
              state: structuredClone(machine),
              resurrected: false,
              message: "session still present",
            };
          },
        },
      ),
    );
    expect(await screen.findByText("On a call")).toBeInTheDocument();
    expectNoOperatorHangup();
    expect(screen.queryByText(/The hangup was not confirmed/)).not.toBeInTheDocument();
  });
});

type PortFailure = {
  ok: false;
  error: "unsupported" | "missing_capability" | "adapter_failed";
  message: string;
};

describe("recording switch on the phone card", () => {
  type Capture = NonNullable<KitRow["capture"]>;
  async function cardPort(capture: Capture) {
    const snapshot = await sampleSnapshot();
    const calls: { kitId: string; input: { enabled: boolean; noticePosted: boolean } }[] = [];
    const port = {
      ...snapshotPort({ ...snapshot, kits: snapshot.kits.map((kit) => ({ ...kit, capture })) }),
      setCapture: async (kitId: string, input: (typeof calls)[number]["input"]) => {
        calls.push({ kitId, input });
        return { ok: true as const, enabled: input.enabled, message: input.enabled ? "Recording is on." : "Recording is off." };
      },
    };
    return { port, calls, kitId: snapshot.kits[0]!.kitId };
  }

  it("shows no recording switch when the adapter cannot report or change it", async () => {
    const snapshot = await sampleSnapshot();
    renderAt(snapshotPort({ ...snapshot, kits: snapshot.kits.map(({ capture: _capture, ...kit }) => kit) }), "/phones/kit_desk_handset/settings");
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByRole("button", { name: /recording/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Recording is/)).not.toBeInTheDocument();
  });

  it("is off by default and switches on only after the notice tick", async () => {
    const user = userEvent.setup();
    const { port, calls, kitId } = await cardPort({ enabled: false, storesCalls: false });
    renderAt(port, "/phones/kit_desk_handset/settings");
    expect(await screen.findByText(/Calls are not recorded\./)).toBeInTheDocument();
    expect(screen.queryByText(/still recorded/)).not.toBeInTheDocument();
    expect(screen.queryByText(/kept for 30 days/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Turn recording on" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Put a written notice next to the phone/)).toBeInTheDocument();
    expect(within(dialog).getByText(/starts with the next call/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/This Worker can’t record yet \(bucket or migration 0011 missing\)\./)).toBeInTheDocument();
    // The Google post-call transcript pass is disclosed even before this Worker can record.
    expect(within(dialog).getByText(/a recorded AI call is also sent to Google after the call/)).toBeInTheDocument();
    // No phone is asked about a parent or guardian.
    expect(within(dialog).queryByLabelText(/parent or guardian/)).not.toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Turn on recording" });
    expect(confirm).toBeDisabled();
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByLabelText("I’ve put the notice next to this phone."));
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(calls).toEqual([{ kitId, input: { enabled: true, noticePosted: true } }]);
    expect(await screen.findByRole("button", { name: "Turn recording off" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("cancelling the confirm changes nothing, and reopening it starts unticked", async () => {
    const user = userEvent.setup();
    const { port, calls } = await cardPort({ enabled: false, storesCalls: false });
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn recording on" }));
    await user.click(screen.getByLabelText("I’ve put the notice next to this phone."));
    await user.click(screen.getByRole("button", { name: "Keep recording off" }));
    expect(calls).toEqual([]);
    expect(screen.getByRole("button", { name: "Turn recording on" })).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByRole("button", { name: "Turn recording on" }));
    expect(screen.getByLabelText("I’ve put the notice next to this phone.")).not.toBeChecked();
  });

  it("goes back to what a fresh read reports, even when that read repeats the old value", async () => {
    const user = userEvent.setup();
    const snapshot = await sampleSnapshot();
    const off = { enabled: false, storesCalls: false };
    // The switch call says it worked, but every later read still reports off (as if another tab switched it back).
    const port = {
      ...snapshotPort(snapshot),
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, kits: snapshot.kits.map((kit) => ({ ...kit, capture: off })) } }),
      setCapture: async () => ({ ok: true as const, enabled: true, message: "Saved." }),
    };
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn recording on" }));
    await user.click(screen.getByLabelText("I’ve put the notice next to this phone."));
    await user.click(screen.getByRole("button", { name: "Turn on recording" }));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Turn recording on" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText(/Calls are not recorded\./)).toBeInTheDocument();
  });

  it("switches off in one press, with no confirm and no ticks", async () => {
    const user = userEvent.setup();
    const { port, calls, kitId } = await cardPort({ enabled: true, storesCalls: false });
    renderAt(port, "/phones/kit_desk_handset/settings");
    expect(await screen.findByText(/This Worker can’t record yet \(bucket or migration 0011 missing\)\./)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Turn recording off" }));
    expect(calls).toEqual([{ kitId, input: { enabled: false, noticePosted: false } }]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("on a Worker that records, says calls are kept 30 days and cannot be played or deleted here yet", async () => {
    const user = userEvent.setup();
    const on = await cardPort({ enabled: true, storesCalls: true });
    const first = renderAt(on.port, "/phones/kit_desk_handset/settings");
    expect(await screen.findByText(/Calls are recorded with a written transcript of both sides; both are deleted after 30 days\./)).toBeInTheDocument();
    expect(screen.queryByText(/nothing is recorded yet/i)).not.toBeInTheDocument();
    first.unmount();
    const off = await cardPort({ enabled: false, storesCalls: true });
    renderAt(off.port, "/phones/kit_desk_handset/settings");
    expect(await screen.findByText(/A call that started while recording was on is still recorded\./)).toBeInTheDocument();
    expect(screen.getByText(/kept for 30 days and come back if recording is turned on again/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Turn recording on" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Calls are recorded with a written transcript of both sides; both are deleted after 30 days.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/nothing is recorded yet/i)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("I’ve put the notice next to this phone.")).toBeInTheDocument();
  });
});

describe("AI switch on the phone card", () => {
  async function aiPort(optedIn: boolean) {
    const snapshot = await sampleSnapshot();
    const calls: { kitId: string; optedIn: boolean; providerTermsConfirmed: boolean | undefined }[] = [];
    const port = {
      ...snapshotPort({ ...snapshot, kits: snapshot.kits.map((kit) => ({ ...kit, ai: { optedIn, configured: true } })) }),
      setAiOptIn: async (kitId: string, wanted: boolean, providerTermsConfirmed?: boolean) => {
        calls.push({ kitId, optedIn: wanted, providerTermsConfirmed });
        return { ok: true as const, optedIn: wanted, message: wanted ? "AI calls are on." : "AI calls are off." };
      },
    };
    return { port, calls, kitId: snapshot.kits[0]!.kitId };
  }

  it("switches on only after the provider-terms tick, the same on every phone", async () => {
    const user = userEvent.setup();
    const { port, calls, kitId } = await aiPort(false);
    renderAt(port, "/phones/kit_desk_handset/settings");
    const turnOn = await screen.findByRole("button", { name: "Turn AI calls on" });
    expect(turnOn).toBeEnabled();
    await user.click(turnOn);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/must be 18 or older.*Checking that this fits the people who use this phone is up to you\./)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Turn on AI calls" });
    expect(confirm).toBeDisabled();
    expect(calls).toEqual([]);
    await user.click(within(dialog).getByLabelText("I’ve checked my AI provider’s terms for the people who use this phone."));
    await user.click(confirm);
    expect(calls).toEqual([{ kitId, optedIn: true, providerTermsConfirmed: true }]);
    expect(await screen.findByRole("button", { name: "Turn AI calls off" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/not marked for adults/)).not.toBeInTheDocument();
  });

  it("cancelling changes nothing, reopening starts unticked, and off is one press with no tick", async () => {
    const user = userEvent.setup();
    const off = await aiPort(false);
    const first = renderAt(off.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn AI calls on" }));
    await user.click(screen.getByLabelText("I’ve checked my AI provider’s terms for the people who use this phone."));
    await user.click(screen.getByRole("button", { name: "Keep AI calls off" }));
    expect(off.calls).toEqual([]);
    // Reopening starts unticked: an earlier tick never carries over.
    await user.click(screen.getByRole("button", { name: "Turn AI calls on" }));
    expect(screen.getByLabelText("I’ve checked my AI provider’s terms for the people who use this phone.")).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Keep AI calls off" }));
    first.unmount();
    const on = await aiPort(true);
    renderAt(on.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn AI calls off" }));
    expect(on.calls).toEqual([{ kitId: on.kitId, optedIn: false, providerTermsConfirmed: false }]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("adults-only mark on the phone card", () => {
  const TICK = "Only adults use this phone";
  const WARNING = /This phone is not marked adults-only\. If anyone under 18 uses it, switching AI calls on goes against Google's terms; that choice is yours\./;
  /** A port whose reads report what the last successful change stored, as the Worker would. */
  async function audiencePort(adultsOnly: boolean, reply?: (wanted: boolean) => Promise<AudienceResult>) {
    const snapshot = await sampleSnapshot();
    const calls: { kitId: string; adultsOnly: boolean }[] = [];
    const aiCalls: boolean[] = [];
    let stored = adultsOnly;
    const current = (): DashboardSnapshot => ({
      ...snapshot,
      kits: snapshot.kits.slice(0, 1).map((kit) => ({ ...kit, adultsOnly: stored, ai: { optedIn: false, configured: true } })),
    });
    const port = {
      ...snapshotPort(current()),
      read: async () => ({ ok: true as const, snapshot: current() }),
      setAiOptIn: async (_kitId: string, wanted: boolean) => {
        aiCalls.push(wanted);
        return { ok: true as const, optedIn: false, message: "AI calls changed." };
      },
      setAudience: async (kitId: string, wanted: boolean) => {
        calls.push({ kitId, adultsOnly: wanted });
        const result: AudienceResult = reply ? await reply(wanted) : { ok: true, adultsOnly: wanted, message: wanted ? "Marked adults." : "Unmarked." };
        if (result.ok) stored = result.adultsOnly;
        return result;
      },
    };
    return { port, calls, aiCalls, kitId: snapshot.kits[0]!.kitId };
  }

  it("shows no control on an adapter that cannot change it, or that does not report the audience", async () => {
    const snapshot = await sampleSnapshot();
    const first = renderAt(snapshotPort({ ...snapshot, kits: snapshot.kits.map((kit) => ({ ...kit, adultsOnly: true })) }), "/phones/kit_desk_handset/settings");
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByLabelText(TICK)).not.toBeInTheDocument();
    first.unmount();
    const user = userEvent.setup();
    const { port } = await audiencePort(false);
    renderAt({
      ...port,
      read: async () => ({
        ok: true as const,
        snapshot: {
          ...snapshot,
          kits: snapshot.kits.map(({ adultsOnly: _adultsOnly, ...kit }) => ({ ...kit, ai: { optedIn: false, configured: true } })),
        },
      }),
    }, "/phones/kit_desk_handset/settings");
    await screen.findByRole("article", { name: "Desk Handset" });
    expect(screen.queryByLabelText(TICK)).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Turn AI calls on" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/must be 18 or older/)).toBeInTheDocument();
  });

  it("switches in one press each way, and changes neither the AI nor the recording switch", async () => {
    const user = userEvent.setup();
    const { port, calls, aiCalls, kitId } = await audiencePort(false);
    const setCapture = vi.fn();
    renderAt({ ...port, setCapture }, "/phones/kit_desk_handset/settings");
    const box = await screen.findByLabelText(TICK);
    expect(box).not.toBeChecked();
    await user.click(box);
    expect(calls).toEqual([{ kitId, adultsOnly: true }]);
    expect(await screen.findByText("Marked adults.")).toBeInTheDocument();
    expect(screen.getByLabelText(TICK)).toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(TICK));
    expect(calls.at(-1)).toEqual({ kitId, adultsOnly: false });
    expect(aiCalls).toEqual([]);
    expect(setCapture).not.toHaveBeenCalled();
  });

  it("keeps focus on the box and sends one call when pressed again while the change is in flight", async () => {
    const user = userEvent.setup();
    let release: (value: AudienceResult) => void = () => undefined;
    const { port, calls, kitId } = await audiencePort(
      false,
      () => new Promise<AudienceResult>((resolve) => {
        release = resolve;
      }),
    );
    renderAt(port, "/phones/kit_desk_handset/settings");
    const box = await screen.findByLabelText(TICK);
    const pending = user.click(box);
    await waitFor(() => {
      expect(box).toHaveAttribute("aria-disabled", "true");
      expect(box).toHaveAttribute("aria-busy", "true");
      expect((box as HTMLInputElement).disabled).toBe(false);
      expect(document.activeElement).toBe(box);
      expect(box).not.toBeChecked();
    });
    await user.click(box);
    expect(box).not.toBeChecked();
    expect(calls).toEqual([{ kitId, adultsOnly: true }]);
    release({ ok: true, adultsOnly: true, message: "Marked adults." });
    await pending;
    expect(await screen.findByText("Marked adults.")).toBeInTheDocument();
    expect(screen.getByLabelText(TICK)).toBeChecked();
  });

  it("drops the under-18 warning after the card is ticked, then the AI confirm opens", async () => {
    const user = userEvent.setup();
    const { port } = await audiencePort(false);
    renderAt(port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByLabelText(TICK));
    expect(await screen.findByText("Marked adults.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Turn AI calls on" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/must be 18 or older/)).toBeInTheDocument();
  });

  it("warns in the AI confirm only when the phone is not marked adults-only, and never blocks", async () => {
    const user = userEvent.setup();
    const notMarked = await audiencePort(false);
    const first = renderAt(notMarked.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn AI calls on" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(WARNING)).toBeInTheDocument();
    await user.click(within(dialog).getByLabelText("I’ve checked my AI provider’s terms for the people who use this phone."));
    await user.click(within(dialog).getByRole("button", { name: "Turn on AI calls" }));
    expect(notMarked.aiCalls).toEqual([true]);
    first.unmount();

    const marked = await audiencePort(true);
    const second = renderAt(marked.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Turn AI calls on" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(WARNING)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/must be 18 or older/)).toBeInTheDocument();

    // Unticking on the card brings the warning back.
    await user.click(within(dialog).getByRole("button", { name: "Keep AI calls off" }));
    await user.click(await screen.findByLabelText(TICK));
    expect(await screen.findByText("Unmarked.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Turn AI calls on" }));
    expect(within(await screen.findByRole("dialog")).getByText(WARNING)).toBeInTheDocument();
    second.unmount();
  });

  it("keeps the shown state on a refusal or an unknown result, and says so", async () => {
    const user = userEvent.setup();
    const refused = await audiencePort(false, async () => ({ ok: false as const, message: "Not changed. The Worker refused the request (404, not_found). Nothing was changed." }));
    const first = renderAt(refused.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByLabelText(TICK));
    expect(await screen.findByText(/Not changed\./)).toBeInTheDocument();
    expect(screen.getByLabelText(TICK)).not.toBeChecked();
    first.unmount();
    const unknown = await audiencePort(false, async () => ({ ok: false as const, unknown: true as const, message: "The Worker had an error (500). It is not known whether the setting changed." }));
    renderAt(unknown.port, "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByLabelText(TICK));
    expect(await screen.findByText(/not known whether the setting changed/)).toBeInTheDocument();
    expect(screen.getByLabelText(TICK)).not.toBeChecked();
    // The AI confirm still warns: an unknown result is not treated as marked.
    await user.click(screen.getByRole("button", { name: "Turn AI calls on" }));
    expect(within(await screen.findByRole("dialog")).getByText(WARNING)).toBeInTheDocument();
  });
});
