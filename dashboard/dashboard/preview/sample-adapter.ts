import agentFirstFlow from "../../fixtures/adult/agent-first-flow.json";
import allStepsFlow from "../../fixtures/adult/all-steps-schema.json";
import deskHandset from "../../fixtures/adult/desk-handset.json";
import promptDesk from "../../fixtures/adult/prompt-desk.json";
import {
  GEMINI_LIVE_MODEL_ALLOWLIST,
  PRODUCT_PROPOSALS,
  buildReadiness,
  chooseRingTarget,
  initialKitState,
  type KitMachineState,
} from "../../shared/contracts/index";
import { DEFAULT_RING_POLICY, GROUP_LIMITS, RING_SECONDS, ringSecondsValid, validateGroupName, type GroupNameError } from "../../shared/contracts/group";
import { agentPromptText } from "../../shared/contracts/agent-prompt";
import { INTEGRATIONS } from "../../shared/contracts/integrations";
import { validateFlow } from "../../shared/schema/flow";
import { chatsAvailableFromCapture } from "../src/port/chats";
import {
  annotationOf,
  buildNextRevision,
  dropUnchanged,
  emergencyDialSteps,
  sameDraftKey,
  validateStepDraft,
} from "../src/port/flow-draft";
import { agentStepLabel, COPY_TOO_LARGE, FLOW_DEFINITION_MAX_BYTES, flowInUseMessage, FORK_TOO_LARGE, forkConflictMessage, forkSuccessToast, forkValidationMessage, NEW_FLOW_REFUSED, NOT_SHARED_MESSAGE, PHONE_GONE, PHONE_HAS_NO_FLOW, PHONE_ON_ANOTHER, promptStepMessage, publishedDefinition, savedDraftDocument, SHARED_FORK_TOO_LARGE, STARTER_TOO_LARGE, strictPromptStepIds } from "../src/port/flow-share";
import { localHangup } from "../src/port/hangup";
import { declaredPairsFromCapability } from "../src/port/models";
import {
  SAMPLE_PREVIEW_BANNER,
  type ApplyDraftsRequest,
  type ApplyDraftsResult,
  type AssignFlowResult,
  type CreateGroupResult,
  type CreateKitResult,
  type DashboardPort,
  type DashboardSnapshot,
  type DeleteFlowResult,
  type DeleteGroupResult,
  type DiscardDraftResult,
  type ForkFlowInput,
  type ForkFlowResult,
  type RenameFlowInput,
  type RenameFlowResult,
  type DraftKey,
  type FlowAnnotations,
  type FlowRevision,
  type GroupFailure,
  type GroupRow,
  type GroupUpdate,
  type HangupResult,
  type KitFlowAssignment,
  type KitRow,
  type KitSetupCodeOptions,
  type KitSetupCodeResult,
  type MoveKitResult,
  type NewKit,
  type NewPhoneFlowInput,
  type NewPhoneFlowResult,
  type PromptDocument,
  type ReadResult,
  type RenameKitResult,
  type FirmwareBuild,
  type CallLogResult,
  type CaptureRequest,
  type CaptureResult,
  type RingResult,
  type SaveAgentPromptInput,
  type SaveAgentPromptResult,
  type SaveStepDraftResult,
  type StepDraft,
  type UpdateGroupResult,
  IntegrationListResult,
} from "../src/port/types";

const KIT_ID = "kit_desk_handset";
const HALL_KIT_ID = "kit_hall_handset";

/** A kit names its group by id only. The group's name, policy, and kit count are derived when a snapshot is built. */
interface SampleKit {
  kitId: string;
  displayName: string;
  groupId: string;
  /** The sample's fixture phones count as set up. A phone added in the preview has never connected. */
  linked?: boolean;
  /** True once a sample setup code was made for it. */
  hasCode?: boolean;
}

/**
 * The Worker's limits on adding a phone (worker/shared/contracts: GROUP_LIMITS.maxPhones and KIT_LIMITS.maxKits).
 * This dashboard's copy of the shared contracts predates them, so the sample states them here.
 */
const SAMPLE_MAX_PHONES_PER_GROUP = 64;
const SAMPLE_MAX_KITS = 64;

interface SampleGroup {
  groupId: string;
  displayName: string;
  ringPolicy: string;
  ringSeconds: number;
  version: number;
}

interface PublishedRevision {
  flow: FlowRevision;
  annotations: FlowAnnotations;
}

interface SampleState {
  kits: SampleKit[];
  groups: SampleGroup[];
  /** Every published revision per flow, oldest first. The latest one is served. Older ones are never rewritten. */
  revisions: Map<string, PublishedRevision[]>;
  assignments: Map<string, string>;
  modelSetting: (typeof GEMINI_LIVE_MODEL_ALLOWLIST)[number];
  publicAiOptIn: boolean;
}

/**
 * Isolated sample adapter. Memory only: no browser storage, no network, no secrets.
 * `failSaves` exists so tests can prove a failed save does not look successful.
 * `scenario: "shared"` (or `?yyScenario=shared`) adds a second kit and the all-steps schema flow.
 */
export class SamplePreviewAdapter implements DashboardPort {
  /** The sample has no Worker: available entries show as not set up and the rest as coming soon. Nothing can be saved. */
  async listIntegrations(): Promise<IntegrationListResult> {
    return {
      ok: true,
      keyStoreReady: false,
      integrations: INTEGRATIONS.map((entry) => ({
        id: entry.id,
        state: entry.availability === "available" ? "not_set_up" : "not_available",
        savedAt: null,
        checkedAt: null,
        problem: null,
        usable: false,
        settings: null,
      })),
    };
  }

  private readonly fixturePrompt: PromptDocument;
  private readonly state: SampleState | null;
  private drafts: StepDraft[] = [];
  /** Newest draft revision of a flow, including a placeholder left after a fork. Missing means no draft. */
  private draftRevisionByFlow = new Map<string, number>();
  /** Highest revision number ever used for a flow. Numbers are never reused. */
  private highestRevision = new Map<string, number>();
  /** Draft revision last shown by read(). Apply refuses when the head has moved since then. */
  private shownDraftRevision = new Map<string, number | null>();
  /** Revision numbers a fork deleted. A save or apply that names one is refused. */
  private retiredRevisions = new Map<string, Set<number>>();
  /** A fork's placeholder is the next number a save must not reuse. */
  private placeholderFlows = new Set<string>();
  /** A pending rename of a shared flow. It lives on the current draft, not on the applied revision. */
  private pendingNames = new Map<string, string>();
  private machine: KitMachineState;

  constructor(
    private readonly options: { failSaves?: boolean; initialMachine?: KitMachineState; scenario?: "default" | "shared" } = {},
  ) {
    this.fixturePrompt = readPrompt(promptDesk);
    this.machine = options.initialMachine ?? initialKitState();
    const scenario = options.scenario ?? (previewFlag("yyScenario") === "shared" ? "shared" : "default");
    try {
      this.state = buildState(scenario);
    } catch {
      this.state = null;
    }
  }

