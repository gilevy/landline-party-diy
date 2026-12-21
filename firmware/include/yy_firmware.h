#ifndef YY_FIRMWARE_H
#define YY_FIRMWARE_H

/*
 * Portable core for one Yada Yada DIY kit. Host-testable. Not an ESP-IDF image,
 * not a Gemini client, and not proof of device audio.
 *
 * Worker owns flow progression, provider/model/prompts, kit assignment, group
 * selection, and capture policy. This core occupies locally, speaks the v0
 * control subset, and refuses media or capabilities it cannot support.
 */

#include "yy_limits.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum yy_result {
  YY_OK = 0,
  YY_EMPTY = 1,
  YY_IGNORED_DUPLICATE = 2,
  YY_IGNORED_LATE = 3,
  YY_ERR_INVALID = 4,
  YY_ERR_TOO_LARGE = 5,
  YY_ERR_UNTRUSTED = 6,
  YY_ERR_UNSUPPORTED_VERSION = 7,
  YY_ERR_UNSUPPORTED_CAPABILITY = 8,
  YY_ERR_UNSUPPORTED_MEDIA = 9,
  YY_ERR_LEGACY_PCMU_REJECTED = 10,
  YY_ERR_BUSY = 11,
  YY_ERR_RING_ANSWER_UNRESOLVED = 12,
  YY_ERR_RING_RETRY_UNRESOLVED = 13,
  YY_ERR_RING_NOT_OFFERED = 14,
  YY_ERR_STALE = 15,
  YY_ERR_NO_RESURRECTION = 16,
  YY_ERR_CROSS_SESSION = 17,
  YY_ERR_NOT_OCCUPIED = 18,
  YY_ERR_ADAPTER_ABSENT = 19,
  YY_ERR_BACKPRESSURE = 20,
  YY_ERR_GAP = 21,
  YY_ERR_POOL = 22,
  YY_ERR_EMERGENCY_NOT_PROVISIONED = 23,
  YY_ERR_EVENT_NO911 = 24,
  YY_ERR_COPY_SHARED_UNRESOLVED = 25,
  YY_ERR_SAVE_APPLY_UNRESOLVED = 26,
  YY_ERR_PAYLOAD_MISMATCH = 27,
  YY_ERR_NOT_NEGOTIATED = 28,
  YY_ERR_NO_SESSION = 29,
  YY_ERR_ATTACH_FAILED = 30,
  YY_ERR_ACK_CAP = 31,
  /* Server error token unauthorized. Not a forbidden-claim parse rejection. */
  YY_ERR_UNAUTHORIZED = 32,
  /*
   * Contract v0.2 revision 7 only (yy_r7.h): a server error with no closer local code, such as opt_in_required,
   * not_configured, provider_unavailable, not_found, audience_refused, duration_exceeded, seq_exhausted, or
   * directory_unavailable. The token is kept in yy_r7_link.last_error. Never returned by the v0 core.
   */
  YY_ERR_SERVER_REFUSED = 33
} yy_result;

typedef enum yy_pool {
  YY_POOL_NONE = 0,
  YY_POOL_INTERNAL = 1,
  YY_POOL_PSRAM = 2
} yy_pool;

typedef enum yy_direction {
  YY_DIR_UPLINK = 1,
  YY_DIR_DOWNLINK = 2
} yy_direction;

typedef enum yy_plane {
  YY_PLANE_DEVICE_CONTRACT = 1,
  YY_PLANE_PROVIDER = 2,
  YY_PLANE_LEGACY_RELAY = 3
} yy_plane;

typedef enum yy_format {
  YY_FMT_NONE = 0,
  YY_FMT_PCM_S16LE_16000 = 1,
  YY_FMT_PCM_S16LE_24000 = 2,
  YY_FMT_PCMU_8000 = 3,
  YY_FMT_OTHER = 4
} yy_format;

typedef enum yy_parsed_kind {
  YY_PARSED_NONE = 0,
  YY_PARSED_HELLO_OK,
  YY_PARSED_FLOW,
  YY_PARSED_STATUS,
  YY_PARSED_AUDIO_OUT,
  YY_PARSED_ACK,
  YY_PARSED_PONG,
  YY_PARSED_SERVER_HANGUP,
  YY_PARSED_ERROR,
  YY_PARSED_HELLO,
  YY_PARSED_OFFHOOK,
  YY_PARSED_AUDIO_IN,
  YY_PARSED_DEVICE_ACK,
  YY_PARSED_PING,
  YY_PARSED_CANCEL,
  YY_PARSED_DEVICE_HANGUP
} yy_parsed_kind;

