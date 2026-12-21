#include "internal.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

static void copy_text(char *dest, size_t cap, const char *src) {
  size_t i = 0u;
  if (cap == 0u) return;
  if (src != NULL) {
    while (i + 1u < cap && src[i] != '\0') {
      dest[i] = src[i];
      i++;
    }
  }
  dest[i] = '\0';
}

static void clear_acks(yy_kit *kit) {
  memset(kit->seen_ack, 0, sizeof kit->seen_ack);
  kit->seen_ack_count = 0u;
}

static void drop_normal_control(yy_kit *kit) {
  memset(kit->control, 0, sizeof kit->control);
  kit->control_head = 0u;
  kit->control_tail = 0u;
  kit->control_count = 0u;
}

static void clear_pin(yy_kit *kit) {
  kit->flow_pinned = false;
  kit->flow_revision = 0u;
  kit->flow_id[0] = '\0';
  kit->entry_step_id[0] = '\0';
  kit->entry_type[0] = '\0';
  kit->inserted_greeting = false;
  kit->gathering = false;
}

static void clear_ring(yy_kit *kit) {
  kit->ring_outstanding = false;
  kit->ring_transport_delivered = false;
  kit->ring_adapter_actuated = false;
  kit->local_ringing = false;
  kit->ring_id[0] = '\0';
  kit->adapter_reported_answer = false;
}

static bool same_ring(const yy_kit *kit, const char *ring_id) {
  return kit->ring_outstanding && ring_id != NULL && strcmp(kit->ring_id, ring_id) == 0;
}

void yy_detach_call_audio(yy_kit *kit) {
  if (kit == NULL) return;
  if (kit->audio != NULL && kit->audio->on_detach != NULL &&
      (kit->audio_attached_up || kit->audio_attached_down)) {
    kit->audio->on_detach(kit->audio->ctx);
  }
  kit->uplink_negotiated = false;
  kit->downlink_negotiated = false;
  kit->audio_attached_up = false;
  kit->audio_attached_down = false;
}

static void write_slot(yy_slot *slot, const char *json, size_t len, uint8_t kind) {
  memset(slot, 0, sizeof *slot);
  memcpy(slot->json, json, len);
  slot->length = (uint16_t)len;
  slot->kind = kind;
}