  private reads = 0;

  async read(options?: { keepShownDraft?: boolean }): Promise<ReadResult> {
    this.reads += 1;
    if ((previewFlag("yyFailRefresh") === "1" && this.reads > 2) || !this.state) {
      return {
        ok: false,
        error: "adapter_failed",
        message: "The sample adapter failed while reading contract fixtures. No kit assignment is shown.",
      };
    }
    try {
      const snapshot = this.buildSnapshot(this.state);
      if (!options?.keepShownDraft) {
        this.shownDraftRevision = new Map(
          [...this.state.revisions.keys()].map((flowId) => [flowId, this.draftRevisionByFlow.get(flowId) ?? null]),
        );
      }
      return { ok: true, snapshot };
    } catch {
      return {
        ok: false,
        error: "adapter_failed",
        message: "The sample adapter failed while reading contract fixtures. No kit assignment is shown.",
      };
    }
  }

  /** Sample only: one uploaded build, newer than the sample phone's, so the list shows "Update available". */
  private readonly firmware: FirmwareBuild = {
    version: "0.2.0",
    sizeBytes: 1_572_864,
    sha256: "9f2c4e1ab07d53c8e6f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7",
    uploadedAt: "2026-11-28T18:00:00.000Z",
  };

  /** Sample only: the recording switch lives in this object's memory and nothing is ever recorded. */
  private readonly captureOn = new Set<string>();

  /** The sample has no calls. The section is still there, the same as on a phone that has not been used. */
  async listCallLog(): Promise<CallLogResult> {
    return { ok: true, calls: [], nextCursor: null };
  }

  async setCapture(kitId: string, input: CaptureRequest): Promise<CaptureResult> {
    if (!this.state?.kits.some((kit) => kit.kitId === kitId)) return { ok: false, message: "Not changed. That phone is not in this sample." };
    if (input.enabled && !input.noticePosted) return { ok: false, message: "Not changed. Confirm the notice is next to the phone first." };
    if (input.enabled) this.captureOn.add(kitId);
    else this.captureOn.delete(kitId);
    return {
      ok: true,
      enabled: input.enabled,
      message: input.enabled ? "Saved in this sample only. Nothing is recorded." : "Recording is off for this phone.",
    };
  }

  async ring(kitId: string): Promise<RingResult> {
    const choice = chooseRingTarget();
    if (!this.state?.kits.some((kit) => kit.kitId === kitId)) {
      return {
        ok: false,
        error: "ring_unavailable",
        statusUnchanged: true,
        message: "Ring is unavailable. That kit is not in this sample, and nothing was rung.",
      };
    }
    return {
      ok: false,
      error: "ring_unavailable",
      statusUnchanged: true,
      message: `Ring is unavailable (${choice.error}). The group chooser and answer runtime are not implemented. No kit was rung and nothing retried.`,
    };
  }

  async hangup(kitId: string, expectedGeneration: number): Promise<HangupResult> {
    if (kitId !== KIT_ID) {
      return {
        ok: false,
        error: "unknown_kit",
        state: this.machine,
        resurrected: false,
        message: "Hangup was not sent. That kit is not in this sample.",
      };
    }
    const liveGeneration = this.machine.session?.generation;
    if (liveGeneration !== undefined && liveGeneration !== expectedGeneration) {
      return {
        ok: false,
        error: "stale_generation",
        state: structuredClone(this.machine),
        resurrected: false,
        message: "Hangup was not sent. That generation is not the kit's current call.",
      };
    }
    const local = localHangup(this.machine);
    this.machine = local.state;
    if (!local.ok) {
      return {
        ok: false,
        error: local.error ?? "hangup_failed",
        state: this.machine,
        resurrected: false,
        message: "No call was cleared.",
      };
    }
    return {
      ok: true,
      state: this.machine,
      resurrected: false,
      message: "Local hangup cleared the call. It stays down.",
    };
  }

  /**
   * The pending draft keeps one revision. A fork's placeholder is not that revision:
   * the next save takes the following number, and later saves of that draft stay there.
   */
  private noteDraft(flowId: string, appliedRevision: number): void {
    if (this.placeholderFlows.delete(flowId)) {
      const next = Math.max(appliedRevision, this.highestRevision.get(flowId) ?? 0, this.draftRevisionByFlow.get(flowId) ?? 0) + 1;
      this.highestRevision.set(flowId, next);
      this.draftRevisionByFlow.set(flowId, next);
      this.shownDraftRevision.set(flowId, next);
      return;
    }
    if (this.draftRevisionByFlow.has(flowId)) return;
    const next = Math.max(appliedRevision, this.highestRevision.get(flowId) ?? 0) + 1;
    this.highestRevision.set(flowId, next);
    this.draftRevisionByFlow.set(flowId, next);
    this.shownDraftRevision.set(flowId, next);
  }

  /** Drops the draft head once no step draft remains. The number itself is not reused. */
  private releaseDraftHead(flowId: string): void {
    if (this.drafts.some((draft) => draft.flowId === flowId)) return;
    this.draftRevisionByFlow.delete(flowId);
    this.shownDraftRevision.set(flowId, null);
  }

