import type { AiVoiceId } from "../../../shared/contracts/integrations";
import type {
  FlowRevision,
  KitMachineState,
  KitStatus,
  PublicCapability,
  Readiness,
  StepType,
  UnresolvedProposal,
} from "../../../shared/contracts/index";
import type { AgentLanguage } from "../../../shared/contracts/flow";
import type { CalendarSettings, FlowMenu, FlowQuestion } from "./flow-texts";
import type { IntegrationStatus } from "../../../shared/contracts/integrations";
import type {
  ApplyDraftsRequestProposal,
  ApplyIssueCodeProposal,
  FlowAnnotationsProposal,
  FlowStepDraftProposal,
  KitFlowAssignmentProposal,
  StepAnnotationProposal,
  StepDraftChangesProposal,
} from "../../../shared/contracts/proposals";

export type { IntegrationStatus };
export type { FlowRevision, KitMachineState, KitStatus, PublicCapability, Readiness };
export type { ApplyDraftsRequestProposal as ApplyDraftsRequest, KitFlowAssignmentProposal as KitFlowAssignment };

/*
 * Typed spoken line (TTS): dashboard-local only (a product decision).
 * The UI field is hidden and Save/Apply refuse `ttsText` until Server says where the runtime reads it. Server's
 * planned shape (Play `text` with exactly one of assetId/text, Gather `promptText`, inside definition_json) is not
 * frozen, so none of this is in shared/contracts.
 */
export interface StepAnnotation extends StepAnnotationProposal {
  ttsText?: string;
}

export interface FlowAnnotations extends Omit<FlowAnnotationsProposal, "steps"> {
  steps: Record<string, StepAnnotation>;
}

export interface StepDraftChanges extends StepDraftChangesProposal {
  ttsText?: string | null;
  /**
   * Agent step only. Trimmed prompt text for this draft. Absent means the published prompt is unchanged.
   * Apply is what makes a call read it.
   */
  /** `null` means this draft drops `promptText`, so a call falls back to the prompt table. */
  promptText?: string | null;
  /**
   * Agent step only. The language the agent speaks, a code from AGENT_LANGUAGES or "auto". Absent means unchanged.
   * A step with no `language` speaks English.
   */
  language?: AgentLanguage;
  /**
   * Agent step only. Which AI agent the step talks through. `null` means this draft drops the step's `provider`, so it
   * is Gemini again. Absent means unchanged.
   */
  provider?: AiVoiceId | null;
  /**
   * Agent step only. The AI's voice, one of the step's agent's own voices (ai-voices.ts). `null` means this draft
   * drops the step's voice, so calls use the agent's default. Absent means unchanged.
   */
  companionActions?: string[] | null;
  voice?: string | null;
}

export interface StepDraft extends Omit<FlowStepDraftProposal, "changes"> {
  changes: StepDraftChanges;
}

export type DraftIssueCode =
  | ApplyIssueCodeProposal
  | "tts_not_allowed_on_step"
  | "tts_empty"
  | "tts_too_long"
  | "prompt_not_agent"
  | "prompt_empty"
  | "prompt_too_long"
  | "prompt_invalid"
  | "language_not_agent"
  | "language_invalid"
  | "voice_not_agent"
  | "voice_invalid"
  | "provider_invalid";

/** `PresenceLink` is part of `KitMachineState` but is not re-exported by the contract index. */
export type PresenceLink = KitMachineState["presence"];

export const SAMPLE_PREVIEW_BANNER =
  "Sample preview. Local contract fixtures only. This is not connected to a kit, Worker, or provider, and it is not call-ready.";

export const UNCONFIGURED_MESSAGE =
  "This dashboard is unconfigured. The v0 bootstrap has no HTTP routes (no_http_routes_in_bootstrap). No kit assignment, flow, or call is loaded.";

export type PortErrorCode = "unconfigured" | "adapter_failed" | "missing_capability" | "unsupported" | "not_ready";

export interface PortFailure {
  ok: false;
  error: PortErrorCode;
  message: string;
}

export interface PromptDocument {
  promptId: string;
  text: string;
  authority: "inert_data_not_operator_authorization";
  /**
   * The real source path from the adapter's data, such as `flows/<name>.md`, or null when the data has none.
   * The UI never invents one; null reads "from the flow definition". The source path stays read-only.
   * The prompt text is editable when the port has `saveAgentPrompt`.
   */
  sourcePath: string | null;
}

export interface DeclaredModelPair {
  providerId: string;
  modelId: string;
  resourceName: string | null;
  adapter: string;
  callerSelectable: false;
  verified: false;
  callReady: false;
  configurationLabel: "unverified_development_configuration";
}

