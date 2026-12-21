#pragma once
/*
 * The kit's one outbound connection: a TLS WebSocket to the owner's Worker at wss://<host>/v0/device/socket, with
 * the device credential as a bearer token. TLS only, port 443, server certificate checked against the built-in
 * root bundle. Single-task use: the link task owns it.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_transport.h"

typedef enum { WS_NOTHING = 0, WS_TEXT, WS_BINARY, WS_TOO_LARGE, WS_CLOSED } ws_result;

typedef struct ws_conn {
  esp_transport_handle_t ssl;
  esp_transport_handle_t ws;
  bool open;
  /* Reassembly of the message in progress. */
  int msg_op;
  int frame_left;
  size_t have;
  bool overflow;
} ws_conn;

bool ws_open(ws_conn *c, const char *host, const char *token, int timeout_ms);
/*
 * Waits up to wait_ms for data. WS_TEXT or WS_BINARY: one whole message is in buf, *len bytes (text is also
 * NUL-terminated). WS_TOO_LARGE: a message longer than cap-1 was discarded. WS_CLOSED: the connection is gone;
 * call ws_close.
 */
ws_result ws_read(ws_conn *c, char *buf, size_t cap, size_t *len, int wait_ms);
bool ws_send_text(ws_conn *c, const char *json, size_t len);
bool ws_send_binary(ws_conn *c, const void *data, size_t len);
void ws_close(ws_conn *c);