  /** Save keeps a draft keyed by (flowId, baseRevision, stepId). It never publishes a revision. */
  async saveStepDraft(input: StepDraft): Promise<SaveStepDraftResult> {
    const delay = Number(previewFlag("yySaveDelay") ?? "0");
    if (Number.isFinite(delay) && delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (previewFlag("yyFailSave") === "1" || this.options.failSaves || !this.state) {
      return { ok: false, error: "adapter_failed", applied: false, message: "The adapter failed before keeping a draft. Nothing was saved or applied." };
    }
    const latest = this.latest(input.flowId);
    if (!latest) {
      return { ok: false, error: "adapter_failed", applied: false, message: "That flow is not in this sample. No draft was kept." };
    }
    if (input.baseRevision !== latest.flow.revision) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: latest.flow.revision,
        message: `This draft was made on revision ${input.baseRevision}. The flow is now revision ${latest.flow.revision}. Nothing was saved.`,
      };
    }
    const checked = validateStepDraft(latest.flow, input);
    if (!checked.ok) {
      return { ok: false, error: "validation_failed", applied: false, issues: checked.issues, message: "The draft was not saved." };
    }
    const key: DraftKey = { flowId: input.flowId, baseRevision: input.baseRevision, stepId: input.stepId };
    const changes = dropUnchanged(latest.flow, annotationOf([latest.annotations], latest.flow, input.stepId), input.stepId, checked.changes);
    const previous = this.drafts.find((draft) => sameDraftKey(draft, key));
    if (previous?.changes.promptText !== undefined && changes.promptText === undefined) changes.promptText = previous.changes.promptText;
    const before = this.drafts.length;
    this.drafts = this.drafts.filter((draft) => !sameDraftKey(draft, key));
    const hadDraft = this.drafts.length !== before;
    if (Object.keys(changes).length === 0) {
      this.releaseDraftHead(input.flowId);
      return {
        ok: true,
        stored: false,
        removedEarlierDraft: hadDraft,
        persistence: "local_sample_only",
        applied: false,
        message: hadDraft
          ? "Nothing differs from the current revision, so no draft is kept. The earlier draft was removed."
          : "Nothing differs from the current revision, so no draft is kept.",
      };
    }
    this.drafts.push({ ...key, changes: structuredClone(changes) });
    this.noteDraft(input.flowId, latest.flow.revision);
    return {
      ok: true,
      stored: true,
      removedEarlierDraft: false,
      persistence: "local_sample_only",
      applied: false,
      message: "Draft kept in preview memory only. Not applied.",
    };
  }

  /**
   * Keeps the prompt on this step's draft. The prompt document changes only when that draft is applied, so the
   * published preview stays on the previous text until Apply.
   */
  async saveAgentPrompt(input: SaveAgentPromptInput): Promise<SaveAgentPromptResult> {
    if (previewFlag("yyFailSave") === "1" || this.options.failSaves || !this.state) {
      return { ok: false, error: "adapter_failed", applied: false, message: "The adapter failed before keeping a draft. Nothing was saved or applied." };
    }
    const latest = this.latest(input.flowId);
    if (!latest) return { ok: false, error: "not_found", applied: false, message: "That flow is not in this sample. No draft was kept." };
    if (this.retiredRevisions.get(input.flowId)?.has(input.baseRevision)) {
      const newest = this.draftRevisionByFlow.get(input.flowId) ?? latest.flow.revision;
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: newest,
        message: "The drafts changed on the Worker. Nothing was saved. Reload to see the drafts.",
      };
    }
    if (input.baseRevision !== latest.flow.revision) {
      return {
        ok: false,
        error: "conflict",
        applied: false,
        currentRevision: latest.flow.revision,
        message: `This draft was made on revision ${input.baseRevision}. The flow is now revision ${latest.flow.revision}. Nothing was saved.`,
      };
    }
    const step = latest.flow.steps.find((item) => item.id === input.stepId);
    if (!step) return { ok: false, error: "not_found", applied: false, message: "That step is not in this flow. No draft was kept." };
    if (step.type !== "agent") {
      return { ok: false, error: "not_agent_step", applied: false, message: "Only an agent step has an agent prompt. Nothing was saved." };
    }
    const text = agentPromptText(input.text);
    if (text === undefined) {
      return { ok: false, error: "validation_failed", applied: false, message: "The agent prompt was not saved." };
    }
    const key: DraftKey = { flowId: input.flowId, baseRevision: input.baseRevision, stepId: input.stepId };
    const previous = this.drafts.find((draft) => sameDraftKey(draft, key));
    const tableBody = step.promptId === this.fixturePrompt.promptId ? this.fixturePrompt.text : "";
    const published = agentPromptText(tableBody) ?? tableBody;
    const changes = { ...previous?.changes };
    if (text === published) delete changes.promptText;
    else changes.promptText = text;
    this.drafts = this.drafts.filter((draft) => !sameDraftKey(draft, key));
    if (Object.keys(changes).length === 0) {
      this.releaseDraftHead(input.flowId);
      return {
        ok: true,
        stored: false,
        persistence: "local_sample_only",
        applied: false,
        message: "Nothing differs from the current revision, so no draft is kept.",
      };
    }
    this.drafts.push({ ...key, changes });
    this.noteDraft(input.flowId, latest.flow.revision);
    return {
      ok: true,
      stored: text !== published,
      persistence: "local_sample_only",
      applied: false,
      message: "Draft kept in preview memory only. Not applied.",
    };
  }

  async discardStepDraft(key: DraftKey): Promise<DiscardDraftResult> {
    const before = this.drafts.length;
    this.drafts = this.drafts.filter((draft) => !sameDraftKey(draft, key));
    const removed = this.drafts.length !== before;
    this.releaseDraftHead(key.flowId);
    return { ok: true, removed, message: removed ? "Draft discarded. Nothing was applied." : "No draft matched. Nothing changed." };
  }

  /** Apply publishes revision N+1 of the same flow in preview memory. Pinned calls and revision N are never rewritten. */
  async applyFlowDrafts(input: ApplyDraftsRequest): Promise<ApplyDraftsResult> {
    const refused = { ok: false as const, overwritten: false as const, merged: false as const };
    const history = this.state?.revisions.get(input.flowId);
    const latest = history?.at(-1);
    if (!history || !latest) return { ...refused, error: "adapter_failed", message: "That flow is not in this sample. Nothing was applied." };
    if (input.baseRevision !== latest.flow.revision) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: latest.flow.revision,
        message: `Revision ${input.baseRevision} is no longer current. The flow is now revision ${latest.flow.revision}. Nothing was applied, overwritten, or merged.`,
      };
    }
    const mine = this.drafts.filter((draft) => draft.flowId === input.flowId && draft.baseRevision === input.baseRevision);
    if (mine.length === 0) return { ...refused, error: "no_drafts", message: "There are no saved drafts on this revision. Nothing was applied." };
    const shown = this.shownDraftRevision.get(input.flowId) ?? null;
    const currentHead = this.draftRevisionByFlow.get(input.flowId) ?? null;
    if (shown !== null && this.retiredRevisions.get(input.flowId)?.has(shown)) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: currentHead ?? latest.flow.revision,
        message: "That draft revision is gone. Nothing was applied. Reload to see the drafts.",
      };
    }
    if (shown !== currentHead) {
      return {
        ...refused,
        error: "conflict",
        currentRevision: latest.flow.revision,
        message: "The drafts on the Worker changed after this page loaded them. Nothing was applied, overwritten, or merged. Reload, review the drafts, and apply again.",
      };
    }
    const built = buildNextRevision(latest.flow, latest.annotations, mine);
    if (!built.ok) return { ...refused, error: "validation_failed", issues: built.issues, message: "Apply is blocked. Nothing was applied." };
    if (currentHead !== null) {
      built.flow.revision = currentHead;
      built.annotations.revision = currentHead;
    }
    const backstop = validateFlow(built.flow);
    if (!backstop.ok) return { ...refused, error: "validation_failed", message: "The next revision failed flow validation. Nothing was applied." };
    history.push({ flow: backstop.flow, annotations: built.annotations });
    for (const draft of mine) {
      if (typeof draft.changes.promptText !== "string") continue;
      const step = latest.flow.steps.find((item) => item.id === draft.stepId);
      if (step?.type === "agent" && step.promptId === this.fixturePrompt.promptId) this.fixturePrompt.text = draft.changes.promptText;
    }
    this.drafts = this.drafts.filter((draft) => !mine.includes(draft));
    this.highestRevision.set(input.flowId, backstop.flow.revision);
    this.draftRevisionByFlow.delete(input.flowId);
    this.shownDraftRevision.set(input.flowId, null);
    return {
      ok: true,
      flowId: input.flowId,
      revision: backstop.flow.revision,
      affects: "next_call_only",
      reachedKit: false,
      message: `Revision ${backstop.flow.revision} is published in this preview's memory. It affects the next call only. No kit was contacted.`,
    };
  }

  /**
   * Assigning points the kit at the shared flow. It never clones a flow or creates a flow id. It refuses a flow
   * with an emergency dial target, so pasting can never give a kit one (product decision 1).
   */
  async assignFlowToKit(input: KitFlowAssignment): Promise<AssignFlowResult> {
    if (!this.state?.kits.some((kit) => kit.kitId === input.kitId)) {
      return { ok: false, error: "unknown_kit", forked: false, message: "That kit is not in this sample. Nothing was assigned." };
    }
    const latest = this.latest(input.flowId);
    if (!latest) return { ok: false, error: "unknown_flow", forked: false, message: "That flow is not in this sample. Nothing was assigned." };
    if (emergencyDialSteps(latest.flow).length > 0) {
      return {
        ok: false,
        error: "emergency_not_configurable_in_flow",
        forked: false,
        message: "That flow has a Dial step with an emergency number (emergency_not_configurable_in_flow). Nothing was assigned.",
      };
    }
    const unchanged = this.state.assignments.get(input.kitId) === input.flowId;
    this.state.assignments.set(input.kitId, input.flowId);
    return {
      ok: true,
      flowId: input.flowId,
      revision: latest.flow.revision,
      forked: false,
      unchanged,
      affects: "next_call_only",
      message: unchanged
        ? "That kit already uses this shared flow. Nothing changed."
        : `Assigned the shared flow at revision ${latest.flow.revision}. It affects the next call only. No kit was contacted.`,
    };
  }

  private sampleCodes = 0;

  /** A made-up code in the real shape, so the dialog can be seen. It is not a credential and reaches no kit or Worker. */
  async createKitSetupCode(kitId: string, options: KitSetupCodeOptions = {}): Promise<KitSetupCodeResult> {
    if (!this.state?.assignments.has(kitId)) return { ok: false, replaced: false, message: "No setup code was made. That kit is not in this sample." };
    const kit = this.state.kits.find((item) => item.kitId === kitId);
    if (options.onlyIfNeverLinked && kit?.linked !== false) {
      return {
        ok: false,
        replaced: false,
        error: "kit_connected",
        message: "A kit has connected as this phone since this page was read. Nothing was replaced, and that kit still works.",
      };
    }
    if (kit) kit.hasCode = true;
    this.sampleCodes += 1;
    return { ok: true, setupCode: `yy1:sample.invalid:${this.sampleCodes}:sample-code-not-a-credential`, generation: this.sampleCodes, earlierConnectionEnded: true };
  }

  private kitSerial = 0;
  private flowSerial = 0;

  /**
   * Copies the starter's applied revision, keeping the starter's name, and assigns only this phone.
   * Drafts on the starter are not read. Preview memory only, one step.
   */
  /** Renames a phone in preview memory, with the same name rules as adding one. Its own name in another case is allowed. */
  async renameKit(kitId: string, displayName: string): Promise<RenameKitResult> {
    const kit = this.state?.kits.find((item) => item.kitId === kitId);
    if (!this.state || !kit) return { ok: false, gone: true, message: "That phone is not in this sample. The name was not changed." };
    const named = sampleKitName(displayName, this.state.kits.filter((item) => item.kitId !== kitId));
    if (!named.ok) return { ok: false, message: `${KIT_NAME_REFUSAL[named.error]} The name was not changed.` };
    if (named.name === kit.displayName) return { ok: true, displayName: named.name, unchanged: true, message: `The phone is already called ${named.name}. Nothing changed.` };
    kit.displayName = named.name;
    return { ok: true, displayName: named.name, unchanged: false, message: `Renamed to ${named.name} in preview memory.` };
  }

  async createKit(input: NewKit): Promise<CreateKitResult> {
    const state = this.state;
    if (!state) return { ok: false, error: "adapter_failed", message: "The sample is not loaded. No phone was added." };
    const named = sampleKitName(input.displayName, state.kits);
    if (!named.ok) return { ok: false, error: named.error, message: `${KIT_NAME_REFUSAL[named.error]} No phone was added.` };
    if (!state.groups.some((group) => group.groupId === input.groupId)) return { ok: false, error: "unknown_group", message: "That group is not in this sample. No phone was added." };
    if (!this.latest(input.flowId)) return { ok: false, error: "unknown_flow", message: "That flow is not in this sample. No phone was added." };
    if (state.kits.filter((kit) => kit.groupId === input.groupId).length >= SAMPLE_MAX_PHONES_PER_GROUP) {
      return { ok: false, error: "group_full", message: "That group already has as many phones as it can hold. Choose another group. No phone was added." };
    }
    if (state.kits.length >= SAMPLE_MAX_KITS) return { ok: false, error: "kit_limit", message: "This sample already has as many phones as it allows. No phone was added." };
    // Made by the adapter, never from the name.
    const starter = this.latest(input.flowId);
    if (!starter) return { ok: false, error: "unknown_flow", message: "That flow is not in this sample. No phone was added." };
    const banned = strictPromptStepIds(starter.flow);
    if (banned.length > 0) {
      const items = banned.map((stepId) => {
        const step = starter.flow.steps.find((item) => item.id === stepId);
        return {
          name: agentStepLabel(starter.flow, starter.annotations, stepId),
          text: step && "promptText" in step ? step.promptText : undefined,
        };
      });
      const canOpen = [...state.assignments.values()].includes(input.flowId);
      return { ok: false, error: "invalid_message", stepIds: banned, message: `${promptStepMessage(items, canOpen)} No phone was added.` };
    }
    const measured = JSON.stringify({ ...starter.flow, flowId: `flow_${"0".repeat(16)}`, revision: 1 });
    if (new TextEncoder().encode(measured).byteLength > FLOW_DEFINITION_MAX_BYTES) {
      return { ok: false, error: "flow_too_large", message: STARTER_TOO_LARGE };
    }
    this.kitSerial += 1;
    const kit: SampleKit = { kitId: `kit_sample_${this.kitSerial}`, displayName: named.name, groupId: input.groupId, linked: false };
    const copy = publishedDefinition(starter.flow, starter.flow.name);
    const flowId = this.storeCopy(copy);
    state.kits.push(kit);
    state.assignments.set(kit.kitId, flowId);
    return { ok: true, kit: { kitId: kit.kitId, displayName: kit.displayName }, message: `Added ${kit.displayName} in preview memory.` };
  }

  /**
   * One step: copy the definition, publish it as revision 1, and point only this phone at it.
   * An unknown phone is not_found. A phone already alone on the flow is not_shared.
   * A pending draft must be named by sourceDraftRevision. The whole draft moves to this phone: every unapplied revision at that base is deleted.
   * When that lock is newer than the applied revision, a placeholder of the applied revision is inserted at sourceDraftRevision + 1 and the next save is + 2.
   */
  async forkFlow(input: ForkFlowInput): Promise<ForkFlowResult> {
    const state = this.state;
    const kit = state?.kits.find((item) => item.kitId === input.kitId);
    if (!state || !kit) return { ok: false, error: "not_found", message: PHONE_GONE };
    const assigned = state.assignments.get(kit.kitId);
    const current = assigned ? this.latest(assigned) : undefined;
    const currentFlowId = assigned ?? null;
    const currentRevision = current?.flow.revision ?? null;
    const sourceLatest = this.latest(input.sourceFlowId);
    const currentDraftRevision = this.draftRevisionByFlow.get(input.sourceFlowId) ?? sourceLatest?.flow.revision ?? null;
    const conflict = (flowId: string | null, revision: number | null) => ({
      ok: false as const,
      error: "fork_conflict" as const,
      message: forkConflictMessage({
        sourceFlowId: input.sourceFlowId,
        baseRevision: input.baseRevision,
        currentFlowId: flowId,
        currentRevision: revision,
      }),
      currentFlowId: flowId,
      currentRevision: revision,
      currentDraftRevision,
    });
    if (input.baseRevision < 1 || assigned !== input.sourceFlowId || !current || current.flow.revision !== input.baseRevision) {
      return conflict(currentFlowId, currentRevision);
    }
    const head = this.draftRevisionByFlow.get(input.sourceFlowId) ?? current.flow.revision;
    const pending =
      this.drafts.some((draft) => draft.flowId === input.sourceFlowId && draft.baseRevision === current.flow.revision) ||
      this.pendingNames.has(input.sourceFlowId) ||
      head > current.flow.revision;
    if (pending) {
      if (input.sourceDraftRevision !== head) return conflict(currentFlowId, current.flow.revision);
    } else if (input.sourceDraftRevision !== undefined && input.sourceDraftRevision !== current.flow.revision) {
      return conflict(currentFlowId, current.flow.revision);
    }
    const sharers = [...state.assignments.values()].filter((flowId) => flowId === input.sourceFlowId).length;
    if (sharers < 2) return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    if (new TextEncoder().encode(JSON.stringify(input.definition)).length > FLOW_DEFINITION_MAX_BYTES) {
      return { ok: false, error: "flow_too_large", message: FORK_TOO_LARGE };
    }
    if (emergencyDialSteps(input.definition).length > 0) {
      return { ok: false, error: "adapter_failed", message: "That flow has an emergency number. Nothing was changed." };
    }
    const copy = structuredClone(input.definition);
    const check = structuredClone(copy);
    for (const step of check.steps) {
      if (step.type === "agent") delete step.promptText;
      delete (step as { label?: string }).label;
    }
    const validated = validateFlow({ ...check, flowId: "flow_fork_check", revision: 1 });
    if (!validated.ok) return { ok: false, error: "invalid_message", message: forkValidationMessage(validated.errors.map((error) => error.code)) };
    const sourceDraftRevision = input.sourceDraftRevision;
    const discardDraft = typeof sourceDraftRevision === "number" && sourceDraftRevision > current.flow.revision;
    if (discardDraft) {
      const measured = JSON.stringify({ ...current.flow, revision: 1 });
      if (new TextEncoder().encode(measured).byteLength > FLOW_DEFINITION_MAX_BYTES) {
        return { ok: false, error: "flow_too_large", message: SHARED_FORK_TOO_LARGE };
      }
    }
    if (discardDraft) {
      this.drafts = this.drafts.filter((draft) => draft.flowId !== input.sourceFlowId || draft.baseRevision !== current.flow.revision);
      this.pendingNames.delete(input.sourceFlowId);
      const placeholder = sourceDraftRevision + 1;
      this.highestRevision.set(input.sourceFlowId, Math.max(this.highestRevision.get(input.sourceFlowId) ?? 0, placeholder));
      this.draftRevisionByFlow.set(input.sourceFlowId, placeholder);
      this.placeholderFlows.add(input.sourceFlowId);
      const retired = this.retiredRevisions.get(input.sourceFlowId) ?? new Set<number>();
      for (let revision = current.flow.revision + 1; revision <= sourceDraftRevision; revision += 1) retired.add(revision);
      this.retiredRevisions.set(input.sourceFlowId, retired);
    }
    const flowId = this.storeCopy(copy);
    state.assignments.set(kit.kitId, flowId);
    const sharedDraftDiscarded = discardDraft;
    return {
      ok: true,
      flowId,
      revision: 1,
      kitId: kit.kitId,
      sharedDraftDiscarded,
      message: forkSuccessToast(kit.displayName, sharedDraftDiscarded),
    };
  }

  /**
   * One step for Copy from… and New flow. Revision 1 is applied and only this phone moves.
   * The definition is checked strictly, before the phone is looked up. The posted flow id is not read.
   * The flow it leaves, including drafts, is not changed. An unknown phone is not_found.
   * A phone that is no longer on expectedFlowId is fork_conflict, with currentFlowId only.
   */
  async newPhoneFlow(input: NewPhoneFlowInput): Promise<NewPhoneFlowResult> {
    const banned = strictPromptStepIds(input.definition);
    if (banned.length > 0) {
      const items = banned.map((stepId) => {
        const step = input.definition.steps.find((item) => item.id === stepId);
        return {
          name: agentStepLabel(input.definition, null, stepId),
          text: step && "promptText" in step ? step.promptText : undefined,
        };
      });
      const canOpen = [...(this.state?.assignments.values() ?? [])].includes(input.definition.flowId);
      return { ok: false, error: "invalid_message", stepIds: banned, message: promptStepMessage(items, canOpen) };
    }
    if (emergencyDialSteps(input.definition).length > 0) {
      return { ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED };
    }
    const copy = structuredClone(input.definition);
    const check = structuredClone(copy);
    for (const step of check.steps) {
      if (step.type === "agent") delete step.promptText;
      delete (step as { label?: string }).label;
    }
    const validated = validateFlow({ ...check, flowId: "flow_new_check", revision: 1 });
    if (!validated.ok) return { ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED };
    if (new TextEncoder().encode(JSON.stringify(input.definition)).length > FLOW_DEFINITION_MAX_BYTES) {
      return { ok: false, error: "flow_too_large", message: COPY_TOO_LARGE };
    }
    const state = this.state;
    const kit = state?.kits.find((item) => item.kitId === input.kitId);
    if (!state || !kit) return { ok: false, error: "not_found", message: PHONE_GONE };
    const assigned = state.assignments.get(kit.kitId) ?? null;
    if (assigned !== input.expectedFlowId) {
      return { ok: false, error: "fork_conflict", currentFlowId: assigned, message: assigned === null ? PHONE_HAS_NO_FLOW : PHONE_ON_ANOTHER };
    }
    const flowId = this.storeCopy(copy);
    state.assignments.set(kit.kitId, flowId);
    return { ok: true, flowId, revision: 1, kitId: kit.kitId, message: `${kit.displayName} now has its own flow.` };
  }

  /** One new applied revision under the new name. Refused while step drafts or a pending rename wait on the flow. */
  async renameFlow(input: RenameFlowInput): Promise<RenameFlowResult> {
    const history = this.state?.revisions.get(input.flowId);
    const latest = history?.at(-1);
    if (!history || !latest) return { ok: false, message: "That flow is not in this sample. Nothing was renamed." };
    if (latest.flow.revision !== input.baseRevision) {
      return { ok: false, message: "This flow changed since the page loaded. Nothing was renamed. Reload and try again." };
    }
    if (this.drafts.some((draft) => draft.flowId === input.flowId) || this.draftRevisionByFlow.has(input.flowId) || this.pendingNames.has(input.flowId)) {
      return { ok: false, message: "This flow has step drafts waiting. Apply or discard them first. Nothing was renamed." };
    }
    const revision = Math.max(latest.flow.revision, this.highestRevision.get(input.flowId) ?? 0) + 1;
    // A phone's own copy carries prompt text on its steps, which validation refuses, so the check runs on a copy
    // without it and the stored revision keeps the steps as they were.
    const renamed = { ...structuredClone(latest.flow), name: input.name, revision };
    const check = structuredClone(renamed);
    for (const step of check.steps) {
      if (step.type === "agent") delete step.promptText;
    }
    const checked = validateFlow(check);
    if (!checked.ok) return { ok: false, message: `That name was refused (${checked.errors.map((item) => item.code).join(", ")}). Nothing was renamed.` };
    history.push({ flow: renamed, annotations: { ...latest.annotations, revision } });
    this.highestRevision.set(input.flowId, revision);
    return { ok: true, revision, message: `Renamed to ${checked.flow.name} in preview memory.` };
  }

  /** Refuses while any phone uses the flow. Nothing is deleted in that case. `phoneCount` is how many. */
  async deleteFlow(flowId: string): Promise<DeleteFlowResult> {
    const state = this.state;
    if (!state?.revisions.has(flowId)) return { ok: false, error: "not_found", message: "That flow is not in this sample. Nothing was deleted." };
    const phoneCount = [...state.assignments.values()].filter((assigned) => assigned === flowId).length;
    if (phoneCount > 0) return { ok: false, error: "flow_in_use", phoneCount, message: flowInUseMessage(phoneCount) };
    state.revisions.delete(flowId);
    this.drafts = this.drafts.filter((draft) => draft.flowId !== flowId);
    this.draftRevisionByFlow.delete(flowId);
    this.highestRevision.delete(flowId);
    return { ok: true, flowId, deleted: true, message: "Deleted. No phone was using it." };
  }

  private unusedFlowName(name: string): string {
    const taken = new Set(
      [...(this.state?.revisions.values() ?? [])].flatMap((history) => {
        const existing = history.at(-1)?.flow.name;
        return existing ? [existing] : [];
      }),
    );
    if (!taken.has(name)) return name;
    let n = 2;
    while (taken.has(`${name} ${n}`)) n += 1;
    return `${name} ${n}`;
  }

  /** Stores a new flow at revision 1. Prompt text on steps is kept; validation would drop it. */
  private storeCopy(definition: FlowRevision): string {
    this.flowSerial += 1;
    const flowId = `flow_copy_${this.flowSerial}`;
    const flow = structuredClone(definition);
    flow.flowId = flowId;
    flow.revision = 1;
    this.state?.revisions.set(flowId, [published(flow)]);
    return flowId;
  }

  /** A new group starts empty with the default ring time, set to the planned ring-every-idle-phone rule. Preview memory only. */
  async createGroup(displayName: string): Promise<CreateGroupResult> {
    const state = this.state;
    if (!state) return groupFailure("adapter_failed", "The sample is not loaded. No group was created.");
    if (state.groups.length >= GROUP_LIMITS.maxGroups) {
      return groupFailure("group_limit", `There are already ${GROUP_LIMITS.maxGroups} groups, the most allowed. No group was created.`);
    }
    const named = validateGroupName(displayName, { taken: state.groups.map((group) => group.displayName) });
    if (!named.ok) return groupFailure(named.error, `${GROUP_NAME_REFUSAL[named.error]} No group was created.`);
    this.groupSerial += 1;
    const group: SampleGroup = {
      // Made by the adapter, never from the name, so an id can never read as a dial target.
      groupId: `group_sample_${this.groupSerial}`,
      displayName: named.name,
      ringPolicy: DEFAULT_RING_POLICY,
      ringSeconds: RING_SECONDS.default,
      version: 1,
    };
    state.groups.push(group);
    return { ok: true, group: this.groupRow(state, group), message: `Created ${named.name} in preview memory. It has no phones yet, so it rings nothing.` };
  }

  /** One Apply for the whole form. Nothing is stored as a draft. A stale `baseVersion` changes nothing. */
  async updateGroup(input: GroupUpdate): Promise<UpdateGroupResult> {
    const state = this.state;
    const group = state?.groups.find((item) => item.groupId === input.groupId);
    if (!state || !group) return groupFailure("unknown_group", "That group is not in this sample. Nothing changed.");
    if (input.baseVersion !== group.version) return versionConflict(group);
    let displayName = group.displayName;
    if (input.displayName !== undefined) {
      const others = state.groups.filter((item) => item !== group).map((item) => item.displayName);
      const named = validateGroupName(input.displayName, { taken: others });
      if (!named.ok) return groupFailure(named.error, `${GROUP_NAME_REFUSAL[named.error]} Nothing changed.`);
      displayName = named.name;
    }
    let ringSeconds = group.ringSeconds;
    if (input.ringSeconds !== undefined) {
      if (!ringSecondsValid(input.ringSeconds)) {
        return groupFailure("ring_seconds_out_of_range", `Ring time must be a whole number of seconds from ${RING_SECONDS.min} to ${RING_SECONDS.max}. Nothing changed.`);
      }
      ringSeconds = input.ringSeconds;
    }
    const unchanged = displayName === group.displayName && ringSeconds === group.ringSeconds;
    if (!unchanged) {
      group.displayName = displayName;
      group.ringSeconds = ringSeconds;
      group.version += 1;
    }
    return {
      ok: true,
      group: this.groupRow(state, group),
      unchanged,
      affects: "next_ring_only",
      message: unchanged ? "Nothing differs from the group as it is. Nothing changed." : `${displayName} is updated in preview memory. It affects the next ring only.`,
    };
  }

  /** Only an empty group, and never the last one. */
  async deleteGroup(groupId: string, baseVersion: number): Promise<DeleteGroupResult> {
    const state = this.state;
    const group = state?.groups.find((item) => item.groupId === groupId);
    if (!state || !group) return groupFailure("unknown_group", "That group is not in this sample. Nothing was deleted.");
    if (baseVersion !== group.version) return versionConflict(group);
    const phones = state.kits.filter((kit) => kit.groupId === groupId).length;
    if (phones > 0) {
      return groupFailure("group_not_empty", `${group.displayName} still has ${phones} ${phones === 1 ? "phone" : "phones"}. Move ${phones === 1 ? "it" : "them"} to another group first. Nothing was deleted.`);
    }
    if (state.groups.length === 1) return groupFailure("last_group", "This is the only group, and every phone needs one. Nothing was deleted.");
    state.groups = state.groups.filter((item) => item !== group);
    return { ok: true, groupId, message: `Deleted ${group.displayName} from preview memory.` };
  }

  /** Moves one phone. Its flow and any call in progress are untouched. */
  async moveKitToGroup(kitId: string, groupId: string): Promise<MoveKitResult> {
    const state = this.state;
    const kit = state?.kits.find((item) => item.kitId === kitId);
    if (!state || !kit) return groupFailure("unknown_kit", "That phone is not in this sample. Nothing was moved.");
    const group = state.groups.find((item) => item.groupId === groupId);
    if (!group) return groupFailure("unknown_group", "That group is not in this sample. Nothing was moved.");
    const unchanged = kit.groupId === groupId;
    kit.groupId = groupId;
    return {
      ok: true,
      kitId,
      groupId,
      unchanged,
      affects: "next_ring_only",
      message: unchanged
        ? `${kit.displayName} is already in ${group.displayName}. Nothing changed.`
        : `${kit.displayName} now rings with ${group.displayName}, from the next ring. Its flow did not change.`,
    };
  }

  private groupSerial = 0;

  private groupRow(state: SampleState, group: SampleGroup): GroupRow {
    return { ...group, kitCount: state.kits.filter((kit) => kit.groupId === group.groupId).length };
  }

  /** Test-only. A pending rename on the current draft. It does not change the applied revision. */
  setPendingRenameForTest(flowId: string, name: string): void {
    const latest = this.latest(flowId);
    if (!latest) throw new Error("unknown flow");
    this.pendingNames.set(flowId, name);
    if (!this.draftRevisionByFlow.has(flowId)) this.noteDraft(flowId, latest.flow.revision);
  }

  /**
   * Test-only hook, not on the port and not reachable from any URL flag: publishes an unchanged revision N+1 as if
   * another editor had applied first.
   */
  publishExternalRevisionForTest(flowId: string): number {
    const history = this.state?.revisions.get(flowId);
    const latest = history?.at(-1);
    if (!history || !latest) throw new Error("unknown flow");
    const revision = latest.flow.revision + 1;
    history.push({
      flow: { ...structuredClone(latest.flow), revision },
      annotations: { ...structuredClone(latest.annotations), revision },
    });
    return revision;
  }

  /** Test-only read of every published revision of a flow, oldest first, as copies. Not on the port. */
  publishedRevisionsForTest(flowId: string): { flow: FlowRevision; annotations: FlowAnnotations }[] {
    return structuredClone(this.state?.revisions.get(flowId) ?? []);
  }

  /**
   * Test-only, not on the port and not reachable from any URL flag: serves `flow` as the latest revision, as if
   * Server had published it. It skips the dashboard rules and validateFlow on purpose so tests can prove the paste
   * and Apply guards catch such a flow.
   */
  publishFlowForTest(flow: FlowRevision): void {
    const history = this.state?.revisions.get(flow.flowId);
    if (!history) throw new Error("unknown flow");
    history.push({ flow: structuredClone(flow), annotations: { flowId: flow.flowId, revision: flow.revision, steps: {} } });
  }

  private latest(flowId: string): PublishedRevision | undefined {
    return this.state?.revisions.get(flowId)?.at(-1);
  }

  private buildSnapshot(state: SampleState): DashboardSnapshot {
    const readiness = buildReadiness({
      secretPresent: false,
      kitOptedIn: state.publicAiOptIn,
      modelSetting: state.modelSetting,
    });
    const served = [...state.revisions.values()].flatMap((history) => history.slice(-1));
    const kits = state.kits.map((kit) => {
      const flow = this.latest(state.assignments.get(kit.kitId) ?? "")?.flow;
      const entry = flow?.steps.find((step) => step.id === flow.entryStepId);
      const group = state.groups.find((item) => item.groupId === kit.groupId);
      if (!flow || !entry || !group) throw new Error("assignment mismatch");
      const row: KitRow = {
        kitId: kit.kitId,
        displayName: kit.displayName,
        groupId: kit.groupId,
        groupDisplayName: group.displayName,
        ringPolicy: group.ringPolicy,
        flowId: flow.flowId,
        revision: flow.revision,
        entryStepId: entry.id,
        entryType: entry.type,
        menuOrGreetingBeforeAgent: entry.type !== "agent",
        capture: { enabled: this.captureOn.has(kit.kitId), storesCalls: false },
        link: kit.linked === false ? "never_linked" : "linked",
        deviceCredential: kit.linked !== false || kit.hasCode === true,
        firmware:
          kit.linked === false
            ? { version: null, reportedAt: null, updateAvailable: false }
            : { version: "0.1.0", reportedAt: null, updateAvailable: true },
      };
      return row;
    });
    return {
      mode: "sample_preview",
      banner: SAMPLE_PREVIEW_BANNER,
      persistence: "local_sample_only",
      groupsEditable: true,
      kitCreation: true,
      kitRename: true,
      firmwareBuilds: true,
      firmwareLatest: this.firmware,
      promptEditing: true,
      flowFork: true,
      appliedToKit: false,
      chatsAvailable: chatsAvailableFromCapture({
        recordingImplemented: readiness.recording.implemented,
        transcriptsImplemented: readiness.transcripts.implemented,
      }),
      kits,
      groups: state.groups.map((group) => this.groupRow(state, group)),
      flows: served.map((item) => structuredClone(item.flow)),
      prompts: [{ ...this.fixturePrompt }],
      stepAnnotations: served.map((item) => structuredClone(item.annotations)),
      stepDrafts: structuredClone(this.drafts),
      unreadableDraftFlowIds: [],
      draftRevisionByFlowId: Object.fromEntries(this.draftRevisionByFlow),
      currentDraftByFlowId: Object.fromEntries(
        [...this.draftRevisionByFlow.keys()].flatMap((flowId) => {
          const latest = this.latest(flowId);
          if (!latest) return [];
          const document = savedDraftDocument(latest.flow, latest.annotations, this.drafts, this.pendingNames.get(flowId));
          return document ? [[flowId, document]] : [];
        }),
      ),
      capability: readiness.capability,
      readiness,
      declaredPairs: declaredPairsFromCapability(readiness.capability),
      presenceByKitId: Object.fromEntries(
        state.kits.map((kit) => [kit.kitId, kit.kitId === KIT_ID ? structuredClone(this.machine) : initialKitState()]),
      ),
      proposals: {
        saveApply: PRODUCT_PROPOSALS.saveApply,
        copyVsSharedRevision: PRODUCT_PROPOSALS.copyVsSharedRevision,
        ringCandidateRetry: PRODUCT_PROPOSALS.ringCandidateRetry,
        ringAnswer: PRODUCT_PROPOSALS.ringAnswer,
      },
    };
  }
}

