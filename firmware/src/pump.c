#include "yy_pump.h"

#include <stdlib.h>
#include <string.h>

#define AUDIO_IN_PREFIX "{\"v\":0,\"type\":\"audio_in\",\"seq\":"

/* Working buffers for one frame in each direction. Cleared when a call ends. One pump per program. */
static int16_t g_play_work[YY_DOWNLINK_FRAME_MAX / 6u + 2u];
static int16_t g_capture_work[YY_PUMP_CAPTURE_SAMPLES];
static int16_t g_uplink_work[YY_PUMP_UPLINK_SAMPLES];

void yy_pump_init(yy_pump *pump, yy_r7_link *link, const yy_pump_io *io, bool audio) {
  if (pump == NULL) return;
  memset(pump, 0, sizeof *pump);
  pump->link = link;
  if (io != NULL) pump->io = *io;
  pump->audio = audio && link != NULL && link->kit != NULL && link->kit->media != NULL;
  yy_decim3_init(&pump->down);
  yy_interp2_init(&pump->up);
}

bool yy_pump_flush(yy_pump *pump) {
  yy_r7_frame frame;
  yy_kit *kit;
  int guard = 0;
  if (pump == NULL || pump->link == NULL || pump->link->kit == NULL) return false;
  kit = pump->link->kit;
  while (guard++ < 32 && yy_r7_poll(pump->link, &frame) == YY_OK) {
    if (!pump->io.send_text(pump->io.ctx, frame.json, frame.length)) return false;
    if (strncmp(frame.json, AUDIO_IN_PREFIX, sizeof(AUDIO_IN_PREFIX) - 1u) == 0 && kit->media != NULL) {
      /* An uplink descriptor is followed at once by its bytes, then the core's slot is freed. */
      uint32_t seq = (uint32_t)strtoul(frame.json + sizeof(AUDIO_IN_PREFIX) - 1u, NULL, 10);
      unsigned slot;
      for (slot = 0u; slot < YY_UPLINK_SLOTS; slot++) {
        if (kit->up_meta[slot].descriptor_valid == 0u || kit->up_meta[slot].seq != seq) continue;
        if (!pump->io.send_binary(pump->io.ctx, kit->media->uplink[slot], kit->up_meta[slot].length)) return false;
        (void)yy_release_uplink(kit, seq);
        pump->frames_sent++;
        break;
      }
    }
  }
  return true;
}

static void negotiate(yy_pump *pump) {
  yy_kit *kit = pump->link->kit;
  yy_media_offer offer;
  if (!pump->audio || !yy_r7_bound(pump->link)) return;
  memset(&offer, 0, sizeof offer);
  offer.plane = YY_PLANE_DEVICE_CONTRACT;
  offer.mime_present = true;
  if (!kit->audio_attached_up) {
    offer.direction = YY_DIR_UPLINK;
    offer.format = YY_FMT_PCM_S16LE_16000;
    offer.sample_rate_hz = 16000u;
    memcpy(offer.mime, "audio/pcm;rate=16000", sizeof "audio/pcm;rate=16000");
    (void)yy_negotiate_media(kit, &offer);
  }
  if (!kit->audio_attached_down) {
    offer.direction = YY_DIR_DOWNLINK;
    offer.format = YY_FMT_PCM_S16LE_24000;
    offer.sample_rate_hz = 24000u;
    memcpy(offer.mime, "audio/pcm;rate=24000", sizeof "audio/pcm;rate=24000");
    (void)yy_negotiate_media(kit, &offer);
  }
}

/* The oldest downlink slot in the wanted state, or -1. */
static int oldest_downlink(const yy_kit *kit, bool with_payload) {
  int found = -1;
  unsigned slot;
  for (slot = 0u; slot < YY_DOWNLINK_SLOTS; slot++) {
    if (kit->down_meta[slot].descriptor_valid == 0u) continue;
    if ((kit->down_meta[slot].payload_valid != 0u) != with_payload) continue;
    if (found < 0 || kit->down_meta[slot].seq < kit->down_meta[found].seq) found = (int)slot;
  }
  return found;
}

