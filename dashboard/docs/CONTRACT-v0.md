# Yada Yada DIY contract v0

Status: **proposed, not ratified**. It is not approval to deploy.

Milestone: `bootstrap`. Contract version constant: `v0` in `shared/contracts/version.ts`.

Import surface for Frontend and Builder: `shared/contracts/index.ts`.

## What this milestone is

A Worker-shaped draft with shared types, offline validation, one synthetic kit assigned to an agent-first flow, a public capability/readiness shape, and a test-only Gemini Live adapter. The Worker fetch handler returns 404 for every path:

```json
{"contractVersion":"v0","error":"no_http_routes_in_bootstrap"}
```

There is no live route, no live kit, and no provider session.

## Named kit

Fixture: `fixtures/adult/desk-handset.json`.

| Field | Value |
| --- | --- |
| Kit | `kit_desk_handset` / Desk Handset |
| Group | `group_front_room` / Front Room |
| Ring policy name | `one_idle_kit` (chooser not implemented) |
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
| Adapter | `test_only_not_a_live_client` |
| Live transport | `not_opened` |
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
