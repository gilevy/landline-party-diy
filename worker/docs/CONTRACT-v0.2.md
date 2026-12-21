# Yada Yada DIY contract v0.2

Status: **proposed, not ratified**. `docs/CONTRACT-v0.1.md` is unchanged history for `60b87c49`. This file does not make `737f448`, `b6e8143`, or `0bbcdef` compatible.

The maintainer decided the following on November 9, 2026:

- There is no AI provider spend cap in v1. The owner watches the provider bill. This server does not add a daily or global spend limit. The limits that remain are the ones already in this contract: maximum call duration, the per-kit provider-open rate, and the control and media rate limits. Those are correctness and abuse limits, not a spend cap.
- Operational audit rows, operator sessions, and login-throttle rows are deleted once they are 30 days old. A daily scheduled cleanup does that. A row whose age is exactly 30 days is deleted. A row one millisecond younger is kept. Call recording storage is in "Call recording storage" below: audio is stored only for a phone whose user switched recording on, the same on every phone. The earlier rule here, that kid speech, transcripts, and recordings are never stored, was changed: the owner may switch recording on for any phone, with no special case for kids. Speech is still never logged. Platform log and trace persistence stays off, because those platform records can contain `Authorization`. The 30-day rule applies to the Worker-owned operational rows, which do not contain secrets or speech.
- Dashboard lockout recovery is an operator command against this Worker: `scripts/reset-operator.mjs`, using the operator's own bootstrap secret and Worker URL. There is no email recovery and no new-address email login. The command prints one new password and the Worker does not log that password.

`CONTRACT_VERSION` is `v0.2`. `CONTRACT_REVISION` is `7`. A hello must carry `contractRevision: 7`; any other revision is a terminal connection error.

Revision 7 (this tree) adds, all proposed and not ratified:

- Server datagram `ring {v, type, ringId, deadline}` and `ring_cancel {v, type, ringId, reason}` with `reason` one of `no_answer`, `answered_elsewhere`, `cancelled`. See "Ring" below.
- `expectedSeq` on the length-mismatch `unsupported` session error is now part of the contract: it is the seq that was released, and the next accepted descriptor seq is `expectedSeq + 1`. It is absent on every other error.
- `directory_unavailable` (a thrown directory read, closes with 1008 `directory_unavailable`) is part of the contract, distinct from `unauthorized` (revoked or rotated, closes with 1008 `revoked`).
- Closed intent ids per connection are bounded at 32 with FIFO eviction of the oldest. A new intent is never refused because the list is full. See "Closed intents".
- A hello that fails to parse gets `socket_ready` first, then the terminal `connection` error, then close 1008 — the same order as every other connection error.
- `SERVER_MESSAGE_KEYS` in `shared/contracts/realtime.ts` is the exhaustive key list of every server datagram, checked at compile time.

Revision 6 (previous) adds `connectionId`, `socketEpoch`, and `serverEpoch` to `pong`, adds `serverEpoch` and `connectionId` to a scoped termination ack, uses ack `ref` `cancel` for cancel, and adds error `seq_exhausted`. A live hangup or cancel without `socketEpoch` does not apply. Revision 5 remains the previous server ref `7424081`. Wire field `v` stays `0`. Revision 5 scopes a device-hook-down ack and a server hangup with the ended attempt's generation, session id, and socket epoch. `nextSocketEpoch` is the epoch a later attempt may use. It is not the attempt being ended. A termination for attempt A that arrives after attempt B has been polled must not change B. Revision 4 remains the previous server ref `66ea170`. A host that only accepts the older exact key sets will reject these datagrams. This server does not downgrade to v0 or v0.1.

## Socket upgrade

`GET /v0/device/socket` with `Upgrade: websocket`:

- **101** when the bearer is current. If this kit already has a live socket, that socket is closed with code **4001** and reason **`replaced`**, then the new one is accepted. Presence is fresh after the replace. One live socket is the current connection. A socket that stays `CLOSING` after 4001 is not that connection: its later frames and its close do not move presence, end a call, or point memory back at the old connection id.
- Presence stays fresh for **65 s** after the socket opens or after each ping (kits ping every 20 s), so two missed pings in a row are survived. Past that, the Worker closes the socket with 1000 `presence`. Link endings are logged content-free: an operational row holding only the event name and time, and a log line with the kit id, the event and the close code. `kit_link_closed`: the kit sent 1000 or 1001. `kit_link_refused`: the kit answered the Worker's own 1008 or 4001 close. `kit_link_lost`: no close frame, another code, or a transport error. `kit_link_expired`: no ping inside the window, so the Worker hung up. `kit_link_replaced`: a new socket replaced a link that was up (4001). `kit_link_unrecorded_drop`: presence was still fresh but no socket was listed, at a reconnect or when the window ran out, so the last close never reached the object (most likely an object restart). A link is logged once: its close after an expiry or a replace is not logged again.
- **401** `unauthorized` when the bearer is missing, wrong, revoked, or an older generation. The socket that is already up is left alone.
- **503** `directory_unavailable` when the credential read throws. Nothing is closed.
- **429** `rate_limited` in three cases: the per-address lookup cap, more than 10 live-socket replaces in 60 seconds (the socket already held stays up), and an upgrade that loses an overlap to a newer one (it does not attach).

A ring that was outstanding on the replaced socket ends as no-answer. It is not left offered for the new connection.

## What is still an open blocker

Ring retry, ring answer, and flow publication were decided on November 9, 2026. A group ring selects one idle kit and does not retry. If that ring is not answered within 30 seconds, it ends as no-answer. Off-hook on the ringing kit answers. The first off-hook wins, and any other ring for that call is cancelled. A late answer is rejected. This phone can't call 911 or any emergency number. Emergency `ready` stays false. Editing a flow creates an unapplied revision. Apply publishes it. The next call uses the latest applied revision. An in-flight call keeps its pinned revision. Assigning a flow to another kit does not copy the definition. Revision 7 emits `ring` and `ring_cancel`; kit-side handling is proposed and needs Builder's agreement (`docs/HANDOFF-R7.md`). `playback_clear` is not emitted. Host playout of a barge-in is unsupported. Provider model id, `Authorization` header shape, and output MIME are not verified from excerpts in this repo. `liveProviderProof` is false. Speaker-labeled transcripts and single and bulk export are built, not deployed (see "Call recording storage" and "Call downloads"). What a recorded call stores is in "Call recording storage" below. Operational rows are deleted at 30 days. There is no provider spend cap. Emergency `ready` is false. No auto-redial.

Host commits `737f4483c3bc5b6b192ec211355830c984008778`, `b6e8143fb0be37439068df1e097be9a5259877b0`, and `0bbcdef3c69e76a3fa81cac19cc4553c9423e30f` are context only. They are not merged. N1–N13 from the `0bbcdef` review are Builder-owned. This branch does not claim those host fixes.

## Admission

`hello_ok` is:

```json
{
  "v": 0,
  "type": "hello_ok",
  "sessionId": "11111111-1111-4111-8111-111111111111",
  "generation": 1,
  "intentId": "intent_c",
  "socketEpoch": 2,
  "serverEpoch": 1,
  "connectionId": "11111111-1111-4111-8111-111111111111"
}
```

Bind only when the device is in an unbound off-hook attempt and all of `intentId`, `socketEpoch`, `serverEpoch`, and `connectionId` match that attempt. Generation greater than `closed_generation`, a zero closed generation, or a false `hello_correlation_unresolved` flag does not bind.

Attempt A bound and closed, attempt B cancelled before bind, attempt C off-hook: a hello for B must not bind C. The server emits `attempt_closed` for B and a hello only for C.

There is not exactly one `hello_ok` per offhook. The same intent, socket epoch, server epoch, connection, session id, and generation may be replayed. While that session is bound, the replay is idempotent: it does not change intent, floors, media credit, readiness, or the requirement that every hello correlate. Refusing one old hello does not clear that requirement and does not make the next old hello admissible. A replay is rejected, with no state change, when it does not match the live attempt. That includes repeats before a newer attempt, repeats after a newer bind, and repeats after cancel, hangup, or a new connection.

A second offhook with the same intent and socket epoch, while the first is still pending, is the same attempt. A second offhook while a session is bound is `busy` and does not replace the session, its media, or its readiness.

Device `cancel` drops a pending attempt or a bound server session. It is not hook-down and it does not stop the ringer. Device `hangup` is hook-down. If only a ring is outstanding, hook-down is `ring_clear` and not a call hangup. Server `hangup` uses `cause: "server"` and ends that server session only. `status` does not describe the physical hook and does not stop the ringer. Ring answer and ring timeout are in "Ring" below.

## Ring (revision 7)

Decided November 9, 2026. Runtime: `POST /v0/kits/:kitId/ring` (`api.ts` `ringOneIdleKit`) and `device-link.ts` (`offerDeviceRing`, `runAlarm`, `expireRing`, `cancelOtherGroupRings`).

- Group Ring picks **one** idle kit in the caller's group (fresh presence, admitted socket, no session, no ring, no pending attempt) and sends it `{"v":0,"type":"ring","ringId":"ring_…","deadline":<server ms>}`. The HTTP reply is `outcome: "ringing"` with that `ringId` and `deadline`, or `outcome: "no_answer"` if no kit is idle. `retry` is always false. There is no automatic retry and no fall-through to another kit.
- `deadline` is now + 30 000 ms in server time. It is informational for the kit; the kit must not depend on clock agreement. The server's Durable Object alarm is always scheduled at or before the earliest pending deadline (ring, presence, session watch, pending bind); a ping never moves it later.
- Unanswered by the deadline: the server clears the ring and sends `ring_cancel` with `reason: "no_answer"`. The kit is idle again.
- Answer: an ordinary `offhook` on the ringing kit answers. First off-hook wins. The server clears that kit's ring (the kit stops its own ringer on off-hook; no `ring_cancel` is sent to it) and sends `ring_cancel` with `reason: "answered_elsewhere"` to every other kit in the group that is still ringing.
- Operator cancel: `POST /v0/kits/:kitId/ring/cancel` sends `ring_cancel` with `reason: "cancelled"`.
- Hook-down while only ringing is still `ring_clear` (ring teardown, not a call hangup).
- A kit whose socket closes or errors while ringing: the ring ends as no-answer; it never stays "offered".
- `ring` and `ring_cancel` never carry a dial target. This phone can't call 911 or any emergency number (see "Emergency").

