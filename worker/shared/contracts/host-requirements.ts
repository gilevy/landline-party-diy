/**
 * no provider spend cap in v1;
 * operational audit, session, and throttle rows delete at 30 days; kid speech is never stored
 * (changed: the user may switch recording on for any phone);
 * lockout recovery is the operator reset command, not email.
 * Decided November 9, 2026:
 * no automatic ring retry; first off-hook answers and cancels other rings for that call;
 * flows are shared, an explicit apply publishes a revision, and in-flight calls keep their pin.
 * Parser and API changes the assessed host does not have.
 * Assessed host ref: 40279bc7628fc5c24f27fb50461e56d757cfea53.
 * That commit does not parse socket_ready, attempt_closed, scoped hangup or error,
 * ack seq, ring, ring_cancel, or ring_clear, and it does not emit audio_out acks.
 * Earlier context commits 737f448, b6e8143, 0bbcdef, and e7d0050 are not this host.
 * Listing a requirement is not a compatibility claim.
 */
export interface HostRequirement {
  id: string;
  hostNow: string;
  requiredBeforeCompatibility: string;
}

export const HOST_UPDATE_REQUIREMENTS: readonly HostRequirement[] = [
  {
    id: "hello_ok_exact_keys",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: yy_parse_server_message accepts hello_ok only with exact keys v, type, sessionId, generation",
    requiredBeforeCompatibility:
      "Accept intentId, socketEpoch, serverEpoch, and connectionId. Bind only when all four match the in-flight attempt on that authenticated socket. Do not bind because generation > closed_generation, because closed_generation is 0, or because hello_correlation_unresolved is false.",
  },
  {
    id: "late_hello_after_prior_bind",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: after the offhook is polled, an unseen hello_ok can still bind, and hello_correlation_unresolved is not the admission rule",
    requiredBeforeCompatibility:
      "Attempt A bound then closed, attempt B cancelled before bind, attempt C off-hook: a hello_ok for B must not bind C. The diagnostic flag is not a safety closure.",
  },
  {
    id: "error_and_hangup_scope",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: error exact keys are v, type, error, and the only strings are unauthorized, busy, stale_generation, unsupported. Scoped hangup fields fail the parser",
    requiredBeforeCompatibility:
      "Parse hangup with reason, scope, generation, sessionId, serverEpoch, and connectionId. A scope session hangup whose correlators match ends that bound session. attempt_closed ends an unbound attempt and is not a call hangup. An error datagram never ends a bound session. Server error strings include unauthorized, busy, stale_generation, unsupported, rate_limited, payload_too_large, opt_in_required, not_found, audience_refused, not_configured, provider_unavailable, provider_auth_failed, seq_exhausted, directory_unavailable, and backpressure. A length-mismatch error also carries expectedSeq, the seq that was released. directory_unavailable is a thrown directory read, not a revoke. The host must not treat an unknown string as success. status, including idle, is not hook position and is not permission to redial. A capability label is required before a host claims these datagrams: the host build must name the contract revision it parses.",
  },
  {
    id: "ack_kind_versus_seq",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: ack exact keys are v, type, ref. There is no API that emits a device ack for audio_out. yy_release_downlink frees a slot and queues no ack",
    requiredBeforeCompatibility:
      "Add a host emit/release API, for example yy_queue_device_ack(kind, seq), called when a downlink slot is released from memory. ref stays a repeated kind (audio_out or audio_in), not a request id. seq is the credit identity. Duplicate (epoch, kind, seq) is a no-op and must not free a different frame. An ack is not frames_played proof. The parser must accept seq. Do not keep an 8-slot lifetime table keyed only by ref.",
  },
  {
    id: "uplink_two_descriptors",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: the host keeps two local uplink slots. It does not speak this socket, so descriptor and binary interleaving is not implemented there",
    requiredBeforeCompatibility:
      "Permit descriptor, descriptor, binary, binary for two outstanding reservations, and descriptor, binary, descriptor, binary. The binary matches the oldest reservation's byteLength. A length mismatch releases that descriptor, advances the next accepted seq, and does not consume a later reservation. Repeating the released seq is unsupported. An over-cap binary does not release the head. A third outstanding descriptor is backpressure.",
  },
  {
    id: "generation_floor_unadmitted",
    hostNow:
      "At 0bbcdef3c69e76a3fa81cac19cc4553c9423e30f, and still at 40279bc7628fc5c24f27fb50461e56d757cfea53, note_rejected_generation runs for hellos that are not admitted. hello_ok generation 4294967295 can pin the rejection floor",
    requiredBeforeCompatibility:
      "Do not record closed_generation or highest_rejected_generation from a hello_ok that was not admitted. Unsolicited or mismatched hellos, including generation 4294967295, leave both floors unchanged. The next fresh attempt still binds when intent, socketEpoch, serverEpoch, and connectionId match. Stale socket or intent still rejects. Do not add a maximum generation gap as the safety rule. A new authenticated connectionId may clear leftover floors; a numeric floor is not how admission is decided.",
  },
  {
    id: "generation_restart",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: closed_generation and highest_rejected_generation reset only in yy_kit_init. Admission still compares generation to those floors",
    requiredBeforeCompatibility:
      "Reset those guards when a new authenticated socket presents a new connectionId. Accept generation 1 on that fresh attempt only with matching intent, socketEpoch, serverEpoch, and connectionId. Reject messages that still carry the previous connection or intent.",
  },
  {
    id: "flow_after_bind",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: after the offhook slot is polled, the first epoch can still pin flow_assigned before hello_ok",
    requiredBeforeCompatibility:
      "Accept flow_assigned only after a hello_ok has bound the current attempt. Use that rule on every epoch, including the first.",
  },
  {
    id: "ring_clear",
    hostNow:
      "At 40279bc7628fc5c24f27fb50461e56d757cfea53, type ring and playback_clear are rejected and ring_clear is not parsed. yy_link_lost on a non-call clears the ring and does not close an epoch. The older sentence that ring-only link loss closes an epoch is not this host.",
    requiredBeforeCompatibility:
      "Parse ring_clear as ring teardown only. Do not treat it as call hangup and do not set call_completed. v1 does not retry a ring and does not fall through to another kit. Off-hook on the ringing kit answers. playback_clear stays unsupported until a parser and a playout path exist.",
  },
  {
    id: "ring_and_ring_cancel",
    hostNow:
      "At 40279bc7628fc5c24f27fb50461e56d757cfea53, type ring is rejected and ring_cancel is unknown. Contract revision 7 adds both. Kit-side handling is proposed and needs Builder's agreement.",
    requiredBeforeCompatibility:
      "Parse ring {v, type, ringId, deadline} and start the ringer for that ringId. deadline is server epoch milliseconds and informational; do not depend on clock agreement. Off-hook while ringing answers with an ordinary offhook; the server binds it and withdraws every other ring in the group. Parse ring_cancel {v, type, ringId, reason} with reason no_answer (30 s timeout), answered_elsewhere, or cancelled: stop the ringer for that ringId only, do not end a call, do not set call_completed, and do not retry. Hook-down while only ringing is answered with ring_clear. A ring or ring_cancel never carries a dial target. This phone can't call 911 or any emergency number.",
  },
  {
    id: "hello_replay",
    hostNow:
      "At e7d005040b68657c26dd4e8e60ba81057c58dab0, E9 asks hello_ok multiplicity. A host must not assume one reply per offhook, and must not clear unresolved-correlation after refusing a single old hello. E1–E8 on that commit are host-owned and are not implemented here",
    requiredBeforeCompatibility:
      "Accept repeated hello_ok. The same intent, socketEpoch, serverEpoch, connectionId, sessionId, and generation while that session is bound is an idempotent duplicate: do not reset media, readiness, floors, or correlationRequired. Any other replay, including repeats before a newer attempt and repeats after bind, cancel, hangup, or reconnect, is rejected and changes nothing. Duplicate offhook of the same intent and socket epoch while pending is the same attempt. Duplicate offhook while a session is bound is busy and does not replace it. Device cancel drops a server attempt or session and is not hook-down and not ringer-stop. Device hangup while only ringing is ring_clear. Server hangup cause server ends the server session only.",
  },
  {
    id: "stale_termination_after_relift",
    hostNow:
      "Reported High for host prefix 1065df5, not executed and not merged here. A normal priority drain sends hangup for A, then hello/offhook for B. A delayed v0.1 hangup echo for A arrives after B's offhook was polled, aborts B, and poisons the floor so B's hello cannot bind. The evidence directory for that review was not present on this machine.",
    requiredBeforeCompatibility:
      "After B's offhook has been polled, a termination whose generation, sessionId, socketEpoch, serverEpoch, or connectionId belongs to A must not change B's pending attempt, admission, generation floors, media credit, or readiness. That includes A's device-hook-down ack and A's server hangup or error, including a duplicate delivery. Do not suppress every second reply and do not assume one termination. The same notice stays a no-op after reconnect and after the link memory is rebuilt. Apply it only when every correlator matches the polled attempt.",
  },
  {
    id: "ping_nonce_under_rate_limit",
    hostNow:
      "Reported for host prefix 8d0e94b, not executed and not merged here. v0.1 can answer a ping with rate_limited and no pong. A host that keeps that nonce outstanding can fill a bounded nonce table and never recover without a physical hook-down. The evidence directory for that review was not present on this machine.",
    requiredBeforeCompatibility:
      "A rate_limited, error, or pong that names nonce, connectionId, socketEpoch, and serverEpoch retires only that outstanding nonce. The rate_limited socketEpoch is the number captured when the ping is accepted, not null. A duplicate or a reply for another connection or epoch does not retire a newer nonce and does not change media credit or the call. If neither pong nor the matching refusal arrives, drop that nonce after 2000 ms and allow a new nonce. At most 8 nonces are outstanding. A full table rejects a new ping until one expires or is retired. Do not hook down to recover.",
  },
  {
    id: "uplink_admit_after_bind",
    hostNow:
      "Reported Y2/F8 for host prefix 70ce0a9, not executed and not merged here. The report says a fresh negotiated epoch accepts an audio descriptor before offhook is polled, and a later epoch waits until hello_ok. The evidence file was not on this machine. This report is not a measured runtime hazard.",
    requiredBeforeCompatibility:
      "On every socket epoch, including the first, accept an audio descriptor and its binary only after that epoch's offhook has been polled, hello_ok has bound the same intent, socket epoch, server epoch, connection, and session, and flow_assigned has been sent. A descriptor or binary before that, or one left from an earlier epoch, reserves nothing, consumes nothing later, and does not change readiness or downlink credit.",
  },
  {
    id: "socket_ready",
    hostNow:
      "Assessed at 40279bc7628fc5c24f27fb50461e56d757cfea53: socket_ready and attempt_closed are unknown types and fail the parser",
    requiredBeforeCompatibility:
      "Parse socket_ready {connectionId, serverEpoch, socketEpoch} and attempt_closed {intentId, socketEpoch, nextSocketEpoch, serverEpoch, connectionId, reason}. Neither message is a session bind.",
  },
] as const;
