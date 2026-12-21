# Adapters

"Real" here means present in this draft and exercised by `make -C firmware test`. "Absent" means the symbol exists so the gap is visible, or the capability was never wired. Host success is not one-kit audio, not an any-model claim, not a general ATA, and not six-kit readiness.

## Present

| Piece | Where | What the tests show |
| --- | --- | --- |
| Portable kit core | `src/kit.c`, `src/protocol.c`, `src/media.c` | Occupancy, agent-first pin, hangup, cancel, epoch rejection, fail-closed parse |
| JSON control codec | `yy_parse_device_message`, `yy_parse_server_message` | v0 subset only. Extra keys, forbidden claims, and `v != 0` fail closed |
| Allowlist check | `yy_check_capability` | Draft label can match. Verified, socket, and live transport stay false |
| Host audio test double | `firmware/test/host_test.c` only | Declares device-plane 16 kHz uplink and 24 kHz downlink. `claims_sound` is ignored. Not linked as the platform adapter |
| Host ringer test double | `firmware/test/host_test.c` only | `try_actuate` and `observe_answered` are separate. Used to prove transport delivery is neither of those |
| PSRAM-tagged byte region | caller-owned `yy_media_region` | Stores descriptors' bytes. Not played |

The test doubles are not production drivers. They are constructed inside the host test. `yy_platform_audio_adapter` does not return them.

## Absent

| Piece | Evidence |
| --- | --- |
| ESP-IDF target, sdkconfig, toolchain | `src/platform_absent.c`. `yy_esp_idf_target()` returns `absent`. `make -C firmware esp-idf` exits 2 |
| I2S, codec, DMA, SLIC, GPIO ringer | No such sources. Platform audio and ringer pointers are null |
| PCMU codec and 8 kHz / 16 kHz / 24 kHz converters | `yy_sample_conversion_implemented()` is false. Legacy ingest rejects |
| Device socket, TLS, Wi-Fi, lwIP | No client. `yy_live_socket_implemented()` is false. `wire_connected` is never set |
| Gemini Live client | Worker module `backend/src/provider/gemini-live.ts` is not linked. `connectGeminiLive` would refuse anyway. Firmware rejects the provider media plane |
| HTTP API | Worker fetch returns 404. Firmware has no HTTP client |
| Playback and barge-in playout | `yy_playback_implemented()` is false. `yy_note_provider_barge_in` returns unsupported |
| NAND, recording, transcripts, export | Queries return false. No capture API |
| Emergency / PSTN provisioning | `yy_emergency_ready()` is false. The platform attempt does not dial |
| Group selector | `yy_choose_ring_target` returns unresolved and takes no kit list |

## Device build (v1.9-rc15), after this table was written

`esp/main/platform_esp.c` supplies a ringer adapter (`try_actuate` only, no `observe_answered`) and a Wi-Fi / TLS
device socket for the rc15 board, and an audio adapter backed by `esp/main/audio_io.c` (ES8388, I2S at 8 kHz,
conversion to and from the contract's rates, playback). `claims_sound` stays false. It builds and has never run on hardware, so the
"Absent" rows above still describe what has been proven. No PCMU, no recording, no NAND. See
[BOARD-RC15.md](BOARD-RC15.md).

## How a later adapter has to behave

Audio adapter:

- `present` true, `supports_legacy_pcmu` false, and an explicit true only for the device-plane rate it can actually clock.
- `on_attach` / `on_detach` return without waiting on DMA or the network. Hangup calls `on_detach` inline.
- Do not set `claims_sound` and expect the core to treat that as playback. The core will not.

Ringer adapter:

- `try_actuate` is the only way `local_ringing` becomes true.
- `observe_answered` is reported and then refused while ring-answer semantics stay unresolved. It must not be wired to `offhook`.
- A null adapter plus a delivered packet stays not-ringing and not-answered.

Media memory:

- Pass `YY_POOL_PSRAM` and a region that can hold 25600 bytes, or accept that audio submit fails with `YY_ERR_POOL`.
- Do not point the media region at internal RAM. The binder rejects that tag.

None of those future adapters are in this slice. Adding a source file that compiles a fake `i2s_write` would not make them present.