## Closed intents

Each connection remembers up to 32 closed intent ids (completed, cancelled, refused, or busy). At the cap the oldest id is evicted (FIFO). A fresh intent is never refused because the list is full, so a kit that stays connected can place any number of calls. An evicted id is still stale by `socketEpoch`: every close bumps the epoch, an offhook must carry the current epoch, and an unscoped offhook is accepted only as the first attempt of a fresh connection. A new connection clears the list.

## Emergency

This phone can't call 911 or any emergency number. No server datagram has a field that can carry a dial target (`SERVER_MESSAGE_KEYS`), and the only flow field that names a target, `dial.targetId`, refuses emergency numbers and emergency/PSTN identifiers (`emergency_not_configurable_in_flow`). Readiness keeps `emergency.ready: false` with blocker `ata_and_pstn_emergency_provisioning_unproven`; ATA/PSTN provisioning is outside this tree.

`socket_ready` tells the socket its `connectionId`, `serverEpoch`, and `socketEpoch`. It is not a bind. `flow_assigned` is sent only after `hello_ok` for that same attempt, on every epoch.

A new authenticated `connectionId` is the reset. Generation may be 1 again. Old socket, old intent, or old connection id is still rejected. Do not use a maximum numeric gap as the safety rule.

## Flow speech and validation (R7, operator API only; device wire unchanged)

- Play: exactly one of `assetId` or `text` (`play_source_required` otherwise). Gather: optional `promptText`. Text is trimmed and must be 1–500 characters with no control, line-separator, or bidi-override characters and no URL (`invalid_speech_text`). Stored inside `flow_revision.definition_json`; no new column.
- `self_reference`: a step may not name itself as `nextStepId`, a branch case `nextStepId`, `defaultStepId`, `onAnswerStepId`, or `onNoAnswerStepId`. Checked on draft save (`POST /v0/flows`) and again on Apply (the stored draft is re-validated).
- Dial targets that name an emergency number stay `emergency_not_configurable_in_flow`. The optional var `EMERGENCY_EXTRA_NUMBERS` adds numbers to the built-in list; it cannot remove one. Apply re-validates, so a draft saved before a number was added cannot be published.
- A rejected save or Apply is still `400 {"error":"invalid_message"}` and now also carries `flowErrors`: the deduplicated content-free codes.
- Flow edit bodies may be up to 256 KiB (262,144 bytes). Other routes stay at 4 KiB, except the agent prompt route below.
  A `POST /v0/flows` or agent-prompt-route definition larger than 261,888 bytes, measured with `revision` set to 0
  (262,144 minus a 256-byte envelope for `baseRevision` and a longer `revision`), is `400 flow_too_large` and nothing
  is stored, so every stored revision can be posted back.
- `POST /v0/flows/:flowId/steps/:stepId/speech` (operator session + Origin + `X-YY-Request`): synthesizes that step's text from the latest **applied** revision with Workers AI `@cf/deepgram/aura-1` on this Worker's account, cached in this Worker's R2 (`TTS_CACHE`, key `tts/v1/<sha256>.pcm`), and returns raw `pcm_s16le` 24 kHz (`x-yy-audio-format: pcm_s16le_24000`). `404` for drafts, missing steps, or steps without text; `503 tts_unconfigured` without AI/R2 bindings; `502 tts_failed`.
- Call-time playback to a kit is **not** part of revision 7. Only an agent entry step runs during a call.

## Generation floor

Host commit `0bbcdef` can set `highest_rejected_generation` from an unadmitted `hello_ok`, including `generation: 4294967295`, while cancelled, server-hung-up, or idle. Later binds then fail until kit init.

Required host state update, not a parser size limit:

- Do not change `closed_generation` or `highest_rejected_generation` unless that hello was admitted.
- An unsolicited or mismatched hello, including the maximum uint32 generation, leaves both floors unchanged.
- Admission does not compare the generation to those floors.
- The next fresh correlated attempt still binds.
- Stale socket or intent still rejects.

The server mints generations. A device hangup generation that is not the live session does not change `lastClosedGeneration`.

## What ends an attempt

| Signal | Unbound attempt | Bound session |
| --- | --- | --- |
| `attempt_closed` | Ends that attempt. Not a call hangup. | Ignore |
| `hangup` with `scope: "session"` and matching generation, session id, server epoch, and connection | Ignore | Ends that session. Terminal provider failure uses reason `provider_failure`. Policy and consent use `policy` |
| `error` | Informational. `terminal: true` accompanies `attempt_closed`. It does not by itself end a later session | Does not end the session. `provider_unavailable` is not a substitute for hangup |
| `status` | Not hook position | `idle` is not handset availability and not permission to redial |
| `ring_clear` | Clears one ring id (hook-down while only ringing) | Not a call hangup |
| `ring_cancel` | Stops the ringer for one ring id | Not a call hangup. Never sent to the kit that answered |

`status` keeps four keys: `v`, `type`, `status`, `agentReady`. `agentReady` means provider setup was observed. It is not playback.

## Audio credit

`ref` on `ack` is a repeated kind (`audio_in` or `audio_out`), not a unique request id. `seq` is the identity.

Uplink: two descriptors may be outstanding. Allowed orders are descriptor, binary, descriptor, binary and descriptor, descriptor, binary, binary. The binary matches the oldest descriptor's `byteLength`. A short binary does not consume a later descriptor. A third outstanding descriptor is `backpressure`.

Downlink: four unacked frames. A fifth frame is not stored. The device must emit `{ "v": 0, "type": "ack", "ref": "audio_out", "seq": N, "generation": G }` when it releases that slot from memory. The server frees only that seq when `generation` is the live session. A duplicate seq does not free another frame. An unknown seq does not free the head. A paced ack frees that slot so a later frame can use the credit. This ack is credit, not proof that samples were played. A fake provider that emits when a test asks is not Gemini pacing and not playback. `playback_clear` and real provider pacing stay open.

Host `b6e8143` and `0bbcdef` have no emit API for that ack. Required API: queue a device ack with kind `audio_out` and the released seq when the downlink slot is freed, and accept `seq` on ack. Do not key an 8-slot lifetime table on `ref` alone.

Provider audio may arrive in several parts or in chunks larger than 4800 bytes. The server splits even lengths up to 4800 and forwards each PCM part whose MIME is exactly `audio/pcm;rate=24000`. That MIME token is still unverified. Barge-in does not reset `seq` and does not free unacked credit. `playback_clear` is not sent.

PCM16 16 kHz uplink and 24 kHz downlink are not rc15 PCMU 165 bytes at 8 kHz.

`socket_ready` may be sent again after the link memory is rebuilt. The same `connectionId` is idempotent.

## Uplink admission

On every socket epoch, including the first, an audio descriptor and its binary are admitted only after that epoch's offhook has been polled, `hello_ok` has bound the same intent, socket epoch, server epoch, connection, and session, and `flow_assigned` has been sent. A fresh negotiated socket does not get an earlier exception. A descriptor or binary that arrives before that point, or that belongs to an earlier epoch, does not reserve a slot, does not consume a later slot, and does not change readiness or downlink credit. The server also waits until `providerReady` before it forwards bytes. A binary whose length does not match its descriptor releases that descriptor and advances the next accepted seq, so a retry of the released seq is `unsupported`. An over-cap binary is `payload_too_large` and does not release the descriptor. The uplink byte window is 48000 bytes per second, one and a half times a continuous 16 kHz s16le stream, so a 20 ms or 100 ms cadence with jitter is not treated as overrun. An offhook that omits `socketEpoch` does not replace a pending or live attempt. A closed intent id cannot open again on that connection while it is among the last 32 closed ids; after FIFO eviction, a message from its old attempt still fails the `socketEpoch` check (see "Closed intents"). An informational `server_error` does not end the attempt; only a scoped hook ack or server hangup does. A model id outside the allowlist is refused before any provider socket or token is handed off. `audience` defaults to `unknown`. *Superseded Nov 16, 2026:* a kit's audience no longer decides whether it can opt in ("AI opt-in on every kit" below). Host prefix `4b4c1c5` is a Reported local closure only. It is not adopted or executed here. Host prefix `70ce0a9` is not merged. Its evidence file was not on this machine, and the report is not treated as a measured runtime hazard.

## Ping nonces

Control rate limiting is separate from the media plane. A ping over the control budget receives `rate_limited` with that ping's `nonce` and does not receive `pong`. A `pong` carries `connectionId`, `socketEpoch`, and `serverEpoch` captured when the ping is accepted, before a later directory await. A control-rate-limited ping returns `rate_limited` with that same receipt `socketEpoch` as a number, the ping's `nonce`, and no `pong`. The host retires only the nonce named by that refusal, by `pong`, or by an `error` when those correlators match. A duplicate or a reply for another connection or epoch changes no other nonce, media credit, or call. A physical hangup or cancel is not refused by the control limiter. After the error budget is spent, further control refusals are not emitted; the host expires an unanswered nonce at 2000 ms. A nonce with neither pong nor a matching refusal expires after 2000 ms. At most 8 nonces stay outstanding. A full table waits for expiry or retirement. Recovery does not require a physical hook-down. Host prefix `8d0e94b` is not merged. Its evidence directory was not on this machine.

## Credential and occupancy

Revoke and rotate call the kit Durable Object, close live sockets with 1008, end a bound session, and reject the old token. A directory read that throws closes the live socket with 1008 `directory_unavailable` and error `directory_unavailable`. A revoked or rotated credential still closes with 1008 `revoked` and error `unauthorized`. Those are different facts. A length-mismatch error carries `expectedSeq`, the seq that was released. `directory_unavailable` and `expectedSeq` are part of revision 7 (proposed, not ratified). Opt-in withdrawal ends a live session with hangup reason `policy`. *Superseded Nov 16, 2026:* a kit's audience no longer limits opt-in ("AI opt-in on every kit" below). `configured` means a secret is present, not that it is valid. Public AI opt-in stays separate and defaults off.

`idle` after presence is fresh is not a physical on-hook and not a free line. `autoRedial` is false. `physicalHookObserved` is false.

## Future session UI

No dashboard is in this branch. A later session-capable UI adapter must use `shared/contracts/session-guard.ts`:

