# Contract mismatches and proposals

Source of truth for this slice: `docs/CONTRACT-v0.md` and `shared/contracts/index.ts` at commit `4c98ab8c5983f730f5c468356322365b3a8dcf70`. Status: proposed, not ratified.

Firmware does not edit `shared/`, `fixtures/`, `backend/`, `docs/CONTRACT-v0.md`, or root config. The notes below are proposals for the maintainer and Server.

## P1. No device ring datagram

`ServerMessage` in `shared/contracts/realtime.ts` has `hello_ok`, `flow_assigned`, `status`, `audio_out`, `ack`, `pong`, `hangup`, and `error`. It has no ring offer and no `ringId`. `status` may say `ringing`, but that is a server view.

`offerRing` / `acknowledgeRing` in `shared/contracts/presence.ts` are server machine functions. Acknowledgement plus fresh presence can make server status `ringing`, and that is still not an answer. `connectionFromHelloAccepted` stays disconnected, not ringing, and not answered.

Firmware keeps ring on an internal API (`yy_ring_offer`, `yy_ring_note_transport_delivered`, `yy_ring_apply_adapter`, `yy_ring_withdraw`). A v0 JSON object with a ring type fails parse. Transport delivery sets a flag only. `local_ringing` becomes true only when a bound ringer adapter's `try_actuate` returns true. `call_answered` stays false. The platform ringer adapter is absent, so a real board cannot report ringing. When `suppress_late` is set, delivery, apply, and withdraw of an id that is not the outstanding ring return `YY_IGNORED_LATE` and increment `diag.ignored_late`. A completed call leaves `suppress_late` set, and `yy_ring_offer` does not clear it, so a later offer of ring `x` still makes a different id `y` late. The same wrong id on a fresh kit returns `YY_ERR_RING_NOT_OFFERED` and does not count. Neither call changes ring `x`. The matching id still follows delivery, apply, and withdraw. That split is recorded. It is not a ring rule.

Proposal: add an explicit server ring command with `ringId`, and require a separate adapter result before any ringing ack. Do not treat `status: "ringing"` or socket delivery as actuation or answer. Do not invent that command inside the v0 parser.

## P2. Hello does not connect, and bootstrap emits nothing

`REALTIME_CONTRACT.transport` is `not_implemented`. `emittedByBootstrap` is false. `connectionFromHelloAccepted()` returns disconnected. `backend/src/index.ts` returns HTTP 404 `no_http_routes_in_bootstrap` for every path.

Firmware may queue a device `hello` and may record one `hello_ok` while occupied. `wire_connected` stays false. No socket is opened. Idle `hello_ok` does not occupy the kit.

Proposal: keep device presence and provider sessions as different facts. A later transport has to define what "connected" means. This slice does not.

## P3. Device hangup has no generation

Device `hangup` is `{v, type}` only. `hangup` in `shared/contracts/presence.ts` requires the server generation. Device messages are forbidden from carrying `generation` or `sessionId` (`parseDeviceMessage`).

Firmware sends the generation-free hangup. It does not put `generation` on the wire. After the handset is idle again, every `hello_ok` returns `no_resurrection`, including one with a higher generation. A later off-hook can bind a `hello_ok` only when that generation is greater than the closed generation and greater than any generation already refused. An equal or older generation is rejected and does not restore the old call. There is no separate local epoch counter.

Proposal: the server, on a real socket, applies device hangup to that connection's server-owned generation. A reused socket must not apply an old hangup to a new epoch. Do not add `generation` to the device message.

## P4. `audio_out.byteLength` is uncapped

`DEVICE_AUDIO_FRAME_MAX_BYTES` is 3200 for device `audio_in` only. `audio_out` in the type has a `byteLength` and no max. 3200 is 100 ms at 16 kHz s16le. The same duration at 24 kHz s16le is 4800 bytes.

Firmware accepts downlink descriptors of 2..4800 even bytes and rejects the rest. That cap is local. It is not a contract constant. Overflow returns backpressure and does not drop the oldest frame.

Proposal: Server sets an `audio_out` maximum and the on-wire split between the JSON descriptor and the byte plane.

## P5. Control JSON carries no audio bytes

`audio_in` and `audio_out` carry `byteLength` only. Forbidden device keys include `data`, `bytes`, and `audio`. There is no defined binary frame for the bytes those lengths describe.

