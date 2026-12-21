import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { eventFeaturesEnabled, setEventFeaturesForTest } from "@/config/event-features";
import { initialKitState } from "../../shared/contracts/index";
import type { CancelGroupRingResult, DashboardSnapshot, GroupRingResult } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { SignIn } from "../live/sign-in";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function sample(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("Quiet Bill foundation", () => {
  it("lets a test override the event flag either way", () => {
    setEventFeaturesForTest(false);
    expect(eventFeaturesEnabled()).toBe(false);
    setEventFeaturesForTest(true);
    expect(eventFeaturesEnabled()).toBe(true);
  });

  it("hides Ring when the event flag is off and keeps each phone's call log", async () => {
    setEventFeaturesForTest(false);
    const snapshot = await sample();
    const ringGroup = async (): Promise<GroupRingResult> => ({
      ok: true,
      outcome: "no_answer",
      rang: [],
      skipped: [],
      retry: false,
      message: "unused",
    });
    renderAt({ ...snapshotPort({ ...snapshot, groupRingAvailable: true, ringAvailable: true }), ringGroup }, "/phones/kit_desk_handset/settings");
    expect(await screen.findByRole("link", { name: "Flow" })).toBeInTheDocument();
    expect(document.querySelector(".app")?.getAttribute("data-event-features")).toBe("off");
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Call log" })).toHaveAttribute("href", "/phones/kit_desk_handset");
    expect(screen.getByText("LandlineParty")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /model/i })).not.toBeInTheDocument();
  });

  it("shows Ring group, and Cancel ring when a phone in the group is ringing", async () => {
    setEventFeaturesForTest(true);
    const user = userEvent.setup();
    const snapshot = await sample();
    const kit = snapshot.kits[0];
    if (!kit) throw new Error("missing kit");
    const calls: string[] = [];
    const ringGroup = async (groupId: string): Promise<GroupRingResult> => {
      calls.push(groupId);
      return { ok: true, outcome: "ringing", rang: [kit.kitId], skipped: [], retry: false, message: "Rang the group." };
    };
    const cancelGroupRing = async (groupId: string): Promise<CancelGroupRingResult> => {
      calls.push(`cancel:${groupId}`);
      return { ok: true, cancelled: [kit.kitId], message: "Stopped the ring on Desk Handset." };
    };
    const ringing = {
      ...snapshot,
      groupRingAvailable: true,
      presenceByKitId: {
        ...snapshot.presenceByKitId,
        [kit.kitId]: { ...initialKitState(), presence: "fresh" as const, ring: { ringId: "ring_1", acknowledged: true } },
      },
    };
    renderAt({ ...snapshotPort(ringing), ringGroup, cancelGroupRing }, `/phones/${kit.kitId}/settings`);
    const cancel = await screen.findByRole("button", { name: `Cancel ring ${kit.groupDisplayName}` });
    expect(screen.queryByRole("button", { name: `Ring group ${kit.groupDisplayName}` })).not.toBeInTheDocument();
    await user.click(cancel);
    expect(await screen.findByText(/Stopped the ring on Desk Handset/)).toBeInTheDocument();
    expect(calls).toEqual([`cancel:${kit.groupId}`]);
  });

  it("signs in with a username and a password", () => {
    render(<SignIn onSignedIn={() => undefined} unreachable={false} />);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByText("LandlineParty")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send me a sign-in link/i })).not.toBeInTheDocument();
  });

  it("vendors the Quiet Bill faces under the Open Font License and stops motion when asked", () => {
    const license = readFileSync(join(root, "src/fonts/OFL-1.1.txt"), "utf8");
    expect(license).toContain("SIL OPEN FONT LICENSE Version 1.1");
    const notice = readFileSync(join(root, "src/fonts/COPYRIGHT.txt"), "utf8");
    for (const name of ["Anton", "Bungee", "Courier Prime", "Libre Caslon Text"]) {
      expect(notice).toContain(name);
    }
    const css = readFileSync(join(root, "src/styles/quiet-bill.css"), "utf8");
    expect(css).toContain("Anton-Regular.woff2");
    expect(css).not.toContain("Landline Party");
    const motion = readFileSync(join(root, "src/styles/anim.css"), "utf8");
    expect(motion).toContain("@media (prefers-reduced-motion: reduce)");
    expect(motion).toContain("animation: none !important");
    expect(motion).toContain(".qb-curtain, .qb-confetti, .qb-ticker { display: none !important; }");
  });
});