/** Validates the fixtures once. Later state lives in memory, so a revision bump does not break `read()`. */
function buildState(scenario: "default" | "shared"): SampleState {
  const desk = readDesk(deskHandset);
  const validated = validateFlow(agentFirstFlow);
  if (!validated.ok) throw new Error("fixture flow rejected");
  const flow = validated.flow;
  const entry = flow.steps.find((step) => step.id === flow.entryStepId);
  const entryIndex = flow.steps.findIndex((step) => step.id === flow.entryStepId);
  if (!entry || entry.type !== "agent" || entryIndex !== 0) throw new Error("agent entry is not first");
  if (desk.assignment.flowId !== flow.flowId || desk.assignment.revision !== flow.revision) {
    throw new Error("assignment mismatch");
  }
  if (desk.kitId !== KIT_ID || flow.entryStepId !== "agent_entry") throw new Error("fixture ids");
  const modelSetting = GEMINI_LIVE_MODEL_ALLOWLIST[0];
  if (!modelSetting) throw new Error("allowlist empty");
  const kits: SampleKit[] = [
    {
      kitId: desk.kitId,
      displayName: desk.displayName,
      groupId: desk.group.groupId,
    },
  ];
  const groups: SampleGroup[] = [
    {
      groupId: desk.group.groupId,
      displayName: desk.group.displayName,
      ringPolicy: desk.group.ringPolicy,
      ringSeconds: RING_SECONDS.default,
      version: 1,
    },
  ];
  const revisions = new Map<string, PublishedRevision[]>([[flow.flowId, [published(flow)]]]);
  const assignments = new Map<string, string>([[desk.kitId, flow.flowId]]);
  if (scenario === "shared") {
    const all = validateFlow(allStepsFlow);
    if (!all.ok) throw new Error("all-steps fixture rejected");
    kits.push({
      kitId: HALL_KIT_ID,
      displayName: "Hall Handset",
      groupId: "group_hall",
    });
    groups.push({ groupId: "group_hall", displayName: "Hall", ringPolicy: desk.group.ringPolicy, ringSeconds: RING_SECONDS.default, version: 1 });
    revisions.set(all.flow.flowId, [published(all.flow)]);
    assignments.set(HALL_KIT_ID, all.flow.flowId);
  }
  return { kits, groups, revisions, assignments, modelSetting, publicAiOptIn: desk.publicAiOptIn };
}

