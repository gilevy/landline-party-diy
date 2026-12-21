import { initialKitState } from "../../../shared/contracts/index";
import type {
  ApplyDraftsRequest,
  ApplyDraftsResult,
  AssignFlowResult,
  DashboardPort,
  DiscardDraftResult,
  DraftKey,
  HangupResult,
  KitFlowAssignment,
  ReadResult,
  RingResult,
  SaveStepDraftResult,
  StepDraft,
} from "./types";
import { UNCONFIGURED_MESSAGE } from "./types";

/** Production adapter. It does not read fixtures, secrets, or the network, and it refuses every write without keeping state. */
export class UnconfiguredAdapter implements DashboardPort {
  async read(): Promise<ReadResult> {
    return {
      ok: false,
      error: "unconfigured",
      message: UNCONFIGURED_MESSAGE,
    };
  }

  async ring(_kitId: string): Promise<RingResult> {
    return {
      ok: false,
      error: "ring_unavailable",
      statusUnchanged: true,
      message: "Ring is unavailable. This dashboard is unconfigured and did not ring a phone.",
    };
  }

  async hangup(_kitId: string, _expectedGeneration: number): Promise<HangupResult> {
    return {
      ok: false,
      error: "unconfigured",
      state: initialKitState(),
      resurrected: false,
      message: "Hangup was not sent. This dashboard is unconfigured and has no call.",
    };
  }

  async saveStepDraft(_input: StepDraft): Promise<SaveStepDraftResult> {
    return {
      ok: false,
      error: "unconfigured",
      applied: false,
      message: "The draft was not saved. This dashboard is unconfigured. Nothing was saved, applied, or assigned.",
    };
  }

  async discardStepDraft(_key: DraftKey): Promise<DiscardDraftResult> {
    return {
      ok: false,
      error: "unconfigured",
      message: "No draft was discarded. This dashboard is unconfigured. Nothing was saved, applied, or assigned.",
    };
  }

  async applyFlowDrafts(_input: ApplyDraftsRequest): Promise<ApplyDraftsResult> {
    return {
      ok: false,
      error: "unconfigured",
      overwritten: false,
      merged: false,
      message: "No revision was published. This dashboard is unconfigured. Nothing was saved, applied, or assigned.",
    };
  }

  async assignFlowToKit(_input: KitFlowAssignment): Promise<AssignFlowResult> {
    return {
      ok: false,
      error: "unconfigured",
      forked: false,
      message: "No flow was assigned. This dashboard is unconfigured. Nothing was saved, applied, or assigned.",
    };
  }
}