- Remount keeps `lastClosedGeneration`.
- A new `serverEpoch` replaces that guard instead of mixing generations.
- `ok: true` together with `stillLive: true` is not a confirmed hangup.
- A late reply for an older session does not clear the live one.
- A failed or unconfirmed hangup stays retryable.

Public kit state includes `lastClosedGeneration` and `serverEpoch` for that remount. Frontend work stays on its own branch.

## Host parser changes before any compatibility claim

See `shared/contracts/host-requirements.ts`. Until those land, this server is not compatible with the pinned host cores. Exact current rejections include extra `hello_ok` keys, `provider_unavailable`, `ring`, `ring_cancel`, `ring_clear`, `playback_clear`, `socket_ready`, `attempt_closed`, and `seq` on `ack`.

## Dashboard read and step labels (added after the r7 freeze; proposed, not reviewed)

- `GET /v0/dashboard` (operator session): `groups` (`groupId`, `displayName`, `ringPolicy`, `ringSeconds`, `version`,
  `kitCount`), `kits` (group, audience, `deviceCredential` boolean, `publicAi`, `capture`,
  `assignment`, `presence`), `flows` (`applied`: the latest applied revision; `draft`: the newest unapplied revision
  above it, or null), `prompts` (`promptId`, `text`), and the kit-independent `readiness`. Read-only. It carries no
  device credential, operator session token, or bootstrap value. `presence` is the same public kit state
  `GET /v0/kits/:kitId` returns, so during a call it includes that call's `sessionId` and generation. Prompt bodies
  are returned here; no other HTTP route returns them. A flow with no applied revision is not listed. The route makes
  one Durable Object call per kit, so a client that polls it keeps every kit object awake.
- Every flow step may carry an optional `label`: one line of plain text, trimmed, 1–40 code points, no control,
  line-separator, or bidi characters and no URL (`invalid_label`). It is display-only. No runtime path reads it, and
  it is never sent to a kit or a provider. The device wire is unchanged. Rollback hazard: the frozen r7 parser
  rejects the unknown `label` key, so once a labelled revision is applied, a Worker rolled back to that freeze
  refuses calls for the kits on that flow until an unlabelled revision is applied.

## Capture switch (added Nov 16 2026; proposed, not reviewed)

The recording decisions were made on Nov 16, 2026. This section is the switch. What a call stores is in "Call recording storage" below, and the call path reads the switch once when the call starts.

- `POST /v0/kits/:kitId/capture` (operator session, same origin and CSRF checks as `ai-opt-in`), body `{ enabled, noticePosted? }`.
  - Switching on requires `noticePosted: true`, else `400 notice_required`. This is the same on every kit; the kit's audience plays no part.
  - Switching off needs nothing and clears the stored confirmation time.
  - Reply: `{ kitId, capture, affects: "next_call_only" }`. Unknown kit: `404 not_found`.
  - Writes one content-free `capture_changed` operational record.
- `capture` on each kit in `GET /v0/dashboard`: `{ enabled, storesCalls }`. `storesCalls` is true only on a Worker that can record (see "Call recording storage" below); otherwise the switch is kept and nothing is stored.
- **Migration `0009` should be applied before this code is deployed.** If it has not been, `GET /v0/dashboard` still answers but omits `capture` from every kit (the dashboard then shows no recording switch), and the `POST` answers `503 capture_unavailable` and changes nothing. Only the missing-column error is treated this way; any other database failure is an ordinary error.
- The switch is off for every kit by default (migration `0009`). `ai-opt-in` does not change it, and it does not change `ai-opt-in`.
- Readiness is unchanged: `recording.implemented` and `transcripts.implemented` stay `false`.

## AI opt-in on every kit (added Nov 16 2026; proposed, not reviewed)

No special cases for kids: AI calls are no longer adults-only, and each owner checks their own AI provider's terms, since they host the Worker and hold the provider account.

- `POST /v0/kits/:kitId/ai-opt-in` no longer looks at the kit's audience. `audience_refused` is never returned by it.
- Switching on requires `providerTermsConfirmed: true` in the body, else `400 provider_terms_required` and nothing changes. Switching off needs only `{ optedIn: false }`. The confirmation is not stored; the change is one content-free `opt_in_changed` record, as before.
- `publicAi.optedIn` in `GET /v0/kits/:kitId`, `GET /v0/dashboard` and `GET /v0/readiness?kitId=` is the kit's switch alone.
- The call path admits an opted-in kit of any audience. The device error code `audience_refused` stays in the wire contract type so pinned host parsers still accept it, but this Worker no longer sends it.
- `kit.audience` is still stored and reported. Nothing reads it to decide anything.
- **Migration `0010` should be applied with this code.** It sets `ai_opt_in = 0` on every kit not marked adult. Before this change such a kit was never treated as opted in, so any row left at 1 would otherwise switch AI on at deploy with no provider-terms confirmation.
- Kits marked adult keep the AI switch they had (keep `0010` as it is). A kit such as the seeded desk handset that was switched on before this change stays on, with no provider-terms confirmation on record; switching it off and on again from its card asks for one.
- Not covered: the separate hosted product's "no kid AI / no transcripts" rule, which this repository does not implement.

## Call recording storage (added Nov 17 2026; proposed, not reviewed)

No device message changes, and the contract version and revision are not bumped.

- **When a call is recorded.** The Worker has an R2 bucket bound as `CALL_CAPTURE`, migration `0011` has run, and the phone's `capture_opt_in` was 1 when the call started. The switch is read once, at the start: switching it during a call changes the next call, not this one. It is the same on every kit; audience plays no part. Both wrangler configs bind it; the test Worker's bucket is `yada-diy-test-calls`. Nothing has been deployed with it, and no real call has been recorded.
- **What is stored.** One or two: `audio.wav`, plus `transcript.json` when there was a transcript. `calls/<kitId>/<callId>/audio.wav`: mono, 16 kHz, 8-bit G.711 μ-law, both sides mixed. The caller's audio is placed as it arrives; the other side's as it is handed to the phone, resampled from 24 kHz to 16 kHz (`CallRecorder.to16k`). μ-law compands each mixed sample (`linearToMulaw` in `writeBefore`); the rate stays 16 kHz. The WAV is WAVE_FORMAT_MULAW (7): 8-bit mono, a `fmt ` chunk with cbSize 0, and a `fact` chunk, built by `captureWavHeader`. While the call is up, ten-second segments are written under `calls/<kitId>/<callId>/seg/` (one byte per sample; μ-law silence is 0xFF); at the end `assemble` joins them into the WAV and removes them. A recording is at most 15 minutes, about 14.4 MB. The WAV object carries its own CRC-32 as R2 custom metadata `crc32` (8 lowercase hex characters) when the segments in the bucket are exactly what the recorder wrote. It is missing only when those segments differ (`assemble`, `data.bytes !== dataBytes`). `calls/<kitId>/<callId>/transcript.json` is the speaker-labeled transcript (`caller`, `agent`). A recording session asks for it with `inputAudioTranscription` and `outputAudioTranscription` on the provider setup. It is written only when the audio is saved, and is removed and expired with it. If the switch read takes more than a second and then answers on, the WAV is saved and there is no transcript.
- **Index.** D1 table `call_capture`: `call_id` (`call_` and 32 hex characters, random, never the session id), `kit_id`, `started_at`, `ended_at`, `duration_ms`, `status`, `audio_bytes`, `expires_at`. No audio and no text. `status` is `recording` while the call is up, then `saved` or `not_saved`.
- **Failure.** If an audio write fails, every object of that call is removed and its row is `not_saved` with `audio_bytes` null. A failed sidecar write keeps the audio: that file is skipped, any partial object of it is removed, and `capture_transcript_not_saved` is logged. A recording failure never ends or delays a call. A call that ends before any audio passes leaves no row. A failed INSERT leaves no row: it is not stored as `not_saved` (the event `capture_not_saved` is still logged).
- **A phone with the switch off** gets no row and no object.
- **Expiry.** `expires_at` is 30 days after the call ended. The daily cron deletes expired recordings in bulk: R2 deletes of up to 1000 keys each of the known objects (`audio.wav` and `transcript.json`), then D1 deletes of 50 rows at a time. That runs before `calls/` is listed. A segment or other file left beside those keys has no row afterwards and is removed on a later pass once it is an hour old. A row still `recording` an hour after it started is closed next. The cron does not assemble it. A whole `audio.wav` already stored is kept, μ-law or an older 16-bit PCM file (`isWholeWav`). `wavSampleCount` reads that header for the duration, and that read is one subrequest. Only `seg/` keys are deleted, so `transcript.json` stays. The 30 days run from when that WAV was uploaded. If a full-length header was read and is not a valid WAVE, the row stays `recording` until it has been stale for three days (`CAPTURE_HEADER_RETRY_MS`), then it is `not_saved` and its objects, including `seg/` and `transcript.json`, are removed. A get that returns null, throws, or returns fewer bytes than asked waits the same three days, then the row is `not_saved` and the objects stay until they expire. Anything else is marked `not_saved` and its objects are removed. If listing that call fails, the row is still marked `not_saved` so it does not keep a sweep slot, and its objects stay until the row expires: the known keys go then, and anything beside them goes once the row is gone. A list or a header read the budget cannot finish does not close the row. The sweep then lists `calls/` for as many pages as the subrequest budget has left, and deletes a call folder that has no row and whose objects are all at least an hour old. Every phase stops when that budget is spent. The orphan lookup is skipped when fewer than two subrequests remain.
- `DELETE /v0/calls/:callId` (operator session, Origin and the request header) → 200 `{ callId, deleted: true }`; 404 `not_found` for an unknown or malformed id. Removes the object, then the row. Deleting a call that is still up removes what it has stored and nothing more of it is kept. If the row is present and the capture bucket is not bound, the answer is 503 `capture_unavailable` and the row is kept.
- `DELETE /v0/kits/:kitId/calls` (same checks) → 200 `{ kitId, deleted }`, the number of calls removed; 404 `not_found` for an unknown kit. The switch is not changed. If that phone has rows and the bucket is not bound, the answer is 503 `capture_unavailable` and the rows are kept.
- **Logs.** Content-free event names: `capture_saved`, `capture_not_saved`, `capture_deleted`, `capture_sweep_failed`, `capture_transcript_not_saved`. A saved or not-saved call, a transcript that was not saved, a delete of one call, and a delete of one phone's calls, carry the kit id. The daily sweep's `capture_deleted` carries no kit id. `capture_sweep_failed` carries no kit id either. No call id, size, key, audio or transcript text is logged.
- **Readiness.** `retention.speechStored` is `"user_switch_only"` when this Worker can record (`captureStoresCalls`), and `false` otherwise. There is no `kidSpeechStored` field. `recording.implemented` stays `false` until a later step.
- **Not built:** playing a recording in the browser, and a per-phone retention period. Listing a phone's downloadable calls and exporting them are in "Call downloads" below. When a Gemini key is set, the saved recording of a recorded AI call is sent to Google again after the call for a better transcript, whichever provider handled the call (Gemini, OpenAI or xAI); see "Post-call transcript" below.

