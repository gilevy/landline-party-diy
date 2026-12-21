# Device, provider, and legacy media

Three descriptions show up around this draft. They are not the same stream, and this core will not pretend they are.

## Planes

| Plane | Where it is defined | Encoding | What firmware does |
| --- | --- | --- | --- |
| Device contract | `shared/contracts/realtime.ts` | Uplink token `pcm_s16le_16000`, max 3200 bytes, length only. Downlink token `pcm_s16le_24000`, length only, no contract max | Parses the JSON. Attaches only this plane, and only through an adapter that declares the matching direction |
| Provider test adapter | `buildPublicCapability`, `backend/src/provider/gemini-live.ts` | Input `audio/pcm;rate=16000`, output `audio/pcm;rate=24000`, both s16le. Adapter `test_only_not_a_live_client`. Model label `gemini-3.8-live`, unverified. Socket not opened | Rejects `YY_PLANE_PROVIDER` even when the MIME and rate match. Firmware is not the provider client |
| Legacy rc15 relay | Reported observation. Not in this tree | 165 bytes, 20 ms, 5-byte header + 160 PCMU at 8 kHz. Header bytes unknown | `yy_ingest_legacy_relay_frame` rejects every length. No decoder |

HTTP routes in `backend/src/index.ts` are 404. There is no device socket in the draft (`REALTIME_CONTRACT.transport` is `not_implemented`). Firmware does not invent one and does not contain the provider WebSocket host.

## Attach rules that are tested

Device uplink attach requires all of:

- plane `YY_PLANE_DEVICE_CONTRACT`
- format `YY_FMT_PCM_S16LE_16000` at 16000 Hz
- an adapter with `supports_device_uplink_pcm_s16le_16000`
- MIME omitted, or exactly `audio/pcm;rate=16000`

The device message itself uses the format token, not MIME. A present but wrong MIME is rejected.

Device downlink attach requires all of:

- the same device plane
- format `YY_FMT_PCM_S16LE_24000` at 24000 Hz
- MIME present and exactly `audio/pcm;rate=24000`
- an adapter with `supports_device_downlink_pcm_s16le_24000`

A missing or mismatched output MIME is rejected. That follows the contract sentence that a missing or mismatched output MIME is an unsupported frame, not playback.

An adapter with `supports_legacy_pcmu` is refused at bind time. `claims_sound` on an adapter is ignored. `yy_playback_implemented()` stays false. Bytes copied into the PSRAM-tagged region are not played. There is no playback counter.

Uplink submit requires occupancy, an attached uplink, and the PSRAM region. It also returns `YY_IGNORED_LATE` when `suppress_late` or `require_fresh_session` is set, and when the kit is idle after a completed call. A kit that has never gone off-hook returns `YY_ERR_NOT_OCCUPIED`. Every `YY_IGNORED_LATE` from this call increments `diag.ignored_late`. `YY_ERR_NOT_OCCUPIED` does not. On a fresh kit that gate is open both before the off-hook is polled and after that poll, before `hello_ok`. `flow_assigned` is late before the poll in every epoch. That difference is not a chosen receive order. Odd lengths are rejected even though the JSON parser, like `parseDeviceMessage`, accepts `byteLength` 1. See proposal P18.

Downlink payloads are accepted only when a descriptor reserved that sequence and length. The first sequence must be 0 (proposal P19). Gaps fail closed and do not skip. The queue holds 4 frames and then returns backpressure instead of dropping the oldest.

## Conversion, framing, buffering

Not implemented. Listed so they are not silently filled in later with the wrong assumptions.

| Topic | Known from the draft or the rc15 report | Unknown, so not implemented |
| --- | --- | --- |
| Sample conversion | Contract PCM is s16le at 16 kHz in and 24 kHz out. Legacy payload is 8 kHz PCMU. `yy_sample_conversion_implemented()` is false | Which G.711 law, which interpolation or decimation filter, and which intermediate rate if a codec is not 16 kHz or 24 kHz |
| Framing | Device control JSON has lengths and no bytes. Legacy report is 5 + 160 at 20 ms. Contract max uplink is 100 ms at 16 kHz (3200 bytes) | Byte-plane header layout, clock source, and whether 20 ms and 100 ms will both exist |
| Sequencing | Device `seq` is a non-negative integer. Firmware proposes origin 0 and hard gaps for downlink | Who resets `seq` on a server epoch, and whether uplink `seq` is per socket or per call |
| Buffering | Uplink slots: 2 × 3200 bytes. Downlink slots: 4 × 4800 bytes. Both tagged PSRAM. Control state does not hold payloads | Jitter target, PLC, and whether the codec DMA wants a different ptime |
| Backpressure | Full queues reject the new frame. Hangup and cancel use one priority slot and do not wait on the audio queue. A repeated cancel does not queue a second frame | How a future socket should signal that reject to the Worker |
| Validation | Version, format token, MIME, even length on the byte path, pool tag, and plane identity are checked | Real codec capability bits. None are in this repo |
| Barge-in | Provider signal exists. Device signal does not. Playback does not exist | The device message that would stop playout (P8) |

A host test double can attach the device-plane formats and can hold bytes. That double is in `firmware/test/host_test.c`. It is not a codec. Passing those tests does not show that a handset played or captured audio, that Gemini accepted a frame, or that any model other than the unverified allowlist label was considered.
