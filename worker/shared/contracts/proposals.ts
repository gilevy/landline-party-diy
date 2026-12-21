/**
 * Product decisions.
 * Product decision.
 */
export interface DecidedPolicy {
  status: "decided";
  decidedAt: "2026-11-09T21:18:00-08:00";
  decider: "product_manager_under_gil_delegated_overnight_authority";
  cementedInRuntime: true;
  reversible: true;
}

export const SAVE_APPLY: DecidedPolicy & { rule: "explicit_apply_publishes" } = {
  status: "decided",
  decidedAt: "2026-11-09T21:18:00-08:00",
  decider: "product_manager_under_gil_delegated_overnight_authority",
  cementedInRuntime: true,
  reversible: true,
  rule: "explicit_apply_publishes",
};

export const COPY_VS_SHARED_REVISION: DecidedPolicy & { rule: "shared_flow_assignment" } = {
  status: "decided",
  decidedAt: "2026-11-09T21:18:00-08:00",
  decider: "product_manager_under_gil_delegated_overnight_authority",
  cementedInRuntime: true,
  reversible: true,
  rule: "shared_flow_assignment",
};

export const RING_CANDIDATE_RETRY: DecidedPolicy & { rule: "no_automatic_retry" } = {
  status: "decided",
  decidedAt: "2026-11-09T21:18:00-08:00",
  decider: "product_manager_under_gil_delegated_overnight_authority",
  cementedInRuntime: true,
  reversible: true,
  rule: "no_automatic_retry",
};

export const RING_ANSWER: DecidedPolicy & { rule: "first_offhook_wins" } = {
  status: "decided",
  decidedAt: "2026-11-09T21:18:00-08:00",
  decider: "product_manager_under_gil_delegated_overnight_authority",
  cementedInRuntime: true,
  reversible: true,
  rule: "first_offhook_wins",
};

export const PRODUCT_PROPOSALS = {
  saveApply: SAVE_APPLY,
  copyVsSharedRevision: COPY_VS_SHARED_REVISION,
  ringCandidateRetry: RING_CANDIDATE_RETRY,
  ringAnswer: RING_ANSWER,
} as const;