typedef struct yy_kit_config {
  uint32_t credential_generation;
  bool event_no911;
} yy_kit_config;

typedef struct yy_media_region {
  _Alignas(16) uint8_t uplink[YY_UPLINK_SLOTS][YY_UPLINK_FRAME_MAX];
  _Alignas(16) uint8_t downlink[YY_DOWNLINK_SLOTS][YY_DOWNLINK_FRAME_MAX];
} yy_media_region;

typedef struct yy_media_offer {
  yy_plane plane;
  yy_direction direction;
  yy_format format;
  uint32_t sample_rate_hz;
  bool mime_present;
  char mime[YY_MIME_MAX + 1u];
} yy_media_offer;

typedef struct yy_audio_adapter {
  const char *name;
  bool present;
  bool supports_device_uplink_pcm_s16le_16000;
  bool supports_device_downlink_pcm_s16le_24000;
  bool supports_legacy_pcmu;
  bool claims_sound;
  void *ctx;
  int (*on_attach)(void *ctx, yy_direction direction);
  void (*on_detach)(void *ctx);
} yy_audio_adapter;

typedef struct yy_ringer_adapter {
  const char *name;
  bool present;
  void *ctx;
  bool (*try_actuate)(void *ctx, const char *ring_id);
  bool (*observe_answered)(void *ctx, const char *ring_id);
} yy_ringer_adapter;

typedef struct yy_capability_view {
  const char *contract_version;
  const char *provider_id;
  const char *adapter;
  const char *mode;
  const char *model_id;
  const char *live_transport;
  const char *input_encoding;
  const char *output_encoding;
  uint32_t input_rate_hz;
  uint32_t output_rate_hz;
  bool caller_selectable_model;
} yy_capability_view;

typedef struct yy_capability_verdict {
  bool label_matches_draft_allowlist;
  bool model_verified;
  bool socket_opened;
  bool live_transport_opened;
  bool firmware_is_provider_client;
  bool peer_claimed_transport_open;
  yy_result result;
} yy_capability_verdict;

typedef struct yy_control_frame {
  char json[YY_CONTROL_SLOT_BYTES];
  uint16_t length;
} yy_control_frame;

typedef struct yy_diag {
  uint32_t rejected_malformed;
  uint32_t rejected_media;
  /* Incremented on every YY_IGNORED_LATE return. Other results leave it unchanged. */
  uint32_t ignored_late;
  uint32_t ignored_duplicate;
  uint32_t backpressure;
  uint32_t ack_cap;
  /* Oldest armed ping dropped so a newer polled ping could be remembered. */
  uint32_t ping_evicted;
  /* Outbound ping JSON did not match the prefix this core writes. Not an inbound parse failure. */
  uint32_t ping_nonce_unreadable;
  uint32_t downlink_descriptors;
  uint32_t downlink_payloads;
  uint32_t uplink_frames;
  uint32_t emergency_refused;
  uint32_t legacy_frames_rejected;
} yy_diag;

typedef struct yy_parsed {
  yy_parsed_kind kind;
  uint32_t generation;
  uint32_t credential_generation;
  uint32_t seq;
  uint32_t byte_length;
  uint32_t revision;
  bool agent_ready;
  char session_id[YY_SESSION_MAX + 1u];
  char id_a[YY_ID_MAX + 1u];
  char id_b[YY_ID_MAX + 1u];
  char token[YY_TOKEN_MAX + 1u];
} yy_parsed;

typedef struct yy_slot {
  char json[YY_CONTROL_SLOT_BYTES];
  uint16_t length;
  uint8_t kind;
} yy_slot;

#define YY_SLOT_OTHER 0u
#define YY_SLOT_PING 1u
#define YY_SLOT_OFFHOOK 2u
#define YY_SLOT_HANGUP 3u
#define YY_SLOT_CANCEL 4u
#define YY_SLOT_HELLO 5u

