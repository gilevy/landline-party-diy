#include "internal.h"

#include <string.h>

static const char *const k_forbidden[] = {
    "kitId",       "ownerId", "sessionId", "generation", "optedIn", "model",
    "url",         "apiKey",  "authorization", "token",  "data",    "bytes",
    "audio",       "prompt",  "transcript", NULL};

typedef struct yy_scan {
  const char *p;
  const char *end;
  /* Contract v0.2 scan: `null` and whole numbers above uint32 (up to 2^53) are values. The v0 scan rejects both. */
  bool wide;
} yy_scan;

/* The v0 parsers keep their eight-field object. Only the v0.2 parser passes a larger one. */
#define YY_V0_OBJECT_FIELDS 8u

bool yy_valid_public_id(const char *value) {
  size_t n;
  if (value == NULL || value[0] < 'a' || value[0] > 'z') return false;
  for (n = 1u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
    if (!ok || n >= YY_ID_MAX) return false;
  }
  return n >= 2u && n <= YY_ID_MAX;
}

static bool valid_session(const char *value) {
  size_t n;
  if (value == NULL) return false;
  for (n = 0u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-';
    if (!ok || n >= YY_SESSION_MAX) return false;
  }
  return n >= 1u && n <= YY_SESSION_MAX;
}

static bool valid_nonce(const char *value) {
  size_t n;
  if (value == NULL) return false;
  for (n = 0u; value[n] != '\0'; n++) {
    char c = value[n];
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' ||
              c == '-';
    if (!ok || n >= YY_NONCE_MAX) return false;
  }
  return n >= 1u && n <= YY_NONCE_MAX;
}

bool yy_json_forbidden_key(const char *key) {
  size_t i;
  for (i = 0u; k_forbidden[i] != NULL; i++) {
    if (strcmp(key, k_forbidden[i]) == 0) return true;
  }
  return false;
}

static void skip_ws(yy_scan *scan) {
  while (scan->p < scan->end) {
    char c = *scan->p;
    if (c != ' ' && c != '\t' && c != '\n' && c != '\r') break;
    scan->p++;
  }
}

