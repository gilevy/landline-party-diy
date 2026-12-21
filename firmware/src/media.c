#include "internal.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

static bool mime_is(const yy_media_offer *offer, const char *expected) {
  if (!offer->mime_present) return false;
  if (memchr(offer->mime, '\0', sizeof offer->mime) == NULL) return false;
  return strcmp(offer->mime, expected) == 0;
}

void yy_media_reset(yy_kit *kit) {
  size_t i;
  if (kit == NULL) return;
  if (kit->media != NULL && kit->media_pool == YY_POOL_PSRAM) {
    memset(kit->media, 0, sizeof *kit->media);
  }
  for (i = 0u; i < YY_UPLINK_SLOTS; i++) memset(&kit->up_meta[i], 0, sizeof kit->up_meta[i]);
  for (i = 0u; i < YY_DOWNLINK_SLOTS; i++) memset(&kit->down_meta[i], 0, sizeof kit->down_meta[i]);
  kit->up_count = 0u;
  kit->down_count = 0u;
  kit->next_uplink_seq = 0u;
  kit->downlink_expected_seq = 0u;
  kit->downlink_seq_open = false;
}

yy_result yy_bind_media(yy_kit *kit, yy_media_region *region, yy_pool pool) {
  if (kit == NULL || region == NULL || pool != YY_POOL_PSRAM) return YY_ERR_POOL;
  if (kit->occupied || kit->up_count != 0u || kit->down_count != 0u) return YY_ERR_BUSY;
  if (kit->media != NULL && kit->media != region) yy_media_reset(kit);
  kit->media = region;
  kit->media_pool = YY_POOL_PSRAM;
  return YY_OK;
}

yy_result yy_negotiate_media(yy_kit *kit, const yy_media_offer *offer) {
  bool uplink;
  if (kit == NULL || offer == NULL) return YY_ERR_INVALID;
  if (offer->plane == YY_PLANE_LEGACY_RELAY || offer->format == YY_FMT_PCMU_8000) {
    kit->diag.rejected_media++;
    return YY_ERR_LEGACY_PCMU_REJECTED;
  }
  if (offer->plane != YY_PLANE_DEVICE_CONTRACT) {
    kit->diag.rejected_media++;
    return YY_ERR_UNSUPPORTED_MEDIA;
  }
  if (kit->audio == NULL || !kit->audio->present) return YY_ERR_ADAPTER_ABSENT;
  if (kit->audio->supports_legacy_pcmu) {
    kit->diag.rejected_media++;
    return YY_ERR_LEGACY_PCMU_REJECTED;
  }
  uplink = offer->direction == YY_DIR_UPLINK;
  if (uplink) {
    if (offer->format != YY_FMT_PCM_S16LE_16000 || offer->sample_rate_hz != 16000u ||
        !kit->audio->supports_device_uplink_pcm_s16le_16000) {
      kit->diag.rejected_media++;
      return YY_ERR_UNSUPPORTED_MEDIA;
    }
    if (offer->mime_present && !mime_is(offer, "audio/pcm;rate=16000")) {
      kit->diag.rejected_media++;
      return YY_ERR_UNSUPPORTED_MEDIA;
    }
  } else if (offer->direction == YY_DIR_DOWNLINK) {
    if (offer->format != YY_FMT_PCM_S16LE_24000 || offer->sample_rate_hz != 24000u ||
        !kit->audio->supports_device_downlink_pcm_s16le_24000 ||
        !mime_is(offer, "audio/pcm;rate=24000")) {
      kit->diag.rejected_media++;
      return YY_ERR_UNSUPPORTED_MEDIA;
    }
  } else {
    return YY_ERR_INVALID;
  }
  if ((uplink && kit->audio_attached_up) || (!uplink && kit->audio_attached_down)) return YY_OK;
  if (kit->audio->on_attach != NULL && kit->audio->on_attach(kit->audio->ctx, offer->direction) != 0) {
    return YY_ERR_ATTACH_FAILED;
  }
  if (uplink) {
    kit->uplink_negotiated = true;
    kit->audio_attached_up = true;
  } else {
    kit->downlink_negotiated = true;
    kit->audio_attached_down = true;
  }
  return YY_OK;
}

