#ifndef YY_R7_H
#define YY_R7_H

/*
 * Device link for proposed contract v0.2 revision 7 (docs/CONTRACT-v0.2.md in the Worker tree).
 *
 * The kit core in yy_firmware.h still speaks the v0 control subset and is unchanged. This layer sits between that
 * core and one authenticated device socket. It parses the revision 7 server datagrams, decides admission by the
 * four correlators (intentId, socketEpoch, serverEpoch, connectionId) instead of generation floors, and rewrites the
 * core's outbound frames to the revision 7 device shapes. Host-testable C. It opens no socket: the platform moves
 * bytes and calls in here.
 *
 * Proposed, not ratified. Kit-side ring handling is still a proposal.
 * Nothing here is an ESP-IDF image, a flash, or proof of device audio.
 */

#include "yy_firmware.h"
#include "yy_ota.h"
#include "yy_pulse.h"
#include "yy_version.h"

#define YY_R7_CONTRACT_REVISION 7u
/* Largest outbound frame: offhook with a 64-character intent id and a uint32 socket epoch. */
#define YY_R7_FRAME_BYTES 192u
/* Link-originated frames waiting to be polled: one ring-only hook-down plus one ack per downlink slot. */
#define YY_R7_OWN_SLOTS (YY_DOWNLINK_SLOTS + 2u)
#define YY_R7_UUID_MAX 64u
/*
 * How long the link waits for the server to answer a hook-down or cancel before it stops holding the next offhook.
 * The server may stay silent (its replies there share a rate-limited error budget). Same figure as the contract's
 * ping-nonce expiry. The platform reports elapsed time with yy_r7_tick; the core has no clock.
 */
#define YY_R7_CLOSE_WAIT_MS 2000u
/* Nonce prefix of the link's own epoch-resync ping. The platform must not use this prefix for its pings. */
#define YY_R7_SYNC_NONCE_PREFIX "r7sync"

typedef enum yy_r7_kind {
  YY_R7_NONE = 0,
  YY_R7_SOCKET_READY,
  YY_R7_HELLO_OK,
  YY_R7_FLOW,
  YY_R7_STATUS,
  YY_R7_AUDIO_OUT,
  YY_R7_ACK,
  YY_R7_PONG,
  YY_R7_HANGUP,
  YY_R7_ATTEMPT_CLOSED,
  YY_R7_RING_CLEAR,
  YY_R7_RING,
  YY_R7_RING_CANCEL,
  YY_R7_ERROR,
  YY_R7_FIRMWARE_OFFER,
  YY_R7_KIT_INFO_OK,
  YY_R7_AUDIO_SETTINGS
} yy_r7_kind;

/* One parsed revision 7 server datagram. A `has_*` flag is false when the key was absent or JSON null. */
typedef struct yy_r7_msg {
  yy_r7_kind kind;
  bool has_generation;
  bool has_session;
  bool has_intent;
  bool has_socket_epoch;
  bool rotary;
  bool has_connection;
  bool has_seq;
  bool has_nonce;
  bool has_expected_seq;
  bool agent_ready;
  bool terminal;
  uint32_t generation;
  uint32_t socket_epoch;
  uint32_t next_socket_epoch;
  uint32_t server_epoch;
  uint32_t seq;
  uint32_t expected_seq;
  /* audio_out byteLength, firmware_offer sizeBytes, or audio_settings roomFilter (0 to 100). */
  uint32_t byte_length;
  uint32_t revision;
  /* ring: server epoch milliseconds. Informational; the kit never depends on clock agreement. */
  uint64_t deadline_ms;
  char session_id[YY_SESSION_MAX + 1u];
  char connection_id[YY_R7_UUID_MAX + 1u];
  /* intentId, ringId, flowId, ack ref, or nonce, by kind. */
  char id_a[YY_ID_MAX + 1u];
  /* entryStepId, or the nonce an error retires. */
  char id_b[YY_ID_MAX + 1u];
  /* error, reason, status, format, or entryType, by kind. */
  char token[YY_TOKEN_MAX + 1u];
  /* error scope or hangup cause. */
  char token_b[16];
  /* firmware_offer version. */
  char version[YY_FIRMWARE_VERSION_MAX + 1u];
} yy_r7_msg;

