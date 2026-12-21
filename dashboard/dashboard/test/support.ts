import { screen } from "@testing-library/react";
import { expect } from "vitest";
import { initialKitState } from "../../shared/contracts/index";
import type { DashboardPort, DashboardSnapshot, HangupResult, PortFailure } from "@/port/types";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";

/**
 * Quiet Bill v9 shows no operator hang-up. The Worker has no hang-up route, and a control
 * the adapter refuses would read as broken.
 */
export function expectNoOperatorHangup() {
  expect(screen.queryByRole("button", { name: "Hang up" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Hanging up" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Try hangup again" })).not.toBeInTheDocument();
}

/** The four edit methods, refusing exactly as the production adapter does. Test-only; the preview harness has its own copy. */
export function refusedEdits(): Pick<DashboardPort, "saveStepDraft" | "discardStepDraft" | "applyFlowDrafts" | "assignFlowToKit"> {
  const adapter = new UnconfiguredAdapter();
  return {
    saveStepDraft: (input) => adapter.saveStepDraft(input),
    discardStepDraft: (key) => adapter.discardStepDraft(key),
    applyFlowDrafts: (input) => adapter.applyFlowDrafts(input),
    assignFlowToKit: (input) => adapter.assignFlowToKit(input),
  };
}

export function failurePort(failure: PortFailure): DashboardPort {
  return {
    async read() {
      return failure;
    },
    async ring() {
      return {
        ok: false,
        error: "ring_unavailable",
        statusUnchanged: true,
        message: "Ring is unavailable. The adapter did not ring a kit and did not retry.",
      };
    },
    async hangup() {
      return {
        ok: false,
        error: failure.error,
        state: initialKitState(),
        resurrected: false,
        message: "No call was cleared.",
      };
    },
    ...refusedEdits(),
  };
}

export function snapshotPort(
  snapshot: DashboardSnapshot,
  handlers: Partial<Pick<DashboardPort, "saveStepDraft" | "discardStepDraft" | "applyFlowDrafts" | "assignFlowToKit" | "hangup" | "saveAgentPrompt">> = {},
): DashboardPort {
  return {
    async read() {
      return { ok: true, snapshot };
    },
    async ring() {
      return {
        ok: false,
        error: "ring_unavailable",
        statusUnchanged: true,
        message: "Ring is unavailable. The group chooser and answer runtime are not implemented. Nothing was rung and nothing retried.",
      };
    },
    async hangup(kitId, expectedGeneration) {
      if (handlers.hangup) return handlers.hangup(kitId, expectedGeneration);
      const state = snapshot.presenceByKitId[kitId] ?? initialKitState();
      const result: HangupResult = {
        ok: false,
        error: "no_session",
        state,
        resurrected: false,
        message: "No call was cleared.",
      };
      return result;
    },
    async saveStepDraft(input) {
      if (handlers.saveStepDraft) return handlers.saveStepDraft(input);
      return {
        ok: true,
        stored: true,
        removedEarlierDraft: false,
        persistence: "local_sample_only",
        applied: false,
        message: "Draft kept in preview memory only. Not applied.",
      };
    },
    async discardStepDraft(key) {
      if (handlers.discardStepDraft) return handlers.discardStepDraft(key);
      return { ok: true, removed: false, message: "No draft matched. Nothing changed." };
    },
    async applyFlowDrafts(input) {
      if (handlers.applyFlowDrafts) return handlers.applyFlowDrafts(input);
      return { ok: false, error: "no_drafts", overwritten: false, merged: false, message: "There are no saved drafts on this revision." };
    },
    async assignFlowToKit(input) {
      if (handlers.assignFlowToKit) return handlers.assignFlowToKit(input);
      return { ok: false, error: "unknown_kit", forked: false, message: "That kit is not in this sample." };
    },
    ...(handlers.saveAgentPrompt ? { saveAgentPrompt: handlers.saveAgentPrompt } : {}),
  };
}