yy_result yy_queue_control(yy_kit *kit, bool priority, const char *json, uint8_t kind) {
  size_t len;
  yy_slot *slot;
  if (kit == NULL || json == NULL) return YY_ERR_INVALID;
  len = strlen(json);
  if (len == 0u || len >= YY_CONTROL_SLOT_BYTES) return YY_ERR_TOO_LARGE;
  if (priority) {
    uint8_t index;
    if (kit->priority_count >= YY_PRIORITY_SLOTS) {
      kit->diag.backpressure++;
      return YY_ERR_BACKPRESSURE;
    }
    index = (uint8_t)((kit->priority_head + kit->priority_count) % YY_PRIORITY_SLOTS);
    write_slot(&kit->priority[index], json, len, kind);
    kit->priority_count = (uint8_t)(kit->priority_count + 1u);
    return YY_OK;
  }
  if (kit->control_count >= YY_CONTROL_SLOTS) {
    kit->diag.backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  slot = &kit->control[kit->control_tail];
  write_slot(slot, json, len, kind);
  kit->control_tail = (uint8_t)((kit->control_tail + 1u) % YY_CONTROL_SLOTS);
  kit->control_count = (uint8_t)(kit->control_count + 1u);
  return YY_OK;
}

static bool nonce_ok(const char *value) {
  size_t n;
  if (value == NULL) return false;
  for (n = 0u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (!ok || n >= YY_NONCE_MAX) return false;
  }
  return n >= 1u && n <= YY_NONCE_MAX;
}

#define YY_HELLO_JSON_PREFIX "{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":"
#define YY_HELLO_JSON_SUFFIX "}"
#define YY_OFFHOOK_JSON_PREFIX "{\"v\":0,\"type\":\"offhook\",\"intentId\":\""
#define YY_OFFHOOK_JSON_SUFFIX "\"}"
#define YY_HANGUP_JSON "{\"v\":0,\"type\":\"hangup\"}"
#define YY_CANCEL_JSON "{\"v\":0,\"type\":\"cancel\"}"
#define YY_PING_JSON_PREFIX "{\"v\":0,\"type\":\"ping\",\"nonce\":\""
#define YY_PING_JSON_SUFFIX "\"}"

static yy_result queue_hello(yy_kit *kit) {
  char json[YY_CONTROL_SLOT_BYTES];
  int wrote = snprintf(json, sizeof json, YY_HELLO_JSON_PREFIX "%" PRIu32 YY_HELLO_JSON_SUFFIX,
                       kit->credential_generation);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return yy_queue_control(kit, false, json, YY_SLOT_HELLO);
}

static yy_result queue_offhook(yy_kit *kit) {
  char json[YY_CONTROL_SLOT_BYTES];
  int wrote = snprintf(json, sizeof json, YY_OFFHOOK_JSON_PREFIX "%s" YY_OFFHOOK_JSON_SUFFIX, kit->intent_id);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return yy_queue_control(kit, false, json, YY_SLOT_OFFHOOK);
}

static yy_result announce_offhook(yy_kit *kit) {
  yy_result queued = queue_hello(kit);
  if (queued != YY_OK) return queued;
  return queue_offhook(kit);
}

_Static_assert(sizeof(YY_HELLO_JSON_PREFIX "4294967295" YY_HELLO_JSON_SUFFIX) - 1u < YY_CONTROL_SLOT_BYTES,
               "hello control frame fits");
_Static_assert(sizeof(YY_OFFHOOK_JSON_PREFIX) - 1u + YY_ID_MAX + sizeof(YY_OFFHOOK_JSON_SUFFIX) - 1u <
                   YY_CONTROL_SLOT_BYTES,
               "offhook control frame fits");
_Static_assert(YY_CONTROL_SLOTS >= 2u, "hello and offhook both fit after idle frames are dropped");
_Static_assert(sizeof(YY_HANGUP_JSON) - 1u < YY_CONTROL_SLOT_BYTES, "hangup control frame fits");
_Static_assert(sizeof(YY_CANCEL_JSON) - 1u < YY_CONTROL_SLOT_BYTES, "cancel control frame fits");
_Static_assert(sizeof(YY_PING_JSON_PREFIX) - 1u + YY_NONCE_MAX + sizeof(YY_PING_JSON_SUFFIX) - 1u < YY_CONTROL_SLOT_BYTES,
               "ping control frame fits");
_Static_assert(YY_PRIORITY_SLOTS == 1u, "one priority slot; the next off-hook is not announced until it drains");

static void abort_media(yy_kit *kit) {
  drop_normal_control(kit);
  yy_detach_call_audio(kit);
  yy_media_reset(kit);
  kit->server_reported_agent_ready = false;
  kit->local_agent_ready = false;
}

static void close_epoch(yy_kit *kit) {
  bool saw_bind = kit->epoch_saw_bind;
  if (kit->session_bound && kit->bound_generation > kit->closed_generation) {
    kit->closed_generation = kit->bound_generation;
  }
  if (saw_bind) kit->unbound_close_pending = false;
  else if (kit->occupied && kit->offhook_announced) kit->unbound_close_pending = true;
  kit->hello_correlation_unresolved = false;
  kit->epoch_saw_bind = false;
  kit->offhook_announced = false;
  kit->local_cancel_latched = false;
  kit->call_completed = true;
  kit->require_fresh_session = true;
  kit->suppress_late = true;
  kit->session_bound = false;
  kit->session_id[0] = '\0';
  kit->bound_generation = 0u;
  kit->wire_connected = false;
  clear_pin(kit);
  clear_ring(kit);
  kit->call_answered = false;
  kit->answer_report_rejected = false;
  kit->server_session_closed = true;
  kit->armed_ping_count = 0u;
  memset(kit->armed_ping, 0, sizeof kit->armed_ping);
  clear_acks(kit);
  abort_media(kit);
}

void yy_kit_init(yy_kit *kit, const yy_kit_config *cfg) {
  if (kit == NULL) return;
  memset(kit, 0, sizeof *kit);
  kit->control_pool = YY_POOL_INTERNAL;
  kit->media_pool = YY_POOL_NONE;
  if (cfg != NULL) {
    kit->credential_generation = cfg->credential_generation;
    kit->event_no911 = cfg->event_no911;
  }
}

yy_result yy_bind_audio_adapter(yy_kit *kit, const yy_audio_adapter *adapter) {
  if (kit == NULL) return YY_ERR_INVALID;
  if (adapter == NULL || !adapter->present) return YY_ERR_ADAPTER_ABSENT;
  if (kit->occupied) return YY_ERR_BUSY;
  if (adapter->supports_legacy_pcmu) return YY_ERR_LEGACY_PCMU_REJECTED;
  yy_detach_call_audio(kit);
  kit->audio = adapter;
  return YY_OK;
}

yy_result yy_bind_ringer_adapter(yy_kit *kit, const yy_ringer_adapter *adapter) {
  if (kit == NULL) return YY_ERR_INVALID;
  if (adapter == NULL || !adapter->present) return YY_ERR_ADAPTER_ABSENT;
  if (kit->ring_outstanding && kit->ringer != NULL) return YY_ERR_BUSY;
  kit->ringer = adapter;
  return YY_OK;
}

yy_result yy_local_offhook(yy_kit *kit, const char *intent_id) {
  yy_result queued;
  if (kit == NULL || intent_id == NULL) return YY_ERR_INVALID;
  if (!yy_valid_public_id(intent_id)) return YY_ERR_INVALID;
  if (kit->ring_outstanding) {
    kit->conflict_ring_answer = true;
    return YY_ERR_RING_ANSWER_UNRESOLVED;
  }
  if (kit->occupied) {
    if (strcmp(kit->intent_id, intent_id) == 0) {
      kit->diag.ignored_duplicate++;
      return YY_IGNORED_DUPLICATE;
    }
    return YY_ERR_BUSY;
  }
  /* Occupancy is immediate. Unsent idle control is discarded so hello and offhook still fit. */
  kit->occupied = true;
  kit->local_agent_ready = false;
  kit->server_reported_agent_ready = false;
  kit->call_answered = false;
  kit->wire_connected = false;
  kit->suppress_late = false;
  kit->server_session_closed = false;
  kit->session_bound = false;
  kit->epoch_saw_bind = false;
  kit->offhook_announced = false;
  kit->local_cancel_latched = false;
  clear_pin(kit);
  clear_acks(kit);
  copy_text(kit->intent_id, sizeof kit->intent_id, intent_id);
  drop_normal_control(kit);
  queued = announce_offhook(kit);
  return queued;
}

static int priority_find(const yy_kit *kit, uint8_t kind) {
  uint8_t i;
  for (i = 0u; i < kit->priority_count; i++) {
    uint8_t index = (uint8_t)((kit->priority_head + i) % YY_PRIORITY_SLOTS);
    if (kit->priority[index].kind == kind) return (int)index;
  }
  return -1;
}

static yy_result place_hangup(yy_kit *kit) {
  int at = priority_find(kit, YY_SLOT_CANCEL);
  if (at >= 0) {
    write_slot(&kit->priority[at], YY_HANGUP_JSON, sizeof(YY_HANGUP_JSON) - 1u, YY_SLOT_HANGUP);
    return YY_OK;
  }
  return yy_queue_control(kit, true, YY_HANGUP_JSON, YY_SLOT_HANGUP);
}

static void latch_cancel_state(yy_kit *kit) {
  kit->suppress_late = true;
  kit->require_fresh_session = true;
  kit->local_agent_ready = false;
  kit->server_reported_agent_ready = false;
  if (kit->session_bound && kit->bound_generation > kit->closed_generation) {
    kit->closed_generation = kit->bound_generation;
  }
  kit->session_bound = false;
  kit->session_id[0] = '\0';
  kit->bound_generation = 0u;
  clear_ring(kit);
  kit->hello_correlation_unresolved = false;
  clear_acks(kit);
  abort_media(kit);
  kit->local_cancel_latched = true;
}

yy_result yy_local_hangup(yy_kit *kit) {
  bool announced;
  if (kit == NULL) return YY_ERR_INVALID;
  if (!kit->occupied && !kit->session_bound && !kit->flow_pinned) {
    /* A ring is not a call. Do not emit device hangup or close an epoch. */
    if (kit->ring_outstanding) clear_ring(kit);
    return YY_OK;
  }
  announced = kit->offhook_announced;
  if (announced) {
    yy_result placed = place_hangup(kit);
    if (placed != YY_OK) return placed;
  }
  close_epoch(kit);
  kit->occupied = false;
  kit->intent_id[0] = '\0';
  return YY_OK;
}

yy_result yy_local_cancel(yy_kit *kit) {
  bool announced;
  if (kit == NULL) return YY_ERR_INVALID;
  if (!kit->occupied || kit->local_cancel_latched) return YY_OK;
  announced = kit->offhook_announced;
  if (announced) {
    yy_result queued = yy_queue_control(kit, true, YY_CANCEL_JSON, YY_SLOT_CANCEL);
    if (queued != YY_OK) return queued;
  }
  latch_cancel_state(kit);
  return YY_OK;
}

static bool copy_ping_nonce(const char *json, char *out, size_t cap) {
  size_t prefix = sizeof(YY_PING_JSON_PREFIX) - 1u;
  size_t n = 0u;
  if (strncmp(json, YY_PING_JSON_PREFIX, prefix) != 0) return false;
  json += prefix;
  while (json[n] != '\0' && json[n] != '"' && n + 1u < cap && n < YY_NONCE_MAX) {
    out[n] = json[n];
    n++;
  }
  if (n == 0u || json[n] != '"') return false;
  out[n] = '\0';
  return true;
}

static const yy_slot *control_at(const yy_kit *kit, uint8_t offset) {
  return &kit->control[(uint8_t)((kit->control_head + offset) % YY_CONTROL_SLOTS)];
}

static bool control_has(const yy_kit *kit, uint8_t kind, const char *nonce) {
  uint8_t i;
  for (i = 0u; i < kit->control_count; i++) {
    const yy_slot *slot = control_at(kit, i);
    char found[YY_NONCE_MAX + 1u];
    if (slot->kind != kind) continue;
    if (nonce == NULL) return true;
    if (copy_ping_nonce(slot->json, found, sizeof found) && strcmp(found, nonce) == 0) return true;
  }
  return false;
}

static bool nonce_already_tracked(const yy_kit *kit, const char *nonce) {
  uint8_t i;
  for (i = 0u; i < kit->armed_ping_count; i++) {
    if (strcmp(kit->armed_ping[i], nonce) == 0) return true;
  }
  return control_has(kit, YY_SLOT_PING, nonce);
}

yy_result yy_local_ping(yy_kit *kit, const char *nonce) {
  char json[YY_CONTROL_SLOT_BYTES];
  int wrote;
  if (kit == NULL || !nonce_ok(nonce)) return YY_ERR_INVALID;
  if (nonce_already_tracked(kit, nonce)) {
    kit->diag.ignored_duplicate++;
    return YY_IGNORED_DUPLICATE;
  }
  wrote = snprintf(json, sizeof json, YY_PING_JSON_PREFIX "%s" YY_PING_JSON_SUFFIX, nonce);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return yy_queue_control(kit, false, json, YY_SLOT_PING);
}

static void drop_priority(yy_kit *kit) {
  memset(kit->priority, 0, sizeof kit->priority);
  kit->priority_head = 0u;
  kit->priority_count = 0u;
}

static void drop_link_frames(yy_kit *kit) {
  drop_normal_control(kit);
  drop_priority(kit);
  kit->armed_ping_count = 0u;
  memset(kit->armed_ping, 0, sizeof kit->armed_ping);
  kit->wire_connected = false;
}

yy_result yy_link_lost(yy_kit *kit) {
  bool call;
  if (kit == NULL) return YY_ERR_INVALID;
  call = kit->occupied || kit->session_bound || kit->flow_pinned;
  if (!call) {
    if (kit->ring_outstanding) clear_ring(kit);
    drop_link_frames(kit);
    return YY_OK;
  }
  close_epoch(kit);
  kit->occupied = false;
  kit->intent_id[0] = '\0';
  drop_priority(kit);
  kit->wire_connected = false;
  return YY_OK;
}

yy_result yy_link_hello(yy_kit *kit) {
  if (kit == NULL) return YY_ERR_INVALID;
  if (kit->occupied) return YY_ERR_BUSY;
  kit->wire_connected = false;
  if (kit->call_completed || kit->require_fresh_session) kit->resume_refused = true;
  if (control_has(kit, YY_SLOT_HELLO, NULL)) {
    kit->diag.ignored_duplicate++;
    return YY_IGNORED_DUPLICATE;
  }
  return queue_hello(kit);
}

yy_result yy_try_resume(yy_kit *kit, uint32_t generation) {
  (void)generation;
  if (kit == NULL) return YY_ERR_INVALID;
  kit->resume_refused = true;
  return YY_ERR_NO_RESURRECTION;
}

static void note_rejected_generation(yy_kit *kit, uint32_t generation) {
  if (generation > kit->highest_rejected_generation) kit->highest_rejected_generation = generation;
}

static yy_result apply_hello_ok(yy_kit *kit, const yy_parsed *msg) {
  bool unproven;
  if (kit->suppress_late && kit->occupied) {
    note_rejected_generation(kit, msg->generation);
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->session_bound) {
    if (strcmp(kit->session_id, msg->session_id) == 0 && kit->bound_generation == msg->generation) {
      kit->diag.ignored_duplicate++;
      return YY_IGNORED_DUPLICATE;
    }
    note_rejected_generation(kit, msg->generation);
    return YY_ERR_CROSS_SESSION;
  }
  if (kit->occupied && !kit->offhook_announced) {
    note_rejected_generation(kit, msg->generation);
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (!kit->occupied) {
    kit->wire_connected = false;
    if (kit->call_completed || kit->require_fresh_session || kit->closed_generation != 0u) {
      note_rejected_generation(kit, msg->generation);
      return YY_ERR_NO_RESURRECTION;
    }
    return YY_ERR_NOT_OCCUPIED;
  }
  if (kit->highest_rejected_generation != 0u && msg->generation <= kit->highest_rejected_generation) {
    return YY_ERR_NO_RESURRECTION;
  }
  if (kit->require_fresh_session && kit->closed_generation != 0u && msg->generation <= kit->closed_generation) {
    return YY_ERR_NO_RESURRECTION;
  }
  /* Marker only. An unseen hello_ok still binds. The flag is not a refusal. */
  unproven = kit->unbound_close_pending;
  copy_text(kit->session_id, sizeof kit->session_id, msg->session_id);
  kit->bound_generation = msg->generation;
  kit->session_bound = true;
  kit->epoch_saw_bind = true;
  kit->require_fresh_session = false;
  kit->call_completed = false;
  kit->hello_correlation_unresolved = unproven;
  kit->wire_connected = false;
  return YY_OK;
}

static bool attempt_not_announced(const yy_kit *kit) {
  return kit->occupied && !kit->offhook_announced;
}

static yy_result apply_flow(yy_kit *kit, const yy_parsed *msg) {
  if (attempt_not_announced(kit)) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (!kit->occupied || kit->suppress_late || kit->require_fresh_session) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->flow_pinned) {
    if (strcmp(kit->flow_id, msg->id_a) == 0 && kit->flow_revision == msg->revision &&
        strcmp(kit->entry_step_id, msg->id_b) == 0 && strcmp(kit->entry_type, msg->token) == 0) {
      kit->diag.ignored_duplicate++;
      return YY_IGNORED_DUPLICATE;
    }
    kit->conflict_copy_shared = true;
    return YY_ERR_COPY_SHARED_UNRESOLVED;
  }
  copy_text(kit->flow_id, sizeof kit->flow_id, msg->id_a);
  copy_text(kit->entry_step_id, sizeof kit->entry_step_id, msg->id_b);
  copy_text(kit->entry_type, sizeof kit->entry_type, msg->token);
  kit->flow_revision = msg->revision;
  kit->flow_pinned = true;
  kit->inserted_greeting = false;
  kit->gathering = false;
  return YY_OK;
}

static yy_result apply_status(yy_kit *kit, const yy_parsed *msg) {
  if (attempt_not_announced(kit)) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->suppress_late || !kit->occupied) {
    if (kit->suppress_late || kit->call_completed) kit->diag.ignored_late++;
    kit->local_agent_ready = false;
    kit->call_answered = false;
    return (kit->suppress_late || kit->call_completed) ? YY_IGNORED_LATE : YY_OK;
  }
  kit->server_reported_agent_ready = msg->agent_ready;
  kit->local_agent_ready = false;
  kit->call_answered = false;
  (void)msg->token;
  return YY_OK;
}