void yy_pump_on_binary(yy_pump *pump, const void *data, size_t len) {
  yy_kit *kit;
  int slot;
  if (pump == NULL || pump->link == NULL || pump->link->kit == NULL) return;
  kit = pump->link->kit;
  /* The Worker sends each audio_out descriptor and then its bytes, in order. */
  slot = pump->audio ? oldest_downlink(kit, false) : -1;
  if (slot < 0) {
    pump->dropped_bytes += (uint32_t)len;
    return;
  }
  if (yy_ingest_downlink_payload(kit, kit->down_meta[slot].seq, (const uint8_t *)data, len) != YY_OK) {
    /* Wrong length for its descriptor. Give the frame up and hand the credit back, or the window would shrink. */
    pump->dropped_bytes += (uint32_t)len;
    (void)yy_r7_discard_downlink(pump->link, kit->down_meta[slot].seq);
  }
}

static void play_downlink(yy_pump *pump) {
  int16_t *out = g_play_work;
  yy_kit *kit = pump->link->kit;
  int guard;
  for (guard = 0; guard < (int)YY_DOWNLINK_SLOTS; guard++) {
    int slot = oldest_downlink(kit, true);
    uint32_t seq;
    size_t samples;
    size_t made;
    if (slot < 0) return;
    seq = kit->down_meta[slot].seq;
    samples = kit->down_meta[slot].length / 2u;
    /*
     * The slot is released, and the Worker given its credit back, only once the samples are in the play buffer.
     * Until the platform is in call mode, or while the buffer is full, the frame waits here. The Worker holds
     * what it cannot send, so nothing is lost on either side short of its own limit.
     */
    if (pump->call_audio &&
        (!pump->io.call_live(pump->io.ctx) || pump->io.play_space(pump->io.ctx) < yy_decim3_out_max(samples))) {
      return;
    }
    if (pump->call_audio) {
      /* The frame slot is 16-byte aligned and the wire format is little-endian, as every supported machine is. */
      made = yy_decim3_process(&pump->down, (const int16_t *)(const void *)kit->media->downlink[slot], samples, out,
                               sizeof g_play_work / sizeof g_play_work[0]);
      if (!pump->io.play_push(pump->io.ctx, out, (uint32_t)made)) return;
      pump->frames_played++;
    }
    if (yy_r7_release_downlink(pump->link, seq) != YY_OK) return;
  }
}

static void send_uplink(yy_pump *pump) {
  int16_t *captured = g_capture_work;
  int16_t *frame = g_uplink_work;
  yy_kit *kit = pump->link->kit;
  while (pump->call_audio && kit->audio_attached_up && kit->up_count < YY_UPLINK_SLOTS &&
         pump->io.call_live(pump->io.ctx) && pump->io.capture_used(pump->io.ctx) >= YY_PUMP_CAPTURE_SAMPLES) {
    if (pump->io.capture_pop(pump->io.ctx, captured, YY_PUMP_CAPTURE_SAMPLES) != YY_PUMP_CAPTURE_SAMPLES) return;
    if (yy_interp2_process(&pump->up, captured, YY_PUMP_CAPTURE_SAMPLES, frame, YY_PUMP_UPLINK_SAMPLES) !=
        YY_PUMP_UPLINK_SAMPLES) {
      return;
    }
    if (yy_r7_submit_uplink(pump->link, (const uint8_t *)frame, sizeof g_uplink_work, NULL) != YY_OK) return;
  }
}

void yy_pump_step(yy_pump *pump, bool socket_open) {
  yy_kit *kit;
  bool want;
  if (pump == NULL || pump->link == NULL || pump->link->kit == NULL) return;
  kit = pump->link->kit;
  /* Sound flows only while this kit is in a bound call and the Worker has reported its agent ready. */
  want = pump->audio && socket_open && yy_r7_bound(pump->link) && yy_occupied(kit) && kit->server_reported_agent_ready;
  negotiate(pump);
  if (want && !pump->call_audio) {
    yy_decim3_reset(&pump->down);
    yy_interp2_reset(&pump->up);
    pump->io.call_start(pump->io.ctx);
  } else if (!want && pump->call_audio) {
    pump->io.call_end(pump->io.ctx);
    /*
     * Nothing of the call is kept: the converters' history, the working buffers and, once the core has let go of
     * them, its frames.
     */
    yy_decim3_reset(&pump->down);
    yy_interp2_reset(&pump->up);
    memset(g_play_work, 0, sizeof g_play_work);
    memset(g_capture_work, 0, sizeof g_capture_work);
    memset(g_uplink_work, 0, sizeof g_uplink_work);
    if (kit->up_count == 0u && kit->down_count == 0u && kit->media != NULL) memset(kit->media, 0, sizeof *kit->media);
  }
  pump->call_audio = want;
  play_downlink(pump);
  send_uplink(pump);
}