typedef struct yy_frame_meta {
  uint32_t seq;
  uint16_t length;
  uint8_t descriptor_valid;
  uint8_t payload_valid;
} yy_frame_meta;

typedef struct yy_kit {
  yy_pool control_pool;
  bool event_no911;
  uint32_t credential_generation;

  bool occupied;
  bool suppress_late;
  bool call_completed;
  bool require_fresh_session;
  bool session_bound;
  bool wire_connected;
  bool local_agent_ready;
  bool server_reported_agent_ready;
  bool local_ringing;
  bool call_answered;
  bool adapter_reported_answer;
  bool answer_report_rejected;
  bool gathering;
  bool inserted_greeting;
  bool uplink_negotiated;
  bool downlink_negotiated;
  bool audio_attached_up;
  bool audio_attached_down;
  bool conflict_copy_shared;
  bool conflict_ring_answer;
  bool conflict_ring_retry;
  bool conflict_save_apply;
  bool server_session_closed;
  bool resume_refused;
  bool ring_outstanding;
  bool ring_transport_delivered;
  bool ring_adapter_actuated;
  bool flow_pinned;
  uint8_t priority_count;
  uint8_t priority_head;
  /* This off-hook epoch observed a hello_ok. Cancel does not clear it. */
  bool epoch_saw_bind;
  /* An announced off-hook ended with no hello_ok. A never-polled off-hook does not set this. Not a refusal. */
  bool unbound_close_pending;
  /* True when the current bind followed unbound_close_pending. A marker only. The bind still happens. */
  bool hello_correlation_unresolved;
  /* True after this occupancy's offhook is polled, until hangup, cancel's following hangup, or link loss. */
  bool offhook_announced;
  /* This occupancy already accepted one local cancel. A repeat does not queue another frame. */
  bool local_cancel_latched;

  uint32_t bound_generation;
  uint32_t closed_generation;
  uint32_t highest_rejected_generation;
  uint32_t next_uplink_seq;
  uint32_t downlink_expected_seq;
  bool downlink_seq_open;
  uint32_t flow_revision;

  char intent_id[YY_ID_MAX + 1u];
  char session_id[YY_SESSION_MAX + 1u];
  char flow_id[YY_ID_MAX + 1u];
  char entry_step_id[YY_ID_MAX + 1u];
  char entry_type[16];
  char ring_id[YY_ID_MAX + 1u];
  /* Nonces whose ping frame has been polled and not yet matched. Queued pings are not armed. */
  char armed_ping[YY_CONTROL_SLOTS][YY_NONCE_MAX + 1u];
  uint8_t armed_ping_count;
  char seen_ack[YY_ACK_SLOTS][YY_ID_MAX + 1u];
  uint8_t seen_ack_count;

  yy_slot control[YY_CONTROL_SLOTS];
  uint8_t control_head;
  uint8_t control_tail;
  uint8_t control_count;
  yy_slot priority[YY_PRIORITY_SLOTS];

  yy_frame_meta up_meta[YY_UPLINK_SLOTS];
  uint8_t up_count;
  yy_frame_meta down_meta[YY_DOWNLINK_SLOTS];
  uint8_t down_count;

  yy_media_region *media;
  yy_pool media_pool;
  const yy_audio_adapter *audio;
  const yy_ringer_adapter *ringer;
  yy_diag diag;
} yy_kit;

typedef struct yy_step_fact {
  const char *type;
  const char *execution;
  bool firmware_executes;
} yy_step_fact;

void yy_kit_init(yy_kit *kit, const yy_kit_config *cfg);

yy_result yy_bind_audio_adapter(yy_kit *kit, const yy_audio_adapter *adapter);
yy_result yy_bind_ringer_adapter(yy_kit *kit, const yy_ringer_adapter *adapter);
yy_result yy_bind_media(yy_kit *kit, yy_media_region *region, yy_pool pool);

yy_result yy_local_offhook(yy_kit *kit, const char *intent_id);
yy_result yy_local_hangup(yy_kit *kit);
yy_result yy_local_cancel(yy_kit *kit);
yy_result yy_local_ping(yy_kit *kit, const char *nonce);
yy_result yy_link_lost(yy_kit *kit);
yy_result yy_link_hello(yy_kit *kit);
yy_result yy_try_resume(yy_kit *kit, uint32_t generation);