export interface KitRow {
  kitId: string;
  displayName: string;
  groupId: string;
  groupDisplayName: string;
  ringPolicy: string;
  flowId: string;
  revision: number;
  entryStepId: string;
  /** An assigned flow may not start on an agent, so these follow the latest applied revision of `flowId`. */
  entryType: StepType;
  menuOrGreetingBeforeAgent: boolean;
  /**
   * AI agent calls for this kit, when the adapter can report it. `optedIn` is the owner's switch for this kit.
   * `configured` says the Worker has a Gemini secret; it is not consent and not proof the key works.
   */
  ai?: { optedIn: boolean; configured: boolean };
  /**
   * The user's recording switch for this kit, when the adapter can report it. It works the same on every kit.
   * `storesCalls` false means the switch is saved but nothing is recorded yet. True means calls on a phone whose
   * switch is on are recorded and kept for 30 days. The adapter can list those calls and download them as a zip.
   * It cannot play them.
   */
  capture?: { enabled: boolean; storesCalls: boolean };
  /**
   * The owner's "Only adults use this phone" mark, when the adapter reports the kit's audience: true for `adult`,
   * false for anything else. It locks nothing; it only decides whether the AI confirm adds the
   * not-adults-only line (when the phone is not marked adults-only).
   */
  adultsOnly?: boolean;
  /**
   * Whether a kit has ever connected as this phone. `never_linked`: the Worker's presence for it is still
   * `never_observed`, so making a setup code cannot cut off a working kit. `linked`: it has connected at least once.
   * `unknown`, or absent: the presence could not be read, and the card treats the phone as set up.
   */
  link?: KitLink;
  /** True when the phone has a device credential that is not revoked. A code made but never used is still true. */
  deviceCredential?: boolean;
  /**
   * The firmware version the kit last reported when it connected, and when (ISO time). `version: null`: the kit
   * has not reported one (it has not connected since, or its firmware predates reporting). Absent: the adapter's
   * source cannot report firmware (an older Worker), and the card shows no firmware line.
   */
  firmware?: {
    version: string | null;
    reportedAt: string | null;
    /** True when the kit reported a version older than the newest uploaded build. Absent from an older Worker. */
    updateAvailable?: boolean;
    /** False when the reported firmware predates updates over the air (it needs one USB flash). Absent: not known. */
    takesUpdates?: boolean;
    /**
     * The kit's latest report on an update it was sent, or null when there is none. Absent from an older Worker. The
     * phone list shows it only while the phone is behind and runs a version other than the report's.
     */
    update?: { version: string; state: string; reason: string | null; at: string } | null;
  };
  /**
   * The background noise filter: `strength` 0 (off) to 100, `set` false while it is the default, and
   * `takesSetting` true when the kit's reported firmware can use it. Absent from a Worker without the setting.
   */
  roomFilter?: { strength: number; set: boolean; takesSetting: boolean };
}

/** One uploaded firmware build. `sha256` is lowercase hex of its bytes. */
export interface FirmwareBuild {
  version: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string;
}

/** `uploads` false: the Worker has no storage for builds bound, so the page lists but cannot upload. */
export type FirmwareListResult = { ok: true; builds: FirmwareBuild[]; latest: FirmwareBuild | null; uploads: boolean } | { ok: false; message: string };
export type FirmwareUpdateResult = { ok: boolean; message: string };
export type FirmwareChange = { ok: true; message: string; latest: FirmwareBuild | null } | { ok: false; message: string };

export type KitLink = "never_linked" | "linked" | "unknown";

export interface GroupRow {
  groupId: string;
  displayName: string;
  ringPolicy: string;
  kitCount: number;
  /** How long this group rings, in seconds. Absent when the adapter's source does not report it. */
  ringSeconds?: number;
  /** Changes on every edit of the group. An edit names the version it was made on. Absent from a source that does not report it (an older Worker). */
  version?: number;
}

/** `worker_draft`: the draft is an unapplied flow revision stored by the Worker. Still not applied. */
export type DraftPersistence = "local_sample_only" | "worker_draft";

export interface DashboardSnapshot {
  /** `local_worker`: read from a Worker over HTTP with an operator session (the `live/` entry). */
  mode: "sample_preview" | "local_worker";
  banner: string;
  persistence: DraftPersistence;
  /** True only when the adapter can ask the Worker to ring a kit. The sample and the unconfigured entry cannot. */
  ringAvailable?: boolean;
  /** True only when the adapter can create, edit, delete, and move phones between groups. */
  groupsEditable?: boolean;
  /** True only when the adapter can ring a whole group (`ringGroup`). */
  groupRingAvailable?: boolean;
  /** True only when the adapter can add a phone (`createKit`). An older Worker without the add-phone route reports false. */
  kitCreation?: boolean;
  /** True only when the adapter can rename a phone (`renameKit`). An older Worker without the rename route reports false. */
  kitRename?: boolean;
  /** True only when the Worker has the agent-prompt draft route. Absent on an older Worker. */
  promptEditing?: boolean;
  /**
   * True only when the Worker has the operator account routes (list, add, remove), so the Operators page can work.
   * An older Worker reports false, and the sample preview has no operator accounts.
   */
  operatorAdmin?: boolean;
  /**
   * True when the Worker can hold firmware builds (its routes and migration 0019), so the Firmware page can work.
   * `firmwareLatest` is the newest uploaded build, or null when none has been uploaded.
   */
  firmwareBuilds?: boolean;
  firmwareLatest?: FirmwareBuild | null;
  /**
   * The dashboard read's `flowFork` flag. True only when this Worker can fork one phone's flow in one request.
   * Absent or false: Just this phone does not call, and nothing is copied and then assigned.
   */
  flowFork?: boolean;
  appliedToKit: false;
  chatsAvailable: boolean;
  kits: KitRow[];
  groups: GroupRow[];
  flows: FlowRevision[];
  prompts: PromptDocument[];
  /** Labels of the revision in `flows`, one record per flow. */
  stepAnnotations: FlowAnnotations[];
  /** Saved drafts keyed by (flowId, baseRevision, stepId). A draft is never part of `flows` until Apply. */
  stepDrafts: StepDraft[];
  /**
   * Flows whose newest unapplied revision changes more than a label, branch target, or agent prompt.
   * Those revisions are not in `stepDrafts`. An empty list means every newest revision was readable.
   */
  unreadableDraftFlowIds: string[];
  /**
   * Newest unapplied revision of each flow that has a draft, including a placeholder left after a fork.
   * Absent for a flow with no draft. Revision numbers are never reused.
   */
  draftRevisionByFlowId?: Record<string, number>;
  /**
   * The newest unapplied revision of a flow, when one exists. Just this phone copies this document,
   * then adds only this phone's unsaved edits. Absent when the flow has no draft.
   */
  currentDraftByFlowId?: Record<string, FlowRevision>;
  capability: PublicCapability;
  readiness: Readiness;
  declaredPairs: DeclaredModelPair[];
  presenceByKitId: Record<string, KitMachineState>;
  proposals: {
    saveApply: UnresolvedProposal;
    copyVsSharedRevision: UnresolvedProposal;
    ringCandidateRetry: UnresolvedProposal;
    ringAnswer: UnresolvedProposal;
  };
}