const GROUP_NAME_REFUSAL: Record<GroupNameError, string> = {
  invalid_group_name: `A group name needs 1 to ${GROUP_LIMITS.nameMaxChars} characters.`,
  group_name_taken: "Another group already has that name.",
  emergency_name_refused: "A group cannot be named after an emergency service or number, because a group can never reach one.",
};

/** The add-phone and rename name check for the sample, against the other phones' names. */
function sampleKitName(
  raw: unknown,
  others: readonly SampleKit[],
): { ok: true; name: string } | { ok: false; error: "invalid_kit_name" | "kit_name_taken" | "emergency_name_refused" } {
  const named = validateGroupName(raw, { taken: others.map((kit) => kit.displayName) });
  if (named.ok) return named;
  return { ok: false, error: named.error === "invalid_group_name" ? "invalid_kit_name" : named.error === "group_name_taken" ? "kit_name_taken" : "emergency_name_refused" };
}

const KIT_NAME_REFUSAL: Record<"invalid_kit_name" | "kit_name_taken" | "emergency_name_refused", string> = {
  invalid_kit_name: `A phone name needs 1 to ${GROUP_LIMITS.nameMaxChars} characters.`,
  kit_name_taken: "Another phone already has that name.",
  emergency_name_refused: "A phone cannot be named after an emergency service or number.",
};

