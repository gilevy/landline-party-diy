#include "yy_r7.h"

#include "internal.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

/*
 * Contract v0.2 revision 7 device link. See include/yy_r7.h.
 *
 * Admission is by correlators only. A hello_ok binds when its intentId, socketEpoch, serverEpoch, and connectionId
 * are the live attempt's. The wire generation never decides admission; the v0 core is handed a local monotonic bind
 * count instead, so an unadmitted hello cannot move a floor and a server whose generation restarts still binds.
 */

/* The widest server datagram is `error` with 13 keys. */
#define YY_R7_OBJECT_FIELDS 14u
#define ROTARY_PROBE "yy_rotary_v1"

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

static bool one_of(const char *value, const char *const *choices, size_t count) {
  size_t i;
  for (i = 0u; i < count; i++) {
    if (strcmp(value, choices[i]) == 0) return true;
  }
  return false;
}

static bool in_list(const char *key, const char *const *keys, size_t count) { return one_of(key, keys, count); }

/* Every key must be listed, and every required key must be present. An unlisted forbidden claim is untrusted. */
static yy_result check_keys(const yy_object *object, const char *const *required, size_t required_count,
                            const char *const *optional, size_t optional_count) {
  size_t i;
  bool invalid = false;
  for (i = 0u; i < object->count; i++) {
    const char *key = object->fields[i].key;
    if (in_list(key, required, required_count) || in_list(key, optional, optional_count)) continue;
    if (yy_json_forbidden_key(key)) return YY_ERR_UNTRUSTED;
    invalid = true;
  }
  if (invalid) return YY_ERR_INVALID;
  for (i = 0u; i < required_count; i++) {
    if (yy_json_find(object, required[i]) == NULL) return YY_ERR_INVALID;
  }
  return YY_OK;
}

static bool valid_nonce(const char *value) {
  size_t n;
  for (n = 0u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (!ok || n >= YY_NONCE_MAX) return false;
  }
  return n >= 1u;
}

/* Session and connection ids are opaque server tokens: letters, digits, and '-'. A connection id may be empty. */
static bool valid_opaque(const char *value, bool allow_empty) {
  size_t n;
  for (n = 0u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-';
    if (!ok || n >= YY_SESSION_MAX) return false;
  }
  return allow_empty || n >= 1u;
}

static yy_result need_u32(const yy_object *object, const char *key, uint32_t min, uint32_t *out) {
  const yy_field *field = yy_json_find(object, key);
  if (field == NULL || field->kind != YY_VAL_U32 || field->u32 < min) return YY_ERR_INVALID;
  *out = field->u32;
  return YY_OK;
}

static yy_result need_str(const yy_object *object, const char *key, char *dest, size_t cap) {
  const yy_field *field = yy_json_find(object, key);
  size_t n;
  if (field == NULL || field->kind != YY_VAL_STR) return YY_ERR_INVALID;
  n = strlen(field->str);
  if (n >= cap) return YY_ERR_TOO_LARGE;
  memcpy(dest, field->str, n + 1u);
  return YY_OK;
}

/* Absent or null leaves `*present` false. Any other kind than `want` is invalid. */
static yy_result optional_u32(const yy_object *object, const char *key, uint32_t min, uint32_t *out, bool *present) {
  const yy_field *field = yy_json_find(object, key);
  *present = false;
  if (field == NULL || field->kind == YY_VAL_NULL) return YY_OK;
  if (field->kind != YY_VAL_U32 || field->u32 < min) return YY_ERR_INVALID;
  *out = field->u32;
  *present = true;
  return YY_OK;
}

static yy_result optional_str(const yy_object *object, const char *key, char *dest, size_t cap, bool *present) {
  const yy_field *field = yy_json_find(object, key);
  *present = false;
  if (field == NULL || field->kind == YY_VAL_NULL) return YY_OK;
  if (need_str(object, key, dest, cap) != YY_OK) return YY_ERR_INVALID;
  *present = true;
  return YY_OK;
}

/* serverEpoch and connectionId, required. */
static yy_result need_connection(const yy_object *object, yy_r7_msg *out) {
  if (need_u32(object, "serverEpoch", 0u, &out->server_epoch) != YY_OK) return YY_ERR_INVALID;
  if (need_str(object, "connectionId", out->connection_id, sizeof out->connection_id) != YY_OK) return YY_ERR_INVALID;
  if (!valid_opaque(out->connection_id, true)) return YY_ERR_INVALID;
  out->has_connection = true;
  return YY_OK;
}

static yy_result done(yy_r7_msg *out, yy_r7_kind kind) {
  out->kind = kind;
  return YY_OK;
}

#define KEYS(...) ((const char *const[]){__VA_ARGS__})
#define COUNT(...) (sizeof((const char *const[]){__VA_ARGS__}) / sizeof(const char *))
#define CHECK(object, required, optional) \
  do { \
    yy_result keys_result = check_keys((object), required, optional); \
    if (keys_result != YY_OK) return keys_result; \
  } while (0)
#define REQ(...) KEYS(__VA_ARGS__), COUNT(__VA_ARGS__)
#define NO_OPTIONAL NULL, 0u
#define TRY(expr) \
  do { \
    if ((expr) != YY_OK) return YY_ERR_INVALID; \
  } while (0)