export type ReadResult = { ok: true; snapshot: DashboardSnapshot } | PortFailure;

export type DraftKey = Pick<FlowStepDraftProposal, "flowId" | "baseRevision" | "stepId">;

export interface DraftIssue {
  code: DraftIssueCode;
  stepId: string;
  message: string;
}

/** Save keeps a draft only. It never publishes a revision. A Save conflict has no `overwritten`/`merged` fields; Apply's does. */
export type SaveStepDraftResult =
  | {
      ok: true;
      stored: boolean;
      /** True when an earlier draft for this key existed and this save left no draft in its place. */
      removedEarlierDraft: boolean;
      persistence: DraftPersistence;
      applied: false;
      message: string;
    }
  | {
      ok: false;
      error: "validation_failed" | "conflict" | "unconfigured" | "adapter_failed";
      message: string;
      applied: false;
      issues?: DraftIssue[];
      currentRevision?: number;
    };

export interface SaveAgentPromptInput {
  flowId: string;
  baseRevision: number;
  stepId: string;
  text: string;
}

/** Saves the prompt onto the flow draft. It does not publish. `applied` is false on every result. */
export type SaveAgentPromptResult =
  | {
      ok: true;
      stored: boolean;
      persistence: DraftPersistence;
      applied: false;
      message: string;
      /** The Worker revision this save landed on. Absent when the adapter has no separate draft revision. */
      revision?: number;
    }
  | {
      ok: false;
      error: "validation_failed" | "conflict" | "not_found" | "not_agent_step" | "adapter_failed";
      message: string;
      applied: false;
      currentRevision?: number;
    };

export type DiscardDraftResult =
  | { ok: true; removed: boolean; message: string }
  | { ok: false; error: "unconfigured" | "adapter_failed"; message: string };

/** Apply publishes a new revision of the same flow. It affects the next call only and reaches no kit directly. */
export type ApplyDraftsResult =
  | {
      ok: true;
      flowId: string;
      revision: number;
      affects: "next_call_only";
      reachedKit: false;
      message: string;
    }
  | {
      ok: false;
      error: "conflict" | "validation_failed" | "no_drafts" | "unconfigured" | "adapter_failed";
      message: string;
      overwritten: false;
      merged: false;
      issues?: DraftIssue[];
      currentRevision?: number;
    };

/** Assigning shares the flow. It never copies or forks one. */
export type AssignFlowResult =
  | {
      ok: true;
      flowId: string;
      revision: number;
      forked: false;
      unchanged: boolean;
      affects: "next_call_only";
      message: string;
    }
  | {
      ok: false;
      error: "unknown_kit" | "unknown_flow" | "emergency_not_configurable_in_flow" | "unconfigured" | "adapter_failed";
      message: string;
      forked: false;
    };

/** `ringing` means the Worker sent `ring` to one idle kit. It is not an answer, and nothing retries. */
export type RingResult =
  | {
      ok: true;
      outcome: "ringing" | "no_answer";
      kitId: string | null;
      retry: false;
      message: string;
    }
  | {
      ok: false;
      error: "ring_unavailable";
      message: string;
      statusUnchanged: true;
    };

/*
 * Groups. Planned: ringing a group is to ring every phone in it
 * that is not in use, the first pick-up answering and the rest stopping. Until the Worker's group ring route exists,
 * a ring reaches one idle phone. A group edit is one form with Apply: there is no stored draft
 * and no revision. Every change affects the next ring only.
 */
export type GroupErrorCode =
  | "invalid_group_name"
  | "group_name_taken"
  | "emergency_name_refused"
  | "group_limit"
  | "ring_seconds_out_of_range"
  | "version_conflict"
  | "group_not_empty"
  | "last_group"
  | "unknown_group"
  | "unknown_kit"
  | "unconfigured"
  | "adapter_failed"
  /** The Worker answered success in a shape this dashboard does not read: the change may or may not have been made. Reload. */
  | "result_unknown";

export interface GroupFailure {
  ok: false;
  error: GroupErrorCode;
  message: string;
  /** With `version_conflict`: the group's version now. */
  currentVersion?: number;
}

/** An edit of one group. Leave a field out to keep it. `baseVersion` is the version the form was opened on. */
export interface GroupUpdate {
  groupId: string;
  baseVersion: number;
  displayName?: string;
  ringSeconds?: number;
}