static yy_result apply_audio(yy_kit *kit, const yy_parsed *msg) {
  if (attempt_not_announced(kit)) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (!kit->occupied || kit->suppress_late || kit->require_fresh_session) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (!kit->session_bound) return YY_ERR_NO_SESSION;
  return yy_media_accept_downlink(kit, msg->seq, msg->byte_length);
}

static bool ack_seen(const yy_kit *kit, const char *ref) {
  uint8_t i;
  for (i = 0u; i < kit->seen_ack_count; i++) {
    if (strcmp(kit->seen_ack[i], ref) == 0) return true;
  }
  return false;
}

static yy_result apply_ack(yy_kit *kit, const yy_parsed *msg) {
  if (attempt_not_announced(kit) || !kit->occupied || kit->suppress_late) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (ack_seen(kit, msg->id_a)) {
    kit->diag.ignored_duplicate++;
    return YY_IGNORED_DUPLICATE;
  }
  if (kit->seen_ack_count >= YY_ACK_SLOTS) {
    kit->diag.ack_cap++;
    return YY_ERR_ACK_CAP;
  }
  copy_text(kit->seen_ack[kit->seen_ack_count], YY_ID_MAX + 1u, msg->id_a);
  kit->seen_ack_count = (uint8_t)(kit->seen_ack_count + 1u);
  return YY_OK;
}

