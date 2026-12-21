/** Proposed contract. Not ratified. */
export const CONTRACT_VERSION = "v0.2" as const;
export const CONTRACT_REVISION = 7 as const;
export const CONTRACT_STATUS = "proposed_not_ratified" as const;
export const MILESTONE = "agent_path" as const;

export const CONTRACT_DOC_PATH = "docs/CONTRACT-v0.2.md" as const;
/** Builder's earlier host core. Not merged. It parses contract v0. */
export const FIRMWARE_HOST_COMMIT = "737f4483c3bc5b6b192ec211355830c984008778" as const;
/**
 * Later host-only commit read for dependency context. Not merged and not a v0.2 parser.
 */
export const HOST_CONTEXT_COMMIT = "b6e8143fb0be37439068df1e097be9a5259877b0" as const;
/** Later host commit whose review reported generation-floor poisoning. Not merged. */
export const HOST_FLOOR_REVIEW_COMMIT = "0bbcdef3c69e76a3fa81cac19cc4553c9423e30f" as const;
/** Host commit whose review asked about hello_ok replay. Not merged. E1–E8 stay host-owned. */
export const HOST_REPLAY_REVIEW_COMMIT = "e7d005040b68657c26dd4e8e60ba81057c58dab0" as const;
/** Host commit the v0.2 alignment was read against. Not merged. Not a v0.2 parser. */
export const HOST_ASSESSED_COMMIT = "40279bc7628fc5c24f27fb50461e56d757cfea53" as const;
/**
 * Reported host review prefix. The evidence directory was not on this machine, so this is not a full hash
 * and this tree does not merge that host. T2 is the quick-relift termination echo.
 */
export const HOST_RELIFT_REVIEW_PREFIX = "1065df5" as const;
/**
 * Reported host review prefix for ping nonces stuck by rate_limited without pong.
 * The evidence directory was not on this machine. This tree does not merge that host.
 */
export const HOST_PING_REVIEW_PREFIX = "8d0e94b" as const;
/**
 * Reported host review prefix for uplink descriptor order. The evidence file was not on this machine.
 * This tree does not merge that host and does not treat the report as a measured runtime hazard.
 */
export const HOST_UPLINK_ORDER_PREFIX = "70ce0a9" as const;
