# Memory and reliability

This slice does not fix the legacy RAM observations. It keeps the portable core bounded and records what was measured here, what is only an estimate, and what is unknown because there is no ESP-IDF tree.

A code review with a memory audit is recommended before you rely on this in the field.

## Measured on this host

Command: `make -C firmware test` (gcc 13.3.0, `-std=c11 -Wall -Wextra -Werror`, AddressSanitizer, UndefinedBehaviorSanitizer).

```text
HOST_MEASUREMENT abi=lp64 control_bytes=2800 media_bytes=25600 parsed_bytes=272 uplink_cap=3200 downlink_cap=4800 json_cap=2048 legacy_frame=165 control_slots=8 downlink_slots=4 esp_idf=absent heap_calls=0
TESTS passed=2125 failed=0
```

2125 assertions. 1000 are one repeated malformed ingest. The other 1125 are separate checks. The control struct is 2800 bytes on this LP64 host. Polled ping nonces sit in one table of `YY_CONTROL_SLOTS` entries. A new polled ping drops the oldest armed nonce when that table is full and counts that drop in `diag.ping_evicted`. Queued pings stay in the control queue until they are polled or the queue itself is full. `make -C firmware esp-idf` exits 2. This block matches that run.

| Item | Result | Meaning |
| --- | --- | --- |
| `sizeof(yy_kit)` | 2800 bytes | Control struct on this LP64 host. Pointers are 8 bytes. This is not an ESP size |
| `sizeof(yy_media_region)` | 25600 bytes | `2 × 3200` uplink plus `4 × 4800` downlink. Byte arrays, so the payload total does not depend on pointer width |
| `sizeof(yy_parsed)` | 272 bytes | Public parse result |
| Core `malloc` / `calloc` / `realloc` / `free` | not referenced | `nm -u` on the four core objects. Sanitizer files also reference `__asan_*` and `__ubsan_*`; those are instrumentation, not kit heap allocation |
| `yy_core_heap_calls()` | constant 0 | Not a tracer |
| Provider host or key strings | absent | `strings` on `libyy_core.a` |
| `make -C firmware esp-idf` | exit 2 | Platform adapter absent |

The host test locks `sizeof(yy_kit) == 2800` and `sizeof(yy_media_region) == 25600`. A different ABI should fail that lock instead of silently rewriting this note.

Host `gcc -O1 -fstack-usage` on the four core files, without AddressSanitizer, reports these single-function frames. They are not a combined watermark and not an ESP task stack:

| Function | Frame |
| --- | --- |
| `yy_parse_server_message` | 1024 bytes |
| `yy_parse_device_message` | 1008 bytes |
| `yy_ingest_server_json` | 352 bytes, then it calls the parser |
| `yy_submit_uplink` | 240 bytes, bounded dynamic |
| `queue_hello` | 176 bytes |
| `yy_local_ping` | 192 bytes |

A parse from ingest is those two frames on the call stack, about 1.4 KB plus the call itself. That still says nothing about the legacy 312-byte-free uplink task.

`yy_kit` contains queue metadata and control JSON slots. It does not contain the PCM arrays. `yy_bind_media` accepts only `YY_POOL_PSRAM`. `YY_POOL_INTERNAL` is rejected and does not clear a region that was already bound. A second bind while the kit is occupied, or while a frame slot is held, returns `YY_ERR_BUSY` and keeps the old pointer. `yy_internal_audio_payload_bytes` is 0. Hangup, cancel, and link loss `memset` the PSRAM region when it is bound. `yy_release_uplink` and `yy_release_downlink` zero one slot. They do not allocate and they do not play audio.

## Pool rules

| Memory | Tag | This slice |
| --- | --- | --- |
| `yy_kit` control state | `YY_POOL_INTERNAL` | Fixed struct. No malloc. Regression cap 4096 host bytes in `YY_HOST_CONTROL_STRUCT_REGRESSION_CAP`. The cap is a growth alarm, not proof the struct fits on a device |
| PCM payloads | `YY_POOL_PSRAM` | 25600 bytes, 16-byte aligned. Alignment is not a DMA engine |
| Parser and control frames | stack, then the fixed slots | No growing buffer |

A board with no separate PSRAM pool cannot bind the payload region. Off-hook, hangup, ring refusal, and the JSON codec still run. Audio submit then returns `YY_ERR_POOL`.

## Legacy observations, not re-measured and not fixed

These numbers are from the earlier household relay image. They are not counters from this tree.