static yy_result apply_pong(yy_kit *kit, const yy_parsed *msg) {
  uint8_t i;
  for (i = 0u; i < kit->armed_ping_count; i++) {
    if (strcmp(kit->armed_ping[i], msg->id_a) != 0) continue;
    while (i + 1u < kit->armed_ping_count) {
      copy_text(kit->armed_ping[i], sizeof kit->armed_ping[i], kit->armed_ping[i + 1u]);
      i++;
    }
    kit->armed_ping_count = (uint8_t)(kit->armed_ping_count - 1u);
    kit->armed_ping[kit->armed_ping_count][0] = '\0';
    return YY_OK;
  }
  return YY_ERR_STALE;
}

static yy_result apply_server_hangup(yy_kit *kit, const yy_parsed *msg) {
  (void)msg;
  if (!kit->occupied || !kit->offhook_announced || kit->suppress_late) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  kit->suppress_late = true;
  kit->require_fresh_session = true;
  kit->server_session_closed = true;
  clear_ring(kit);
  abort_media(kit);
  if (kit->session_bound && kit->bound_generation > kit->closed_generation) {
    kit->closed_generation = kit->bound_generation;
  }
  kit->session_bound = false;
  kit->session_id[0] = '\0';
  kit->bound_generation = 0u;
  kit->hello_correlation_unresolved = false;
  return YY_OK;
}

