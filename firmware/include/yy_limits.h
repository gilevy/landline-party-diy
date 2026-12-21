#ifndef YY_LIMITS_H
#define YY_LIMITS_H

/*
 * Bounds for the portable core. Caps that mirror docs/CONTRACT-v0.md are named
 * as such. Caps the draft leaves open are firmware proposals and are not a
 * change to shared/contracts.
 */

/* shared/contracts/realtime.ts DEVICE_CONTROL_JSON_MAX_CHARS */
#define YY_JSON_MAX 2048u

/* shared/contracts/realtime.ts DEVICE_AUDIO_FRAME_MAX_BYTES (100 ms at 16 kHz s16le) */
#define YY_UPLINK_FRAME_MAX 3200u

/*
 * Proposal P4: ServerMessage audio_out has no byteLength cap.
 * 100 ms of 24 kHz s16le is 4800 bytes. This is a firmware accept cap, not a
 * contract constant.
 */
#define YY_DOWNLINK_FRAME_MAX 4800u

#define YY_UPLINK_SLOTS 2u
#define YY_DOWNLINK_SLOTS 4u
#define YY_CONTROL_SLOTS 8u
#define YY_PRIORITY_SLOTS 1u
#define YY_CONTROL_SLOT_BYTES 128u
#define YY_ACK_SLOTS 8u

#define YY_ID_MAX 64u
#define YY_SESSION_MAX 64u
#define YY_NONCE_MAX 64u
#define YY_MIME_MAX 48u
#define YY_TOKEN_MAX 48u

/*
 * Reported rc15 household relay observation, not a frame layout from this draft.
 * 20 ms, 5-byte header + 160 bytes PCMU at 8 kHz, 165 bytes total.
 * Header byte values are unknown. The core rejects this shape; it does not parse it.
 */
#define YY_LEGACY_RELAY_FRAME_BYTES 165u
#define YY_LEGACY_RELAY_HEADER_BYTES 5u
#define YY_LEGACY_RELAY_PAYLOAD_BYTES 160u
#define YY_LEGACY_RELAY_RATE_HZ 8000u
#define YY_LEGACY_RELAY_PTIME_MS 20u

/* Regression guard for host sizeof(yy_kit). Not an ESP-IDF internal-RAM proof. */
#define YY_HOST_CONTROL_STRUCT_REGRESSION_CAP 4096u

#endif
