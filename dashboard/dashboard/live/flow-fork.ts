import type { FlowRevision } from "../../shared/contracts/index";

/**
 * Typed body for `POST /v0/kits/:kitId/flow/fork` (PR #73, e0082c9f).
 * `sourceDraftRevision` is included only when the source has a pending draft.
 * The response, not this request, carries contractVersion and contractRevision.
 * The live adapter sends this once, and only after `flowFork: true`. It does not assign in a second call.
 */
export interface FlowForkBody {
  sourceFlowId: string;
  baseRevision: number;
  sourceDraftRevision?: number;
  definition: FlowRevision;
}

export function flowForkPath(kitId: string): string {
  return `/v0/kits/${encodeURIComponent(kitId)}/flow/fork`;
}

export function flowForkBody(input: FlowForkBody): FlowForkBody {
  const body: FlowForkBody = {
    sourceFlowId: input.sourceFlowId,
    baseRevision: input.baseRevision,
    definition: input.definition,
  };
  if (typeof input.sourceDraftRevision === "number") body.sourceDraftRevision = input.sourceDraftRevision;
  return body;
}

/**
 * Body for `POST /v0/kits/:kitId/flow/new`. Nothing else is sent. The old flow is not revised.
 * The server replaces `definition.flowId` and does not read it. This client does not read it either.
 */
export interface NewPhoneFlowBody {
  expectedFlowId: string;
  definition: FlowRevision;
}

export function newPhoneFlowPath(kitId: string): string {
  return `/v0/kits/${encodeURIComponent(kitId)}/flow/new`;
}

export function newPhoneFlowBody(input: NewPhoneFlowBody): NewPhoneFlowBody {
  return { expectedFlowId: input.expectedFlowId, definition: input.definition };
}