export type CreateGroupResult = { ok: true; group: GroupRow; message: string } | GroupFailure;

export type UpdateGroupResult =
  | { ok: true; group: GroupRow; unchanged: boolean; affects: "next_ring_only"; message: string }
  | GroupFailure;

export type DeleteGroupResult = { ok: true; groupId: string; message: string } | GroupFailure;

/** Moving changes which group a phone rings with. It never changes the phone's flow or a call in progress. */
export type MoveKitResult =
  | { ok: true; kitId: string; groupId: string; unchanged: boolean; affects: "next_ring_only"; message: string }
  | GroupFailure;

/** `rang` lists the phones the ring was sent to. A phone in use or offline is in `skipped` and was sent nothing. */
export type GroupRingResult =
  | {
      ok: true;
      outcome: "ringing" | "no_answer";
      rang: string[];
      skipped: { kitId: string; why: "in_use" | "offline" }[];
      retry: false;
      message: string;
    }
  | { ok: false; error: "ring_unavailable"; message: string; statusUnchanged: true }
  /** The Worker answered success in a shape this dashboard does not read: phones may be ringing. Reload. */
  | { ok: false; error: "result_unknown"; message: string; statusUnchanged: false };

/** Withdraws a group ring. `cancelled` lists the phones whose ring was withdrawn. */
export type CancelGroupRingResult =
  | { ok: true; cancelled: string[]; message: string }
  | { ok: false; error: "ring_unavailable" | "unknown_group" | "adapter_failed"; message: string };

export type HangupResult =
  | {
      ok: true;
      state: KitMachineState;
      resurrected: false;
      message: string;
    }
  | {
      ok: false;
      error: string;
      state: KitMachineState;
      resurrected: false;
      message: string;
    };

/**
 * `unknown` is set when the Worker gave no clear answer (no reply, or a server error), so the switch may or may not have
 * changed. A refusal the Worker states leaves it out.
 */
export type AiOptInResult = { ok: true; optedIn: boolean; message: string } | { ok: false; message: string; unknown?: true };

/** Switching on carries the user's tick that the written notice is next to the phone. */
export interface CaptureRequest {
  enabled: boolean;
  noticePosted: boolean;
}

/** `unknown`: no reply, a server error, or an answer that did not say the mark is now as asked. */
/**
 * Renaming a phone. `unknown` means the Worker did not answer, failed, or answered in a shape this dashboard does not
 * read, so the name may or may not have changed. `gone` means the phone is not on the Worker any more.
 */
export type RenameKitResult =
  | { ok: true; displayName: string; unchanged: boolean; message: string }
  | { ok: false; message: string; unknown?: true; gone?: true };

export type RoomFilterResult = { ok: true; strength: number; message: string } | { ok: false; message: string; unknown?: true };

export type AudienceResult = { ok: true; adultsOnly: boolean; message: string } | { ok: false; message: string; unknown?: true };

export type CaptureResult = { ok: true; enabled: boolean; message: string } | { ok: false; message: string };

/**
 * A kit's setup code, made by replacing the kit's device credential. `setupCode` is a secret and exists only in this
 * result: no adapter keeps it, and the Worker cannot show it again. `replaced` on a failure says whether the earlier
 * credential still works: false, it does; true, it is gone and the kit needs a new code; "unknown", it may be gone.
 */
export type KitSetupCodeResult =
  | {
      ok: true;
      setupCode: string;
      generation: number;
      /** False when the Worker replaced the credential but could not confirm the kit's earlier connection had ended. */
      earlierConnectionEnded: boolean;
    }
  | {
      ok: false;
      replaced: boolean | "unknown";
      message: string;
      /** `kit_connected`: asked only if no kit had connected, and one has since. Nothing was replaced. */
      error?: "kit_connected";
    };

/** Options for making a setup code. */
export interface KitSetupCodeOptions {
  /**
   * Make the code only if no kit has ever connected as this phone. The Worker checks just before it replaces
   * anything, so a page read before a kit connected cannot cut that kit off.
   */
  onlyIfNeverLinked?: boolean;
}

/** A new phone, as the owner fills in "Add a phone". */
export interface NewKit {
  displayName: string;
  groupId: string;
  flowId: string;
  /** True stores the audience `adult`. It no longer affects AI calls or recording. AI calls start off. */
  adultsOnly: boolean;
}

export type KitErrorCode =
  | "invalid_kit_name"
  | "kit_name_taken"
  | "emergency_name_refused"
  | "unknown_group"
  | "unknown_flow"
  | "group_full"
  | "kit_limit"
  | "conflict"
  | "signed_out"
  | "adapter_failed"
  | "invalid_message"
  | "flow_too_large"
  | "result_unknown";

export type CreateKitResult =
  | { ok: true; kit: { kitId: string; displayName: string }; message: string }
  | { ok: false; error: KitErrorCode; message: string; stepIds?: string[] };

/** One stored call that can be downloaded. Times are ms since the epoch. */
export interface CallSummary {
  callId: string;
  startedAt: number;
  durationMs: number | null;
  expiresAt: number;
}

/** A phone's downloadable calls. A phone with recording off has none. `truncated` means older calls exist past the 500 shown. */
export type CallListResult =
  | { ok: true; recording: boolean; calls: CallSummary[]; truncated?: boolean }
  | { ok: false; message: string };