| Observation | Value | Relation to this slice |
| --- | --- | --- |
| Lost frames on relay leg rejoin | 705 | Not reproduced. Downlink gaps now fail closed instead of being concealed. That does not recover those frames |
| Uplink task stack | 312 bytes free of 3072 | This core creates no FreeRTOS task and does not claim that margin |
| Internal RAM low-water | about 795 bytes | 2800-byte host control struct is already larger than 795 bytes free. Host size is not the device size, and this image was not linked with Wi-Fi |
| Largest internal block at call end | about 7.6 KB | 25600-byte payload region is larger than 7.6 KB, so it must not be aimed at that block. The PSRAM tag is the guard. Whether the part has PSRAM is unknown here |

Live relay presence and ring-ack observability are still open. The adapter flags in this core are local and are not a probe of that relay.

## Estimates

Labeled estimates. Not watermarks, not ESP builds.

- Parser frame. `yy_parsed` is 272 bytes measured. `yy_parse_server_message` also stacks a private 8-field object. Each field stores a 32-byte key and a 64-byte string. That extra frame is on the order of 1 KB. A call into the legacy uplink task, which had 312 bytes of stack left, would not fit this frame. This slice does not run on that task.
- ILP32 `sizeof(yy_kit)`. Not compiled. Three pointers would shrink. Padding may change by more than `3 × 4` bytes. Do not subtract 12 from 2800 and call it an ESP size.
- Payload bytes on a 32-bit part. The 25600 figure is the array total and should hold if the region is laid out the same. The struct's alignment padding was 0 on this host (`25600` exactly). That is not a guarantee of the vendor toolchain's layout.

## Unknown

ESP-IDF is absent (`src/platform_absent.c`, `make esp-idf` exit 2). Not measured:

- mbedTLS or any other TLS stack, certificate buffers, and handshake peak. The draft's Gemini socket is Worker-side and is not opened. A future device socket's TLS cost is unknown. This core does not link TLS.
- Wi-Fi and lwIP.
- DMA descriptors and I2S. The 16-byte alignment is only a suggestion for a future buffer.
- FreeRTOS task stacks and interrupt stack.
- Internal versus PSRAM DMA capability of the actual SoC.
- Heap fragmentation under the IDF allocator. The core itself does not call malloc, so it adds no core heap fragmentation. Fixed slots still waste unused bytes inside a frame (a 2-byte downlink descriptor occupies a 4800-byte slot).
- Worst case once the radio, TLS, and a codec run together. The host process is one thread.

## Worst local load this slice actually builds

One `yy_kit`, one optional `yy_media_region`, one audio adapter pointer, one ringer adapter pointer, one ring id, one pinned flow, and the queues at their caps. There is no second call in the object. Control hangup does not walk the payload region before returning, except for the one `memset` of a region the caller already owns, and it does not wait on a socket. Adapter `on_detach` is required to return without blocking on the network or on DMA. The host double only increments a counter. A future driver that blocks inside `on_detach` would break the seam. The core cannot see that.

## Six kits

Six kits are six devices: six separate RAM pools. This struct is one pool. `yy_six_kit_ready()` is false. `yy_choose_ring_target` does not rank a group. A service that rings several kits, or a network that carries several calls, is a different benchmark from one MCU's internal RAM.

## Reliability seams

- Malformed input is rejected inside fixed caps. A 2049-byte datagram is refused before parse. A thousand one-byte bad objects do not grow the kit.
- Full audio queues return backpressure. They do not block the caller and they do not drop the oldest frame.
- Hangup and cancel use one priority slot and do not wait on the audio queue. The frame is queued before the epoch is closed. A repeated cancel queues one frame. A hangup replaces a queued cancel from the same epoch. The next off-hook is not announced until that slot is polled. An off-hook that has not been polled queues no termination. Several polled pings can be matched. When the armed table is full, the oldest polled nonce is dropped and a later pong for it is stale. A ping still sitting in the control queue is not dropped by that eviction. The control queue itself still returns backpressure when it is full. Hangup and link loss clear the armed set.
- Link loss drops the outbound queue, including hangup, so an old frame cannot ride the next connection.
- Stale, duplicate, and cross-session server messages do not move the bound epoch.
- No diagnostic copies PCM, prompts, transcripts, or tokens.

## Gates still open

- A code review with a memory audit.
- An ESP-IDF build on the real part, with internal and PSRAM watermarks, task stacks, and the radio in the image.
- A device proof of ring actuation and of PCM attach. Host tests do not provide it.
- Server rules for the proposals in `CONTRACT-MISMATCHES.md`, especially the byte plane, `audio_out` cap, and link-loss timeout.
- Security review of a future socket: credential check stays Worker-side (`deviceCredentialMatches`); firmware sends `credentialGeneration` only.
- Provider proof. Readiness in the draft keeps `liveProviderProof` false. This core agrees.