Firmware will store a downlink payload only after a descriptor reserved that sequence and length, and only in a caller-supplied region tagged `YY_POOL_PSRAM`. A length mismatch is rejected. The core never copies payload bytes into the control struct (`yy_internal_audio_payload_bytes` is 0).

Proposal: a separate binary plane with epoch, direction, sequence, format, length, and payload. Reject the frame when it disagrees with the descriptor. Do not reuse the rc15 5-byte header (P6).

## P6. PCMU relay frames are not contract PCM

Reported rc15 household relay, not present in this draft: 165-byte frames, 20 ms, 5-byte header plus 160 bytes of PCMU at 8 kHz. Header byte values are unknown here.

Contract device uplink token is `pcm_s16le_16000`. Contract downlink token is `pcm_s16le_24000`. Provider input MIME is `audio/pcm;rate=16000`. Provider output MIME is `audio/pcm;rate=24000` (`buildPublicCapability`). The contract says a missing or mismatched output MIME is an unsupported frame, not playback.

`yy_ingest_legacy_relay_frame` rejects every buffer presented to it, including 165-byte and 3200-byte buffers. It does not read samples into diagnostics. `yy_sample_conversion_implemented()` is false.

Proposal, not implemented: if a future codec is 8 kHz PCMU, conversion happens in a codec adapter before the contract format exists. Do not relabel PCMU as PCM. The converter needs a stated G.711 variant, a stated 8 kHz to 16 kHz uplink filter, a stated 24 kHz downlink filter to the codec rate, a ptime (20 ms versus the contract's 100 ms maximum), a sequence rule, and a jitter bound. Those are unknown in this draft. See `MEDIA-BOUNDARY.md`.

## P7. Provider label is not a firmware client

`buildPublicCapability` fixes provider `gemini-live`, adapter `test_only_not_a_live_client`, mode `realtime_native_audio`, and model `gemini-3.8-live` when the setting is on `GEMINI_LIVE_MODEL_ALLOWLIST`. Callers cannot select a model. `gemini-3.8-live-extended-thinking` is not allowlisted. `liveTransport` is `not_opened`. `backend/src/provider/gemini-live.ts` returns `live_transport_not_in_bootstrap` from `connectGeminiLive` and `mayOpenProvider`. The model string is an unverified development label.

Firmware accepts that same label only as a closed check. On a match, `model_verified`, `socket_opened`, `live_transport_opened`, and `firmware_is_provider_client` stay false. Any other provider, adapter, model, rate, or a peer claim that transport is `opened` is rejected. The firmware archive is checked for provider host and key strings and has none. Provider keys stay Worker-only.

Proposal: keep the allowlist Worker-owned. Do not teach firmware arbitrary providers or models. Do not treat a matching label as live proof.

## P8. No device barge-in signal

Provider classification looks for `serverContent.interrupted` and sets client-must-stop-playback (`classifyProviderFrame`). Playback in that module is `not_implemented`. The device protocol has no matching message.

`yy_note_provider_barge_in` returns unsupported. `yy_playback_implemented()` is false. There is no playback counter.

Proposal: if playout ever exists, map the provider interrupt to an explicit device message. Until then, do not claim barge-in stops audio.

## P9. Ring answer stays unresolved

`RING_ANSWER` in `shared/contracts/proposals.ts` is `proposal_unresolved`. `offhook` in `presence.ts` returns `ring_answer_semantics_unresolved` when a ring is outstanding and does not start a call.

Firmware matches that. Off-hook during an outstanding ring does not occupy, does not start media, and does not set `call_answered`. If a test-double adapter reports a physical answer, the core stores `adapter_reported_answer`, sets `answer_report_rejected`, returns the unresolved error, and still does not start a call. This is a conflict flag, not a chosen product rule.

## P10. Ring retry and group choice stay unresolved

`chooseRingTarget` and `retryRingCandidate` return `ring_retry_semantics_unresolved`. Policy name `one_idle_kit` is config only.

`yy_ring_retry` and `yy_choose_ring_target` return the same error, set `conflict_ring_retry`, and do not change `ring_id`. A second offer while one is outstanding is the same refusal. The core has no member list and does not pick another kit. Server selection is not implemented in kit code. There is no auto re-ring after a failed attempt.

## P11. Copy versus shared revision stays unresolved

`COPY_VS_SHARED_REVISION` is unresolved. Occupancy pins the revision it was given. A later edit's effect is undefined.

Firmware pins the first `flow_assigned` and returns `YY_ERR_COPY_SHARED_UNRESOLVED` on a different revision or flow id. The pin does not move. An identical assignment is a duplicate. This is a hold, not a choice that later edits are ignored forever.

## P12. Save versus apply stays unresolved

`proposeSave` returns the proposal and does not change the pinned revision. `yy_propose_save_or_apply` does the same and sets `conflict_save_apply`.

## P13. `agentReady` is not provider setup

`providerSetupObserved` is a server function. It is not a device message. Desk Handset `publicAiOptIn` is false. `configuredIsConsent` is false. Opt-in is not a device field (forbidden key `optedIn`).

Firmware may remember `status.agentReady` as `server_reported_agent_ready`. `local_agent_ready` stays false for the whole slice. Status does not authorize uplink, playback, or a provider session. `yy_public_ai_opt_in()` is false. The device cannot opt in.

## P14. Step execution stays schema-only

`STEP_EXECUTION` marks play, gather, branch, dial, hangup, and agent `schema_only`. Non-agent occupancy on the server is `unsupported_step`. `flow_assigned.entryType` in the device type is only `"agent"`.

Firmware describes all six as `schema_only` and `firmware_executes: false`. There is no step-execution counter. A `play` entry is `YY_ERR_UNSUPPORTED_CAPABILITY` and is not pinned. Agent-first means no local greeting or gather is inserted. It does not mean an agent session ran.

## P15. Emergency stays outside the flow

`shared/schema/flow.ts` rejects emergency-looking dial targets with `emergency_not_configurable_in_flow`. `buildReadiness` keeps `emergency.ready` false, `outsideOrdinaryFlow` true, and `placeholderDialImplemented` false. `eventNo911` is true only when `emergencyMode` is exactly `event_no911`. `implicitEventNo911` is false. The blocker remains `ata_and_pstn_emergency_provisioning_unproven`.

`yy_platform_emergency_attempt` does not read the pinned flow. Default config leaves `event_no911` false and returns `YY_ERR_EMERGENCY_NOT_PROVISIONED`. Explicit `event_no911` returns `YY_ERR_EVENT_NO911`. Both leave `yy_emergency_ready()` false and do not execute a step. An agent entry whose id is `emergency_label` is still just an unexecuted pin. Firmware does not dial 911, 112, or 999 and does not claim PSTN provisioning.

## P16. Capture is Worker-owned and absent here

Readiness: recording, transcripts, speaker labels, and single/bulk export are implemented false, public default off. Retention is implemented false. Full release still requires 30 days. No default retention is stored.

Firmware has no capture API, no transcript buffer, and no NAND flag. `yy_firmware_records_audio`, `yy_firmware_exports_transcripts`, and `yy_firmware_uses_nand` are false. Media bytes are wiped on hangup, cancel, and link loss. Diagnostics are counters. PCM bytes are not logged.

## P17. Session id charset differs from device ids

Device ids match `^[a-z][a-z0-9_]{1,63}$`. Server session ids come from `crypto.randomUUID()` in `KitPresence.serverOffhook`, which includes hyphens and uppercase hex.

Firmware accepts a `hello_ok` session id of 1..64 characters from `[A-Za-z0-9-]`. It does not require the device-id grammar. This is a local parse rule so a UUID-shaped id is not dropped. Proposal: Server should publish the session id grammar.

## P18. Odd `audio_in` lengths

`parseDeviceMessage` accepts `byteLength` 1..3200 with no even-length check. Firmware's device JSON parser mirrors that, so length 1 parses. `yy_submit_uplink` then rejects odd lengths as unsupported media because s16le samples are 2 bytes.

Proposal: Server should reject a `byteLength` that is not a positive multiple of 2 and not greater than 3200. Firmware is stricter than the draft parser on the bytes it will queue.

## P19. Downlink sequence origin

The draft does not say whether `audio_out.seq` starts at 0 or 1, or what a gap means.

Firmware accepts the first downlink sequence only when it is 0, then requires `expected`, `expected+1`, ... A duplicate of the last sequence is ignored. An older sequence is stale. A gap returns `YY_ERR_GAP` and does not skip ahead, so loss is not concealed. This is a proposal, not a contract rule.

## P20. Link loss does not resume, and does not emit hangup

`reconnect` in `presence.ts` and `CallSession.reconnect` return `no_resurrection` and do not revive a call.

`yy_link_lost` clears occupancy, the pin, media bytes, and the outbound queue, including any priority hangup. Nothing is left to send on the next link. `yy_try_resume` always returns `no_resurrection` and does not mutate the call. `yy_link_hello` may queue a fresh device hello and sets `resume_refused` after a completed call. A second call while that hello is still queued returns `YY_IGNORED_DUPLICATE`. It does not restore the pin or the media.

The draft does not say how fast the server notices a socket drop. Firmware will not keep the call alive locally. Proposal: Server treats the drop as the end of that epoch. This slice does not define the server timeout.

A `flow_assigned` that arrives before this epoch's off-hook has been polled is ignored in every epoch. After the poll, a later epoch still ignores `flow_assigned` until a `hello_ok` binds. The first epoch in a process can still pin a flow before `hello_ok`. Uplink is wider than that. On a fresh kit, `yy_submit_uplink` is accepted before the poll and after the poll, before `hello_ok`. Epoch close also clears the negotiated uplink. After it is negotiated again, the next off-hook still refuses uplink until a `hello_ok` binds, before and after the poll. That difference is open. It is not a chosen receive order.

## P21. Local queue bounds

Not in the contract, and not written back into it:

| Bound | Value | On overflow |
| --- | --- | --- |
| Control JSON | 2048 bytes | `YY_ERR_TOO_LARGE` before parse |
| Control queue | 8 frames, 128 bytes each | backpressure. Hangup and cancel use one priority slot. A repeated cancel queues one frame. A hangup replaces a queued cancel from the same epoch. Poll returns that slot before the next hello, so the next off-hook is not announced while it is still queued. An off-hook that has not been polled queues no termination |
| Ack identities | 8 per epoch | `YY_ERR_ACK_CAP` inside the epoch, counted in `diag.ack_cap`. Nothing drains that table. It clears on epoch close, on cancel, and on the next off-hook. A repeated ref inside one epoch stays a duplicate. Whether a ref is a unique id or a reusable kind label is unresolved |
| Uplink payload slots | 2 times 3200 | backpressure |
| Downlink payload slots | 4 times 4800 | backpressure |
| Object keys | 8 | invalid |
| Parser strings | 64 | too large or invalid |

The draft's 2048 cap is `JSON.stringify` length. Firmware caps the raw datagram length. Same number, different measurement. Proposal: one stated cap for the datagram.

`v` other than 0 is `YY_ERR_UNSUPPORTED_VERSION`. The draft parser returns `invalid_message` for the same input. Firmware splits "unsupported version" from "malformed" without changing the TypeScript parser.

## P22. Remote hangup versus a still-lifted handset

Server `hangup` reasons are `local`, `provider_failure`, and `policy`. The draft does not say what the handset does if the server ends the session while the hook is still off.

Before the next off-hook has been polled, a server `hangup` is `YY_IGNORED_LATE`. It does not drop that attempt's `hello` or `offhook`. The kit's own poll order sends a queued hangup before the next off-hook, so the server's echo of that hangup normally arrives after the new off-hook has been polled. After that poll, firmware still aborts media, suppresses later call commands, and leaves `occupied` true until local hangup. A following `hello_ok` is late and its generation is remembered. A new ring is `busy`. That post-poll suppress has no generation or session id on the v0 datagram. The test records it. It is not an accepted scope rule. It does not start another flow and it does not auto re-ring.

## P23. Root README is stale

`README.md` at the repo root says `firmware/` has no build and no flash command. The flash half is still true. The host library and `make -C firmware test` now exist. Server owns that README. This slice does not edit it.

## Not chosen

These stay unresolved on purpose: save versus apply, copy versus shared revision, ring candidate retry, and ring answer. Public AI opt-in stays false. `event_no911` is not implied. No public default was flipped.

## After the review of 737f448

The independent review is evidence. These host changes do not ratify v0 or adopt v0.1.

Fixed in the host core, with regressions:

- The ack table no longer lives for the process lifetime. It still holds only 8 refs per epoch. Reusing a ref inside that epoch is still a duplicate. v0.1's `audio_in` and `hangup` refs may be kind labels rather than unique ids. That reading is not adopted.
- A `hello_ok` that arrives while idle after a close is remembered. The same generation will not bind after the next off-hook. A `hello_ok` that was never seen, after an announced hangup-before-bind and a new off-hook, still binds and sets `hello_correlation_unresolved`. A hangup before that off-hook was polled does not set the marker. That hole stays open. No `intentId` was added to `hello_ok`. A `hello_ok` for a different session than the one already bound is remembered too, so a later replay of that generation does not bind. A maximum `uint32` generation on that path can still pin the floor until `yy_kit_init`. No gap limit was added.
- Server `error` no longer drops the outbound queue, detaches media, or clears occupancy. An error while idle does not change state. The datagram still has no generation, so a late error cannot be told from a current one.
- Off-hook still occupies immediately. Unsent idle control is discarded so `hello` and `offhook` can be queued. Frame length is checked at compile time. There is no retry path.
- `yy_release_uplink` and `yy_release_downlink` free one held slot. They do not play, resample, or skip sequence numbers.
- Hook-down or `yy_ring_withdraw` of the outstanding ring, when that ring never went off-hook, clears the local ring and does not emit device `hangup` or mark a call completed. A different id does not clear it. No ring datagram was added. Answer and retry stay unresolved. A refused answer report can still leave `local_ringing` true.
- JSON `\u` escapes below U+0020 are rejected, so a NUL cannot truncate an id. U+007F is not treated as `hello_ok`.
- A polled ping is kept until its pong or until a newer polled ping needs its slot. The armed table holds eight. The oldest polled nonce is the one dropped. A ping that is still queued is not dropped by that. A repeated nonce is rejected, including when the table is full. A full control queue is a separate backpressure.
- MIME compare requires a NUL inside the offer field. A second negotiate of an attached direction does not call `on_attach` again. Attach failure is `YY_ERR_ATTACH_FAILED`. Rebind while occupied keeps the old region.
- Cancel drops the bound session. A later `hello_ok` is late, not a cross-session switch.

Left unresolved on purpose:

- Receive order of `flow_assigned` versus `hello_ok`, and of uplink submit versus bind, is still open. Before the poll, flow is late in every epoch and a fresh kit still accepts uplink. After the poll, the first epoch can still pin a flow and can still submit uplink before bind. A later epoch refuses both until `hello_ok`. The tests record that. They do not choose a rule.
- v0.1 tokens `provider_unavailable`, `ring`, and `playback_clear` still fail the v0 parser. See `docs/V0.1-ALIGNMENT.md`.

## After the second review of b6e8143

Still not a contract change.

- `hello_correlation_unresolved` is set for a bind after an announced off-hook that ended with no `hello_ok`. An off-hook that was never polled does not set that marker. The unseen `hello_ok` after an announced pre-bind close still binds. The flag is not a safety check.
- A generation seen while cancel or server hangup is remembered, so a later off-hook will not bind that same generation.
- Ring-only link loss clears the ring and does not mark a call complete.
- Link loss always drops the normal queue and any priority hangup, including when the kit is already idle.
- A polled ping still matches after off-hook drops a later queued ping. Two polled pings both match, in either order. A second pong for a nonce already matched is stale. When the armed table is full, the oldest nonce is dropped and counted in `diag.ping_evicted`. Reusing that nonce arms a new ping, so a late pong cannot be told from the new one. Callers keep nonces unique until they have abandoned the old pong. Hangup and link loss clear the set.
- Decoded controls and U+007F are rejected from every escape, not only from `\u`.

Left as integration gaps, not downgraded: an unseen late `hello_ok` may still bind; errors stay unscoped and inert; ack refs may be unique ids or repeated kind labels and the ninth distinct ref in one epoch returns `YY_ERR_ACK_CAP` with `diag.ack_cap` incremented; the host emits no downlink `ack`; flow order is still asymmetric; generation floors are not reset and a single maximum `uint32` generation can pin the floor until `yy_kit_init`. Those belong to a revised Server contract. A generation-gap limit was not added.