/** One turn of a call's transcript. `caller` is the person on the phone; `agent` is the AI step. */
export interface CallTranscriptTurn {
  speaker: "caller" | "agent";
  text: string;
  /**
   * Ms from the start of the call. In a live transcript, when the line reached the Worker; in a `post_call` one, the
   * model's estimate of where it starts in the recording. Close to, not exactly, when it was said.
   */
  startMs: number | null;
}

/** A call's loudness as levels from 0 to 100, for the player's bars. */
export type CallWaveformResult = { ok: true; bars: number[] } | { ok: false };

/** One playable call: its times and, when it has one, its speaker-labeled transcript. Times are ms since the epoch. */
export interface CallDetail {
  callId: string;
  startedAt: number;
  durationMs: number | null;
  expiresAt: number;
  /**
   * Null when the call has no transcript. `truncated` means later text was not kept. `source` is `post_call` when the
   * Worker transcribed the whole recording again after the call, `live` for the transcript made during it.
   */
  transcript: { turns: CallTranscriptTurn[]; truncated: boolean; source: "live" | "post_call" } | null;
}

/** `gone` means nothing can be played: the call expired, was deleted, was not saved, or its phone's recording is off. */
export type CallDetailResult = { ok: true; call: CallDetail } | { ok: false; message: string; gone?: boolean };

/** One finished call on a phone. `otherParty` is a name or the last 4 digits, never a full number. Times are ms since the epoch. */
export interface CallLogEntry {
  callId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number | null;
  direction: "in" | "out";
  kind: "phone" | "ai" | "in_network" | "emergency";
  otherParty: string | null;
  outcome: "answered" | "missed" | "rejected" | "failed";
  /** True when a saved recording shares this call id. The audio is not included. */
  recording: boolean;
  /**
   * True when a recording was started for this call and nothing was stored. Absent from an older Worker, where a call
   * with no recording cannot be told apart from one made while recording was off.
   */
  notSaved?: boolean;
}

/** A page of a phone's call log, newest first. `nextCursor` is null on the last page. */
export type CallLogResult =
  | { ok: true; calls: CallLogEntry[]; nextCursor: string | null }
  | { ok: false; message: string };

/** A downloaded zip, ready to save. The live adapter revokes the object URL about 10 seconds after the screen asks the browser to save it. */
export type CallDownloadResult = { ok: true; file: Blob; filename: string } | { ok: false; message: string };

/** In-process dashboard port. Not an HTTP API and not a public product contract. */
/**
 * One operator account as the Worker lists it: no password, hash, or token ever reaches the dashboard. `self` is the
 * account this session signed in with.
 */
export interface OperatorAccount {
  operatorId: string;
  username: string;
  createdAt: string | null;
  self: boolean;
}

/** The Worker's rules for a new operator, the same as first setup. The Worker is the one that enforces them. */
export const OPERATOR_RULES = {
  usernamePattern: /^[a-z][a-z0-9_]{1,63}$/,
  passwordMinLength: 12,
  passwordMaxLength: 128,
} as const;

export type OperatorListResult = { ok: true; operators: OperatorAccount[] } | { ok: false; message: string };

export type AddOperatorResult =
  | { ok: true; operator: OperatorAccount; message: string }
  | {
      ok: false;
      error: "invalid_message" | "username_taken" | "operator_limit" | "rate_limited" | "signed_out" | "not_available" | "adapter_failed";
      message: string;
    };

export type RemoveOperatorResult =
  | { ok: true; username: string; message: string }
  | {
      ok: false;
      error: "cannot_delete_self" | "last_operator" | "not_found" | "signed_out" | "not_available" | "adapter_failed";
      message: string;
    };

/**
 * "Try it" in the agent step editor: the owner talks to the agent through this browser, with the prompt as the editor
 * holds it now. Only the live entry can, so screens gate on `startTestCall` being present. Nothing is recorded or
 * saved. The Worker ends a test call after `TEST_CALL_LIMIT_MS`.
 */
export const TEST_CALL_LIMIT_MS = 5 * 60 * 1000;

/**
 * Why a test call ended. The first nine are the Worker's; the rest are the browser's own: the Worker could not be
 * reached, the connection dropped, or the microphone was refused or missing.
 */
export type TestCallEndReason =
  | "hung_up"
  | "time_limit"
  | "provider_error"
  | "opt_in_required"
  | "not_configured"
  | "rate_limited"
  | "bad_request"
  | "busy"
  | "signed_out"
  | "connect_failed"
  | "connection_lost"
  | "microphone_denied"
  | "microphone_unavailable";

export interface TestCallStart {
  companionActions?: string[];
  prompt: string;
  language: AgentLanguage;
  greetFirst: boolean;
  /** The step's agent as the editor shows it. */
  provider: AiVoiceId;
  /** One of that agent's voices to audition. Null: the agent's default, as a real call sounds. */
  voice: string | null;
}

export type TestCallEvent =
  | { type: "approval"; request: string; label: string; attempts: number }
  | { type: "approval_end" }
  | { type: "actions_unavailable" }
  | { type: "connecting" }
  | { type: "ready" }
  /** Live words, shown only. `who` is the owner ("caller") or the agent. */
  | { type: "words"; who: "caller" | "agent"; text: string }
  /** Time since the call started, about four times a second. */
  | { type: "tick"; elapsedMs: number }
  | { type: "ended"; reason: TestCallEndReason };

