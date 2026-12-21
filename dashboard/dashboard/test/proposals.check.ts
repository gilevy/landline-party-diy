import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BRANCH_DIAL_READ_ONLY_PROPOSAL,
  COPY_VS_SHARED_REVISION,
  EMERGENCY_DIAL_TARGET_PROPOSAL,
  SELF_REFERENCE_PROPOSAL,
  P1_P2_DECISION_RECORD,
  PRODUCT_PROPOSALS,
  RING_ANSWER,
  RING_CANDIDATE_RETRY,
  SAVE_APPLY,
  V1_EDIT_LIMITS_PROPOSAL,
  V1_READ_ONLY_PROPOSAL,
} from "../../shared/contracts/proposals";

/** Lines 1-40 of shared/contracts/proposals.ts at 93bb404. backend/src/do/kit-presence.ts imports them. */
const ORIGINAL_HEAD = `/**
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
`;

const UNRESOLVED = { status: "proposal_unresolved", reversible: true, cementedInRuntime: false };

describe("shared/contracts/proposals.ts", () => {
  it("keeps the original 40 lines byte for byte and only appends below them", () => {
    const text = readFileSync(join(process.cwd(), "../shared/contracts/proposals.ts"), "utf8");
    expect(ORIGINAL_HEAD.split("\n")).toHaveLength(41);
    expect(text.startsWith(ORIGINAL_HEAD)).toBe(true);
    const appended = text.slice(ORIGINAL_HEAD.length);
    expect(appended).toContain("PROPOSAL — FOR SERVER REVIEW. Not adopted by runtime.");
    expect(appended).not.toMatch(/\b(SAVE_APPLY|COPY_VS_SHARED_REVISION|RING_CANDIDATE_RETRY|RING_ANSWER|PRODUCT_PROPOSALS)\s*[:=]/);
  });

  it("leaves the runtime constants unresolved and records the decision only in new exports", () => {
    for (const value of [SAVE_APPLY, COPY_VS_SHARED_REVISION, RING_CANDIDATE_RETRY, RING_ANSWER]) expect(value).toEqual(UNRESOLVED);
    expect(PRODUCT_PROPOSALS).toEqual({
      saveApply: UNRESOLVED,
      copyVsSharedRevision: UNRESOLVED,
      ringCandidateRetry: UNRESOLVED,
      ringAnswer: UNRESOLVED,
    });
    expect(P1_P2_DECISION_RECORD).toMatchObject({
      save: "draft_only",
      apply: "new_revision_of_same_flow",
      draftIdentity: ["flowId", "baseRevision", "stepId"],
      baseMoved: { result: "conflict", overwrite: false, merge: false },
      kitPaste: { result: "assign_shared_flow", fork: false },
      inFlightCalls: "keep_pinned_revision",
      affects: "next_call_only",
      serverReview: "pending",
      cementedInRuntime: false,
    });
    expect(P1_P2_DECISION_RECORD.citation).toContain("P1/P2");
    expect(P1_P2_DECISION_RECORD.followUpCitation).toBe("Follow-up product decision on the v1 editable set.");
    expect(V1_EDIT_LIMITS_PROPOSAL).toEqual({ stepLabelMaxChars: 40 });
    expect(V1_READ_ONLY_PROPOSAL).toEqual(["agent_prompt", "agent_model", "dial_target", "branch_path_to_or_from_dial"]);
  });

  it("records the Nov 10 Server follow-ups and puts no TTS field or limit in shared/contracts", () => {
    expect(EMERGENCY_DIAL_TARGET_PROPOSAL).toEqual({
      code: "emergency_not_configurable_in_flow",
      addToSchemaSet: ["000"],
      minimumSet: ["911", "112", "999", "000"],
      serverListAuthoritative: true,
    });
    expect(SELF_REFERENCE_PROPOSAL).toEqual({
      code: "self_reference",
      covers: ["branch_case", "branch_default", "next", "on_answer", "on_no_answer"],
      checkedAt: ["draft_save", "apply"],
    });
    expect(BRANCH_DIAL_READ_ONLY_PROPOSAL).toEqual({
      code: "branch_dial_read_only",
      rule: "current_or_new_target_is_dial",
      checkedAt: ["draft_save", "apply"],
    });
    const text = readFileSync(join(process.cwd(), "../shared/contracts/proposals.ts"), "utf8");
    const appended = text.slice(ORIGINAL_HEAD.length);
    const code = appended.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/tts|spoken|promptText/i);
    expect(code).not.toContain("dangling_target");
    expect(code).toContain('"dangling_next"');
  });
});