## Post-call transcript (added Nov 22 2026; the maintainer approved the fields, not deployed)

No device message changes, and the contract version and revision are not bumped. The detail is in `worker/docs/GEMINI-LIVE.md`, "Post-call transcript".

- **What happens.** A recorded AI call has its `audio.wav` and live `transcript.json` stored. Then the Worker sends the recording once to Gemini (`generateContent`, `GEMINI_TRANSCRIBE_MODEL`, the existing `GEMINI_API_KEY`) and asks for both speakers verbatim in the agent step's language. "Detect language" forces none. A recording over 12 minutes is not sent. Passes run one at a time per phone, at most two running or waiting; a hang-up past that keeps its live transcript. If the pass works, `transcript.json` is replaced. If anything fails, the live one stays as it was.
- **`transcript.json`.** Still version 1, same turns (`speaker`, `text`, `startMs`). New optional field `source`: `"post_call"` on a transcript made after the call. A live transcript has no `source`, and readers treat a missing field as `"live"`. In a `post_call` transcript `startMs` is the model's estimate of where the turn starts in the audio. In a live one it is when the text reached the Worker. Both count from the start of the call.
- `GET /v0/calls/:callId` (operator session) → 200 `{ callId, kitId, startedAt, durationMs, expiresAt, transcript }`. `transcript` is `{ turns, truncated, source }` or null. `source` is always present there, `"live"` or `"post_call"`; any other stored value reads as `"live"`. The dashboard's call player shows "Transcribed after the call" for `"post_call"`.
- **Logs.** One content-free `post_call_transcript` line per pass: `outcome` (`replaced` or `kept_live`), a fixed `reason`, the kit id, an HTTP status, the attempt count and token counts. No call id, audio, text, prompt, reply or key.

## Call downloads (added Nov 17 2026; proposed, not reviewed)

The detail is `worker/docs/CALL-EXPORT.md`. Not deployed. No device message changes.

- `GET /v0/kits/:kitId/calls` (operator session) → 200 `{ kitId, recording, truncated, calls }`. Each call is `{ callId, startedAt, durationMs, expiresAt }`, newest first, at most 500. `truncated` is true when an older call exists and was left out. Only a call that is `saved`, not expired, and on a phone whose recording switch is on. 404 `not_found` for an unknown kit. 503 `capture_unavailable` when the bucket or migration `0011` is missing.
- `GET /v0/calls/:callId/export` (operator session) → a zip with one folder holding `audio.wav` and, when the call has one, `transcript.json`. 404 `not_found` when the call cannot be downloaded.
- `POST /v0/calls/export` `{ callIds }` (operator session, Origin and the request header) → one zip, a folder per call, at most `maxCallsPerZip` (2) ids. A call that cannot be downloaded is left out and named in `skipped.txt`. 404 `not_found` when none of them can. 400 `invalid_message` when the body is not 1 to 2 ids.
- A browser `Sec-Fetch-Site` other than `same-origin` or `none` is 403 `forbidden`. A missing header is allowed.
- **Logs.** One content-free `capture_read` per download. A single call carries the kit id. A zip of several carries no kit id. No call id, size, audio, or text is logged.
- **Readiness.** `export.implemented`, `export.single`, and `export.bulk` are true when this Worker can record (`captureStoresCalls`), and false otherwise.

## Call log (added Nov 18 2026; proposed, not reviewed)

Every call on a phone, recorded or not. No device message changes, and the contract version and revision are not bumped. This is not `call_capture`: that table still holds only recorded calls. The log stores no audio and no transcript text.

- **One row per call**, written when the call ends. A call that is still up has an open row (no outcome) so a crash can be closed by the daily sweep; open rows are not listed. The id is `call_` plus 32 hex characters. When the call is recorded, it is the same id as `call_capture`. A ring row's `started_at` is when the ring was offered, and `duration_ms` is how long it rang.
- **Columns.** `kit_id`, `started_at`, `ended_at`, `duration_ms`, `direction` (`in` or `out`), `kind` (`phone`, `ai`, `in_network`, `emergency`), `other_party`, `outcome` (`answered`, `missed`, `rejected`, `failed`), `expires_at`. Once a call connected, the outcome is `answered` whatever ended it (duration cap, revoke, provider close), and `duration_ms` is the time from start to that end. `rejected` is a call blocked by policy before it connected (not opted in, not configured, revoked, unsupported, or busy while the bind is still pending). A second off-hook after the call has connected is busy and does not add a row. `failed` is a provider, directory, or setup failure before it connected, or an outgoing attempt hung up while the bind was still pending. `missed` is a ring that was not answered, including an owner cancel and answered-elsewhere.
- **Other party.** A contact name when one is known (the group name for an in-network call, "AI" for an outbound AI call). Otherwise the last 4 digits of a number. A full number is never stored. An emergency number is stored as null, including one with a short prefix such as "+1 911". A 4 to 6 digit value that merely ends in 000, 100, 101, or 110 (such as "Apt 1000") is not treated as that prefix. Digits in other scripts, including Arabic-Indic and Devanagari, are mapped to ASCII and then masked; they are never stored as themselves. A name with 5 or more digits is stored as those last 4. A `sip:` or `tel:` URI with no digits, and a bare email address, are stored as null. An emergency word matches as its own token ("police", "emergency_line"), not as a substring ("Rossos" stays a name). The value is masked again on read.
- **Kinds.** `ai`: the handset went off-hook into an agent step. `in_network`: a ring from the group, or a call that started by answering one. `phone`: an off-hook whose behavior is not an agent (today that is refused and logged as `rejected`; there is no SIP dialog on this Worker). `emergency`: the applied behavior names an emergency dial target, even when another flow error is reported first. It is refused with the same `not_found` as a missing behavior, and the row's direction is `out`. `other_party` on an emergency row is always null: a 4-digit extra number, `pstn_15551234567`, and `sos-12345` are not stored. The writer forces null for `kind` `emergency`, and the list returns null for an emergency row even when an older row stored digits. This phone can't call 911 or any emergency number. An `emergency` row is a refused attempt. A failed log write does not change that refusal, and does not change any other call. The phone card says this in the call log.
- **Failure.** The log write is not awaited on the call. It is scheduled with `waitUntil` and every error is caught, including a missing table. The call, including an emergency refusal, finishes as it did before this table existed.
- **Recording.** `recording` on the list is true only when `call_capture` has a `saved` row with this `call_id` and this `kit_id` that has not expired. The audio stays in that table. Deleting a recording does not delete the log row.
- **Expiry.** `expires_at` is 30 days after the call ended. The call log sweep runs after the capture sweep on the same `SweepBudget` (`capture.ts`). The capture sweep spends at most 20 subrequests via `takeSubrequest`. The log then takes its 3 reserved statements (`CRON_RESERVED` is 30) via `takeCallLog`. A sweep that stayed within its 20 leaves room for all 3, in this order: the delete of finished rows past 30 days, the close of an open row older than an hour as `failed`, then one catch-up insert. The catch-up is a closed recording that started within the last 2 days, has not expired, still has its phone, and has no log row. The `NOT EXISTS` on `call_id` leaves out a call that is already stored, so the rest of that batch is still written. Outcome is `answered` when that recording is `saved`, otherwise `failed`. Its kind is `ai` and its direction is `out` only because the original row was never written; an inbound recorded call is not recovered as `in_network`. A capture older than 2 days, or one that has already expired, is not backfilled, so a row the delete just removed is not written again. Retention (5) + speech (20) + this sweep (at most 20) + the two notes + these 3 = at most 50.
- **Deleting a phone.** There is no delete-phone route. The `call_log_kit_delete` trigger removes the log when a `kit` row is deleted, including a later route and a manual `DELETE`. The next sweep does not recreate those rows from a recording left behind while that kit id is gone. Adding the same id again would let catch-up write back at most 4 of that phone's recorded calls per sweep: ones already closed, so not still `recording`, with no log row yet, that started more than an hour ago and less than 2 days ago, and have not expired, as `ai`/`out` with no name. Creating a phone picks a new id, so that does not happen through the add-phone route. `DROP TABLE call_log` does not drop that trigger; a kit delete after that fails until the table exists again.
- `GET /v0/kits/:kitId/call-log` (operator session) → 200 `{ kitId, calls, nextCursor }`. Newest finished call first. Each call is `{ callId, startedAt, endedAt, durationMs, direction, kind, otherParty, outcome, recording }`. A missing `limit` defaults to 50. A non-numeric limit, or one outside 1 to 100, is 400 `invalid_message`. `cursor` is the previous page's `nextCursor` (`startedAt|callId`); rows that share a `started_at` are ordered by `call_id` descending, and a bad cursor is 400 `invalid_message`. `nextCursor` is null on the last page. 401 without an operator session. 404 `not_found` for an unknown kit. 503 `call_log_unavailable` when migration `0012` has not been applied. A database error reading the kit is 500 `unsupported`.
- **Migration `0012` is additive.** It creates `call_log` and one delete trigger. It does not change existing columns.
- **Logs.** Nothing about a call is written to the Worker log: no call id, no name, no digits, no audio, no transcript. A failed retention delete, a failed close of open rows, or a failed catch-up insert logs `call_log_sweep_failed` once, with no kit id, name, or number.

## Group routes (added November 16, 2026; proposed, not reviewed)

All four need the operator session plus Origin and the
request header, take a body of at most 4 KiB, and record a content-free event with no group name. `GET /v0/dashboard`
reports `groupEditing: true` on a Worker that has them.