export interface TestCallHandle {
  approve?(request: string, pin: string | null): void;
  hangUp(): void;
}

export interface FlowTextsInput {
  flowId: string;
  baseRevision: number;
  before: { to: string; text: string }[];
  after: { to: string; text: string }[];
  /** Words spoken when the call connects. Left out: kept as they are. */
  says?: string[];
  /** The call goes on to Talk to AI; false hangs up once the words are spoken. Left out: kept as it is. */
  ai?: boolean;
  /** The question asked after the words, or null for none. Left out: kept as it is. */
  question?: FlowQuestion | null;
  /** Send to a webhook addresses, each POSTed the call's answers. Left out: kept as they are. */
  webhooks?: string[];
  /** Words spoken after the question is answered. Left out: kept as they are. */
  thanks?: string[];
  /** The Read my calendar step after the words; null removes it. Left out: kept as it is. */
  calendar?: CalendarSettings | null;
  /** The keypad menu before Talk to AI or the end; null removes it. Left out: kept as it is. */
  menu?: FlowMenu | null;
  /** New instructions for the flow's Talk to AI step, saved in the same revision. Left out: kept as they are. */
  agentPrompt?: string;
}
export type FlowTextsResult = { ok: true; revision: number; message: string } | { ok: false; message: string };

/** A flow's new name. It is published at once, on every phone that uses the flow. */
export interface RenameFlowInput {
  flowId: string;
  /** The applied revision the page showed. A rename after someone else's change is refused. */
  baseRevision: number;
  name: string;
}
export type RenameFlowResult = { ok: true; revision: number; message: string } | { ok: false; message: string };

/** The Integrations page's reads and writes. A key goes to the Worker once and is never read back. */
export type IntegrationListResult =
  | {
      ok: true;
      integrations: IntegrationStatus[];
      /** Saved instances of entries that allow several (SIP lines), oldest first. Absent on an older Worker. */
      instances?: Record<string, IntegrationStatus[]>;
      keyStoreReady: boolean;
      /**
       * For an account connected by signing in (Google Calendar): the address the provider sends the owner back to,
       * which the owner registers with the provider. Absent on an older Worker.
       */
      returnAddresses?: Record<string, string>;
    }
  | { ok: false; message: string; unavailable?: true };
/** One alarm, as the Worker reports it. Times are "HH:MM" in the household time zone; days are 0 (Sunday) to 6. */
export interface AlarmRow {
  alarmId: string;
  kitId: string;
  label: string;
  time: string;
  /** Empty: rings once, then switches itself off. */
  days: number[];
  /** The flow picking up runs, or null for the phone's own. */
  flowId: string | null;
  enabled: boolean;
  nextRingAt: string | null;
  lastRangAt: string | null;
  lastOutcome: "rang" | "busy" | "offline" | "missed" | null;
}
export interface AlarmInput {
  kitId: string;
  label: string;
  time: string;
  days: number[];
  flowId: string | null;
  enabled: boolean;
}
export type AlarmListResult = { ok: true; alarms: AlarmRow[]; timeZone: string } | { ok: false; message: string; unavailable?: true };
export type AlarmChange = { ok: true; message: string; alarm?: AlarmRow } | { ok: false; message: string };
export type TimeZoneChange = { ok: true; message: string; timeZone: string } | { ok: false; message: string };
export type IntegrationChangeResult = { ok: true; integration: IntegrationStatus; message: string } | { ok: false; message: string };

/** A personal agent the owner has let in over MCP, as far as a flow needs to know it. */
export interface PersonalAgentRow {
  agentId: string;
  name: string;
  state: "active" | "paused" | "expired" | "revoked";
  /** The phones it may reach, and whether it may leave and read messages. */
  kitIds: string[];
  messages: boolean;
  /** It may join a call, has a way to be started, and is allowed to get what the caller says. A call needs all three. */
  live: boolean;
  canStart: boolean;
  sharesAnswers: boolean;
}
export type PersonalAgentsResult =
  | {
      ok: true;
      agents: PersonalAgentRow[];
      /** Phones the owner has opened to agents. */
      openKitIds: string[];
      /** Phones that share what a caller says with agents. */
      sharingKitIds: string[];
      /** The household PIN is set. Null when that could not be read. */
      pinSet: boolean | null;
    }
  | { ok: false; message: string };

export interface CompanionDevice {
  id: string;
  name: string;
  online: boolean;
  /** `hasOwnPin`: the action has its own PIN, which replaces the household PIN for it. The PIN itself is never sent. */
  inventory: { actions?: {id:string; label:string; requirePin?:boolean; hasOwnPin?:boolean}[]; servers: number; failed: number; tools: number } | null;
}

export interface CompanionApi {
  list(): Promise<{ devices: CompanionDevice[]; pinConfigured: boolean }>;
  setPin(pin: string): Promise<void>;
  /** Sets (five digits) or clears (`null`) one action's own PIN. `ref` is "<computer id>.<action id>". */
  setActionPin(ref: string, pin: string | null): Promise<void>;
  pair(name: string): Promise<{ code: string; ttlMs: number }>;
  cancel(): Promise<void>;
  revoke(id: string): Promise<void>;
}

