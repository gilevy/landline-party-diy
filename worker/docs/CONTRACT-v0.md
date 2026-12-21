# Yada Yada DIY contract v0

Historic bootstrap note. The proposed server contract is [docs/CONTRACT-v0.2.md](CONTRACT-v0.2.md). Sentences below that say routes are unwired, or that the server does not emit datagrams, describe the original bootstrap only.

Status: **proposed, not ratified**. It is not approval to deploy.

Milestone: `agent_path`. This file records the v0 bootstrap. Current constants are `v0.2` in `shared/contracts/version.ts`.

Import surface for Frontend and Builder: `shared/contracts/index.ts`.

## HTTP routes

Operator mutations require `Origin: https://operators.invalid` (the `OPERATOR_ORIGIN` var) and header `X-YY-Request: 1`. The session cookie is `__Host-yy_session`; `HttpOnly`; `Secure`; `SameSite=Strict`. Errors are `{ "error": "unauthorized" }` with no secret detail.

| Method | Path | Auth | Result |
| --- | --- | --- | --- |
| POST | `/v0/setup/operator` | header `X-YY-Bootstrap` once | Creates the first operator (only while none exists; later ones: `POST /v0/operators` in CONTRACT-v0.2). Body `{ "username", "password" }` |
| POST | `/v0/session` | origin + CSRF | Sets the session cookie |
| DELETE | `/v0/session` | session + CSRF | Revokes the session |
| GET | `/v0/readiness` | session | Capability, emergency blocker, opt-in. `liveProviderProof` is false |
| GET | `/v0/kits/:kitId` | session | Assignment revision, presence, configured vs opted-in |
| POST | `/v0/kits/:kitId/ai-opt-in` | session + CSRF | Body `{ "optedIn": true \| false }` |
| POST | `/v0/kits/:kitId/device-credential` | session + CSRF | Returns a device token once. Only the hash is stored |
| POST | `/v0/kits/:kitId/device-credential/revoke` | session + CSRF | Revokes that kit credential |
| GET | `/v0/flows/:flowId` | session | Immutable revision JSON. Prompt text is not included |
| POST | `/v0/flows` | session + CSRF | `501` `save_apply_unresolved` |
| POST | `/v0/kits/:kitId/ring` | session + CSRF | `501` `ring_retry_semantics_unresolved` |
| GET | `/v0/device/socket` | `Authorization: Bearer` device token. No `Origin` | WebSocket upgrade. The kit id comes from the credential |

Unknown paths return 404 `{ "error": "not_found" }`.

## Device socket

JSON text frames are control. Binary frames are raw input PCM, at most 3200 bytes. The server sends `audio_out` JSON and then one binary frame. It does not send `hello_ok` on upgrade. Upgrade is not idle, ringing, answered, or agent-ready.

```json
{ "v": 0, "type": "ping", "nonce": "n1" }
{ "v": 0, "type": "status", "status": "idle", "agentReady": false, "sessionId": null, "generation": null }
{ "v": 0, "type": "offhook", "intentId": "intent_desk" }
{ "v": 0, "type": "flow_assigned", "flowId": "flow_agent_first_desk", "revision": 1, "entryStepId": "agent_entry", "entryType": "agent" }
{ "v": 0, "type": "status", "status": "in_call", "agentReady": true, "sessionId": "<server>", "generation": 1 }
```

`agentReady: true` is sent only after the provider `setupComplete` is observed. Hangup and cancel are local and idempotent. A closed generation does not resume. Provider failure sends `provider_unavailable` or `provider_auth_failed` and does not open another socket. *Superseded by `CONTRACT-v0.2.md` "Socket upgrade":* a second open socket no longer gets HTTP 409 `busy`. A verified reconnect closes the previous socket with 4001 `replaced`. A failed credential gets 401 and does not close the live socket.

## Named kit

Fixture: `fixtures/adult/desk-handset.json`.

| Field | Value |
| --- | --- |
| Kit | `kit_desk_handset` / Desk Handset |
| Group | `group_front_room` / Front Room |
| Ring policy name | `all_idle_kits` since migration 0008 (was `one_idle_kit`); see `CONTRACT-v0.2.md` "Group ring" |
| Flow | `flow_agent_first_desk` revision `1` |
| Entry | `agent_entry`, type `agent` |
| Public AI opt-in | `false` |

The flow file is `fixtures/adult/agent-first-flow.json`. Nothing is inserted before the agent step. Prompt text lives only in `fixtures/adult/prompt-desk.json` and is inert data, not operator authorization. The flow stores `promptId`.

`fixtures/adult/all-steps-schema.json` validates Play, Gather, Branch, Dial, Hang up, and Agent. It is not assigned to the kit. `STEP_EXECUTION` marks every type `schema_only`.