static yy_result apply_error(yy_kit *kit, const yy_parsed *msg) {
  yy_result code;
  if (strcmp(msg->token, "unsupported") == 0) code = YY_ERR_UNSUPPORTED_CAPABILITY;
  else if (strcmp(msg->token, "stale_generation") == 0) code = YY_ERR_STALE;
  else if (strcmp(msg->token, "busy") == 0) code = YY_ERR_BUSY;
  else if (strcmp(msg->token, "unauthorized") == 0) code = YY_ERR_UNAUTHORIZED;
  else {
    kit->diag.rejected_malformed++;
    return YY_ERR_INVALID;
  }
  /* An error datagram has no generation. It must not drop queued control or end the epoch. */
  if (!kit->occupied || !kit->offhook_announced || kit->suppress_late) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  return code;
}

yy_result yy_ingest_server_json(yy_kit *kit, const char *json, size_t len) {
  yy_parsed msg;
  yy_result parsed;
  if (kit == NULL) return YY_ERR_INVALID;
  memset(&msg, 0, sizeof msg);
  parsed = yy_parse_server_message(json, len, &msg);
  if (parsed != YY_OK) {
    if (parsed == YY_ERR_UNSUPPORTED_MEDIA) kit->diag.rejected_media++;
    else kit->diag.rejected_malformed++;
    return parsed;
  }
  switch (msg.kind) {
    case YY_PARSED_HELLO_OK:
      return apply_hello_ok(kit, &msg);
    case YY_PARSED_FLOW:
      return apply_flow(kit, &msg);
    case YY_PARSED_STATUS:
      return apply_status(kit, &msg);
    case YY_PARSED_AUDIO_OUT:
      return apply_audio(kit, &msg);
    case YY_PARSED_ACK:
      return apply_ack(kit, &msg);
    case YY_PARSED_PONG:
      return apply_pong(kit, &msg);
    case YY_PARSED_SERVER_HANGUP:
      return apply_server_hangup(kit, &msg);
    case YY_PARSED_ERROR:
      return apply_error(kit, &msg);
    default:
      kit->diag.rejected_malformed++;
      return YY_ERR_INVALID;
  }
}

