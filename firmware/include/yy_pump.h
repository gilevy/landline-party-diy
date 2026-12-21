#ifndef YY_PUMP_H
#define YY_PUMP_H

/*
 * The audio pump: everything between the device socket and the codec that is not hardware. It sends the link's
 * control frames, follows each uplink descriptor with its bytes, pairs downlink descriptors with theirs, converts
 * between the contract's rates and the codec's 8 kHz, returns credit, and decides when call audio starts and stops.
 *
 * Host-testable C. The platform supplies the socket and the audio buffers through yy_pump_io; test/pump_test.c
 * supplies a simulated Worker instead. Like the kit core, it is used from one task only.
 *
 * It stores nothing: samples go from a frame slot through a converter into the platform's buffer, and the
 * converters' short histories are cleared when a call ends.
 */

#include "yy_audio.h"
#include "yy_r7.h"

/* 40 ms per uplink frame: 320 samples captured at 8 kHz become 640 samples at the contract's 16 kHz. */
#define YY_PUMP_CAPTURE_SAMPLES 320u
#define YY_PUMP_UPLINK_SAMPLES (2u * YY_PUMP_CAPTURE_SAMPLES)

typedef struct yy_pump_io {
  void *ctx;
  /* The device socket. False means the frame did not go out whole; the caller must drop the connection. */
  bool (*send_text)(void *ctx, const char *json, size_t len);
  bool (*send_binary)(void *ctx, const void *data, size_t len);
  /* Call audio on the platform side. `call_live` is true once playback may be queued. Sample counts are at 8 kHz. */
  void (*call_start)(void *ctx);
  void (*call_end)(void *ctx);
  bool (*call_live)(void *ctx);
  uint32_t (*play_space)(void *ctx);
  bool (*play_push)(void *ctx, const int16_t *samples, uint32_t count);
  uint32_t (*capture_used)(void *ctx);
  uint32_t (*capture_pop)(void *ctx, int16_t *samples, uint32_t count);
} yy_pump_io;

typedef struct yy_pump {
  yy_r7_link *link;
  yy_pump_io io;
  /* The platform has an audio path and the kit core was given its adapter and media region. */
  bool audio;
  /* Call audio has been started on the platform and not yet ended. */
  bool call_audio;
  yy_decim3 down;
  yy_interp2 up;
  /* Downlink bytes that arrived with no descriptor waiting, or with the wrong length. Counted, never kept. */
  uint32_t dropped_bytes;
  uint32_t frames_played;
  uint32_t frames_sent;
} yy_pump;

void yy_pump_init(yy_pump *pump, yy_r7_link *link, const yy_pump_io *io, bool audio);

/* Sends everything the link has ready. False if a send failed: the connection is no longer usable. */
bool yy_pump_flush(yy_pump *pump);

/* One binary message from the socket: the bytes of the oldest downlink descriptor still waiting for them. */
void yy_pump_on_binary(yy_pump *pump, const void *data, size_t len);

/*
 * Once per loop, before yy_pump_flush. Starts or ends call audio, moves received frames into the play buffer and
 * returns their credit, and queues captured audio for sending. `socket_open` is false while disconnected.
 */
void yy_pump_step(yy_pump *pump, bool socket_open);

#endif