typedef struct yy_r7_frame {
  char json[YY_R7_FRAME_BYTES];
  uint16_t length;
} yy_r7_frame;

typedef struct yy_r7_diag {
  /* hello_ok that did not match the live attempt's four correlators. Nothing changed. */
  uint32_t hello_rejected;
  /* hangup, attempt_closed, or ack for an attempt this link is not in. Nothing changed. */
  uint32_t stale_termination;
  uint32_t errors_seen;
  uint32_t rings_offered;
  uint32_t rings_withdrawn;
  uint32_t acks_queued;
  uint32_t own_backpressure;
  /* The server did not answer a hook-down or cancel within YY_R7_CLOSE_WAIT_MS. */
  uint32_t close_timeouts;
  /* Epoch-resync pings sent, and socket epochs adopted from their pongs. */
  uint32_t resync_pings;
  uint32_t resync_adopted;
} yy_r7_diag;

typedef struct yy_r7_link {
  yy_kit *kit;
  yy_digit_queue *digits;
  bool rotary_supported;
  bool need_rotary_probe;
  bool transport_up;
  bool need_hello;
  bool hello_sent;
  /* A kit_info goes out right after this connection's hello. Only when a firmware version was set. */
  bool need_kit_info;
  /* This connection's kit_info went out. */
  bool kit_info_sent;
  bool socket_ready;
  /*
   * The Worker has admitted this connection's hello: it answered this connection's kit_info with kit_info_ok, which
   * it sends only on an admitted connection. socket_ready and pong are not that proof: the Worker sends socket_ready
   * before it checks the hello, and answers a ping whether or not a hello was admitted (one refused for the rate
   * limit, say, leaves the socket open).
   */
  bool admitted;
  /* The offhook frame for this attempt went out and no termination has closed it. */
  bool attempt_active;
  bool attempt_bound;
  /* A hook-down or cancel for `closing_epoch` went out and the server has not answered it. A new offhook waits. */
  bool awaiting_close;
  /* The close wait timed out or an offhook was refused as stale, and a resync ping is out. A new offhook still waits. */
  bool resync_pending;
  bool held;
  /* Ring-only hook-downs sent (unscoped hangup) whose ring_clear or unscoped ack has not arrived. */
  uint8_t unscoped_pending;
  uint32_t wait_ms;
  uint32_t sync_serial;
  uint32_t server_epoch;
  /* The epoch the next offhook must carry. Only server datagrams move it. */
  uint32_t socket_epoch;
  uint32_t attempt_epoch;
  uint32_t closing_epoch;
  /* Generation and session the server minted for the bound attempt. Used to scope terminations and acks. */
  uint32_t wire_generation;
  /* Monotonic bind count handed to the v0 core in place of the wire generation, so its floors never decide admission. */
  uint32_t core_generation;
  char connection_id[YY_R7_UUID_MAX + 1u];
  char attempt_intent[YY_ID_MAX + 1u];
  char wire_session[YY_SESSION_MAX + 1u];
  /* Last error token and ring_cancel reason, for the platform. Informational. */
  char last_error[YY_TOKEN_MAX + 1u];
  char last_ring_reason[YY_TOKEN_MAX + 1u];
  yy_control_frame held_frame;
  yy_r7_frame own[YY_R7_OWN_SLOTS];
  uint8_t own_head;
  uint8_t own_count;
  yy_r7_diag diag;
  /* Set by yy_r7_set_firmware_version. Empty means this link sends no kit_info. */
  char firmware_version[YY_FIRMWARE_VERSION_MAX + 1u];
  /*
   * Updates over the air (yy_ota.h). The platform sets it up with yy_ota_init(&link->ota, version, capacity) after
   * yy_r7_set_firmware_version, and reports downloads with yy_ota_download_done. Until then every offer is refused
   * as unsupported. Survives reconnects; an unsent status goes out on the next connection.
   */
  yy_ota ota;
  /*
   * The background noise filter strength (yy_room, 0 to 100) from the latest `audio_settings`, or -1 before any.
   * The platform reads it and hands it to the audio side. Survives reconnects; the Worker sends it again on each.
   */
  int room_filter;
} yy_r7_link;