static void evict_oldest_armed_ping(yy_kit *kit) {
  uint8_t i;
  if (kit->armed_ping_count == 0u) return;
  for (i = 0u; i + 1u < kit->armed_ping_count; i++) {
    copy_text(kit->armed_ping[i], sizeof kit->armed_ping[i], kit->armed_ping[i + 1u]);
  }
  kit->armed_ping_count = (uint8_t)(kit->armed_ping_count - 1u);
  kit->armed_ping[kit->armed_ping_count][0] = '\0';
  kit->diag.ping_evicted++;
}

static void note_polled_slot(yy_kit *kit, const yy_slot *slot) {
  char nonce[YY_NONCE_MAX + 1u];
  if (slot->kind == YY_SLOT_OFFHOOK) kit->offhook_announced = true;
  if (slot->kind != YY_SLOT_PING) return;
  if (!copy_ping_nonce(slot->json, nonce, sizeof nonce)) {
    kit->diag.ping_nonce_unreadable++;
    return;
  }
  if (kit->armed_ping_count >= YY_CONTROL_SLOTS) evict_oldest_armed_ping(kit);
  copy_text(kit->armed_ping[kit->armed_ping_count], sizeof kit->armed_ping[0], nonce);
  kit->armed_ping_count = (uint8_t)(kit->armed_ping_count + 1u);
}