export interface DashboardPort {
  companions?: CompanionApi;
  read(options?: { keepShownDraft?: boolean }): Promise<ReadResult>;
  ring(kitId: string): Promise<RingResult>;
  /**
   * Present only on an adapter that can change a kit's AI switch. The sample and the unconfigured entry cannot.
   * Switching on carries the user's tick that they have checked their AI provider's terms. Off needs none.
   */
  setAiOptIn?(kitId: string, optedIn: boolean, providerTermsConfirmed?: boolean): Promise<AiOptInResult>;
  /** Present only on an adapter that can change a kit's recording switch. It takes effect on the next call. */
  setCapture?(kitId: string, input: CaptureRequest): Promise<CaptureResult>;
  /** Present only on an adapter that can change a kit's "Only adults use this phone" mark. It changes no switch. */
  setAudience?(kitId: string, adultsOnly: boolean): Promise<AudienceResult>;
  /** The background noise filter strength for one phone, 0 (off) to 100. Present only on the live entry. */
  setRoomFilter?(kitId: string, strength: number): Promise<RoomFilterResult>;
  /** Present only on an adapter that can rename a phone. Screens also gate on the snapshot's `kitRename`. Only the name changes. */
  renameKit?(kitId: string, displayName: string): Promise<RenameKitResult>;
  /**
   * Call downloads (recording steps 7 and 8). Present only on an adapter that can read stored calls; screens also need
   * the kit's `capture.storesCalls`. `downloadCalls` takes at most `EXPORT_LIMITS.maxCallsPerZip` ids.
   */
  listCalls?(kitId: string): Promise<CallListResult>;
  /**
   * The phone's call log, every call, recorded or not. Present on an adapter that can read it. The section does not
   * depend on the recording switch. `cursor` is the previous page's `nextCursor`.
   */
  listCallLog?(kitId: string, cursor?: string | null): Promise<CallLogResult>;
  downloadCall?(callId: string): Promise<CallDownloadResult>;
  /**
   * Playback (recording step 6). `readCall` answers one listed call's transcript; `callAudioUrl` is the same-origin
   * address the one call player streams from. Present only on an adapter that can play stored calls.
   */
  readCall?(callId: string): Promise<CallDetailResult>;
  callAudioUrl?(callId: string): string;
  readCallWaveform?(callId: string): Promise<CallWaveformResult>;
  downloadCalls?(callIds: string[]): Promise<CallDownloadResult>;
  /** Deletes one recording (audio and transcript together). Present when the adapter can. */
  deleteCall?(callId: string): Promise<{ ok: true; message: string } | { ok: false; message: string; gone?: boolean; unknown?: boolean }>;
  /** Revokes a download's object URL after the browser has had time to save it. The live adapter waits 10 seconds. */
  releaseDownload?(url: string): void;
  /** Present only on an adapter that can replace a kit's device credential. The sample's code is not a credential. */
  createKitSetupCode?(kitId: string, options?: KitSetupCodeOptions): Promise<KitSetupCodeResult>;
  /**
   * Group editing. A method may be present while its source cannot do it yet (the live adapter always has them, and
   * an older Worker lacks the routes), so screens gate on the snapshot's `groupsEditable` for the four edits and
   * `groupRingAvailable` for `ringGroup`, and treat a missing method as unavailable too.
   */
  createGroup?(displayName: string): Promise<CreateGroupResult>;
  /** Adds a phone. Screens gate on the snapshot's `kitCreation`. The new phone has no setup code yet. */
  createKit?(input: NewKit): Promise<CreateKitResult>;
  updateGroup?(input: GroupUpdate): Promise<UpdateGroupResult>;
  deleteGroup?(groupId: string, baseVersion: number): Promise<DeleteGroupResult>;
  moveKitToGroup?(kitId: string, groupId: string): Promise<MoveKitResult>;
  ringGroup?(groupId: string): Promise<GroupRingResult>;
  /** Withdraws a ring this group started. Present when the adapter can call the Worker's cancel route. */
  cancelGroupRing?(groupId: string): Promise<CancelGroupRingResult>;
  hangup(kitId: string, expectedGeneration: number): Promise<HangupResult>;
  saveStepDraft(input: StepDraft): Promise<SaveStepDraftResult>;
  /**
   * Present only when this port can save an agent step's prompt onto the flow draft.
   * Screens that lack it keep the prompt read-only. Saving does not publish.
   */
  saveAgentPrompt?(input: SaveAgentPromptInput): Promise<SaveAgentPromptResult>;
  discardStepDraft(key: DraftKey): Promise<DiscardDraftResult>;
  applyFlowDrafts(input: ApplyDraftsRequestProposal): Promise<ApplyDraftsResult>;
  /** Points a phone at a shared flow. It does not copy or fork the flow. */
  assignFlowToKit(input: KitFlowAssignmentProposal): Promise<AssignFlowResult>;
  /**
   * One copy, apply, and reassign of this phone.
   * The live adapter calls it only after a read reported `flowFork: true`. Otherwise it does not fetch.
   */
  forkFlow?(input: ForkFlowInput): Promise<ForkFlowResult>;
  /**
   * Creates a new applied flow for this phone only. The flow the phone is on now is not revised and its drafts stay.
   * Copy from… and New flow use this. Just this phone uses `forkFlow`.
   */
  newPhoneFlow?(input: NewPhoneFlowInput): Promise<NewPhoneFlowResult>;
  /** Removes a flow no phone uses. `flow_in_use` means a phone still has it, and nothing was deleted. */
  deleteFlow?(flowId: string): Promise<DeleteFlowResult>;
  /**
   * Operator accounts. Present only on an adapter that talks to a Worker; screens also gate on the snapshot's
   * `operatorAdmin`. Adding sends the new password once and keeps no copy. Removing yourself, or the last operator,
   * is refused by the Worker.
   */
  listOperators?(): Promise<OperatorListResult>;
  addOperator?(username: string, password: string): Promise<AddOperatorResult>;
  removeOperator?(username: string): Promise<RemoveOperatorResult>;
  /** Present only on an adapter that can reach a Worker: the live entry. `onEvent` hears every change, last `ended`. */
  startTestCall?(input: TestCallStart, onEvent: (event: TestCallEvent) => void): TestCallHandle;
  /** Status of every catalog integration. Absent on an adapter with no Worker; the page then shows the catalog only. */
  listIntegrations?(): Promise<IntegrationListResult>;
  /**
   * Saves or replaces every field of an integration (for Gemini, its one key), then the Worker checks it once. Secret
   * fields are write-only. Present only on the live entry.
   */
  saveIntegration?(integrationId: string, fields: Record<string, string>): Promise<IntegrationChangeResult>;
  /** Sets up one more instance of an entry that allows several (another SIP line), then the Worker checks it once. */
  addIntegrationInstance?(integrationId: string, fields: Record<string, string>): Promise<IntegrationChangeResult>;
  checkIntegration?(integrationId: string): Promise<IntegrationChangeResult>;
  /** The provider's sign-in address for Connect Google account. The page then sends the browser there. */
  connectIntegration?(integrationId: string): Promise<{ ok: true; url: string } | { ok: false; message: string }>;
  removeIntegrationKey?(integrationId: string): Promise<IntegrationChangeResult>;
  /**
   * Firmware builds for OTA updates. Present only on the live entry; screens also gate on the snapshot's
   * `firmwareBuilds`. Uploading never sends a build to a kit.
   */
  listFirmware?(): Promise<FirmwareListResult>;
  /** The Worker reads the version from inside the image. */
  uploadFirmware?(image: Blob): Promise<FirmwareChange>;
  deleteFirmware?(version: string): Promise<FirmwareChange>;
  /**
   * Offers the newest uploaded build to one phone. The phone installs it only once its line is idle, and only if the
   * build is signed with the key it trusts; `ok` means the offer reached the phone, not that it installed.
   */
  updateKitFirmware?(kitId: string): Promise<FirmwareUpdateResult>;
  /** Alarms and the household time zone. Present only on the live entry. */
  listAlarms?(): Promise<AlarmListResult>;
  /** Personal agents, for a menu key that takes a message for one. Present only on the live entry. */
  listPersonalAgents?(): Promise<PersonalAgentsResult>;
  /** Adds an alarm, or changes one when `alarmId` is given. */
  saveAlarm?(input: AlarmInput, alarmId?: string): Promise<AlarmChange>;
  removeAlarm?(alarmId: string): Promise<AlarmChange>;
  setTimeZone?(timeZone: string): Promise<TimeZoneChange>;
  /**
   * Replaces the Send a text steps before and after a flow's Talk to AI step, and publishes the result as a new
   * revision (next call only). Refused while the flow has unapplied step drafts. Present only on the live entry.
   */
  saveFlowTexts?(input: FlowTextsInput): Promise<FlowTextsResult>;
  /** Renames a flow as one new applied revision. Refused while step drafts are waiting. Absent: no Rename control. */
  renameFlow?(input: RenameFlowInput): Promise<RenameFlowResult>;
}

