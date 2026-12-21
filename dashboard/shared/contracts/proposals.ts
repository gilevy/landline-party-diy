/**
 * Product decisions that are proposals only.
 * Runtime code must not treat these as a chosen mode.
 */
export interface UnresolvedProposal {
  status: "proposal_unresolved";
  reversible: true;
  cementedInRuntime: false;
}

export const SAVE_APPLY: UnresolvedProposal = {
  status: "proposal_unresolved",
  reversible: true,
  cementedInRuntime: false,
};

export const COPY_VS_SHARED_REVISION: UnresolvedProposal = {
  status: "proposal_unresolved",
  reversible: true,
  cementedInRuntime: false,
};

export const RING_CANDIDATE_RETRY: UnresolvedProposal = {
  status: "proposal_unresolved",
  reversible: true,
  cementedInRuntime: false,
};

export const RING_ANSWER: UnresolvedProposal = {
  status: "proposal_unresolved",
  reversible: true,
  cementedInRuntime: false,
};

export const PRODUCT_PROPOSALS = {
  saveApply: SAVE_APPLY,
  copyVsSharedRevision: COPY_VS_SHARED_REVISION,
  ringCandidateRetry: RING_CANDIDATE_RETRY,
  ringAnswer: RING_ANSWER,
} as const;

/*
 * PROPOSAL — FOR SERVER REVIEW. Not adopted by runtime.
 * Everything below records product decisions P1/P2, the v1 editable set, and the follow-up decisions for Server review.
 * SAVE_APPLY and COPY_VS_SHARED_REVISION above stay "proposal_unresolved" on purpose until Server adopts a runtime mode.
 * Only the dashboard imports these, directly from this file. They are not re-exported from index.ts.
 * No typed spoken line (TTS) field is proposed here: Server's TTS shape is not frozen, so it stays dashboard-local.
 */

export const P1_P2_DECISION_RECORD = {
  citation:
    "Product decisions P1/P2: drafts save only, and applying makes a new revision of the same flow.",
  followUpCitation: "Follow-up product decision on the v1 editable set.",
  save: "draft_only",
  apply: "new_revision_of_same_flow",
  draftIdentity: ["flowId", "baseRevision", "stepId"],
  baseMoved: { result: "conflict", overwrite: false, merge: false },
  kitPaste: { result: "assign_shared_flow", fork: false },
  inFlightCalls: "keep_pinned_revision",
  affects: "next_call_only",
  serverReview: "pending",
  cementedInRuntime: false,
} as const;

/** Dashboard input cap. No number was given; this is implementation default A2, counted in Unicode code points. */
export const V1_EDIT_LIMITS_PROPOSAL = { stepLabelMaxChars: 40 } as const;

/**
 * v1 read-only fields. No dashboard path may set or change a dialed number or dial target.
 * `branch_path_to_or_from_dial`: a branch path is read-only if its current target or its new target is a Dial step.
 */
export const V1_READ_ONLY_PROPOSAL = ["agent_prompt", "agent_model", "dial_target", "branch_path_to_or_from_dial"] as const;

/**
 * For Server: adopt "000" into the schema's emergency set. shared/schema/flow.ts has a private
 * `EMERGENCY_TARGET = /^(911|112|999)$/i`. Server's own list is authoritative and an owner list can only add to it;
 * the dashboard's list is a subset guard that rejects with the same code.
 */
export const EMERGENCY_DIAL_TARGET_PROPOSAL = {
  code: "emergency_not_configurable_in_flow",
  addToSchemaSet: ["000"],
  minimumSet: ["911", "112", "999", "000"],
  serverListAuthoritative: true,
} as const;

/** For Server: reject a step that names itself as its next step in validateFlow, on draft save and on Apply. */
export const SELF_REFERENCE_PROPOSAL = {
  code: "self_reference",
  covers: ["branch_case", "branch_default", "next", "on_answer", "on_no_answer"],
  checkedAt: ["draft_save", "apply"],
} as const;

/** For Server: a branch path whose current or new target is a Dial step cannot be changed in v1. */
export const BRANCH_DIAL_READ_ONLY_PROPOSAL = {
  code: "branch_dial_read_only",
  rule: "current_or_new_target_is_dial",
  checkedAt: ["draft_save", "apply"],
} as const;

/**
 * Side record keyed by (flowId, revision, stepId). validateFlow uses exact keys per step, so a label
 * cannot live on FlowStep today. Nothing a caller said is stored here.
 */
export interface StepAnnotationProposal {
  label?: string;
}

export interface FlowAnnotationsProposal {
  flowId: string;
  revision: number;
  steps: Record<string, StepAnnotationProposal>;
}

/** Allowed draft changes. There is no dial, prompt, or model key by construction. `null` clears a label. */
export interface StepDraftChangesProposal {
  label?: string | null;
  branch?: { cases: { equals: string; nextStepId: string }[]; defaultStepId: string | null };
}

export interface FlowStepDraftProposal {
  flowId: string;
  baseRevision: number;
  stepId: string;
  changes: StepDraftChangesProposal;
}

export interface ApplyDraftsRequestProposal {
  flowId: string;
  baseRevision: number;
}

export type ApplyIssueCodeProposal =
  | "label_too_long"
  | "label_multiline"
  | "dangling_next"
  | "self_reference"
  | "emergency_not_configurable_in_flow"
  | "branch_dial_read_only"
  | "duplicate_case_key"
  | "case_set_changed"
  | "unknown_step"
  | "forbidden_field"
  | "step_set_changed";

/** A kit follows the flow's latest applied revision. Assigning never copies or forks a flow. */
export interface KitFlowAssignmentProposal {
  kitId: string;
  flowId: string;
}