yy_result yy_poll_control(yy_kit *kit, yy_control_frame *out) {
  yy_slot *slot;
  if (kit == NULL || out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  if (kit->priority_count > 0u) {
    slot = &kit->priority[kit->priority_head];
    out->length = slot->length;
    memcpy(out->json, slot->json, slot->length);
    memset(slot, 0, sizeof *slot);
    kit->priority_head = (uint8_t)((kit->priority_head + 1u) % YY_PRIORITY_SLOTS);
    kit->priority_count = (uint8_t)(kit->priority_count - 1u);
    return YY_OK;
  }
  if (kit->control_count == 0u) return YY_EMPTY;
  slot = &kit->control[kit->control_head];
  out->length = slot->length;
  memcpy(out->json, slot->json, slot->length);
  note_polled_slot(kit, slot);
  memset(slot, 0, sizeof *slot);
  kit->control_head = (uint8_t)((kit->control_head + 1u) % YY_CONTROL_SLOTS);
  kit->control_count = (uint8_t)(kit->control_count - 1u);
  return YY_OK;
}

yy_result yy_ring_offer(yy_kit *kit, const char *ring_id) {
  if (kit == NULL || ring_id == NULL) return YY_ERR_INVALID;
  if (!yy_valid_public_id(ring_id)) return YY_ERR_INVALID;
  if (kit->occupied) return YY_ERR_BUSY;
  if (kit->ring_outstanding) {
    kit->conflict_ring_retry = true;
    return YY_ERR_RING_RETRY_UNRESOLVED;
  }
  copy_text(kit->ring_id, sizeof kit->ring_id, ring_id);
  kit->ring_outstanding = true;
  kit->ring_transport_delivered = false;
  kit->ring_adapter_actuated = false;
  kit->local_ringing = false;
  kit->call_answered = false;
  kit->adapter_reported_answer = false;
  kit->answer_report_rejected = false;
  return YY_OK;
}

yy_result yy_ring_note_transport_delivered(yy_kit *kit, const char *ring_id) {
  if (kit == NULL || ring_id == NULL) return YY_ERR_INVALID;
  if (!same_ring(kit, ring_id)) {
    if (!kit->suppress_late) return YY_ERR_RING_NOT_OFFERED;
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  kit->ring_transport_delivered = true;
  kit->local_ringing = false;
  kit->call_answered = false;
  return YY_OK;
}

yy_result yy_ring_apply_adapter(yy_kit *kit, const char *ring_id) {
  bool actuated;
  if (kit == NULL || ring_id == NULL) return YY_ERR_INVALID;
  if (!same_ring(kit, ring_id)) {
    if (!kit->suppress_late) return YY_ERR_RING_NOT_OFFERED;
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->ringer == NULL || !kit->ringer->present || kit->ringer->try_actuate == NULL) {
    kit->local_ringing = false;
    kit->call_answered = false;
    return YY_ERR_ADAPTER_ABSENT;
  }
  actuated = kit->ringer->try_actuate(kit->ringer->ctx, ring_id);
  kit->ring_adapter_actuated = actuated;
  kit->local_ringing = actuated;
  kit->call_answered = false;
  if (actuated && kit->ringer->observe_answered != NULL && kit->ringer->observe_answered(kit->ringer->ctx, ring_id)) {
    kit->adapter_reported_answer = true;
    kit->answer_report_rejected = true;
    kit->conflict_ring_answer = true;
    kit->call_answered = false;
    return YY_ERR_RING_ANSWER_UNRESOLVED;
  }
  return YY_OK;
}

yy_result yy_ring_withdraw(yy_kit *kit, const char *ring_id) {
  if (kit == NULL || ring_id == NULL) return YY_ERR_INVALID;
  if (!same_ring(kit, ring_id)) {
    if (!kit->suppress_late) return YY_ERR_RING_NOT_OFFERED;
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  clear_ring(kit);
  return YY_OK;
}

yy_result yy_ring_retry(yy_kit *kit) {
  if (kit == NULL) return YY_ERR_INVALID;
  kit->conflict_ring_retry = true;
  return YY_ERR_RING_RETRY_UNRESOLVED;
}

yy_result yy_choose_ring_target(yy_kit *kit) {
  if (kit == NULL) return YY_ERR_INVALID;
  kit->conflict_ring_retry = true;
  return YY_ERR_RING_RETRY_UNRESOLVED;
}

yy_result yy_platform_emergency_attempt(yy_kit *kit) {
  if (kit == NULL) return YY_ERR_INVALID;
  kit->diag.emergency_refused++;
  if (kit->event_no911) return YY_ERR_EVENT_NO911;
  return YY_ERR_EMERGENCY_NOT_PROVISIONED;
}

yy_result yy_propose_save_or_apply(yy_kit *kit, uint32_t new_revision) {
  (void)new_revision;
  if (kit == NULL) return YY_ERR_INVALID;
  kit->conflict_save_apply = true;
  return YY_ERR_SAVE_APPLY_UNRESOLVED;
}

yy_result yy_note_provider_barge_in(yy_kit *kit) {
  if (kit == NULL) return YY_ERR_INVALID;
  return YY_ERR_UNSUPPORTED_CAPABILITY;
}

bool yy_sample_conversion_implemented(void) { return false; }
bool yy_playback_implemented(void) { return false; }
bool yy_live_socket_implemented(void) { return false; }
bool yy_emergency_ready(void) { return false; }
bool yy_hardware_ready(void) { return false; }
bool yy_six_kit_ready(void) { return false; }
bool yy_deployed(void) { return false; }
bool yy_live_provider_proof(void) { return false; }
bool yy_firmware_records_audio(void) { return false; }
bool yy_firmware_exports_transcripts(void) { return false; }
bool yy_firmware_uses_nand(void) { return false; }
bool yy_public_ai_opt_in(void) { return false; }
uint32_t yy_core_heap_calls(void) { return 0u; }

_Static_assert(YY_UPLINK_FRAME_MAX == 3200u, "device audio_in cap");
_Static_assert(YY_JSON_MAX == 2048u, "control json cap");
_Static_assert(YY_LEGACY_RELAY_HEADER_BYTES + YY_LEGACY_RELAY_PAYLOAD_BYTES == YY_LEGACY_RELAY_FRAME_BYTES,
               "reported relay split");
_Static_assert(sizeof(yy_kit) <= YY_HOST_CONTROL_STRUCT_REGRESSION_CAP, "control struct grew");
_Static_assert(sizeof(yy_media_region) > sizeof(yy_kit), "audio payloads must stay out of the control struct");