yy_result yy_media_accept_downlink(yy_kit *kit, uint32_t seq, uint32_t byte_length) {
  size_t slot;
  if (kit == NULL) return YY_ERR_INVALID;
  if (kit->audio == NULL || !kit->downlink_negotiated || !kit->audio_attached_down) return YY_ERR_NOT_NEGOTIATED;
  if (kit->media == NULL || kit->media_pool != YY_POOL_PSRAM) return YY_ERR_POOL;
  if (byte_length < 1u || byte_length > YY_DOWNLINK_FRAME_MAX || seq == UINT32_MAX) return YY_ERR_TOO_LARGE;
  if ((byte_length % 2u) != 0u) {
    kit->diag.rejected_media++;
    return YY_ERR_UNSUPPORTED_MEDIA;
  }
  if (!kit->downlink_seq_open) {
    if (seq != 0u) return YY_ERR_GAP;
  } else if (seq + 1u == kit->downlink_expected_seq) {
    kit->diag.ignored_duplicate++;
    return YY_IGNORED_DUPLICATE;
  } else if (seq < kit->downlink_expected_seq) {
    return YY_ERR_STALE;
  } else if (seq > kit->downlink_expected_seq) {
    return YY_ERR_GAP;
  }
  if (kit->down_count >= YY_DOWNLINK_SLOTS) {
    kit->diag.backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  for (slot = 0u; slot < YY_DOWNLINK_SLOTS; slot++) {
    if (kit->down_meta[slot].descriptor_valid == 0u) break;
  }
  if (slot == YY_DOWNLINK_SLOTS) {
    kit->diag.backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  kit->down_meta[slot].seq = seq;
  kit->down_meta[slot].length = (uint16_t)byte_length;
  kit->down_meta[slot].descriptor_valid = 1u;
  kit->down_meta[slot].payload_valid = 0u;
  kit->down_count = (uint8_t)(kit->down_count + 1u);
  kit->downlink_expected_seq = seq + 1u;
  kit->downlink_seq_open = true;
  kit->diag.downlink_descriptors++;
  return YY_OK;
}

void yy_media_skip_downlink(yy_kit *kit, uint32_t seq) {
  if (kit == NULL || kit->audio == NULL || !kit->downlink_negotiated || !kit->audio_attached_down) return;
  uint32_t expected = kit->downlink_seq_open ? kit->downlink_expected_seq : 0u;
  if (seq == UINT32_MAX) return;
  /* Only forwards, and only a short way: a wild number must not move the sequence out of reach. */
  if (seq < expected || seq - expected > YY_DOWNLINK_SKIP_MAX) return;
  kit->downlink_expected_seq = seq + 1u;
  kit->downlink_seq_open = true;
}

#define YY_AUDIO_IN_PREFIX "{\"v\":0,\"type\":\"audio_in\",\"seq\":"
#define YY_AUDIO_IN_MID ",\"format\":\"pcm_s16le_16000\",\"byteLength\":"
#define YY_AUDIO_IN_SUFFIX "}"
#define YY_DEC_DIGITS(n)                                                                                               \
  ((n) < 10u            ? 1u                                                                                           \
   : (n) < 100u         ? 2u                                                                                           \
   : (n) < 1000u        ? 3u                                                                                           \
   : (n) < 10000u       ? 4u                                                                                           \
   : (n) < 100000u      ? 5u                                                                                           \
   : (n) < 1000000u     ? 6u                                                                                           \
   : (n) < 10000000u    ? 7u                                                                                           \
   : (n) < 100000000u   ? 8u                                                                                           \
   : (n) < 1000000000u  ? 9u                                                                                           \
                        : 10u)
_Static_assert(sizeof(YY_AUDIO_IN_PREFIX) - 1u + YY_DEC_DIGITS(4294967295u) + sizeof(YY_AUDIO_IN_MID) - 1u +
                       YY_DEC_DIGITS(YY_UPLINK_FRAME_MAX) + sizeof(YY_AUDIO_IN_SUFFIX) - 1u <
                   YY_CONTROL_SLOT_BYTES,
               "audio_in control frame fits");

yy_result yy_submit_uplink(yy_kit *kit, const uint8_t *data, size_t len, uint32_t *out_seq) {
  size_t slot;
  uint32_t seq;
  char json[YY_CONTROL_SLOT_BYTES];
  int wrote;
  yy_result queued;
  if (kit == NULL || (data == NULL && len > 0u)) return YY_ERR_INVALID;
  if (!kit->occupied) {
    if (!kit->call_completed) return YY_ERR_NOT_OCCUPIED;
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->suppress_late || kit->require_fresh_session) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->audio == NULL || !kit->uplink_negotiated || !kit->audio_attached_up) return YY_ERR_NOT_NEGOTIATED;
  if (kit->media == NULL || kit->media_pool != YY_POOL_PSRAM) return YY_ERR_POOL;
  if (len < 1u || len > YY_UPLINK_FRAME_MAX) return YY_ERR_TOO_LARGE;
  if ((len % 2u) != 0u) {
    kit->diag.rejected_media++;
    return YY_ERR_UNSUPPORTED_MEDIA;
  }
  if (kit->up_count >= YY_UPLINK_SLOTS) {
    kit->diag.backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  for (slot = 0u; slot < YY_UPLINK_SLOTS; slot++) {
    if (kit->up_meta[slot].descriptor_valid == 0u) break;
  }
  if (slot == YY_UPLINK_SLOTS) {
    kit->diag.backpressure++;
    return YY_ERR_BACKPRESSURE;
  }
  seq = kit->next_uplink_seq;
  wrote = snprintf(json, sizeof json, YY_AUDIO_IN_PREFIX "%" PRIu32 YY_AUDIO_IN_MID "%u" YY_AUDIO_IN_SUFFIX, seq,
                   (unsigned)len);
  if (wrote < 0 || (size_t)wrote >= sizeof json) return YY_ERR_TOO_LARGE;
  queued = yy_queue_control(kit, false, json, YY_SLOT_OTHER);
  if (queued != YY_OK) return queued;
  memcpy(kit->media->uplink[slot], data, len);
  if (len < YY_UPLINK_FRAME_MAX) {
    memset(kit->media->uplink[slot] + len, 0, YY_UPLINK_FRAME_MAX - len);
  }
  kit->up_meta[slot].seq = seq;
  kit->up_meta[slot].length = (uint16_t)len;
  kit->up_meta[slot].descriptor_valid = 1u;
  kit->up_meta[slot].payload_valid = 1u;
  kit->up_count = (uint8_t)(kit->up_count + 1u);
  kit->next_uplink_seq = seq + 1u;
  kit->diag.uplink_frames++;
  if (out_seq != NULL) *out_seq = seq;
  return YY_OK;
}

yy_result yy_ingest_downlink_payload(yy_kit *kit, uint32_t seq, const uint8_t *data, size_t len) {
  size_t slot;
  if (kit == NULL || (data == NULL && len > 0u)) return YY_ERR_INVALID;
  if (!kit->occupied || kit->suppress_late || kit->require_fresh_session) {
    kit->diag.ignored_late++;
    return YY_IGNORED_LATE;
  }
  if (kit->media == NULL || kit->media_pool != YY_POOL_PSRAM) return YY_ERR_POOL;
  for (slot = 0u; slot < YY_DOWNLINK_SLOTS; slot++) {
    if (kit->down_meta[slot].descriptor_valid && kit->down_meta[slot].seq == seq) break;
  }
  if (slot == YY_DOWNLINK_SLOTS) return YY_ERR_PAYLOAD_MISMATCH;
  if (kit->down_meta[slot].payload_valid) {
    kit->diag.ignored_duplicate++;
    return YY_IGNORED_DUPLICATE;
  }
  if (len != kit->down_meta[slot].length || data == NULL) return YY_ERR_PAYLOAD_MISMATCH;
  memcpy(kit->media->downlink[slot], data, len);
  if (len < YY_DOWNLINK_FRAME_MAX) {
    memset(kit->media->downlink[slot] + len, 0, YY_DOWNLINK_FRAME_MAX - len);
  }
  kit->down_meta[slot].payload_valid = 1u;
  kit->diag.downlink_payloads++;
  return YY_OK;
}

static yy_result release_slot(yy_kit *kit, yy_frame_meta *meta, uint8_t *count, uint8_t *bytes, size_t bytes_len,
                              uint32_t seq) {
  if (kit == NULL) return YY_ERR_INVALID;
  if (meta->descriptor_valid == 0u || meta->seq != seq) return YY_ERR_INVALID;
  if (bytes != NULL && kit->media != NULL && kit->media_pool == YY_POOL_PSRAM) memset(bytes, 0, bytes_len);
  memset(meta, 0, sizeof *meta);
  if (*count > 0u) *count = (uint8_t)(*count - 1u);
  return YY_OK;
}

yy_result yy_release_uplink(yy_kit *kit, uint32_t seq) {
  size_t slot;
  if (kit == NULL) return YY_ERR_INVALID;
  for (slot = 0u; slot < YY_UPLINK_SLOTS; slot++) {
    if (kit->up_meta[slot].descriptor_valid && kit->up_meta[slot].seq == seq) {
      return release_slot(kit, &kit->up_meta[slot], &kit->up_count,
                          kit->media == NULL ? NULL : kit->media->uplink[slot], YY_UPLINK_FRAME_MAX, seq);
    }
  }
  return YY_ERR_INVALID;
}

yy_result yy_release_downlink(yy_kit *kit, uint32_t seq) {
  size_t slot;
  if (kit == NULL) return YY_ERR_INVALID;
  for (slot = 0u; slot < YY_DOWNLINK_SLOTS; slot++) {
    if (kit->down_meta[slot].descriptor_valid && kit->down_meta[slot].seq == seq) {
      return release_slot(kit, &kit->down_meta[slot], &kit->down_count,
                          kit->media == NULL ? NULL : kit->media->downlink[slot], YY_DOWNLINK_FRAME_MAX, seq);
    }
  }
  return YY_ERR_INVALID;
}

yy_result yy_ingest_legacy_relay_frame(yy_kit *kit, const uint8_t *frame, size_t len) {
  (void)frame;
  (void)len;
  if (kit == NULL) return YY_ERR_INVALID;
  kit->diag.legacy_frames_rejected++;
  kit->diag.rejected_media++;
  return YY_ERR_LEGACY_PCMU_REJECTED;
}
