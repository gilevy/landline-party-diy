/** Request body caps for the operator API, in bytes. The tests import these, so they move with any change here. */

/** Every route not named below. */
export const BODY_MAX = 4_096;

/**
 * `POST /v0/flows`. One 30,000-character emoji prompt is 120,002 bytes of stored UTF-8, and this still leaves about
 * 138 KiB beside it for the rest of the flow (more than the 81 KiB the 12,000-character cap left).
 */
export const FLOW_BODY_MAX = 262_144;

/**
 * Room so a stored definition can still be posted back to `POST /v0/flows` (that body also carries `baseRevision`,
 * and `json_set` may add up to 15 digits to `revision`). Size is measured with `revision` set to 0, so a stored
 * definition whose real revision has more digits is not measured as larger than it was stored.
 */
export const FLOW_WRITE_ENVELOPE = 256;

/**
 * The cap on a definition as measured, with `revision` set to 0. A stored row can be over it by the digits its
 * revision number gains, which `FLOW_WRITE_ENVELOPE` covers, so every stored revision can be posted back.
 * `POST /v0/flows`, the agent prompt route, the fork (its new flow and its shared copy), `/flow/new`, and a new
 * phone's starter all refuse a measured definition past this.
 */
export const FLOW_DEFINITION_MAX = FLOW_BODY_MAX - FLOW_WRITE_ENVELOPE;

/**
 * `revision` used when measuring a definition for `flow_too_large`. One digit, the same width as revisions 1–9.
 * json_set then writes the real next revision; extra digits and `baseRevision` fit in the envelope, so every
 * stored revision can be posted back.
 */
export const FLOW_DEFINITION_REVISION = 0;

/** The JSON both write routes measure (and bind) for the stored-definition cap. */
export function flowDefinitionJson(flow: object): string {
  return JSON.stringify({ ...flow, revision: FLOW_DEFINITION_REVISION });
}

/**
 * `POST /v0/flows/:flowId/steps/:stepId/prompt`. Prompt drafts may carry 30,000 code points. The cap is about JSON
 * escaping, not UTF-8 width: an astral character may arrive as two \uXXXX escapes (12 bytes), and 30,000 × 12 is
 * 360,000 plus the envelope, which is under 360 KiB.
 */
export const PROMPT_BODY_MAX = 368_640;
