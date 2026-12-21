# Firmware

Portable core for one Yada Yada DIY kit. This is the first private firmware slice on contract v0. It is host-tested C. It is not an ESP-IDF image, not a device flash, and not a Gemini client.

Contract status remains **proposed, not ratified**. Nothing here deploys, flashes, OTAs, or opens a socket.

The root README still says this directory has no build. That sentence is now stale. This slice does not edit root docs. The host commands below are the firmware build.

## Device build for the v1.9-rc15 board (added after the pin; builds, never flashed)

`esp/` is an ESP-IDF v5.4 project for the dedicated DIY kit. It compiles the core below unchanged and adds Wi-Fi,
one TLS WebSocket to the owner's Worker, the hook switch, the ringer and an audio path (ES8388 at 8 kHz, converted to
and from the contract's rates, the SpeexDSP echo canceller plus an echo gate). It follows the secrets-free rc15 pin
map stored in [docs/PINMAP-RC15.md](docs/PINMAP-RC15.md), including the supply check before ringing, with one
departure: the SLIC stays powered when the line is idle (see "Idle power" in docs/BOARD-RC15.md). The maintainer lifted the "keep playback unimplemented" rule for
this kit on Nov 11, 2026. No audio is stored or logged. It has never been flashed or run on a board, and is not
cleared to flash.
Pins, ring behaviour, console commands and the pre-flash checklist are in [docs/BOARD-RC15.md](docs/BOARD-RC15.md).
Updates over the air (two app slots, signed builds, rollback; one USB flash per kit first) are in
[docs/OTA.md](docs/OTA.md). The decisions are `include/yy_ota.h` + `src/ota.c`, host-tested by `build/ota_test`.
The hook and ring logic is `include/yy_line.h` + `src/line.c`, host-tested by `build/line_test`. The pump between
the device socket and the codec is `include/yy_pump.h` + `src/pump.c`, host-tested against a simulated Worker by
`build/pump_test`. The rate converters,
sample ring and echo gate are `include/yy_audio.h` + `src/audio.c`, host-tested by `build/audio_test`. The echo canceller
wrapper is `include/yy_aec.h` + `src/aec.c` over `third_party/speexdsp` (see its README for source and licence),
host-tested by `build/aec_test`. It allocates, so it is kept out of `libyy_core.a`.

The statements further down that say "not an ESP-IDF image", "no ringer, SLIC, Wi-Fi, or TLS driver" and "opens no
socket", "no sample-rate conversion and no playback" describe the host core and the original pin. They remain true of
`make -C firmware`. The core's own `yy_playback_implemented()` and `yy_sample_conversion_implemented()` still return
false: playback and conversion live in the device build, outside the core.

Earlier reviews listed hazards in the v0 core. They were re-checked through the revision 7 link, with tests in
`build/r7_audit_test`. That is a self-audit, not an independent review.

## Contract v0.2 revision 7 link (added after the pin; host-tested, not reviewed)

`include/yy_r7.h` and `src/r7.c` add a device link for the Worker's proposed contract v0.2 revision 7. The v0 core
below is unchanged and keeps its own suite. The link parses the revision 7 server datagrams (`socket_ready`, the
eight-key `hello_ok`, scoped `hangup`, `attempt_closed`, scoped `error`, `ack` with `seq`, the correlated `pong`,
`ring`, `ring_cancel`, `ring_clear`), binds only when `intentId`, `socketEpoch`, `serverEpoch`, and `connectionId`
are the live attempt's, and rewrites the core's outbound frames (`hello` with `contractRevision: 7`, epoch-scoped
`offhook`, `hangup`, and `cancel`, and the `audio_out` credit ack). Ring handling follows the Worker's
contract v0.2 revision 7: `ring` starts the ringer adapter, off-hook answers with an ordinary `offhook`, `ring_cancel`
and `ring_clear` stop that ring only, and hook-down while only ringing sends one unscoped `hangup`. That kit-side
behaviour is still a proposal that needs Builder's agreement.

The platform reports elapsed time with `yy_r7_tick`. If the server does not answer a hook-down within 2000 ms the
link stops holding the next offhook, sends one `r7sync` ping, and takes the server's current socket epoch from its
pong; an offhook the server refuses as stale ends that attempt and resyncs the same way. A platform that never
ticks waits for a server reply or a reconnect.

Not covered: `playback_clear`, uplink descriptor interleaving on the wire, the 2000 ms ping-nonce expiry for
platform pings, and anything on a device. `make -C firmware test` now also runs `build/r7_test`:

```text
R7_MEASUREMENT link_bytes=1688 msg_bytes=384 frame_bytes=192 contract_revision=7
R7_TESTS passed=440 failed=0
```

`make -C firmware tools` builds `build/host_kit`, the core plus this link behind stdin/stdout lines, and
`tools/kit_link.mjs` connects it to the device socket of a Worker on this machine (loopback only, no audio). It is a
host program for local testing, not a device image.

## What this slice does

One kit, one RAM pool:

