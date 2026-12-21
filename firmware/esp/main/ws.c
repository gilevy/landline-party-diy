#include "ws.h"

#include <stdio.h>
#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_transport_ssl.h"
#include "esp_transport_ws.h"

#define OP_MASK 0x0f

static const char *TAG = "yy_ws";

void ws_close(ws_conn *c) {
  if (c->ws != NULL) {
    if (c->open) esp_transport_close(c->ws);
    esp_transport_destroy(c->ws);
  }
  if (c->ssl != NULL) esp_transport_destroy(c->ssl);
  memset(c, 0, sizeof *c);
}

bool ws_open(ws_conn *c, const char *host, const char *token, int timeout_ms) {
  /* "Authorization: Bearer " + token + CRLF. The transport keeps its own copy until it is destroyed. */
  static char header[320];
  int n;
  memset(c, 0, sizeof *c);
  n = snprintf(header, sizeof header, "Authorization: Bearer %s\r\n", token);
  if (n <= 0 || (size_t)n >= sizeof header) return false;
  c->ssl = esp_transport_ssl_init();
  if (c->ssl == NULL) return false;
  esp_transport_ssl_crt_bundle_attach(c->ssl, esp_crt_bundle_attach);
  c->ws = esp_transport_ws_init(c->ssl);
  if (c->ws == NULL) {
    ws_close(c);
    return false;
  }
  esp_transport_ws_set_path(c->ws, "/v0/device/socket");
  esp_transport_ws_set_headers(c->ws, header);
  memset(header, 0, sizeof header);
  if (esp_transport_connect(c->ws, host, 443, timeout_ms) < 0) {
    /* 401 means the credential is wrong or was rotated. Anything else is reachability or TLS. */
    ESP_LOGW(TAG, "device socket refused or unreachable (HTTP status %d)",
             esp_transport_ws_get_upgrade_request_status(c->ws));
    ws_close(c);
    return false;
  }
  c->open = true;
  return true;
}

/* The connection is lost in the middle of a message. Whatever part of it was gathered is cleared. */
static ws_result abandon(ws_conn *c, char *buf, size_t cap) {
  if (c->msg_op != 0 || c->have > 0) memset(buf, 0, cap);
  c->msg_op = 0;
  c->have = 0;
  c->frame_left = 0;
  return WS_CLOSED;
}

ws_result ws_read(ws_conn *c, char *buf, size_t cap, size_t *len, int wait_ms) {
  static char chunk[1024];
  int ready;
  int got;
  int op;
  *len = 0;
  if (!c->open) return WS_CLOSED;
  ready = esp_transport_poll_read(c->ws, wait_ms);
  if (ready < 0) return abandon(c, buf, cap);
  if (ready == 0) return WS_NOTHING;
  got = esp_transport_read(c->ws, chunk, (int)sizeof chunk, 2000);
  if (got < 0) return abandon(c, buf, cap);
  op = (int)esp_transport_ws_get_read_opcode(c->ws) & OP_MASK;
  if (got == 0) {
    /* A control frame the transport answered itself, an empty frame, or a timeout. */
    return op == WS_TRANSPORT_OPCODES_CLOSE ? abandon(c, buf, cap) : WS_NOTHING;
  }
  if (c->frame_left == 0) {
    /* First bytes of a new frame. */
    c->frame_left = esp_transport_ws_get_read_payload_len(c->ws);
    if (op == WS_TRANSPORT_OPCODES_TEXT || op == WS_TRANSPORT_OPCODES_BINARY) {
      c->msg_op = op;
      c->have = 0;
      c->overflow = false;
    } else if (op != WS_TRANSPORT_OPCODES_CONT || c->msg_op == 0) {
      /* A continuation with nothing to continue, or an opcode this kit does not speak. */
      memset(chunk, 0, (size_t)got);
      return abandon(c, buf, cap);
    }
  }
  if (got > c->frame_left) {
    memset(chunk, 0, (size_t)got);
    return abandon(c, buf, cap);
  }
  c->frame_left -= got;
  if (!c->overflow && c->have + (size_t)got < cap) {
    memcpy(buf + c->have, chunk, (size_t)got);
    c->have += (size_t)got;
  } else {
    /* Too big to keep. What was gathered so far is given up as well, so no part of it stays behind. */
    if (!c->overflow) memset(buf, 0, cap);
    c->overflow = true;
  }
  /* The scratch copy may be speech. It has been moved on or given up; either way it does not stay here. */
  memset(chunk, 0, (size_t)got);
  if (c->frame_left > 0 || !esp_transport_ws_get_fin_flag(c->ws)) return WS_NOTHING;
  /* Whole message. */
  op = c->msg_op;
  c->msg_op = 0;
  if (c->overflow) return WS_TOO_LARGE;
  buf[c->have] = '\0';
  *len = c->have;
  return op == WS_TRANSPORT_OPCODES_BINARY ? WS_BINARY : WS_TEXT;
}

bool ws_send_text(ws_conn *c, const char *json, size_t len) {
  if (!c->open) return false;
  /* Anything short of the whole frame leaves the stream broken, so it counts as a failed link. */
  return esp_transport_ws_send_raw(c->ws, WS_TRANSPORT_OPCODES_TEXT | WS_TRANSPORT_OPCODES_FIN, json, (int)len, 5000) == (int)len;
}

bool ws_send_binary(ws_conn *c, const void *data, size_t len) {
  if (!c->open) return false;
  return esp_transport_ws_send_raw(c->ws, WS_TRANSPORT_OPCODES_BINARY | WS_TRANSPORT_OPCODES_FIN, data, (int)len, 5000) == (int)len;
}