yy_result yy_r7_parse_server(const char *json, size_t len, yy_r7_msg *out) {
  yy_object object;
  yy_field storage[YY_R7_OBJECT_FIELDS];
  yy_result result;
  const yy_field *version;
  const yy_field *type_field;
  const char *type;
  if (out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  result = yy_json_parse_object(json, len, &object, storage, YY_R7_OBJECT_FIELDS, true);
  if (result != YY_OK) return result;
  version = yy_json_find(&object, "v");
  type_field = yy_json_find(&object, "type");
  if (version == NULL || version->kind != YY_VAL_U32) return YY_ERR_INVALID;
  if (version->u32 != 0u) return YY_ERR_UNSUPPORTED_VERSION;
  if (type_field == NULL || type_field->kind != YY_VAL_STR) return YY_ERR_INVALID;
  type = type_field->str;

  if (strcmp(type, "socket_ready") == 0) {
    CHECK(&object, REQ("v", "type", "connectionId", "serverEpoch", "socketEpoch"), NO_OPTIONAL);
    TRY(need_connection(&object, out));
    if (out->connection_id[0] == '\0') return YY_ERR_INVALID;
    TRY(need_u32(&object, "socketEpoch", 1u, &out->socket_epoch));
    out->has_socket_epoch = true;
    return done(out, YY_R7_SOCKET_READY);
  }

  if (strcmp(type, "hello_ok") == 0) {
    CHECK(&object, REQ("v", "type", "sessionId", "generation", "intentId", "socketEpoch", "serverEpoch", "connectionId"),
          NO_OPTIONAL);
    TRY(need_str(&object, "sessionId", out->session_id, sizeof out->session_id));
    if (!valid_opaque(out->session_id, false)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "generation", 1u, &out->generation));
    TRY(need_str(&object, "intentId", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "socketEpoch", 1u, &out->socket_epoch));
    TRY(need_connection(&object, out));
    out->has_session = true;
    out->has_generation = true;
    out->has_intent = true;
    out->has_socket_epoch = true;
    return done(out, YY_R7_HELLO_OK);
  }

  if (strcmp(type, "flow_assigned") == 0) {
    CHECK(&object, REQ("v", "type", "flowId", "revision", "entryStepId", "entryType"), NO_OPTIONAL);
    TRY(need_str(&object, "flowId", out->id_a, sizeof out->id_a));
    TRY(need_str(&object, "entryStepId", out->id_b, sizeof out->id_b));
    TRY(need_str(&object, "entryType", out->token, sizeof out->token));
    if (!yy_valid_public_id(out->id_a) || !yy_valid_public_id(out->id_b)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "revision", 1u, &out->revision));
    if (strcmp(out->token, "agent") != 0) return YY_ERR_UNSUPPORTED_CAPABILITY;
    return done(out, YY_R7_FLOW);
  }

  if (strcmp(type, "status") == 0) {
    const yy_field *ready;
    CHECK(&object, REQ("v", "type", "status", "agentReady"), NO_OPTIONAL);
    TRY(need_str(&object, "status", out->token, sizeof out->token));
    if (!one_of(out->token, REQ("unknown", "offline", "idle", "ringing", "in_call"))) return YY_ERR_INVALID;
    ready = yy_json_find(&object, "agentReady");
    if (ready == NULL || ready->kind != YY_VAL_BOOL) return YY_ERR_INVALID;
    out->agent_ready = ready->boolean;
    return done(out, YY_R7_STATUS);
  }

  if (strcmp(type, "audio_out") == 0) {
    CHECK(&object, REQ("v", "type", "seq", "format", "byteLength"), NO_OPTIONAL);
    TRY(need_str(&object, "format", out->token, sizeof out->token));
    if (strcmp(out->token, "pcm_s16le_24000") != 0) return YY_ERR_UNSUPPORTED_MEDIA;
    TRY(need_u32(&object, "seq", 0u, &out->seq));
    TRY(need_u32(&object, "byteLength", 0u, &out->byte_length));
    if (out->byte_length < 1u || out->byte_length > YY_DOWNLINK_FRAME_MAX) return YY_ERR_TOO_LARGE;
    if ((out->byte_length % 2u) != 0u) return YY_ERR_UNSUPPORTED_MEDIA;
    out->has_seq = true;
    return done(out, YY_R7_AUDIO_OUT);
  }

  if (strcmp(type, "ack") == 0) {
    CHECK(&object, REQ("v", "type", "ref"), REQ("seq", "generation", "sessionId", "socketEpoch", "serverEpoch", "connectionId"));
    TRY(need_str(&object, "ref", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    TRY(optional_u32(&object, "seq", 0u, &out->seq, &out->has_seq));
    TRY(optional_u32(&object, "generation", 1u, &out->generation, &out->has_generation));
    TRY(optional_str(&object, "sessionId", out->session_id, sizeof out->session_id, &out->has_session));
    TRY(optional_u32(&object, "socketEpoch", 1u, &out->socket_epoch, &out->has_socket_epoch));
    if (yy_json_find(&object, "serverEpoch") != NULL || yy_json_find(&object, "connectionId") != NULL) {
      TRY(need_connection(&object, out));
    }
    return done(out, YY_R7_ACK);
  }

  if (strcmp(type, "pong") == 0) {
    const yy_field *rotary = yy_json_find(&object, "rotary");
    CHECK(&object, REQ("v", "type", "nonce", "connectionId", "socketEpoch", "serverEpoch"), REQ("rotary"));
    TRY(need_str(&object, "nonce", out->id_a, sizeof out->id_a));
    if (!valid_nonce(out->id_a)) return YY_ERR_INVALID;
    if (rotary != NULL) {
      if (strcmp(out->id_a, ROTARY_PROBE) != 0 || rotary->kind != YY_VAL_BOOL) return YY_ERR_INVALID;
      out->rotary = rotary->boolean;
    }
    TRY(need_u32(&object, "socketEpoch", 1u, &out->socket_epoch));
    TRY(need_connection(&object, out));
    out->has_nonce = true;
    out->has_socket_epoch = true;
    return done(out, YY_R7_PONG);
  }

  if (strcmp(type, "hangup") == 0) {
    char scope[16];
    CHECK(&object,
          REQ("v", "type", "reason", "cause", "scope", "generation", "sessionId", "serverEpoch", "connectionId", "socketEpoch",
              "nextSocketEpoch"),
          NO_OPTIONAL);
    TRY(need_str(&object, "reason", out->token, sizeof out->token));
    if (!one_of(out->token, REQ("local", "provider_failure", "policy"))) return YY_ERR_INVALID;
    TRY(need_str(&object, "cause", out->token_b, sizeof out->token_b));
    if (!one_of(out->token_b, REQ("hook", "cancel", "server"))) return YY_ERR_INVALID;
    TRY(need_str(&object, "scope", scope, sizeof scope));
    if (strcmp(scope, "session") != 0) return YY_ERR_INVALID;
    TRY(need_u32(&object, "generation", 1u, &out->generation));
    TRY(need_str(&object, "sessionId", out->session_id, sizeof out->session_id));
    if (!valid_opaque(out->session_id, false)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "socketEpoch", 1u, &out->socket_epoch));
    TRY(need_u32(&object, "nextSocketEpoch", 1u, &out->next_socket_epoch));
    TRY(need_connection(&object, out));
    out->has_generation = true;
    out->has_session = true;
    out->has_socket_epoch = true;
    return done(out, YY_R7_HANGUP);
  }

  if (strcmp(type, "attempt_closed") == 0) {
    CHECK(&object, REQ("v", "type", "intentId", "socketEpoch", "nextSocketEpoch", "serverEpoch", "connectionId", "reason"),
          NO_OPTIONAL);
    TRY(need_str(&object, "intentId", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "socketEpoch", 1u, &out->socket_epoch));
    TRY(need_u32(&object, "nextSocketEpoch", 1u, &out->next_socket_epoch));
    TRY(need_connection(&object, out));
    TRY(need_str(&object, "reason", out->token, sizeof out->token));
    if (!one_of(out->token, REQ("local", "refused"))) return YY_ERR_INVALID;
    out->has_intent = true;
    out->has_socket_epoch = true;
    return done(out, YY_R7_ATTEMPT_CLOSED);
  }

  if (strcmp(type, "ring_clear") == 0) {
    CHECK(&object, REQ("v", "type", "ringId"), NO_OPTIONAL);
    TRY(need_str(&object, "ringId", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    return done(out, YY_R7_RING_CLEAR);
  }

  if (strcmp(type, "ring") == 0) {
    const yy_field *deadline;
    CHECK(&object, REQ("v", "type", "ringId", "deadline"), NO_OPTIONAL);
    TRY(need_str(&object, "ringId", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    deadline = yy_json_find(&object, "deadline");
    if (deadline == NULL || (deadline->kind != YY_VAL_U32 && deadline->kind != YY_VAL_U64)) return YY_ERR_INVALID;
    out->deadline_ms = deadline->u64;
    return done(out, YY_R7_RING);
  }

  if (strcmp(type, "ring_cancel") == 0) {
    CHECK(&object, REQ("v", "type", "ringId", "reason"), NO_OPTIONAL);
    TRY(need_str(&object, "ringId", out->id_a, sizeof out->id_a));
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    TRY(need_str(&object, "reason", out->token, sizeof out->token));
    if (!one_of(out->token, REQ("no_answer", "answered_elsewhere", "cancelled"))) return YY_ERR_INVALID;
    return done(out, YY_R7_RING_CANCEL);
  }

  if (strcmp(type, "error") == 0) {
    const yy_field *terminal;
    CHECK(&object,
          REQ("v", "type", "error", "scope", "terminal", "generation", "sessionId", "intentId", "socketEpoch", "serverEpoch",
              "connectionId"),
          REQ("nonce", "expectedSeq"));
    TRY(need_str(&object, "error", out->token, sizeof out->token));
    /* An unknown error string is never treated as success. */
    if (!one_of(out->token,
                REQ("unauthorized", "busy", "stale_generation", "unsupported", "rate_limited", "opt_in_required",
                    "not_configured", "provider_unavailable", "provider_auth_failed", "backpressure", "payload_too_large",
                    "not_found", "audience_refused", "duration_exceeded", "seq_exhausted", "directory_unavailable"))) {
      return YY_ERR_INVALID;
    }
    TRY(need_str(&object, "scope", out->token_b, sizeof out->token_b));
    if (!one_of(out->token_b, REQ("attempt", "session", "connection"))) return YY_ERR_INVALID;
    terminal = yy_json_find(&object, "terminal");
    if (terminal == NULL || terminal->kind != YY_VAL_BOOL) return YY_ERR_INVALID;
    out->terminal = terminal->boolean;
    TRY(optional_u32(&object, "generation", 1u, &out->generation, &out->has_generation));
    TRY(optional_str(&object, "sessionId", out->session_id, sizeof out->session_id, &out->has_session));
    TRY(optional_str(&object, "intentId", out->id_a, sizeof out->id_a, &out->has_intent));
    TRY(optional_u32(&object, "socketEpoch", 1u, &out->socket_epoch, &out->has_socket_epoch));
    TRY(need_u32(&object, "serverEpoch", 0u, &out->server_epoch));
    TRY(optional_str(&object, "connectionId", out->connection_id, sizeof out->connection_id, &out->has_connection));
    TRY(optional_str(&object, "nonce", out->id_b, sizeof out->id_b, &out->has_nonce));
    if (out->has_nonce && !valid_nonce(out->id_b)) return YY_ERR_INVALID;
    TRY(optional_u32(&object, "expectedSeq", 0u, &out->expected_seq, &out->has_expected_seq));
    return done(out, YY_R7_ERROR);
  }

  if (strcmp(type, "kit_info_ok") == 0) {
    CHECK(&object, REQ("v", "type", "firmwareVersion"), NO_OPTIONAL);
    TRY(need_str(&object, "firmwareVersion", out->version, sizeof out->version));
    if (!yy_ota_version_valid(out->version)) return YY_ERR_INVALID;
    return done(out, YY_R7_KIT_INFO_OK);
  }

  if (strcmp(type, "firmware_offer") == 0) {
    CHECK(&object, REQ("v", "type", "version", "sizeBytes"), NO_OPTIONAL);
    TRY(need_str(&object, "version", out->version, sizeof out->version));
    if (!yy_ota_version_valid(out->version)) return YY_ERR_INVALID;
    TRY(need_u32(&object, "sizeBytes", 1u, &out->byte_length));
    return done(out, YY_R7_FIRMWARE_OFFER);
  }

  if (strcmp(type, "audio_settings") == 0) {
    CHECK(&object, REQ("v", "type", "roomFilter"), NO_OPTIONAL);
    TRY(need_u32(&object, "roomFilter", 0u, &out->byte_length));
    if (out->byte_length > 100u) return YY_ERR_INVALID;
    return done(out, YY_R7_AUDIO_SETTINGS);
  }

  /* playback_clear and any other type stay unsupported until a parser and a playout path exist. */
  return YY_ERR_INVALID;
}

/* ---- link ---- */

static void close_confirmed(yy_r7_link *link);
static void start_resync(yy_r7_link *link);
static yy_result credit_ack(yy_r7_link *link, uint32_t seq, uint32_t generation);

void yy_r7_init(yy_r7_link *link, yy_kit *kit) {
  if (link == NULL) return;
  memset(link, 0, sizeof *link);
  link->kit = kit;
  link->room_filter = -1;
}

static void reset_connection(yy_r7_link *link) {
  link->need_hello = false;
  link->hello_sent = false;
  link->need_kit_info = false;
  link->kit_info_sent = false;
  link->socket_ready = false;
  link->need_rotary_probe = false;
  link->rotary_supported = false;
  link->admitted = false;
  link->attempt_active = false;
  link->attempt_bound = false;
  if (link->digits) yy_digit_flush(link->digits);
  link->awaiting_close = false;
  link->resync_pending = false;
  link->unscoped_pending = 0u;
  link->wait_ms = 0u;
  link->held = false;
  link->server_epoch = 0u;
  link->socket_epoch = 0u;
  link->attempt_epoch = 0u;
  link->closing_epoch = 0u;
  link->wire_generation = 0u;
  link->connection_id[0] = '\0';
  link->attempt_intent[0] = '\0';
  link->wire_session[0] = '\0';
  memset(link->own, 0, sizeof link->own);
  link->own_head = 0u;
  link->own_count = 0u;
}

static void end_attempt(yy_r7_link *link) {
  link->attempt_active = false;
  link->attempt_bound = false;
  if (link->digits) yy_digit_flush(link->digits);
  link->wire_generation = 0u;
  link->wire_session[0] = '\0';
  link->attempt_intent[0] = '\0';
}

static yy_result queue_own(yy_r7_link *link, const char *json) {
  size_t len = strlen(json);
  yy_r7_frame *slot;
  if (len == 0u || len >= YY_R7_FRAME_BYTES) return YY_ERR_TOO_LARGE;
  if (link->own_count >= YY_R7_OWN_SLOTS) {
    link->diag.own_backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  slot = &link->own[(uint8_t)((link->own_head + link->own_count) % YY_R7_OWN_SLOTS)];
  memset(slot, 0, sizeof *slot);
  memcpy(slot->json, json, len);
  slot->length = (uint16_t)len;
  link->own_count = (uint8_t)(link->own_count + 1u);
  return YY_OK;
}

yy_result yy_r7_set_firmware_version(yy_r7_link *link, const char *version) {
  if (link == NULL || version == NULL || !yy_ota_version_valid(version)) return YY_ERR_INVALID;
  copy_text(link->firmware_version, sizeof link->firmware_version, version);
  return YY_OK;
}

yy_ota_action yy_r7_ota_step(yy_r7_link *link, bool offhook, bool ringing, uint32_t elapsed_ms) {
  bool idle;
  if (link == NULL || link->kit == NULL) return YY_OTA_DO_NOTHING;
  idle = !offhook && !ringing && !link->attempt_active && !link->awaiting_close && !link->held &&
         !link->kit->ring_outstanding && !yy_occupied(link->kit);
  return yy_ota_step(&link->ota, idle, elapsed_ms);
}

yy_result yy_r7_connected(yy_r7_link *link) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  reset_connection(link);
  link->transport_up = true;
  link->need_hello = true;
  link->need_kit_info = link->firmware_version[0] != '\0';
  return YY_OK;
}

yy_result yy_r7_disconnected(yy_r7_link *link) {
  yy_result lost;
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  /* A dropped socket ends the call and any ring on the kit. Nothing resumes: the next off-hook is a new attempt. */
  lost = yy_link_lost(link->kit);
  reset_connection(link);
  link->transport_up = false;
  return lost;
}

yy_result yy_r7_offhook(yy_r7_link *link, const char *intent_id) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  if (intent_id == NULL || !yy_valid_public_id(intent_id)) return YY_ERR_INVALID;
  if (link->kit->ring_outstanding && !yy_occupied(link->kit)) {
    /* First off-hook answers. The kit stops its own ringer; the server sends no ring_cancel to the answering kit. */
    char ring_id[YY_ID_MAX + 1u];
    copy_text(ring_id, sizeof ring_id, link->kit->ring_id);
    if (yy_ring_withdraw(link->kit, ring_id) == YY_OK) link->diag.rings_withdrawn++;
  }
  return yy_local_offhook(link->kit, intent_id);
}

yy_result yy_r7_onhook(yy_r7_link *link) {
  bool ring_only;
  yy_result result;
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  ring_only = link->kit->ring_outstanding && !yy_occupied(link->kit);
  result = yy_local_hangup(link->kit);
  if (result != YY_OK) return result;
  if (link->held && !yy_occupied(link->kit)) link->held = false;
  if (ring_only) {
    link->diag.rings_withdrawn++;
    /* Hook-down while only ringing. The server answers this unscoped hangup with ring_clear, not a call hangup. */
    if (link->transport_up && link->hello_sent) {
      yy_result queued = queue_own(link, "{\"v\":0,\"type\":\"hangup\"}");
      if (queued == YY_OK && link->unscoped_pending < 255u) link->unscoped_pending++;
      return queued;
    }
  }
  return YY_OK;
}

yy_result yy_r7_cancel(yy_r7_link *link) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  return yy_local_cancel(link->kit);
}

yy_result yy_r7_ping(yy_r7_link *link, const char *nonce) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  return yy_local_ping(link->kit, nonce);
}

static yy_result emit(yy_r7_frame *out, const char *json) {
  size_t len = strlen(json);
  if (len == 0u || len >= YY_R7_FRAME_BYTES) return YY_ERR_TOO_LARGE;
  memset(out, 0, sizeof *out);
  memcpy(out->json, json, len);
  out->length = (uint16_t)len;
  return YY_OK;
}

/* `{...}` from the core with `,"socketEpoch":N}` in place of the closing brace. */
static yy_result emit_scoped(yy_r7_frame *out, const yy_control_frame *frame, uint32_t epoch) {
  char json[YY_R7_FRAME_BYTES];
  int wrote;
  if (frame->length < 2u || frame->json[frame->length - 1u] != '}') return YY_ERR_INVALID;
  wrote = snprintf(json, sizeof json, "%.*s,\"socketEpoch\":%" PRIu32 "}", (int)(frame->length - 1u), frame->json, epoch);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return emit(out, json);
}

_Static_assert(YY_CONTROL_SLOT_BYTES + sizeof(",\"socketEpoch\":4294967295}") <= YY_R7_FRAME_BYTES, "scoped frame fits");

yy_result yy_r7_poll(yy_r7_link *link, yy_r7_frame *out) {
  int guard;
  if (link == NULL || link->kit == NULL || out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  if (!link->transport_up) return YY_EMPTY;
  if (link->need_hello) {
    char json[YY_R7_FRAME_BYTES];
    int wrote = snprintf(json, sizeof json,
                         "{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":%" PRIu32 ",\"contractRevision\":%u}",
                         link->kit->credential_generation, YY_R7_CONTRACT_REVISION);
    if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
    link->need_hello = false;
    link->hello_sent = true;
    return emit(out, json);
  }
  if (link->need_kit_info) {
    char json[YY_R7_FRAME_BYTES];
    int wrote = snprintf(json, sizeof json, "{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"%s\"}", link->firmware_version);
    if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
    link->need_kit_info = false;
    link->kit_info_sent = true;
    return emit(out, json);
  }
  if (link->own_count == 0u && link->firmware_version[0] != '\0') {
    /* An update's progress, after this connection's kit_info. Latest only; nothing else waits behind it. */
    char json[YY_OTA_STATUS_BYTES];
    if (yy_ota_take_status(&link->ota, json, sizeof json)) return emit(out, json);
  }
  if (link->own_count > 0u) {
    *out = link->own[link->own_head];
    memset(&link->own[link->own_head], 0, sizeof link->own[0]);
    link->own_head = (uint8_t)((link->own_head + 1u) % YY_R7_OWN_SLOTS);
    link->own_count = (uint8_t)(link->own_count - 1u);
    return YY_OK;
  }
  /* Keep the capability probe outside the bounded ack queue. */
  if (link->need_rotary_probe) {
    link->need_rotary_probe = false;
    return emit(out, "{\"v\":0,\"type\":\"ping\",\"nonce\":\"" ROTARY_PROBE "\"}");
  }
  if (link->attempt_bound && link->digits && link->rotary_supported) {
    char digit = yy_digit_pop(link->digits);
    if (digit) {
      char json[YY_R7_FRAME_BYTES];
      (void)snprintf(json, sizeof json, "{\"v\":0,\"type\":\"digit\",\"digit\":\"%c\"}", digit);
      return emit(out, json);
    }
  }
  /* Bounded: every pass either returns or consumes one core frame, and the core holds at most nine. */
  for (guard = 0; guard < (int)(YY_CONTROL_SLOTS + YY_PRIORITY_SLOTS + 2u); guard++) {
    yy_control_frame frame;
    yy_parsed parsed;
    if (link->held) {
      /* A hook-down or cancel queued behind a held offhook ends that attempt before the server ever saw it. */
      if (link->kit->priority_count > 0u || !yy_occupied(link->kit)) {
        link->held = false;
        continue;
      }
      if (!link->socket_ready || link->awaiting_close || link->resync_pending) return YY_EMPTY;
      frame = link->held_frame;
      link->held = false;
    } else {
      yy_result polled = yy_poll_control(link->kit, &frame);
      if (polled != YY_OK) return polled;
    }
    if (yy_parse_device_message(frame.json, frame.length, &parsed) != YY_OK) continue;
    switch (parsed.kind) {
      case YY_PARSED_HELLO:
        /* The link sends one revision 7 hello per connection. The core's per-off-hook v0 hello is not forwarded. */
        continue;
      case YY_PARSED_OFFHOOK:
        if (!link->socket_ready || link->awaiting_close || link->resync_pending) {
          link->held_frame = frame;
          link->held = true;
          return YY_EMPTY;
        }
        link->attempt_active = true;
        link->attempt_bound = false;
        if (link->digits) yy_digit_flush(link->digits);
        link->attempt_epoch = link->socket_epoch;
        copy_text(link->attempt_intent, sizeof link->attempt_intent, parsed.id_a);
        return emit_scoped(out, &frame, link->attempt_epoch);
      case YY_PARSED_DEVICE_HANGUP:
      case YY_PARSED_CANCEL: {
        uint32_t epoch = link->attempt_epoch;
        /* The server already closed this attempt (refused, or its own hangup). There is nothing left to end there. */
        if (!link->attempt_active) continue;
        end_attempt(link);
        link->awaiting_close = true;
        link->closing_epoch = epoch;
        link->wait_ms = 0u;
        return emit_scoped(out, &frame, epoch);
      }
      default:
        return emit(out, frame.json);
    }
  }
  return YY_EMPTY;
}

static bool same_connection(const yy_r7_link *link, const yy_r7_msg *msg) {
  return link->socket_ready && msg->has_connection && msg->connection_id[0] != '\0' &&
         msg->server_epoch == link->server_epoch && strcmp(msg->connection_id, link->connection_id) == 0;
}

static void adopt_next_epoch(yy_r7_link *link, uint32_t next) {
  if (next > link->socket_epoch) link->socket_epoch = next;
}

static yy_result feed_core(yy_r7_link *link, const char *json) {
  return yy_ingest_server_json(link->kit, json, strlen(json));
}

static yy_result core_hangup(yy_r7_link *link, const char *reason) {
  char json[64];
  int wrote = snprintf(json, sizeof json, "{\"v\":0,\"type\":\"hangup\",\"reason\":\"%s\"}", reason);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return feed_core(link, json);
}

static yy_result retire_nonce(yy_r7_link *link, const char *nonce) {
  char json[YY_R7_FRAME_BYTES];
  int wrote = snprintf(json, sizeof json, "{\"v\":0,\"type\":\"pong\",\"nonce\":\"%s\"}", nonce);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  return feed_core(link, json);
}

static yy_result on_socket_ready(yy_r7_link *link, const yy_r7_msg *msg) {
  bool same = link->socket_ready && strcmp(link->connection_id, msg->connection_id) == 0 &&
              link->server_epoch == msg->server_epoch;
  if (!link->hello_sent) return YY_IGNORED_LATE;
  if (same) {
    /* Idempotent repeat after the server rebuilt its link memory. It never moves the epoch backwards. */
    adopt_next_epoch(link, msg->socket_epoch);
    return YY_IGNORED_DUPLICATE;
  }
  /* A new authenticated connectionId is the reset. Anything from the previous connection is stale from here on. */
  end_attempt(link);
  link->awaiting_close = false;
  copy_text(link->connection_id, sizeof link->connection_id, msg->connection_id);
  link->server_epoch = msg->server_epoch;
  link->socket_epoch = msg->socket_epoch;
  link->socket_ready = true;
  /* Older Workers return an ordinary pong. Never extend hello or send digits
     until this connection has explicitly advertised support. */
  link->rotary_supported = false;
  link->need_rotary_probe = link->digits != NULL;
  return YY_OK;
}

static yy_result on_hello_ok(yy_r7_link *link, const yy_r7_msg *msg) {
  char json[YY_R7_FRAME_BYTES];
  int wrote;
  yy_result bound;
  bool matches = link->attempt_active && same_connection(link, msg) && msg->socket_epoch == link->attempt_epoch &&
                 strcmp(msg->id_a, link->attempt_intent) == 0;
  if (!matches) {
    link->diag.hello_rejected++;
    return YY_ERR_STALE;
  }
  if (link->attempt_bound) {
    if (msg->generation == link->wire_generation && strcmp(msg->session_id, link->wire_session) == 0) {
      return YY_IGNORED_DUPLICATE;
    }
    link->diag.hello_rejected++;
    return YY_ERR_CROSS_SESSION;
  }
  /*
   * A fresh number on every feed, accepted or not. The core records a refused generation as a floor (for example
   * when this hello_ok crosses a hook-down that has not been polled yet); reusing the number would turn that one
   * refusal into a refusal of every later bind.
   */
  link->core_generation++;
  wrote = snprintf(json, sizeof json, "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"%s\",\"generation\":%" PRIu32 "}",
                   msg->session_id, link->core_generation);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  bound = feed_core(link, json);
  if (bound != YY_OK) return bound;
  if (link->digits) yy_digit_flush(link->digits);
  link->attempt_bound = true;
  link->wire_generation = msg->generation;
  copy_text(link->wire_session, sizeof link->wire_session, msg->session_id);
  return YY_OK;
}

static yy_result on_hangup(yy_r7_link *link, const yy_r7_msg *msg) {
  if (!same_connection(link, msg)) {
    link->diag.stale_termination++;
    return YY_IGNORED_LATE;
  }
  if (link->awaiting_close && msg->socket_epoch == link->closing_epoch) {
    /* The server's answer to this kit's own hook-down or cancel. The core closed that call when the hook went down. */
    close_confirmed(link);
    adopt_next_epoch(link, msg->next_socket_epoch);
    return YY_OK;
  }
  if (link->attempt_active && link->attempt_bound && msg->socket_epoch == link->attempt_epoch &&
      msg->generation == link->wire_generation && strcmp(msg->session_id, link->wire_session) == 0) {
    /* The server ended the bound session (provider failure, policy, or consent). The handset is still off-hook. */
    end_attempt(link);
    adopt_next_epoch(link, msg->next_socket_epoch);
    return core_hangup(link, msg->token);
  }
  /*
   * A termination for another attempt, session, or generation changes no attempt, however often it is delivered.
   * Its nextSocketEpoch is still the server's word on this connection, so a missed bump is recovered here.
   */
  adopt_next_epoch(link, msg->next_socket_epoch);
  link->diag.stale_termination++;
  return YY_IGNORED_LATE;
}

static yy_result on_attempt_closed(yy_r7_link *link, const yy_r7_msg *msg) {
  if (!same_connection(link, msg)) {
    link->diag.stale_termination++;
    return YY_IGNORED_LATE;
  }
  if (link->awaiting_close && msg->socket_epoch == link->closing_epoch) {
    close_confirmed(link);
    adopt_next_epoch(link, msg->next_socket_epoch);
    return YY_OK;
  }
  if (link->attempt_active && !link->attempt_bound && msg->socket_epoch == link->attempt_epoch &&
      strcmp(msg->id_a, link->attempt_intent) == 0) {
    /* The unbound attempt is over. Not a call hangup: the core only stops expecting a bind for this off-hook. */
    end_attempt(link);
    adopt_next_epoch(link, msg->next_socket_epoch);
    return core_hangup(link, strcmp(msg->token, "refused") == 0 ? "policy" : "local");
  }
  adopt_next_epoch(link, msg->next_socket_epoch);
  link->diag.stale_termination++;
  return YY_IGNORED_LATE;
}

static void close_confirmed(yy_r7_link *link) {
  link->awaiting_close = false;
  link->wait_ms = 0u;
}

/* One ping whose pong reports the server's current socket epoch. A new offhook waits for it, bounded by yy_r7_tick. */
static void start_resync(yy_r7_link *link) {
  char json[YY_R7_FRAME_BYTES];
  int wrote;
  link->sync_serial++;
  wrote = snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ping\",\"nonce\":\"" YY_R7_SYNC_NONCE_PREFIX "%" PRIu32 "\"}",
                   link->sync_serial);
  if (wrote < 0 || (size_t)wrote >= sizeof json || queue_own(link, json) != YY_OK) return;
  link->resync_pending = true;
  link->wait_ms = 0u;
  link->diag.resync_pings++;
}

static yy_result on_ack(yy_r7_link *link, const yy_r7_msg *msg) {
  bool termination = strcmp(msg->id_a, "hangup") == 0 || strcmp(msg->id_a, "cancel") == 0;
  if (!termination) return YY_OK;
  if (!msg->has_socket_epoch) {
    /* An unscoped ack first answers a ring-only hook-down, if one is out. It must not confirm a scoped close. */
    if (link->unscoped_pending > 0u) {
      link->unscoped_pending--;
      return YY_OK;
    }
    if (!link->awaiting_close) return YY_IGNORED_LATE;
    /* The server had nothing live for that hook-down at its current epoch. The close is confirmed. */
    close_confirmed(link);
    return YY_OK;
  }
  if (!same_connection(link, msg)) {
    link->diag.stale_termination++;
    return YY_IGNORED_LATE;
  }
  adopt_next_epoch(link, msg->socket_epoch + 1u);
  if (!link->awaiting_close || msg->socket_epoch != link->closing_epoch) {
    link->diag.stale_termination++;
    return YY_IGNORED_LATE;
  }
  close_confirmed(link);
  return YY_OK;
}

static yy_result error_code(const char *token) {
  if (strcmp(token, "unauthorized") == 0 || strcmp(token, "provider_auth_failed") == 0) return YY_ERR_UNAUTHORIZED;
  if (strcmp(token, "busy") == 0) return YY_ERR_BUSY;
  if (strcmp(token, "stale_generation") == 0) return YY_ERR_STALE;
  if (strcmp(token, "unsupported") == 0) return YY_ERR_UNSUPPORTED_CAPABILITY;
  if (strcmp(token, "rate_limited") == 0 || strcmp(token, "backpressure") == 0) return YY_ERR_BACKPRESSURE;
  if (strcmp(token, "payload_too_large") == 0) return YY_ERR_TOO_LARGE;
  return YY_ERR_SERVER_REFUSED;
}

static yy_result on_error(yy_r7_link *link, const yy_r7_msg *msg) {
  bool ours = same_connection(link, msg);
  link->diag.errors_seen++;
  copy_text(link->last_error, sizeof link->last_error, msg->token);
  /* An error never ends a bound session and never closes an attempt by itself. It may retire one ping nonce. */
  if (ours && msg->has_nonce) (void)retire_nonce(link, msg->id_b);
  if (ours && link->awaiting_close && msg->has_socket_epoch && msg->socket_epoch == link->closing_epoch &&
      strcmp(msg->token, "stale_generation") == 0) {
    /* The hook-down named an attempt the server no longer has. Its epoch has moved; ask for the current one. */
    close_confirmed(link);
    start_resync(link);
  }
  if (ours && link->attempt_active && !link->attempt_bound && strcmp(msg->token, "stale_generation") == 0 &&
      strcmp(msg->token_b, "attempt") == 0 && msg->has_intent && strcmp(msg->id_a, link->attempt_intent) == 0) {
    /*
     * The server refused this offhook outright (wrong socket epoch, or a closed intent id) and opened nothing, so
     * no attempt_closed will follow. The attempt is over here too; resync before the next offhook.
     */
    end_attempt(link);
    (void)core_hangup(link, "policy");
    start_resync(link);
  }
  return error_code(msg->token);
}

static yy_result on_ring(yy_r7_link *link, const yy_r7_msg *msg) {
  yy_result offered = yy_ring_offer(link->kit, msg->id_a);
  if (offered != YY_OK) return offered;
  link->diag.rings_offered++;
  link->last_ring_reason[0] = '\0';
  (void)yy_ring_note_transport_delivered(link->kit, msg->id_a);
  /* With no ringer adapter bound the ring is recorded and nothing sounds; yy_local_ringing stays false. */
  (void)yy_ring_apply_adapter(link->kit, msg->id_a);
  return YY_OK;
}

static yy_result on_ring_end(yy_r7_link *link, const yy_r7_msg *msg) {
  /* ring_cancel and ring_clear stop the ringer for that ring id only. Neither is a call hangup. */
  yy_result withdrawn = yy_ring_withdraw(link->kit, msg->id_a);
  if (withdrawn != YY_OK && msg->kind == YY_R7_RING_CLEAR && link->unscoped_pending > 0u) {
    /* The server's answer to this kit's own ring-only hook-down. The kit already stopped that ringer. */
    link->unscoped_pending--;
    return YY_OK;
  }
  if (withdrawn == YY_OK) {
    link->diag.rings_withdrawn++;
    copy_text(link->last_ring_reason, sizeof link->last_ring_reason, msg->kind == YY_R7_RING_CANCEL ? msg->token : "cleared");
  }
  return withdrawn;
}

yy_result yy_r7_ingest(yy_r7_link *link, const char *json, size_t len) {
  yy_r7_msg msg;
  yy_result parsed;
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  parsed = yy_r7_parse_server(json, len, &msg);
  if (parsed != YY_OK) {
    if (parsed == YY_ERR_UNSUPPORTED_MEDIA) link->kit->diag.rejected_media++;
    else link->kit->diag.rejected_malformed++;
    return parsed;
  }
  if (!link->transport_up) return YY_IGNORED_LATE;
  switch (msg.kind) {
    case YY_R7_SOCKET_READY:
      return on_socket_ready(link, &msg);
    case YY_R7_HELLO_OK:
      return on_hello_ok(link, &msg);
    case YY_R7_FLOW:
      /* Only after a hello_ok has bound this attempt, on every epoch including the first. Same shape as v0. */
      if (!link->attempt_bound) return YY_IGNORED_LATE;
      return yy_ingest_server_json(link->kit, json, len);
    case YY_R7_AUDIO_OUT: {
      yy_result accepted;
      if (!link->attempt_bound) return YY_IGNORED_LATE;
      accepted = yy_ingest_server_json(link->kit, json, len);
      /*
       * A descriptor this kit cannot take (out of sequence, no room) still occupies one of the server's four window
       * slots. Its credit is returned at once, so the frame is lost but the window is not. Its bytes, when they
       * arrive, find no descriptor and are dropped. The server now counts that frame as delivered and carries on
       * from the next one, so this kit does too: a lost frame costs a gap in the speech, not the rest of the call.
       */
      /*
       * No credit for a descriptor behind the sequence: it is a repeat of a frame this kit has already acked or
       * still holds and will ack on release, and acking it here would give the server that credit twice.
       */
      if (accepted != YY_OK && accepted != YY_IGNORED_DUPLICATE && accepted != YY_IGNORED_LATE &&
          accepted != YY_ERR_STALE) {
        if (credit_ack(link, msg.seq, link->wire_generation) == YY_OK) yy_media_skip_downlink(link->kit, msg.seq);
      }
      return accepted;
    }
    case YY_R7_STATUS:
      /* Status is a server report. It is not hook position and it does not stop the ringer. */
      return yy_ingest_server_json(link->kit, json, len);
    case YY_R7_ACK:
      return on_ack(link, &msg);
    case YY_R7_PONG:
      if (!same_connection(link, &msg)) return YY_ERR_STALE;
      if (link->digits && strcmp(msg.id_a, ROTARY_PROBE) == 0) {
        link->rotary_supported = msg.rotary;
        return YY_OK;
      }
      if (strncmp(msg.id_a, YY_R7_SYNC_NONCE_PREFIX, sizeof(YY_R7_SYNC_NONCE_PREFIX) - 1u) == 0) {
        /* The link's own resync ping. The pong's socketEpoch is the server's epoch when it accepted the ping. */
        if (!link->resync_pending) return YY_IGNORED_LATE;
        if (!link->attempt_active && msg.socket_epoch > link->socket_epoch) {
          link->socket_epoch = msg.socket_epoch;
          link->diag.resync_adopted++;
        }
        link->resync_pending = false;
        link->wait_ms = 0u;
        return YY_OK;
      }
      /* A platform ping. An epoch ahead of this link's means a bump was missed; adopt it when no attempt is live. */
      if (!link->attempt_active && msg.socket_epoch > link->socket_epoch) link->socket_epoch = msg.socket_epoch;
      return retire_nonce(link, msg.id_a);
    case YY_R7_HANGUP:
      return on_hangup(link, &msg);
    case YY_R7_ATTEMPT_CLOSED:
      return on_attempt_closed(link, &msg);
    case YY_R7_RING:
      return on_ring(link, &msg);
    case YY_R7_RING_CANCEL:
    case YY_R7_RING_CLEAR:
      return on_ring_end(link, &msg);
    case YY_R7_ERROR:
      return on_error(link, &msg);
    case YY_R7_KIT_INFO_OK:
      /* Only the answer to this connection's own kit_info, after its hello. */
      if (!link->hello_sent || !link->kit_info_sent || strcmp(msg.version, link->firmware_version) != 0) return YY_ERR_STALE;
      link->admitted = true;
      return YY_OK;
    case YY_R7_FIRMWARE_OFFER:
      /* Taken or refused here; either way a firmware_status tells the Worker. Nothing about a call changes. */
      return yy_ota_offer(&link->ota, msg.version, msg.byte_length);
    case YY_R7_AUDIO_SETTINGS:
      /* Only on a connection whose hello was admitted. The platform applies it from the next audio frame. */
      if (!link->admitted) return YY_ERR_STALE;
      link->room_filter = (int)msg.byte_length;
      return YY_OK;
    default:
      return YY_ERR_INVALID;
  }
}

yy_result yy_r7_tick(yy_r7_link *link, uint32_t elapsed_ms) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  if (!link->transport_up || (!link->awaiting_close && !link->resync_pending)) {
    if (link != NULL) link->wait_ms = 0u;
    return YY_OK;
  }
  link->wait_ms = elapsed_ms > UINT32_MAX - link->wait_ms ? UINT32_MAX : link->wait_ms + elapsed_ms;
  if (link->wait_ms < YY_R7_CLOSE_WAIT_MS) return YY_OK;
  if (link->awaiting_close) {
    /* The server never answered the hook-down. Stop waiting on it and ask what epoch the server is on. */
    link->diag.close_timeouts++;
    close_confirmed(link);
    link->unscoped_pending = 0u;
    start_resync(link);
    return YY_OK;
  }
  /* No pong either. Stop holding the offhook; a refusal of it, or a reconnect, is the next recovery. */
  link->resync_pending = false;
  link->wait_ms = 0u;
  return YY_OK;
}