- `POST /v0/groups` `{ displayName }` → 201 `{ group }`. The group starts empty with `ringSeconds: 30`; a body that
  carries `ringPolicy` is 400 `invalid_message`. The id is made by the Worker, never from the name. Refusals: 400 `invalid_group_name`
  (not text, empty, over 40 characters, or a control, zero-width or direction character), 400 `emergency_name_refused` (the name reads as an
  emergency service or number, including the owner's `EMERGENCY_EXTRA_NUMBERS`), 409 `group_name_taken` (ignoring
  case), 409 `group_limit` (12 groups).
- `POST /v0/groups/:groupId` `{ baseVersion, displayName?, ringSeconds? }` → 200 `{ group, unchanged }`. A stale
  `baseVersion` is 409 `version_conflict` with `currentVersion` and stores nothing. `ringSeconds` is a whole number
  from 10 to 30, else 400 `ring_seconds_out_of_range`. `ringPolicy` is not settable: a body that carries it is 400
  `invalid_message`. A change bumps `version` by one; a request that changes nothing does not.
- `POST /v0/groups/:groupId/delete` `{ baseVersion }` → 200 `{ groupId, deleted: true }`. Refusals: 409
  `group_not_empty`, 409 `last_group`, 409 `version_conflict`, 404 `not_found`.
- On every group route, an unknown group is 404 `not_found` with `missing: "group"`, so a client can tell it from the
  catch-all 404 `not_found` (no `missing`) of a Worker that does not have the route.
- `POST /v0/kits/:kitId/group` `{ groupId }` → 200 `{ kitId, groupId, unchanged }`. 404 `not_found` carries
  `missing: "kit"` or `missing: "group"`. A move changes which phones ring together from the next ring. It does not
  change the phone's flow assignment, its AI switch, or a call in progress. A group holds at most 64 phones: a move
  into a full group is 409 `group_full`.

`group` is `{ groupId, displayName, ringPolicy, ringSeconds, version, kitCount }`. `ringPolicy` is the rule the
group ring route applies: the stored policy when this build knows it, else `one_idle_kit`. A database failure on
create or edit is a server error; only a name taken by a request racing this one is 409 `group_name_taken`.

## Adding a phone (added November 17, 2026; proposed, not reviewed)

`GET /v0/dashboard` reports `kitCreation: true` on a Worker that has
this route.

- `POST /v0/kits` `{ displayName, groupId, flowId, adultsOnly? }` → 201
  `{ kit: { kitId, displayName, groupId, flowId, audience, deviceCredential: false } }`. Operator session plus Origin
  and the request header; body at most 4 KiB. The id (`kit_` and 16 hex characters) is made by the Worker, never from
  the name. The phone starts with AI calls off and no device credential. `adultsOnly: true` stores the audience
  `adult`; absent or false stores `unknown`. `flowId` must have an applied revision. It is the starter behavior:
  the same transaction copies that latest applied revision under a new flow id (`flow_` and 16 hex characters),
  revision 1, applied, and the reply's `flowId` is that new id. The new phone does not share a flow id with any
  other phone. Phones already on the starter stay on it. Refusals: 400 `invalid_message` (missing or malformed `groupId` or `flowId`, or a non-boolean
  `adultsOnly`), 400 `invalid_kit_name`, 400 `emergency_name_refused`, 409 `kit_name_taken` (ignoring case), 404
  `not_found` with `missing: "group"` or `missing: "flow"`, 409 `group_full` (64 phones), 409 `kit_limit` (64 phones in
  all), and 409 `conflict` with `retry: true` when the state changed again while the refusal was being worked out
  (sending the same request again may pass). A refusal writes nothing. It records the content-free event
  `kit_created` with the kit id only. Limit: the name check inside the insert folds case for A to Z only, so two adds
  at the same moment of names that differ only by case in other scripts ("Café", "CAFÉ") can both succeed, as with
  groups. One after the other, the second is refused.
- `POST /v0/kits/:kitId/audience` `{ adultsOnly }` → 200 `{ kitId, audience, adultsOnly }` (added November 18, 2026;
  The maintainer approved the route that day). Operator session plus Origin and the request header, the same checks as
  `ai-opt-in` and `capture`. `adultsOnly: true` stores the audience `adult`, `false` stores `unknown`, the same mapping
  as `POST /v0/kits`. Any other stored value (for example `kid`) is replaced; false always stores unknown. Refusals:
  400 `invalid_message` (missing or non-boolean `adultsOnly`), 404 `not_found` for an unknown kit, 401 without a
  session, from another origin, or without the request header. It does not change the AI switch or the recording
  switch, and nothing reads the audience to decide anything (see "AI opt-in on every kit"); the dashboard uses it
  only for a warning. It records the content-free event `audience_changed` with the kit id only.
- `POST /v0/kits/:kitId/name` `{ displayName }` → 200 `{ kitId, displayName, unchanged }` (added November 20, 2026;
  The maintainer approved the route that day). `GET /v0/dashboard` reports `kitRename: true` on a Worker that has it. Operator
  session plus Origin and the request header, the same checks as `audience`. The name rules are exactly those of
  `POST /v0/kits` (one shared check in the Worker): the same tidy-up, length limit, 400 `invalid_kit_name` (also for a
  missing or non-string `displayName`), 400 `emergency_name_refused`, and 409 `kit_name_taken` ignoring case. The
  phone's own current name does not count as taken, so a rename that changes only case is allowed. `displayName` in
  the reply is the tidied name; `unchanged: true` means it was already exactly that and nothing was written. Other
  refusals: 400 `invalid_message` (a body that is not an object), 404 `not_found` with `missing: "kit"`, 401 without a
  session, from another origin, or without the request header. A refusal writes nothing. Only the name changes: the
  kit id, its device credential and link, its group, its behavior, and its AI and recording switches stay as they
  were. Recordings store no phone name: call downloads name their folders from the phone's name at download time, so
  a download made after a rename uses the new name, for calls made before it too. The call log stores no phone name.
  It records the content-free event `kit_renamed` with the kit id only; neither name is logged. The taken-name check
  is repeated inside the update with SQLite's lower(), which has the same limit as adding: two renames at the same
  moment to names in other scripts that differ only by case can both succeed. No device message changes, and the
  contract version and revision are not bumped.
- `POST /v0/kits/:kitId/device-credential` takes an optional body `{ onlyIfNeverConnected: true }`. With it, the kit
  object's presence is read just before the credential is replaced: if a kit has ever connected as this phone,
  nothing is replaced and the reply is 409 `kit_connected` (no token); if the presence cannot be read, 503
  `presence_unknown` (no token, nothing replaced). A non-boolean value is 400 `invalid_message`. Without the body the
  route is unchanged. The dashboard sends it when its last read said no kit had connected, and sends the request
  again without it only after the owner confirms the replace. A kit that connects in the moment between the read and
  the write is not covered.

## Per-phone behavior (added November 19, 2026; PHONE-BEHAVIOR-PATHS v3)

A phone's behavior name on the phone list is the `name` of the applied flow whose id is `KitRow.flowId`. That id is
the kit's `flow_assignment.flow_id` (the dashboard read's `kits[].assignment.flowId`), not a column on `kit`.

`GET /v0/dashboard` reports `flowFork: true` on a Worker that has the fork route,
`POST /v0/kits/:kitId/flow/new`, and `POST /v0/flows/:flowId/delete`. There is no separate flag.
No migration. Phones that already share a flow are not split.

- `POST /v0/kits/:kitId/flow/fork` `{ sourceFlowId, baseRevision, definition, sourceDraftRevision? }` → 201
  `{ flowId, revision: 1, kitId, sharedDraftDiscarded }` (plus `contractVersion` and `contractRevision`, as on every
  route). Operator session plus Origin and the request header, the same checks as `POST /v0/kits/:kitId/flow`.
  The body cap is the same as `POST /v0/flows` (`FLOW_BODY_MAX`, 262,144 bytes; one byte more is refused).
  `definition` is a flow document and is checked with the same validator as `POST /v0/flows`: the 30,000-character
  agent prompt cap, emergency dial targets (`emergency_not_configurable_in_flow`), and the other flow rules. An
  agent `promptText` that is character-for-character the same as that step on the source's applied `baseRevision`
  may still hold a character Apply accepts on an already stored revision. A changed prompt is strict. A failed
  check of `definition` is 400 `invalid_message` with `flowErrors`, and nothing is written. A stored fork that
  would not fit a later whole-flow save is 400 `flow_too_large` (`FLOW_DEFINITION_MAX`), and nothing is written.
  `baseRevision` is an integer ≥ 1. `sourceDraftRevision`, when sent, is an integer ≥ `baseRevision`. It is the
  shared flow's newest revision as the client last read it.
- The write is one batch. It runs only when this phone is still assigned to `sourceFlowId`, at least one other
  phone is assigned to it, that flow's latest applied revision is `baseRevision`, and its newest revision is
  `sourceDraftRevision` or, when that field is omitted, `baseRevision` (there is no pending draft). It inserts a
  new server-chosen flow id as revision 1, applied, and points only this phone at it in a statement that requires
  that applied row to exist. The new flow stores only the posted `definition`, not the raw body and not the shared
  draft. When `sourceDraftRevision` is greater than `baseRevision`, the same batch deletes every unapplied revision
  from `baseRevision + 1` through `sourceDraftRevision`, including another tab's or another step's edit. To keep
  any of that draft for this phone, the client puts it in `definition`. Anything left out is gone.
  `sharedDraftDiscarded` is true when those revisions were deleted, and false when there was no pending draft. A
  true value records the content-free event `flow_fork_draft_reset` with the kit id only, in addition to
  `flow_forked`. If the delete removes any revisions, the batch inserts one unapplied copy of the applied
  `baseRevision` at `sourceDraftRevision + 1`, so the newest revision number never falls and revision numbers are
  never reused. The next save on that flow is `sourceDraftRevision + 2`, and a save or Apply that names a deleted
  number is refused (`revision_conflict` or `not_found`). That copy is restated under today's stored-prompt rules
  when it still passes them, and kept as its stored JSON otherwise. Its size is measured with `revision` set to 0,
  as `POST /v0/flows` measures, and every stored revision can be posted back. A copy over that measurement is 400
  `flow_too_large` with `part: "shared"`, and only when this request would otherwise have run: the phone exists,
  it shares the flow, and the revision lock matches. Nothing is written. Omit `sourceDraftRevision` only when the
  source has no unapplied revision newer than `baseRevision`;
  if one exists, the fork is refused and the draft stays.