- Off-hook occupies the kit immediately and queues `hello` then `offhook`. It does not wait for the network, and it does not insert a greeting, listen step, or keypad gather.
- The first server `flow_assigned` with `entryType: "agent"` is pinned. No Play, Gather, Branch, Dial, Hang up, or Agent step is executed. All six stay `schema_only`.
- Local hangup, after the off-hook frame has been polled, queues `hangup` on one priority slot so a full audio queue cannot block it. The next off-hook is not announced until that slot is polled. A repeated cancel does not queue another frame. A hangup replaces a queued cancel from the same epoch. An off-hook that has not been polled closes locally and queues no termination frame.
- Local cancel drops pending media and suppresses later flow, audio, and results while the handset stays off-hook.
- Unsupported version, capability, and media fail closed. Legacy 8 kHz PCMU relay frames are rejected. They are not relabeled as contract PCM.
- Inbound ring, group retry, copy versus shared revision, and save versus apply stay unresolved where the draft says they are unresolved. The core flags the conflict and does not choose a policy.

## What this slice does not do

- No ESP-IDF, codec, I2S, DMA, ringer, SLIC, Wi-Fi, or TLS driver. `yy_platform_audio_adapter()` and `yy_platform_ringer_adapter()` return null. `yy_esp_idf_target()` returns `absent`.
- No device socket and no HTTP client. Bootstrap routes are 404. Accepting a hello does not mark the kit connected.
- No provider client and no API key. `gemini-3.8-live` is only the draft's unverified allowlist label. A matching label still leaves `model_verified`, `socket_opened`, and `live_provider_proof` false.
- No sample-rate conversion and no playback. Stored downlink bytes are not audio proof.
- No emergency provisioning. `event_no911` is off unless the caller sets that one config flag. Even then, emergency `ready` stays false.
- No recording, transcript, export, or NAND. Capture stays off. Those December requirements are Worker-owned.
- No Halls, Table, or other kit-type branches. Group selection is refused. Six kits are not one firmware heap.

## Host commands

From the repo root, with gcc. `cc` on this image is Clang and is not the harness compiler.

```sh
make -C firmware
make -C firmware test
make -C firmware esp-idf
```

`make -C firmware` builds `firmware/build/libyy_core.a`.

`make -C firmware test` builds with `-Wall -Wextra -Werror` plus AddressSanitizer and UndefinedBehaviorSanitizer, runs `firmware/build/host_test`, then checks that the core objects do not reference `malloc`, `calloc`, `realloc`, or `free`, and that the archive contains no `wss://`, `generativelanguage`, `googleapis`, or `AIza` string.

`make -C firmware esp-idf` prints that the platform adapter is absent and exits 2. That failure is the honest result. Do not treat it as a device build.

Captured on this host (gcc 13.3.0, LP64) after the host-core review fixes:

```text
HOST_MEASUREMENT abi=lp64 control_bytes=2800 media_bytes=25600 parsed_bytes=272 uplink_cap=3200 downlink_cap=4800 json_cap=2048 legacy_frame=165 control_slots=8 downlink_slots=4 esp_idf=absent heap_calls=0
TESTS passed=2125 failed=0
```

`make -C firmware esp-idf` exits 2. One thousand of the passing assertions repeat a one-byte malformed ingest. The other 1125 cover occupancy, agent-first entry, the review regressions, and the bounds above.

An independent code review of `737f448` found host lifecycle defects. The fixes in this tree are host-only. They do not adopt proposed contract v0.1. That assessment is `docs/V0.1-ALIGNMENT.md`.

Sanitizer builds reference `__asan_*` and `__ubsan_*`. Those symbols are compiler instrumentation. `yy_core_heap_calls()` is a constant 0, not a heap tracer. The `nm` check is the heap evidence.

## Layout

| Path | Role |
| --- | --- |
| `include/yy_firmware.h` | Public kit, media, ring, and capability API |
| `include/yy_limits.h` | Caps. Contract mirrors and firmware proposals are marked apart |
| `src/protocol.c` | Bounded v0 JSON codec and allowlist check |
| `src/kit.c` | Occupancy, hangup, ring, emergency, control queue |
| `src/media.c` | Format gate, payload queues, legacy rejection |
| `src/platform_absent.c` | Explicitly absent ESP-IDF adapters |
| `test/host_test.c` | Host tests and test-double adapters |
| `include/yy_r7.h`, `src/r7.c` | Contract v0.2 revision 7 link over the v0 core |
| `test/r7_test.c` | Host tests for that link |
| `tools/host_kit.c`, `tools/kit_link.mjs` | Host bridge and loopback transport for a local Worker |
| `docs/` | Mismatches, media boundary, memory, adapters |

## Read next

- `docs/CONTRACT-MISMATCHES.md` — draft conflicts and proposals for the maintainer and Server. Contracts were not edited.
- `docs/MEDIA-BOUNDARY.md` — device JSON versus Gemini PCM versus the old PCMU relay.
- `docs/MEMORY.md` — measured, estimated, and unknown RAM.
- `docs/ADAPTERS.md` — which adapters exist.