yy_result yy_r7_submit_uplink(yy_r7_link *link, const uint8_t *data, size_t len, uint32_t *out_seq) {
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  if (!link->transport_up || !link->attempt_active || !link->attempt_bound) return YY_ERR_NO_SESSION;
  return yy_submit_uplink(link->kit, data, len, out_seq);
}

static yy_result credit_ack(yy_r7_link *link, uint32_t seq, uint32_t generation) {
  char json[YY_R7_FRAME_BYTES];
  /* seq is the credit identity; ref stays the repeated kind. */
  int wrote = snprintf(json, sizeof json,
                       "{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":%" PRIu32 ",\"generation\":%" PRIu32 "}",
                       seq, generation);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  link->diag.acks_queued++;
  return queue_own(link, json);
}

yy_result yy_r7_discard_downlink(yy_r7_link *link, uint32_t seq) {
  yy_result released;
  uint32_t generation;
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  if (!link->attempt_bound) return YY_ERR_NO_SESSION;
  generation = link->wire_generation;
  released = yy_release_downlink(link->kit, seq);
  if (released != YY_OK) return released;
  return credit_ack(link, seq, generation);
}

yy_result yy_r7_release_downlink(yy_r7_link *link, uint32_t seq) {
  yy_result released;
  uint32_t generation;
  size_t slot;
  if (link == NULL || link->kit == NULL) return YY_ERR_INVALID;
  if (!link->attempt_bound) return YY_ERR_NO_SESSION;
  generation = link->wire_generation;
  /*
   * Credit is for a frame this kit actually holds. A descriptor whose bytes have not arrived is not released:
   * the server would free its window slot and the bytes, when they came, would have nowhere to go.
   */
  for (slot = 0u; slot < YY_DOWNLINK_SLOTS; slot++) {
    if (link->kit->down_meta[slot].descriptor_valid != 0u && link->kit->down_meta[slot].seq == seq) break;
  }
  if (slot < YY_DOWNLINK_SLOTS && link->kit->down_meta[slot].payload_valid == 0u) return YY_ERR_PAYLOAD_MISMATCH;
  released = yy_release_downlink(link->kit, seq);
  if (released != YY_OK) return released;
  /* Releasing an unknown seq above queued nothing. */
  return credit_ack(link, seq, generation);
}