- A phone that is the only one on `sourceFlowId` is 409 `not_shared`. Nothing is written. The client uses
  `POST /v0/flows/:flowId/apply` for that phone. An unknown phone is 404 `not_found`. Any other mismatch (the phone
  is on a different behavior, the latest applied revision is not `baseRevision`, the newest revision is not
  `sourceDraftRevision`, or another fork of this phone won the race) is 409 `fork_conflict` with `currentFlowId`
  (the phone's assignment now, or null), `currentRevision` (the source's latest applied revision, or null), and
  `currentDraftRevision` (the source's `MAX(revision)`, or null). A race loser's `currentFlowId` is the winner's
  new flow id.
  Nothing of the request is kept. The event is the content-free `flow_conflict`. Success records `flow_forked`
  with the kit id only. The reply and the log do not contain the definition or the prompt text.
- `POST /v0/kits/:kitId/flow/new` `{ expectedFlowId, definition }` → 201 `{ flowId, revision: 1, kitId }`.
  Approved Nov 19, 2026, as
  the fix for R74-2 and R74R-1. The same session, Origin, and request-header checks as assign. This mints a new
  behavior for this phone
  without forking, so Copy and New behavior do not delete a draft on the flow the phone is leaving.
  `expectedFlowId` is the flow the phone is on now. `definition` is checked strictly, with the same rules and the
  same body cap as `POST /v0/flows`, before the phone is looked up. A new flow has no saved prompt, so
  `definition.flowId` is not used to read one.
  The check is strict: a since-banned character such as U+3164 is refused, not copied. `stepIds` names each agent
  step whose `promptText` failed.
  A non-object body, an unknown key, or a missing or malformed `expectedFlowId` is 400 `invalid_message` with no
  `flowErrors`. A body over `FLOW_BODY_MAX` is the same 400 with no `flowErrors`. A definition that fails validation
  is 400 `invalid_message` with `flowErrors`, including when the phone is unknown or is on another flow. A stored
  definition over `FLOW_DEFINITION_MAX` is 400 `flow_too_large`. Nothing is written in any of those cases. The
  posted `flowId` and `revision` are replaced, and unknown top-level keys on `definition` are dropped. One batch
  inserts a server-chosen flow id (`flow_` and 16 hex characters) as revision 1, applied, and points only this
  phone at it, and only while this phone is still on `expectedFlowId`. The old flow's revisions and drafts are not
  changed, whether or not another phone still uses it. A flow left with no phones stays as it is. An unknown phone
  is 404 `not_found`. If this phone is on a different flow, including when another request moved it first, or the
  phone has no assignment, the reply is 409 `fork_conflict` with `currentFlowId` only (the phone's assignment now,
  or null). Unlike the fork route, this 409 does not include `currentRevision` or `currentDraftRevision`. A 409
  records the content-free `flow_conflict`. When `currentFlowId` is the `expectedFlowId` that was sent, the phone
  did not move. Retry that case once. A second such 409 means the server could not mint a flow, and nothing
  changed. The reply shape does not change. Nothing is written. Success records the
  content-free event `flow_created_for_kit` with the kit id only.
- Apply to every phone that still shares a behavior is unchanged: `POST /v0/flows/:flowId/apply` `{ revision }`
  publishes that revision of the same flow id. Apply for just this phone, when another phone shares the behavior,
  is the fork route. The edited definition is `definition`, `baseRevision` is the applied revision the edit
  started from, and `sourceDraftRevision` is the shared flow's newest revision as the client last read it.
  Paste (`POST /v0/kits/:kitId/flow`) still assigns the same shared flow. It does not copy. Whether
  paste should copy instead is not decided here.
- `POST /v0/kits/:kitId/flow` assigns only in a statement that requires the flow to have an applied revision. If
  that statement changes nothing, the reply is 404 `not_found` and the phone's assignment is unchanged. A delete
  that has already removed the flow cannot be assigned.
- `POST /v0/flows/:flowId/delete` → 200 `{ flowId, deleted: true }`. There was no flow-delete route before this
  one; nothing else in the Worker removes a flow. The same session, Origin, and request-header checks. The delete
  is one batch and removes the flow's revisions only when no phone is assigned in that statement. If any phone is
  assigned, the reply is 409 `flow_in_use` with `phoneCount` (how many phones), and nothing is deleted. An unknown
  flow, or a flow that no longer has rows, is 404 `not_found`. A deleted flow's prompt rows, call rows, and every
  other flow stay. The events are `flow_deleted` and `flow_delete_refused`, with no flow body and no phone name.
- A new phone's copy is re-checked under the same strict prompt rules as `POST /v0/kits/:kitId/flow/new` before it
  is applied. A since-banned character is refused, not copied. A starter today's rules reject is 400
  `invalid_message` with `flowErrors`, and `stepIds` names each agent step whose `promptText` failed, when
  `flowErrors` includes `invalid_prompt_text`. No phone is added. That strict check is a server decision
  (consistency fix for review finding R73R6-2), Nov 19, 2026 PST.
- The copy is also measured as it will be stored, with a 21-character server flow id and revision 1. If that
  exceeds `FLOW_DEFINITION_MAX`, the reply is 400 `flow_too_large` and no phone is added.
- The copy's `created_at` is an ISO-8601 time plus `.` and 8 hex characters, used only to tell this copy from a
  row that already had the id. The flow `POST /v0/kits/:kitId/flow/new` stores has the same form (from November 20,
  2026; before then it was a plain time, so a row that already had the id and was stored in the same millisecond
  could be deleted by the retry's cleanup). A fork's `created_at` is a plain ISO-8601 time. The Add Phone picker should label
  a behavior by the phones that use it. An applied flow no phone uses can be removed with the delete route.

## Group ring (added November 16, 2026; proposed, not reviewed)

ringing a group rings every phone in it that is not in use; the first pick-up answers and
the rest stop. This replaces P3's "one idle kit" for a group whose policy is `all_idle_kits`, which is every group
after migration 0008. There is still no automatic retry. `GET /v0/dashboard` reports `groupRing: true` on a Worker
that has these routes.

- `POST /v0/groups/:groupId/ring` `{}` → 200
  `{ outcome: "ringing" | "no_answer", retry: false, ringId?, deadline?, rang: [kitId], skipped: [{ kitId, why }] }`.
  One `ringId` and one `deadline` (now plus the group's `ringSeconds`) are offered to every phone in the group at
  once. The route does not read phone state first: each phone's Durable Object accepts or declines. A phone with a
  call, a ring, or a pick-up in progress is `why: "in_use"`, is sent no `ring`, and has none recorded. A phone with
  no admitted socket is `why: "offline"`. `outcome` is `no_answer` when no phone accepted, including an empty
  group; `ringId` and `deadline` are then absent. A group over 64 phones (possible only through SQL) is 409
  `group_too_large` with `maxPhones` and rings nothing.
- A group still stored as `one_idle_kit` (or any policy this build does not know) offers the ring to its phones in
  id order and stops at the first that accepts.
- Answer: each phone that accepts stores the other offered phones as the ring's `peers` (an empty list when it was
  the only one; a ring from `POST /v0/kits/:kitId/ring` has none). Its off-hook withdraws that `ringId` from those
  peers only, in parallel, with `ring_cancel` reason `answered_elsewhere`, so no other ring in the group is touched.
  Because the list is on the ring, a phone moved to another group while ringing is still told to stop, and a phone
  that has since been offered a different ring keeps it. A withdrawal that reaches a phone before its offer did is
  remembered by that phone (in memory), and the late offer is declined as in use. A failed withdrawal leaves that
  phone to its own deadline.
- Two phones answering at nearly the same moment both answer: each starts its own call on its own flow and nothing
  is left ringing. There is no caller to hand to only one of them until a Dial step runs.
- `POST /v0/groups/:groupId/ring/cancel` `{}` → 200 `{ groupId, cancelled: [kitId] }`: withdraws any ring on each
  phone now in the group, reason `cancelled`. For a ring this group started (each group ring records the group that
  started it), it then withdraws that same ring from the phones it was offered with, so a phone moved out of the group
  while ringing stops too. A ring another group started is not followed: a phone moved in from that group stops, and
  that group's other phones keep ringing. Only when every ringing phone was moved out is the ring left to
  its deadline.
- No device message changes. `ring` and `ring_cancel` are as in revision 7, and a ring never carries a number or
  dial target.

`POST /v0/kits/:kitId/ring` is unchanged: it rings one idle phone in that phone's group for 30 seconds and does
not use the group's ring time. It is due to become "ring this phone only" together with the dashboard change that
moves the group ring to the group header.

## Agent prompt draft (added November 18, 2026; proposed, not reviewed)

The owner can edit an agent step's prompt. The model and every dial target stay read-only. The edit follows the
same draft and Apply rules as any other flow edit: it is stored on an unapplied revision and the next call reads it
only after Apply. A call already in progress keeps the prompt it loaded with its pinned revision. Only the entry
agent step's prompt is used on a call.

- `POST /v0/flows/:flowId/steps/:stepId/prompt` needs the operator session plus the same Origin and `X-YY-Request`
  checks as other mutations. Body `{ text, baseRevision? }`. `text` is a string. It is trimmed, newlines and tabs
  are kept, carriage returns become newlines, and it must be 1–30,000 Unicode code points. Unpaired surrogates,
  tag characters (U+E0000–U+E007F), and other control, format, line-separator, or bidi-override characters are
  rejected. U+200D and U+200E/U+200F are kept. A rejected string is `400 invalid_prompt_text`. A revision already
  stored may still contain U+180E, U+115F, U+1160, U+3164, U+FFA0, U+FFF9–U+FFFB, U+1BCA0–U+1BCA3, or
  U+1D173–U+1D17A. Loading that revision for a call, previewing speech from it, saving another prompt onto it,
  and Apply of it keep that text. A new `text` or `POST /v0/flows` body that contains one of them is still rejected.
  A missing `text`,
  an extra key, a non-JSON body, a `baseRevision` that is not a whole number, or a body over 368,640 bytes is
  `400 invalid_message`. A step that is not an agent step is `400 not_agent_step`. An unknown flow or step is
  `404 not_found`.
- A revision already saved is held to a separate cap, `AGENT_PROMPT_LIMITS.storedMaxChars` (30,000 code points),
  whenever it is loaded for a call, applied, previewed, or kept beside a newly saved prompt. That cap never goes
  down and is never below a cap on new text that has shipped, so lowering the cap on new text later does not stop
  calls on a revision that is already applied. In `POST /v0/flows`, an agent step whose `promptText` is the same text
  the edited revision (the one `baseRevision` names, else the latest) holds for that step is held to that cap too,
  so a label or branch edit can still post a long prompt back. If that revision cannot be read, or its entry for that
  step is missing or differs, the applied revision's text for the same step is accepted the same way.
  Its characters are still checked as new text. Any other `promptText` there is new text and uses the cap on new text.
  Rollback hazard: a Worker from before the 30,000 cap holds every prompt, saved or new, to 12,000 code points (and
  one from before the 12,000 cap, to 4,000). Once a revision with a longer prompt is applied, a Worker rolled back
  that far refuses calls for the kits on that flow, and whole-flow saves of it, until a revision whose prompts all
  fit that Worker's cap is applied. Apply such a revision before rolling back.
- `promptText` is removed only when the trimmed text equals the normalized `prompt` table body for the newest
  revision's `promptId` on that step (the same trim and newline rules as `text`, or the raw body when those rules
  reject it). A call with no override then reads the table. Any other text is stored as `promptText`, including
  text that matches an override already on the applied revision. If the newest step's `promptText` is already that
  text, or the text is the table body and the step has no `promptText`, the reply is
  `200` `{ flowId, stepId, revision, applied: false, unchanged: true }` and nothing is written. That `200` is also
  the reply when `baseRevision` names an older revision but the text is identical, because nothing would change.
  A `baseRevision` that is not the newest revision, when the text would change, is `409 revision_conflict` with
  `currentRevision`, and nothing is stored.
- A step without `promptText` has no prompt of its own: after Apply its calls read the `prompt` table, so later
  edits to that table row change what calls use.
- A change is `201` `{ flowId, stepId, revision, applied: false }`. The text is `promptText` on that agent step
  inside `flow_revision.definition_json`. There is no new column. The `prompt` table is not updated. The applied
  revision is unchanged until Apply. If the resulting definition would be larger than 261,888 bytes, measured with
  `revision` set to 0 (262,144 minus a 256-byte envelope for `baseRevision` and a longer `revision`), the reply is
  `400 flow_too_large` and nothing is stored. Stored as UTF-8, a 30,000-character prompt takes up to 120,002 bytes in
  emoji and 90,002 in CJK, so one emoji prompt leaves about 138 KiB for the rest of the flow, and three emoji prompts
  do not fit together.
- `POST /v0/flows` also accepts `promptText` on an agent step, under the same text rules (`invalid_prompt_text` in
  `flowErrors`). That route still records `flow_edited`, not `prompt_draft_saved`.
- Apply publishes that revision the same way as any other draft. The next call uses `promptText` from the pinned
  applied revision when the entry agent step has it, and otherwise the `prompt` table body.
- `GET /v0/flows/:flowId` returns the applied revision, including `promptText` when that revision has it. It does
  not return an unapplied draft. `GET /v0/dashboard` `flows[].applied` is that same applied revision, so it includes
  `promptText` after Apply, and `flows[].draft` includes it while the change is still unapplied. The `prompts`
  array stays the `prompt` table. The read reports `promptEditing: true` on a Worker that has the prompt route.
- The audit event for this route is `prompt_draft_saved`. The row, the log line, and the reply do not contain the
  prompt text.

## Agent language (added November 20, 2026; proposed, not reviewed)

The maintainer approved this as a new flow field on Nov 20, 2026. No device message changes, and the contract version and
revision are not bumped: the revision gates the kit's `hello`, and this field lives only in
`flow_revision.definition_json`. The maintainer confirmed the design the same day: the step either has a set language or
"Detect language" (`auto`).

- An agent step may carry `language`: one of `en-US`, `es-US`, `fr-FR`, `de-DE`, `it-IT`, `pt-BR`, `he-IL`,
  `hi-IN`, `ja-JP`, `zh-CN` (`AGENT_LANGUAGES` in `shared/contracts/flow.ts`), or `auto`. Any other value, a value
  that is not a string, or `language` on a step that is not an agent step, is `invalid_flow` in `flowErrors`.
  `dashboard/shared/contracts/flow.ts` holds the same list; the two copies are kept the same by hand.
- **Absent means English (`en-US`).** A behavior saved before this field existed is English-locked from the next
  call on. `auto` ("Detect language") lets the model follow the caller.
- The call reads `language` from the entry agent step of the applied revision it pinned. The Worker adds a
  standing language line after the owner's prompt in `systemInstruction`. For a set language: always speak and reply
  in that language, and if the caller is unclear, ask them to repeat in it rather than switching. For `auto`: reply in
  the language the caller speaks, and if unsure which, ask. After it comes the background-audio line
  (`BACKGROUND_AUDIO_INSTRUCTION`, `docs/GEMINI-LIVE.md`).
- `speechConfig.languageCode` is not sent. `gemini-3.8-live` is a native-audio model, and Google's capabilities
  guide says such models do not support an explicit language code (`docs/GEMINI-LIVE.md`, "Language and turn
  detection").
- The dashboard's agent step editor shows it as a Language select (English, the list, "Detect language"). A change is
  a step draft like a label: Save keeps it on an unapplied revision, and Apply publishes it for the next call.

## Agent voice (added December 1, 2026)

The maintainer asked for the voice to be set with the prompt, so different flows can sound different.

- An agent step may carry `voice`: one of Google's 30 prebuilt voices, by exact name (`GEMINI_LIVE_VOICES` in
  `shared/contracts/gemini-voices.ts`, kept the same as the dashboard's copy). Any other value, or `voice` on a step
  that is not an agent step, is `invalid_flow`.
- **Absent means the Worker's voice:** `GEMINI_LIVE_VOICE`, or Google's default when that is empty.
- The call reads `voice` from the agent step it opens, in the applied revision it pinned, and sends it as
  `generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`.
- The dashboard's agent step editor shows it as a Voice select ("Worker default", then the voices). A change is a
  step draft like the language: Save, then Apply. Try it uses the select's value, saved or not.


## Operator accounts (added November 23, 2026; proposed, not reviewed)

A Worker can have more than one operator. No migration: the `operator` table always allowed several rows
(`operator_id` primary key, `username` unique), and sessions and trusted devices were already bound to `operator_id`.
`AUTH_BOUNDARY.openRegistration` stays `false`; the rules are `OPERATOR_ACCOUNTS` in `shared/contracts/auth.ts`.
No device message changes, and the contract version and revision are not bumped. `GET /v0/dashboard` reports
`operatorAdmin: true` on a Worker that has these routes.

- `POST /v0/setup/operator` is unchanged: the one-shot bootstrap with `X-YY-Bootstrap`. It creates the first operator
  only while the table is empty (the insert itself checks), and answers 401 once any operator exists.
- `GET /v0/operators` → 200 `{ operators: [{ operatorId, username, createdAt, self }], limits }`, ordered by
  `createdAt`, then `username`. `self` is true for the caller. Operator session required; 401 without one. No
  password hash, salt, session, or token is in the reply.
- `POST /v0/operators` `{ username, password }` → 201 `{ operator: { operatorId, username, createdAt, self: false } }`.
  Operator session plus Origin and `X-YY-Request` (401 otherwise). The same rules as setup: `username` matches
  `^[a-z][a-z0-9_]{1,63}$`, `password` is 12 to 128 characters, nothing else; anything else is 400 `invalid_message`.
  A taken username is 409 `username_taken` (the unique index settles two adds at once) and the existing row is never
  updated. 409 `operator_limit` at `maxOperators`. 429 `rate_limited` after 8 adds per 10 minutes by one operator, or
  when the address already has two password hashes in flight (shared with login). The password is hashed like setup's
  (PBKDF2-SHA-256, 100,000 iterations, 16-byte salt) and never logged or returned. Event `operator_added`, no fields;
  a throttled add records `operator_add_throttled`, no fields.
- `POST /v0/operators/:username/delete` → 200 `{ username, deleted: true }`. Operator session plus Origin and
  `X-YY-Request`. 409 `cannot_delete_self` when `:username` is the caller; 409 `last_operator` when it would leave no
  operator; 404 `not_found` with `missing: "operator"` for an unknown username; 401 when the caller's own account was
  removed in the meantime. The delete statement itself requires a different target, that the caller still exists,
  and `(SELECT COUNT(*) FROM operator) > 1`, so concurrent removals can never empty the table. The same D1 batch
  revokes the removed operator's sessions and deletes its trusted devices, only once its row is gone. Event
  `operator_removed`, no fields.
- `POST /v0/setup/operator-reset` takes an optional JSON body `{ username }`. With it, that operator is reset (404
  `not_found` if there is none; 400 `invalid_message` for a malformed username). Without it, a Worker with exactly one
  operator resets that one as before, and a Worker with more than one refuses with 400 `username_required` and changes
  nothing. Zero operators is 404 `not_found`. Throttles, the daily cap, the bootstrap-strength check, and the order
  (counted before the secret is compared, the body read only after) are unchanged. A reset revokes only that
  operator's sessions, deletes only its trusted devices, and clears only its per-username backoff, its
  (username, this address) counter, and this address's own per-address login counter. The reply is still `{ username, password }` for that account only.
- `POST /v0/session` is unchanged: one username and password per sign-in, no length rule applied, so a password set
  before the 12-character rule still signs in.

## Kit firmware version (added November 28, 2026; proposed, not reviewed)

First step of OTA updates for DIY kits. A kit reports its firmware version in its own device message, sent once
per connection right after `hello`:

```json
{ "v": 0, "type": "kit_info", "firmwareVersion": "1.4.0" }
```

- `firmwareVersion` is `MAJOR.MINOR.PATCH`, each 0 to 65535 with no leading zero, optionally followed by `-` and a
  tag of 1 to 16 letters, digits, dots, and hyphens that starts with a letter or digit. At most 32 characters.
  Any other key or value is `unsupported` (attempt scope, not terminal).
- It is not a `hello` key on purpose. An unknown `hello` key is a terminal connection error, so a newer kit would be
  locked out of an older Worker. An older Worker answers `kit_info` with a non-terminal `unsupported` error and the
  kit stays connected. `contractRevision` is not bumped.
- The Worker saves it only from a connection whose `hello` was admitted; earlier it is ignored. It is stored on the
  kit row (`firmware_version`, `firmware_reported_at`, migration 0018) and is display data only.
- `GET /v0/dashboard` reports each kit's `firmware: { version, reportedAt }`. `version: null` means the kit has not
  reported one. `firmware: null` means the database does not have migration 0018 yet.
- Firmware: `YY_FIRMWARE_VERSION` in `firmware/include/yy_version.h`, set on the link with
  `yy_r7_set_firmware_version`. A link with no version set sends no `kit_info`.

## Firmware builds and "update available" (added November 28, 2026; proposed, not reviewed)

Step 2 of OTA updates. The owner uploads firmware builds; the newest is the latest version for every kit. Nothing
sends a build to a kit yet, and the device wire is unchanged.

- `GET /v0/firmware` → `{ builds, latest, uploads }`, published builds newest first. `uploads` is false when the
  Worker has no `FIRMWARE` R2 bucket bound.
- `POST /v0/firmware`, body the raw ESP-IDF app image (`application/octet-stream`), 1 KiB to 4 MiB. The Worker
  checks the whole image (`backend/src/firmware-image.ts`): magic `0xE9`, ESP32-S3 chip id, every segment inside
  the file, the checksum byte and the appended SHA-256, and an app description whose project is `yada_yada_kit`.
  The version is read from that app description (the ESP build sets it from `YY_FIRMWARE_VERSION`); an optional
  `?version=` must match it. It must be orderable (the `kit_info` rule, plus no empty or leading-zero tag parts)
  and newer than every published or in-progress build, in semantic-version order with numeric parts compared
  exactly. A version once uploaded may only come back with the same SHA-256. 201 `{ build, latest }`.
  Refusals: 400 `invalid_version`, `version_mismatch`, `not_esp_image`, `wrong_chip`, `firmware_truncated`,
  `firmware_corrupt`, `not_kit_firmware`, `no_version`, `firmware_too_small`; 413 `firmware_too_large`; 409
  `version_not_newer` (with `latest`), `version_reused`, `too_many_builds` (20 kept), `busy`; 503
  `not_configured`, `not_migrated`, `store_failed`.
- `POST /v0/firmware/:version/delete` → `{ deleted, latest, cleanupPending }`.
- Write order (migration 0019). Upload: row `staged` (not listed) under a catalog revision check, then the bytes to
  R2 at `firmware/<version>-<random>.bin`, then `ready`. Delete: `deleting` (unlisted at once) under the same
  check, then the bytes are removed, then `deleted`. The row is kept so the version keeps its SHA-256. Every
  firmware request first finishes what an earlier one left: `deleting` rows and `staged` rows older than 10
  minutes have their bytes removed and become `deleted`.
- All three routes need an operator session; the two POSTs also need the browser mutation check. Any signed-in
  operator may upload and delete, the same as every other change on this Worker.
- `GET /v0/dashboard` adds `firmwareBuilds: true` and `firmwareLatest` (the newest published build or null) once
  migration 0019 is applied, and each kit's `firmware.updateAvailable`: true only when the kit reported an
  orderable version older than `firmwareLatest`. A kit that never reported one, or reported one that cannot be
  ordered, is never marked.
- The SHA-256 is a checksum, not a signature. Since step 3 every upload must also be signed (below).

## Firmware updates over the air (added November 28, 2026; proposed, not reviewed)

Step 3 of OTA updates: the kit side, and the Worker routes it needs. The dashboard's Update button comes after a
bench test. Kit details and signing are in `firmware/docs/OTA.md`. `contractRevision` is not bumped: both new
messages are sent only to and from firmware that knows them.

- Uploads must be signed (`espsecure.py sign_data --version 2`, RSA-3072): after the image, at the next 4 KiB
  boundary, exactly one 4096-byte signature sector whose first block has magic `0xE7`, version `0x02`, a correct
  CRC-32, and the SHA-256 of every byte before the sector. 400 `firmware_unsigned` (no sector) or `bad_signature`
  (anything else after the image). The RSA-PSS signature (SHA-256, MGF1-SHA-256, 32-byte salt) must also verify
  in block 0 (the only block a kit checks; a second block in use is `bad_signature`) against the public key in the
  Worker's `FIRMWARE_SIGNING_KEY` var (PEM, `espsecure.py extract_public_key
  --version 2`), and the block's whole public-key part (n, e, rinv, mdash, as espsecure.py writes it, which is what a kit compares
  by SHA-256) must be that key's: 400 `untrusted_signature` otherwise, 503
  `signing_key_not_configured` when the var is empty or not an RSA-3072 key. The kit checks again on its own, against
  the key of the image it runs.
- `POST /v0/kits/:kitId/firmware/update` (operator session and mutation check) offers the newest published build to
  that phone. 202 `{ kitId, version, from }`. 404 `not_found` (no such phone), `no_build`; 409 `offline`,
  `not_reported` (connected, no `kit_info` yet on this connection), `firmware_too_old` with `reported` (before
  0.2.0, `FIRMWARE_OTA_SINCE`, which would count the offer as malformed), `build_not_trusted` with `version` (the
  stored bytes are re-read and must still pass the image check, verify against today's `FIRMWARE_SIGNING_KEY`, and
  match the row's size and SHA-256); 503 `signing_key_not_configured`, `not_migrated` (no migration 0020).
- Once the offer is sent the Worker writes a download grant (`firmware_grant`, one row per kit and offered
  version, migration 0020): the kit's current credential generation, and 24 hours. The kit's Durable Object writes
  it in the same turn as the offer, only after the offer was sent on an open, admitted connection whose credential
  generation is still current, so two offers for one kit never interleave and an offer never sent leaves no grant.
  A kit that asks before the grant is written gets 404 and asks again (up to three times, 3 s apart); if the write
  fails the request fails (500) and so does the kit's download. A later offer never removes the grant of a version
  the kit is already downloading. Expired grants are deleted at the next offer. Migration 0020 has never been
  applied to any database (nothing in this repository is deployed), so its table is changed in place.
- Server → kit, on that kit's admitted socket only:

  ```json
  { "v": 0, "type": "firmware_offer", "version": "0.3.0", "sizeBytes": 1249280 }
  ```

  No address: the kit builds `https://<its Worker host>/v0/device/firmware/<version>` itself.
- `GET /v0/device/firmware/:version` with the kit's device credential as `Authorization: Bearer`, the same checks as
  the device socket before any lookup (no `Origin`, the per-address budget). 200 with the bytes,
  `content-length` (a fixed-length body, never chunked) and `cache-control: no-store`; 401; 404 for anything not published, and for any build without a
  live grant for this kit, this version and this credential generation (a kit whose credential was replaced since
  the offer, a version it was not offered, a grant past its 24 hours, or a grant not written yet: the kit asks
  again after a 404, up to three times, 3 s apart). The kit sends its
  credential in one request per attempt, to the same host only: it follows no redirect, and fails on any answer but 200.
- Kit → server, any time after its `kit_info`; latest only, so a kit that was offline sends where it got to:

  ```json
  { "v": 0, "type": "firmware_status", "version": "0.3.0", "state": "downloading", "reason": null }
  ```

  `state`: `waiting` (accepted; waits for an idle line), `downloading`, `restarting` (installed, restarts once the
  line has been idle 5 s), `failed`, `refused`, `rolled_back` (`version` did not reach the Worker and the kit went
  back to the image before it). `reason`, else null: `unsupported` (no second slot, or an unsigned running image),
  `not_newer`, `too_large`, `busy` (another update in progress), `line_busy` (a download stopped for a call),
  `download_failed`, `invalid_image` (including a signature the kit does not trust), `wrong_version`. Exactly
  these keys; anything else is `unsupported` (attempt scope, not terminal). Ignored before that connection's
  `kit_info`.
- Server → kit, once per connection, in answer to the first `kit_info` on a connection whose hello was admitted,
  and only when that version is 0.2.0 or later (older firmware would count an unknown type as malformed):

  ```json
  { "v": 0, "type": "kit_info_ok", "firmwareVersion": "0.2.0" }
  ```

  A new image on trial counts itself admitted only on this. `socket_ready` is sent before the hello is checked, and
  `pong` answers a ping on any open socket (a hello held back by the rate limit leaves it open), so neither is
  proof. A refused hello gets the terminal error and a close, and nothing queued behind it is answered.
- Saved on the kit row (`firmware_update_version`, `_state`, `_reason`, `_at`, migration 0020), display only.
  `GET /v0/dashboard` adds to each kit's `firmware`: `takesUpdates` (its reported version is 0.2.0 or later) and
  `update` (`{ version, state, reason, at }` or null). Without migration 0020 `update` is null.

### Background noise filter (Dec 2 2026)

The kit learns the level of the room it is in and keeps a voice across the room from interrupting the agent or
being turned up (`yy_room`, `firmware/include/yy_audio.h`). Its strength is set per kit on the dashboard.

- Server → kit, right after `kit_info_ok` on every connection, and again when the owner changes the setting, only
  when the reported version is 0.2.3 (`ROOM_FILTER_SINCE`) or later:

  ```json
  { "v": 0, "type": "audio_settings", "roomFilter": 50 }
  ```

  `roomFilter` is a whole number, 0 (off) to 100. Exactly these keys; the kit takes it only on a connection whose
  `kit_info_ok` it has had, and keeps it until restart. The kit console's `room` command can override it on the
  bench until the dashboard value next changes.
- `POST /v0/kits/:kitId/room-filter` `{ strength }` (operator, CSRF header) saves it to `kit.room_filter`
  (migration 0021; NULL means the default, 50) and sends it at once to a connected kit that takes it. 200
  `{ kitId, strength, delivered }`; 400 `invalid_message`; 404 `not_found`; 503 `not_migrated` without 0021.
- `GET /v0/dashboard` adds `roomFilterSetting: true` once 0021 is in, and to each kit
  `roomFilter: { strength, set, takesSetting }`.