function groupFailure(error: GroupFailure["error"], message: string): GroupFailure {
  return { ok: false, error, message };
}

function versionConflict(group: SampleGroup): GroupFailure {
  return {
    ok: false,
    error: "version_conflict",
    currentVersion: group.version,
    message: `${group.displayName} changed since this was opened. Nothing was changed. Reload to see it as it is now.`,
  };
}

function published(flow: FlowRevision): PublishedRevision {
  return { flow, annotations: { flowId: flow.flowId, revision: flow.revision, steps: {} } };
}

function readPrompt(value: unknown): PromptDocument {
  if (!isRecord(value)) throw new Error("prompt shape");
  if (value.promptId !== "prompt_adult_desk") throw new Error("prompt id");
  if (typeof value.text !== "string" || value.text.trim().length === 0) throw new Error("prompt text missing");
  if (value.authority !== "inert_data_not_operator_authorization") throw new Error("prompt authority");
  return {
    promptId: "prompt_adult_desk",
    text: value.text,
    authority: "inert_data_not_operator_authorization",
    // Product decision 5: the prompt fixture has no source path field, so none is reported or invented.
    sourcePath: null,
  };
}

interface DeskFixture {
  kitId: string;
  displayName: string;
  publicAiOptIn: boolean;
  assignment: { flowId: string; revision: number };
  group: { groupId: string; displayName: string; ringPolicy: string; memberKitIds: string[] };
}