yy_result yy_ingest_server_json(yy_kit *kit, const char *json, size_t len);
yy_result yy_poll_control(yy_kit *kit, yy_control_frame *out);

yy_result yy_negotiate_media(yy_kit *kit, const yy_media_offer *offer);
yy_result yy_submit_uplink(yy_kit *kit, const uint8_t *data, size_t len, uint32_t *out_seq);
yy_result yy_release_uplink(yy_kit *kit, uint32_t seq);
yy_result yy_release_downlink(yy_kit *kit, uint32_t seq);
yy_result yy_ingest_downlink_payload(yy_kit *kit, uint32_t seq, const uint8_t *data, size_t len);
yy_result yy_ingest_legacy_relay_frame(yy_kit *kit, const uint8_t *frame, size_t len);

yy_result yy_ring_offer(yy_kit *kit, const char *ring_id);
yy_result yy_ring_note_transport_delivered(yy_kit *kit, const char *ring_id);
yy_result yy_ring_apply_adapter(yy_kit *kit, const char *ring_id);
yy_result yy_ring_withdraw(yy_kit *kit, const char *ring_id);
yy_result yy_ring_retry(yy_kit *kit);
yy_result yy_choose_ring_target(yy_kit *kit);

yy_result yy_platform_emergency_attempt(yy_kit *kit);
yy_result yy_propose_save_or_apply(yy_kit *kit, uint32_t new_revision);
yy_result yy_note_provider_barge_in(yy_kit *kit);

yy_result yy_parse_server_message(const char *json, size_t len, yy_parsed *out);
yy_result yy_parse_device_message(const char *json, size_t len, yy_parsed *out);
bool yy_valid_public_id(const char *value);

yy_result yy_check_capability(const yy_capability_view *in, yy_capability_verdict *out);
bool yy_describe_step(const char *type, yy_step_fact *out);

bool yy_sample_conversion_implemented(void);
bool yy_playback_implemented(void);
bool yy_live_socket_implemented(void);
bool yy_emergency_ready(void);
bool yy_hardware_ready(void);
bool yy_six_kit_ready(void);
bool yy_deployed(void);
bool yy_live_provider_proof(void);
bool yy_firmware_records_audio(void);
bool yy_firmware_exports_transcripts(void);
bool yy_firmware_uses_nand(void);
bool yy_public_ai_opt_in(void);
uint32_t yy_core_heap_calls(void);

const yy_audio_adapter *yy_platform_audio_adapter(void);
const yy_ringer_adapter *yy_platform_ringer_adapter(void);
const char *yy_esp_idf_target(void);

static inline bool yy_occupied(const yy_kit *kit) { return kit != NULL && kit->occupied; }
static inline bool yy_local_agent_ready(const yy_kit *kit) { return kit != NULL && kit->local_agent_ready; }
static inline bool yy_wire_connected(const yy_kit *kit) { return kit != NULL && kit->wire_connected; }
static inline bool yy_local_ringing(const yy_kit *kit) { return kit != NULL && kit->local_ringing; }
static inline bool yy_call_answered(const yy_kit *kit) { return kit != NULL && kit->call_answered; }
static inline bool yy_flow_pinned(const yy_kit *kit) { return kit != NULL && kit->flow_pinned; }
static inline bool yy_session_bound(const yy_kit *kit) { return kit != NULL && kit->session_bound; }
static inline bool yy_event_no911(const yy_kit *kit) { return kit != NULL && kit->event_no911; }
static inline yy_pool yy_control_pool(const yy_kit *kit) {
  return kit == NULL ? YY_POOL_NONE : kit->control_pool;
}
static inline yy_pool yy_media_pool(const yy_kit *kit) {
  return kit == NULL ? YY_POOL_NONE : kit->media_pool;
}
static inline size_t yy_internal_audio_payload_bytes(const yy_kit *kit) {
  (void)kit;
  return 0u;
}
static inline const yy_diag *yy_diagnostics(const yy_kit *kit) { return kit == NULL ? NULL : &kit->diag; }
static inline bool yy_hello_correlation_unresolved(const yy_kit *kit) {
  return kit != NULL && kit->hello_correlation_unresolved;
}

#endif