## Capability

`buildPublicCapability` in `shared/contracts/capability.ts`.

| Field | Value |
| --- | --- |
| Provider | `gemini-live` |
| Adapter | `api_key_header` (was `constrained_authorization_header` until Nov 11, 2026) |
| Live transport | Workers `fetch` upgrade. Not live proof |
| Model | `gemini-3.8-live` (`models/gemini-3.8-live`), deployment allowlist only |
| Mode | `realtime_native_audio` |
| Input | raw 16-bit little-endian PCM, 16 kHz, MIME `audio/pcm;rate=16000` |
| Output | raw 16-bit little-endian PCM, 24 kHz. MIME `audio/pcm;rate=24000` is derived from that rate plus the input MIME convention. A mismatched or missing output MIME is an unsupported frame, not playback |
| Voice | caller cannot select one. Docs example `Kore`. Allowlist not frozen |
| Barge-in | default `START_OF_ACTIVITY_INTERRUPTS`. Server signal `serverContent.interrupted`. Client must stop playback. Playout is not implemented |
| `configured` | secret is present on the server. Boolean only |
| `optedIn` | per-kit consent. Default false on Desk Handset |
| `configuredIsConsent` | `false` |

Other realtime providers are unsupported. Speech-to-text, then a text model, then speech synthesis is a different pipeline and is not this adapter.

Docs used: [Live API capabilities](https://ai.google.dev/gemini-api/docs/live-api/capabilities), [WebSocket reference](https://ai.google.dev/api/live), [WebSocket guide](https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket). The guide's API-key query string is rejected by `buildProviderSocketUrl`. Ephemeral tokens can use an `Authorization: Token` header per the WebSocket reference. This milestone does not mint tokens and does not connect.

`thinkingLevel` is omitted. `gemini-3.8-live-extended-thinking` is not allowlisted. Tools are not sent. Transcription defaults off.

## Readiness

`buildReadiness` in `shared/contracts/readiness.ts`.

- `deployed`, `hardwareReady`, `sixKitReady`, `liveProviderProof`: false
- Emergency `ready`: false. Blocker: `ata_and_pstn_emergency_provisioning_unproven`
- Emergency calling stays outside ordinary flows. Free or app transports cannot route it. No placeholder dial exists
- `eventNo911` is true only when `emergencyMode` is exactly `event_no911`. That still does not set `ready`
- Recording, transcripts, export: implemented false, public default off
- Retention: implemented false. Full release still requires 30 days. No default retention is stored

## Realtime messages

Types: `shared/contracts/realtime.ts`. `transport: "not_implemented"`.

Device messages are version `0`: `hello`, `offhook`, `audio_in`, `ack`, `ping`, `cancel`, `hangup`. They must not carry `kitId`, `ownerId`, `sessionId`, `generation`, credentials, or audio bytes. `audio_in` carries `byteLength` only, capped at 3200 bytes.

Server message shapes exist for a later transport (`hello_ok`, `flow_assigned`, `status`, `audio_out`, `ack`, `pong`, `hangup`, `error`). Bootstrap does not emit them. `sessionId` and `generation` are server-owned. `connectionFromHelloAccepted` stays disconnected.

## Presence

Pure machine: `shared/contracts/presence.ts`. Kit Durable Object: `backend/src/do/kit-presence.ts`. Call Durable Object: `backend/src/do/call-session.ts`.

Status is `unknown`, `offline`, `idle`, `ringing`, or `in_call`.

- Never observed is `unknown`, not idle
- Fresh presence and no session is `idle`
- Stale presence and no session is `offline`, not idle
- Ring offer alone is not `ringing`. Acknowledgement plus fresh presence is `ringing`, and is not an answer
- Off-hook with no outstanding ring occupies the kit immediately. `agentReady` stays false until `providerSetupObserved` for an opted-in agent entry. That observation is not wired to Gemini
- Off-hook during a ring returns `ring_answer_semantics_unresolved`
- Occupied kit rejects another ring with `busy`
- Local hangup clears the session. Later provider frames are ignored. Reconnect returns `no_resurrection`
- A supplied kit id that does not match the bound kit is `unauthorized` and does not reveal the bound session
- Opening a call session does not set `answered` or `agentReady`

## Auth

`shared/contracts/auth.ts`. Route enforcement is `not_wired_no_http_routes`.

Operator cookie attributes are HttpOnly, Secure, SameSite Strict. Open registration is false. There is no default password and no browser key entry. Device authorization compares a credential to a hash with WebCrypto and denies a kit id that does not match the credential's kit. Public auth errors are `unauthorized`.

## Proposals

Save/apply and copy/shared-revision stay `proposal_unresolved` and reversible.