/* Parser only. Exact key sets follow SERVER_MESSAGE_KEYS in the Worker's shared/contracts/realtime.ts. */
yy_result yy_r7_parse_server(const char *json, size_t len, yy_r7_msg *out);

void yy_r7_init(yy_r7_link *link, yy_kit *kit);

/*
 * The version this kit reports in `kit_info`, sent once per connection right after the hello. Call after
 * yy_r7_init. Refuses a version that is not MAJOR.MINOR.PATCH[-tag] (see yy_version.h). Without it no kit_info is
 * sent. A Worker older than kit_info answers it with a non-terminal `unsupported` error and stays connected.
 */
yy_result yy_r7_set_firmware_version(yy_r7_link *link, const char *version);

/*
 * Asks the update state machine what to do now (yy_ota_step). The line counts as idle only when the handset is
 * on-hook, it is not ringing, and this link has no call attempt or ring outstanding.
 */
yy_ota_action yy_r7_ota_step(yy_r7_link *link, bool offhook, bool ringing, uint32_t elapsed_ms);

/* The authenticated device socket opened or closed. Opening queues the revision 7 hello. */
yy_result yy_r7_connected(yy_r7_link *link);
yy_result yy_r7_disconnected(yy_r7_link *link);

/* Hook switch and local controls. Off-hook while a ring is outstanding answers it with an ordinary offhook. */
yy_result yy_r7_offhook(yy_r7_link *link, const char *intent_id);
yy_result yy_r7_onhook(yy_r7_link *link);
yy_result yy_r7_cancel(yy_r7_link *link);
yy_result yy_r7_ping(yy_r7_link *link, const char *nonce);

/* One server text datagram in, at most one device text datagram out per poll. YY_EMPTY when nothing is ready. */
yy_result yy_r7_ingest(yy_r7_link *link, const char *json, size_t len);
yy_result yy_r7_poll(yy_r7_link *link, yy_r7_frame *out);

/*
 * Elapsed wall time since the last call, from the platform's timer. Bounds the wait for a hook-down answer: after
 * YY_R7_CLOSE_WAIT_MS the link sends one resync ping, whose pong carries the server's current socket epoch, and
 * after another YY_R7_CLOSE_WAIT_MS it stops waiting either way. Without ticks the wait ends only on a server reply
 * or a reconnect.
 */
yy_result yy_r7_tick(yy_r7_link *link, uint32_t elapsed_ms);

/*
 * Queues one uplink audio frame, but only inside a bound attempt. The v0 core alone accepts uplink before a bind
 * on its first epoch (its open item Y-2); through this link the rule is the same on every epoch: no session, no
 * uplink. The platform polls the `audio_in` descriptor, sends the bytes, then calls yy_release_uplink.
 */
yy_result yy_r7_submit_uplink(yy_r7_link *link, const uint8_t *data, size_t len, uint32_t *out_seq);

/* Frees one downlink slot and queues the `audio_out` credit ack for that seq. Credit only, not playback proof. */
yy_result yy_r7_release_downlink(yy_r7_link *link, uint32_t seq);

/*
 * Gives up on one downlink frame whose bytes arrived wrong or not at all: frees the slot and returns the credit, so
 * one bad frame costs a gap in the sound rather than a slot of the four-frame window for the rest of the call.
 */
yy_result yy_r7_discard_downlink(yy_r7_link *link, uint32_t seq);

static inline bool yy_r7_ready(const yy_r7_link *link) { return link != NULL && link->socket_ready; }
static inline bool yy_r7_admitted(const yy_r7_link *link) { return link != NULL && link->admitted; }
static inline bool yy_r7_bound(const yy_r7_link *link) { return link != NULL && link->attempt_bound; }
static inline bool yy_r7_ring_outstanding(const yy_r7_link *link) {
  return link != NULL && link->kit != NULL && link->kit->ring_outstanding;
}

#endif