static bool at_boundary(const yy_scan *scan) {
  char c;
  if (scan->p >= scan->end) return true;
  c = *scan->p;
  return c == ',' || c == '}' || c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static yy_result parse_string(yy_scan *scan, char *out, size_t cap) {
  size_t n = 0u;
  if (scan->p >= scan->end || *scan->p != '"') return YY_ERR_INVALID;
  scan->p++;
  while (scan->p < scan->end) {
    unsigned char c = (unsigned char)*scan->p++;
    if (c == '"') {
      if (n >= cap) return YY_ERR_TOO_LARGE;
      out[n] = '\0';
      return YY_OK;
    }
    if (c == '\\') {
      char escape;
      if (scan->p >= scan->end) return YY_ERR_INVALID;
      escape = *scan->p++;
      switch (escape) {
        case '"':
        case '\\':
        case '/':
          c = (unsigned char)escape;
          break;
        case 'b':
          c = '\b';
          break;
        case 'f':
          c = '\f';
          break;
        case 'n':
          c = '\n';
          break;
        case 'r':
          c = '\r';
          break;
        case 't':
          c = '\t';
          break;
        case 'u': {
          unsigned int code = 0u;
          int h;
          for (h = 0; h < 4; h++) {
            char hex;
            if (scan->p >= scan->end) return YY_ERR_INVALID;
            hex = *scan->p++;
            code <<= 4u;
            if (hex >= '0' && hex <= '9') code += (unsigned int)(hex - '0');
            else if (hex >= 'a' && hex <= 'f') code += (unsigned int)(hex - 'a' + 10);
            else if (hex >= 'A' && hex <= 'F') code += (unsigned int)(hex - 'A' + 10);
            else return YY_ERR_INVALID;
          }
          if (code > 0x7fu) return YY_ERR_INVALID;
          c = (unsigned char)code;
          break;
        }
        default:
          return YY_ERR_INVALID;
      }
    }
    if (c < 0x20u || c == 0x7fu || c >= 0x80u) return YY_ERR_INVALID;
    if (n + 1u >= cap) return YY_ERR_TOO_LARGE;
    out[n++] = (char)c;
  }
  return YY_ERR_INVALID;
}

/* Largest whole number a JSON double carries exactly. The wide scan accepts nothing above it. */
#define YY_JSON_SAFE_INTEGER_MAX 9007199254740991ull

static yy_result parse_number(yy_scan *scan, yy_field *field) {
  uint64_t acc = 0u;
  uint64_t cap = scan->wide ? YY_JSON_SAFE_INTEGER_MAX : 4294967295ull;
  if (scan->p >= scan->end || *scan->p < '0' || *scan->p > '9') return YY_ERR_INVALID;
  if (*scan->p == '0' && (scan->p + 1) < scan->end && scan->p[1] >= '0' && scan->p[1] <= '9') {
    return YY_ERR_INVALID;
  }
  while (scan->p < scan->end && *scan->p >= '0' && *scan->p <= '9') {
    acc = acc * 10u + (uint64_t)(*scan->p - '0');
    if (acc > cap) return YY_ERR_INVALID;
    scan->p++;
  }
  if (scan->p < scan->end && (*scan->p == '.' || *scan->p == 'e' || *scan->p == 'E')) {
    return YY_ERR_INVALID;
  }
  field->u64 = acc;
  if (acc > 4294967295ull) {
    field->kind = YY_VAL_U64;
    field->u32 = 0u;
  } else {
    field->kind = YY_VAL_U32;
    field->u32 = (uint32_t)acc;
  }
  return YY_OK;
}

static yy_result parse_value(yy_scan *scan, yy_field *field) {
  if (scan->p >= scan->end) return YY_ERR_INVALID;
  if (*scan->p == '"') {
    yy_result result = parse_string(scan, field->str, sizeof field->str);
    if (result != YY_OK) return result;
    field->kind = YY_VAL_STR;
    return YY_OK;
  }
  if (*scan->p == '-' ) return YY_ERR_INVALID;
  if (*scan->p >= '0' && *scan->p <= '9') return parse_number(scan, field);
  if (scan->wide && (size_t)(scan->end - scan->p) >= 4u && memcmp(scan->p, "null", 4) == 0) {
    scan->p += 4;
    if (!at_boundary(scan)) return YY_ERR_INVALID;
    field->kind = YY_VAL_NULL;
    return YY_OK;
  }
  if ((size_t)(scan->end - scan->p) >= 4u && memcmp(scan->p, "true", 4) == 0) {
    scan->p += 4;
    if (!at_boundary(scan)) return YY_ERR_INVALID;
    field->kind = YY_VAL_BOOL;
    field->boolean = true;
    return YY_OK;
  }
  if ((size_t)(scan->end - scan->p) >= 5u && memcmp(scan->p, "false", 5) == 0) {
    scan->p += 5;
    if (!at_boundary(scan)) return YY_ERR_INVALID;
    field->kind = YY_VAL_BOOL;
    field->boolean = false;
    return YY_OK;
  }
  return YY_ERR_INVALID;
}

static yy_result parse_key(yy_scan *scan, char *out, size_t cap) {
  size_t n = 0u;
  if (scan->p >= scan->end || *scan->p != '"') return YY_ERR_INVALID;
  scan->p++;
  while (scan->p < scan->end) {
    char c = *scan->p++;
    if (c == '"') {
      if (n >= cap) return YY_ERR_INVALID;
      out[n] = '\0';
      return YY_OK;
    }
    if (c == '\\' || (unsigned char)c < 0x20u || (unsigned char)c == 0x7fu || (unsigned char)c >= 0x80u) {
      return YY_ERR_INVALID;
    }
    if (n + 1u >= cap) return YY_ERR_INVALID;
    out[n++] = c;
  }
  return YY_ERR_INVALID;
}

const yy_field *yy_json_find(const yy_object *object, const char *key) {
  size_t i;
  for (i = 0u; i < object->count; i++) {
    if (strcmp(object->fields[i].key, key) == 0) return &object->fields[i];
  }
  return NULL;
}

static bool exact_keys(const yy_object *object, const char *const *keys, size_t count) {
  size_t i;
  if (object->count != count) return false;
  for (i = 0u; i < count; i++) {
    if (yy_json_find(object, keys[i]) == NULL) return false;
  }
  return true;
}

yy_result yy_json_parse_object(const char *json, size_t len, yy_object *object, yy_field *storage, size_t cap, bool wide) {
  yy_scan scan;
  if (json == NULL || object == NULL || storage == NULL || cap == 0u) return YY_ERR_INVALID;
  if (len > YY_JSON_MAX) return YY_ERR_TOO_LARGE;
  if (len == 0u) return YY_ERR_INVALID;
  memset(object, 0, sizeof *object);
  object->fields = storage;
  scan.p = json;
  scan.end = json + len;
  scan.wide = wide;
  skip_ws(&scan);
  if (scan.p >= scan.end || *scan.p != '{') return YY_ERR_INVALID;
  scan.p++;
  skip_ws(&scan);
  if (scan.p < scan.end && *scan.p == '}') return YY_ERR_INVALID;
  for (;;) {
    yy_field *field;
    yy_result result;
    if (object->count >= cap) return YY_ERR_INVALID;
    field = &object->fields[object->count];
    memset(field, 0, sizeof *field);
    result = parse_key(&scan, field->key, sizeof field->key);
    if (result != YY_OK) return result;
    if (yy_json_find(object, field->key) != NULL) return YY_ERR_INVALID;
    if (yy_json_forbidden_key(field->key)) object->saw_forbidden = true;
    skip_ws(&scan);
    if (scan.p >= scan.end || *scan.p != ':') return YY_ERR_INVALID;
    scan.p++;
    skip_ws(&scan);
    result = parse_value(&scan, field);
    if (result != YY_OK) return result;
    object->count++;
    skip_ws(&scan);
    if (scan.p >= scan.end) return YY_ERR_INVALID;
    if (*scan.p == ',') {
      scan.p++;
      skip_ws(&scan);
      continue;
    }
    if (*scan.p == '}') {
      scan.p++;
      break;
    }
    return YY_ERR_INVALID;
  }
  skip_ws(&scan);
  if (scan.p != scan.end) return YY_ERR_INVALID;
  return YY_OK;
}

static yy_result need_str(const yy_field *field, char *dest, size_t cap) {
  size_t n;
  if (field == NULL || field->kind != YY_VAL_STR) return YY_ERR_INVALID;
  n = strlen(field->str);
  if (n >= cap) return YY_ERR_TOO_LARGE;
  memcpy(dest, field->str, n + 1u);
  return YY_OK;
}

static yy_result finish_common(yy_parsed *out, yy_parsed_kind kind) {
  out->kind = kind;
  return YY_OK;
}

static bool server_forbidden_is_untrusted(const yy_object *object, bool allow_session) {
  size_t i;
  if (!object->saw_forbidden) return false;
  if (!allow_session) return true;
  for (i = 0u; i < object->count; i++) {
    const char *key = object->fields[i].key;
    if (!yy_json_forbidden_key(key)) continue;
    if (strcmp(key, "sessionId") == 0 || strcmp(key, "generation") == 0) continue;
    return true;
  }
  return false;
}

yy_result yy_parse_server_message(const char *json, size_t len, yy_parsed *out) {
  yy_object object;
  yy_field storage[YY_V0_OBJECT_FIELDS];
  yy_result result;
  const yy_field *type_field;
  const yy_field *version;
  if (out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  result = yy_json_parse_object(json, len, &object, storage, YY_V0_OBJECT_FIELDS, false);
  if (result != YY_OK) return result;
  version = yy_json_find(&object, "v");
  type_field = yy_json_find(&object, "type");
  if (version == NULL || version->kind != YY_VAL_U32) return YY_ERR_INVALID;
  if (version->u32 != 0u) return YY_ERR_UNSUPPORTED_VERSION;
  if (type_field == NULL || type_field->kind != YY_VAL_STR) return YY_ERR_INVALID;

  if (strcmp(type_field->str, "hello_ok") == 0) {
    const char *const keys[] = {"v", "type", "sessionId", "generation"};
    const yy_field *session;
    const yy_field *generation;
    if (server_forbidden_is_untrusted(&object, true)) return YY_ERR_UNTRUSTED;
    if (!exact_keys(&object, keys, 4u)) return YY_ERR_INVALID;
    session = yy_json_find(&object, "sessionId");
    generation = yy_json_find(&object, "generation");
    result = need_str(session, out->session_id, sizeof out->session_id);
    if (result != YY_OK) return result;
    if (!valid_session(out->session_id)) return YY_ERR_INVALID;
    if (generation == NULL || generation->kind != YY_VAL_U32 || generation->u32 < 1u) return YY_ERR_INVALID;
    out->generation = generation->u32;
    return finish_common(out, YY_PARSED_HELLO_OK);
  }

  if (server_forbidden_is_untrusted(&object, false)) return YY_ERR_UNTRUSTED;

  if (strcmp(type_field->str, "flow_assigned") == 0) {
    const char *const keys[] = {"v", "type", "flowId", "revision", "entryStepId", "entryType"};
    const yy_field *revision;
    if (!exact_keys(&object, keys, 6u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "flowId"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    result = need_str(yy_json_find(&object, "entryStepId"), out->id_b, sizeof out->id_b);
    if (result != YY_OK) return result;
    result = need_str(yy_json_find(&object, "entryType"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (!yy_valid_public_id(out->id_a) || !yy_valid_public_id(out->id_b)) return YY_ERR_INVALID;
    revision = yy_json_find(&object, "revision");
    if (revision == NULL || revision->kind != YY_VAL_U32 || revision->u32 < 1u) return YY_ERR_INVALID;
    out->revision = revision->u32;
    if (strcmp(out->token, "agent") != 0) return YY_ERR_UNSUPPORTED_CAPABILITY;
    return finish_common(out, YY_PARSED_FLOW);
  }

  if (strcmp(type_field->str, "status") == 0) {
    const char *const keys[] = {"v", "type", "status", "agentReady"};
    const yy_field *ready;
    if (!exact_keys(&object, keys, 4u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "status"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (strcmp(out->token, "unknown") != 0 && strcmp(out->token, "offline") != 0 &&
        strcmp(out->token, "idle") != 0 && strcmp(out->token, "ringing") != 0 &&
        strcmp(out->token, "in_call") != 0) {
      return YY_ERR_INVALID;
    }
    ready = yy_json_find(&object, "agentReady");
    if (ready == NULL || ready->kind != YY_VAL_BOOL) return YY_ERR_INVALID;
    out->agent_ready = ready->boolean;
    return finish_common(out, YY_PARSED_STATUS);
  }

  if (strcmp(type_field->str, "audio_out") == 0) {
    const char *const keys[] = {"v", "type", "seq", "format", "byteLength"};
    const yy_field *seq;
    const yy_field *bytes;
    if (!exact_keys(&object, keys, 5u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "format"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (strcmp(out->token, "pcm_s16le_24000") != 0) return YY_ERR_UNSUPPORTED_MEDIA;
    seq = yy_json_find(&object, "seq");
    bytes = yy_json_find(&object, "byteLength");
    if (seq == NULL || seq->kind != YY_VAL_U32) return YY_ERR_INVALID;
    if (bytes == NULL || bytes->kind != YY_VAL_U32) return YY_ERR_INVALID;
    if (bytes->u32 < 1u || bytes->u32 > YY_DOWNLINK_FRAME_MAX) return YY_ERR_TOO_LARGE;
    if ((bytes->u32 % 2u) != 0u) return YY_ERR_UNSUPPORTED_MEDIA;
    out->seq = seq->u32;
    out->byte_length = bytes->u32;
    return finish_common(out, YY_PARSED_AUDIO_OUT);
  }

  if (strcmp(type_field->str, "ack") == 0) {
    const char *const keys[] = {"v", "type", "ref"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "ref"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_ACK);
  }

  if (strcmp(type_field->str, "pong") == 0) {
    const char *const keys[] = {"v", "type", "nonce"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "nonce"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    if (!valid_nonce(out->id_a)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_PONG);
  }

  if (strcmp(type_field->str, "hangup") == 0) {
    const char *const keys[] = {"v", "type", "reason"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "reason"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (strcmp(out->token, "local") != 0 && strcmp(out->token, "provider_failure") != 0 &&
        strcmp(out->token, "policy") != 0) {
      return YY_ERR_INVALID;
    }
    return finish_common(out, YY_PARSED_SERVER_HANGUP);
  }

  if (strcmp(type_field->str, "error") == 0) {
    const char *const keys[] = {"v", "type", "error"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "error"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (strcmp(out->token, "unauthorized") != 0 && strcmp(out->token, "busy") != 0 &&
        strcmp(out->token, "stale_generation") != 0 && strcmp(out->token, "unsupported") != 0) {
      return YY_ERR_INVALID;
    }
    return finish_common(out, YY_PARSED_ERROR);
  }

  return YY_ERR_INVALID;
}

yy_result yy_parse_device_message(const char *json, size_t len, yy_parsed *out) {
  yy_object object;
  yy_field storage[YY_V0_OBJECT_FIELDS];
  yy_result result;
  const yy_field *type_field;
  const yy_field *version;
  if (out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  result = yy_json_parse_object(json, len, &object, storage, YY_V0_OBJECT_FIELDS, false);
  if (result != YY_OK) return result;
  if (object.saw_forbidden) return YY_ERR_UNTRUSTED;
  version = yy_json_find(&object, "v");
  type_field = yy_json_find(&object, "type");
  if (version == NULL || version->kind != YY_VAL_U32) return YY_ERR_INVALID;
  if (version->u32 != 0u) return YY_ERR_UNSUPPORTED_VERSION;
  if (type_field == NULL || type_field->kind != YY_VAL_STR) return YY_ERR_INVALID;

  if (strcmp(type_field->str, "hello") == 0) {
    const char *const keys[] = {"v", "type", "credentialGeneration"};
    const yy_field *generation;
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    generation = yy_json_find(&object, "credentialGeneration");
    if (generation == NULL || generation->kind != YY_VAL_U32) return YY_ERR_INVALID;
    out->credential_generation = generation->u32;
    return finish_common(out, YY_PARSED_HELLO);
  }
  if (strcmp(type_field->str, "offhook") == 0) {
    const char *const keys[] = {"v", "type", "intentId"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "intentId"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_OFFHOOK);
  }
  if (strcmp(type_field->str, "audio_in") == 0) {
    const char *const keys[] = {"v", "type", "seq", "format", "byteLength"};
    const yy_field *seq;
    const yy_field *bytes;
    if (!exact_keys(&object, keys, 5u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "format"), out->token, sizeof out->token);
    if (result != YY_OK) return result;
    if (strcmp(out->token, "pcm_s16le_16000") != 0) return YY_ERR_UNSUPPORTED_MEDIA;
    seq = yy_json_find(&object, "seq");
    bytes = yy_json_find(&object, "byteLength");
    if (seq == NULL || seq->kind != YY_VAL_U32 || bytes == NULL || bytes->kind != YY_VAL_U32) {
      return YY_ERR_INVALID;
    }
    if (bytes->u32 < 1u || bytes->u32 > YY_UPLINK_FRAME_MAX) return YY_ERR_TOO_LARGE;
    out->seq = seq->u32;
    out->byte_length = bytes->u32;
    return finish_common(out, YY_PARSED_AUDIO_IN);
  }
  if (strcmp(type_field->str, "ack") == 0) {
    const char *const keys[] = {"v", "type", "ref"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "ref"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    if (!yy_valid_public_id(out->id_a)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_DEVICE_ACK);
  }
  if (strcmp(type_field->str, "ping") == 0) {
    const char *const keys[] = {"v", "type", "nonce"};
    if (!exact_keys(&object, keys, 3u)) return YY_ERR_INVALID;
    result = need_str(yy_json_find(&object, "nonce"), out->id_a, sizeof out->id_a);
    if (result != YY_OK) return result;
    if (!valid_nonce(out->id_a)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_PING);
  }
  if (strcmp(type_field->str, "cancel") == 0) {
    const char *const keys[] = {"v", "type"};
    if (!exact_keys(&object, keys, 2u)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_CANCEL);
  }
  if (strcmp(type_field->str, "hangup") == 0) {
    const char *const keys[] = {"v", "type"};
    if (!exact_keys(&object, keys, 2u)) return YY_ERR_INVALID;
    return finish_common(out, YY_PARSED_DEVICE_HANGUP);
  }
  return YY_ERR_INVALID;
}

static bool same_text(const char *left, const char *right) {
  if (left == NULL || right == NULL) return false;
  return strcmp(left, right) == 0;
}

yy_result yy_check_capability(const yy_capability_view *in, yy_capability_verdict *out) {
  if (out == NULL) return YY_ERR_INVALID;
  memset(out, 0, sizeof *out);
  out->model_verified = false;
  out->socket_opened = false;
  out->live_transport_opened = false;
  out->firmware_is_provider_client = false;
  if (in == NULL) {
    out->result = YY_ERR_INVALID;
    return YY_ERR_INVALID;
  }
  if (!same_text(in->contract_version, "v0")) {
    out->result = in->contract_version == NULL ? YY_ERR_INVALID : YY_ERR_UNSUPPORTED_VERSION;
    return out->result;
  }
  if (same_text(in->live_transport, "opened")) out->peer_claimed_transport_open = true;
  if (!same_text(in->provider_id, "gemini-live") || !same_text(in->adapter, "test_only_not_a_live_client") ||
      !same_text(in->mode, "realtime_native_audio") || !same_text(in->model_id, "gemini-3.8-live") ||
      !same_text(in->live_transport, "not_opened") || !same_text(in->input_encoding, "pcm_s16le") ||
      !same_text(in->output_encoding, "pcm_s16le") || in->input_rate_hz != 16000u ||
      in->output_rate_hz != 24000u || in->caller_selectable_model) {
    out->result = YY_ERR_UNSUPPORTED_CAPABILITY;
    return YY_ERR_UNSUPPORTED_CAPABILITY;
  }
  out->label_matches_draft_allowlist = true;
  out->result = YY_OK;
  return YY_OK;
}

bool yy_describe_step(const char *type, yy_step_fact *out) {
  static const char *const types[] = {"play", "gather", "branch", "dial", "hangup", "agent"};
  size_t i;
  if (out == NULL || type == NULL) return false;
  for (i = 0u; i < 6u; i++) {
    if (strcmp(type, types[i]) == 0) {
      out->type = types[i];
      out->execution = "schema_only";
      out->firmware_executes = false;
      return true;
    }
  }
  return false;
}
