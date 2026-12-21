# Yada Yada DIY contract v0.1

Status: **proposed, not ratified**. Firmware commit `737f4483c3bc5b6b192ec211355830c984008778` parses **v0** and is not automatically compatible with every v0.1 wire change. Platform source ref `111ebe63bd724acf759f095b707f1b72b16f7127` is a partial private excerpt, not this contract.

Import surface: `shared/contracts/index.ts`. Constant `CONTRACT_VERSION` is `v0.1`.

## Changelog from v0

| Topic | v0 | v0.1 |
| --- | --- | --- |
| Device hangup | Parser forbids `generation` on every device message | `{ "v": 0, "type": "hangup" }` ends only the call bound to that connection. An optional `generation` that is not the current session returns `stale_generation` and does not end a newer call |
| Status JSON | Draft added `sessionId` and `generation` in server work | Those two fields are **not** on `status`. Identity is `hello_ok` only, which `737f448` already parses |
| Downlink cap | `audio_out.byteLength` uncapped | Even length, 2..4800 bytes. 4800 is 100 ms of 24 kHz s16le. Odd lengths are rejected |
| Uplink cap | 1..3200, odd allowed | Even 2..3200. 3200 is 100 ms of 16 kHz s16le. Duration is `byteLength * 1000 / (rate * 2)` and must be in `(0, 100]` |
| Binary plane | Length only | JSON descriptor, then one binary WebSocket frame of **exactly** `byteLength` little-endian s16 samples. No 5-byte header. Sequence origin **0**, then +1. A gap is not skipped |
| Queues | Unspecified | Uplink 2 frames, downlink 4 frames. Overflow returns `backpressure` and does not drop the oldest frame. Hangup and cancel flush both queues |
| `playback_clear` | Not defined | Defined below and **not emitted**. `737f448` rejects unknown server types. Provider `interrupted` only flushes server queues |
| Ring datagram | Absent | Described below and **not emitted**. Ring retry and answer stay unresolved |

## Planes that are not the same stream

| Plane | Format | Who owns it |
| --- | --- | --- |
| Device contract v0.1 | s16le 16 kHz up, s16le 24 kHz down | Server contract. Builder host must convert into this plane |
| Gemini Live adapter | Input MIME `audio/pcm;rate=16000`. Output is documented 24 kHz PCM. The MIME token `audio/pcm;rate=24000` is **unverified** and forwarded only when the peer sends that exact token | Server. `liveProviderProof` is false |
| rc15 relay frame | 165 bytes, type `0x01`, 5-byte header plus 160 bytes G.711 μ-law, 20 ms at 8 kHz (`RL_FRAME_BYTES` in the partial source) | Historical kit relay. **Rejected** as contract audio. Not relabeled as PCM |
| rc15 SIP/I2S graph | 8 kHz, 16-bit, 20 ms, 160 samples (`CLUBLINE_AUDIO_SIP_HZ`, `CLUBLINE_AUDIO_FRAME_MS`) | Builder codec graph. Resample into v0.1 is not in this repo |

## Control messages the pinned host already parses

Device hangup, the shape firmware sends:

```json
{ "v": 0, "type": "hangup" }
```

Server status, four keys only:

```json
{ "v": 0, "type": "status", "status": "in_call", "agentReady": false }
```

`agentReady: true` means provider `setupComplete` was observed. It is not playback, not ringer actuation, and not answer.

Identity:

```json
{ "v": 0, "type": "hello_ok", "sessionId": "11111111-1111-4111-8111-111111111111", "generation": 1 }
```

`sessionId` matches `^[A-Za-z0-9-]{1,64}$`. Upgrade does not emit `hello_ok` and does not mark the kit idle, ringing, or answered.

Downlink descriptor, then raw bytes:

```json
{ "v": 0, "type": "audio_out", "seq": 0, "format": "pcm_s16le_24000", "byteLength": 4 }
```

Uplink is the same split with `audio_in`, `pcm_s16le_16000`, and a 3200-byte maximum. `seq` 0 is the first frame of that direction for the call. The server assigns downlink `seq`. A binary frame whose length is not the reserved `byteLength` is `unsupported` and is not forwarded.

## Acks are different facts

| Event | Meaning | Not this |
| --- | --- | --- |
| Socket upgrade 101 | Credential accepted | Not idle, not ringing, not in a call |
| `pong` | Presence observed | Not provider ready |
| `hello_ok` | Server session id and generation | Not agent ready |
| `status.agentReady: true` | Provider setup observed | Not samples played |
| `ack` ref `audio_in` | Descriptor reserved a byte length | Not capture proof |
| `ack` ref `hangup` | Local hangup applied to this connection's call | Not a newer call torn down |
| `error: stale_generation` | Supplied generation was not the current session | State unchanged |
| Ringer actuation | Not a server status | `status: "ringing"` is not sent because a ring datagram was accepted |
| Answer | Unresolved | Off-hook during an outstanding ring does not start a call |

## Ring, still unresolved

`POST /v0/kits/:kitId/ring` returns 501 `ring_retry_semantics_unresolved`. The server does not emit a ring command. A future command, which `737f448` does **not** parse, would be `{ "v": 0, "type": "ring", "ringId": "ring_front" }` and would mean only that the server asked. `local_ringing` becomes true only after a ringer adapter reports actuation. `observe_answered` does not start a call while ring-answer stays unresolved.

## Required host changes before Builder can consume v0.1 extensions

`737f448` `yy_parse_server_message` accepts error strings `unauthorized`, `busy`, `stale_generation`, and `unsupported` only. This server also emits `opt_in_required`, `not_configured`, `provider_unavailable`, `provider_auth_failed`, `rate_limited`, `backpressure`, and `payload_too_large`. Those need a host parser change. Until then they fail closed in that core.

`playback_clear` and `ring` are specified and not emitted, for the same reason.

## HTTP

Operator mutations need `Origin` equal to `OPERATOR_ORIGIN` and `X-YY-Request: 1`. Cookie `__Host-yy_session` is HttpOnly, Secure, SameSite Strict. Device socket is `GET /v0/device/socket` with `Authorization: Bearer` and no `Origin`. The kit id comes from the credential hash. Public AI opt-in is a separate boolean from `configured`. Recording, transcripts, and export stay off. Emergency `ready` is false.

Save/apply and copy versus shared revision stay `proposal_unresolved`. `POST /v0/flows` returns 501.