function readDesk(value: unknown): DeskFixture {
  if (!isRecord(value) || !isRecord(value.group) || !isRecord(value.assignment)) throw new Error("desk shape");
  const members = value.group.memberKitIds;
  if (!Array.isArray(members) || members.some((item) => typeof item !== "string")) throw new Error("desk members");
  const memberKitIds = members.filter((item): item is string => typeof item === "string");
  if (
    typeof value.kitId !== "string" ||
    typeof value.displayName !== "string" ||
    typeof value.publicAiOptIn !== "boolean" ||
    typeof value.assignment.flowId !== "string" ||
    typeof value.assignment.revision !== "number" ||
    typeof value.group.groupId !== "string" ||
    typeof value.group.displayName !== "string" ||
    typeof value.group.ringPolicy !== "string"
  ) {
    throw new Error("desk fields");
  }
  return {
    kitId: value.kitId,
    displayName: value.displayName,
    publicAiOptIn: value.publicAiOptIn,
    assignment: { flowId: value.assignment.flowId, revision: value.assignment.revision },
    group: {
      groupId: value.group.groupId,
      displayName: value.group.displayName,
      ringPolicy: value.group.ringPolicy,
      memberKitIds,
    },
  };
}

/** Preview simulation only (`yySaveDelay`, `yyFailSave`, `yyFailRefresh`, `yyScenario`). It does not change the sample banner. Not a product control. */
function previewFlag(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