/**
 * Fork request. `sourceDraftRevision` is sent only when the source has a pending draft, and then it is that draft's revision.
 * `definition` is the flow the copy publishes. Step labels and an agent step's prompt travel on the steps.
 */
export interface ForkFlowInput {
  kitId: string;
  sourceFlowId: string;
  baseRevision: number;
  sourceDraftRevision?: number;
  definition: FlowRevision;
}

/** `POST` body for a new flow that belongs only to this phone. `expectedFlowId` is the flow the phone is on now. */
export interface NewPhoneFlowInput {
  kitId: string;
  expectedFlowId: string;
  definition: FlowRevision;
}

export type NewPhoneFlowResult =
  | { ok: true; flowId: string; revision: 1; kitId: string; message: string }
  | { ok: false; error: "fork_conflict"; currentFlowId: string | null; message: string }
  | { ok: false; error: "invalid_message"; message: string; stepIds?: string[] }
  | { ok: false; error: "mint_failed" | "not_found" | "flow_too_large" | "not_available" | "adapter_failed"; message: string };

/**
 * Success matches the Worker 201: `{ flowId, revision: 1, kitId }` plus the contract fields on the HTTP body.
 * `fork_conflict` carries the phone's flow and revision, and the source flow's newest revision in any state.
 */
export type ForkFlowResult =
  | { ok: true; flowId: string; revision: 1; kitId: string; sharedDraftDiscarded: boolean; message: string }
  | {
      ok: false;
      error: "fork_conflict";
      message: string;
      currentFlowId: string | null;
      currentRevision: number | null;
      currentDraftRevision: number | null;
    }
  | { ok: false; error: "not_shared" | "not_found" | "not_available" | "invalid_message" | "flow_too_large" | "adapter_failed"; message: string };

export type DeleteFlowResult =
  | { ok: true; flowId: string; deleted: true; message: string }
  | { ok: false; error: "flow_in_use" | "not_found" | "not_available" | "adapter_failed"; message: string; phoneCount?: number };
