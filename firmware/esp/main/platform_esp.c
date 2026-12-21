/*
 * Platform adapters for the v1.9-rc15 board. Replaces src/platform_absent.c in the device build only.
 * Ringer: present. Audio: present when the codec and PSRAM came up at boot, at the contract's two formats
 * (16 kHz up and 24 kHz down, converted from and to the codec's 8 kHz). It never claims that sound was heard.
 */
#include "audio.h"
#include "link_task.h"
#include "yy_firmware.h"

static bool ringer_actuate(void *ctx, const char *ring_id) {
  (void)ctx;
  (void)ring_id;
  /* The line task starts the cadence when the link task sees the core report ringing. A lifted handset cannot ring. */
  return !line_offhook();
}

static const yy_ringer_adapter k_ringer = {"rc15_ag1171_ringer", true, NULL, ringer_actuate, NULL};

static int audio_attach(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  /* The codec already runs. Nothing to wait for. */
  return audio_available() ? 0 : -1;
}

static void audio_detach(void *ctx) {
  (void)ctx;
  /* Called inline on hangup: only flips a flag, the audio task does the rest. */
  audio_call_end();
}

const yy_audio_adapter *yy_platform_audio_adapter(void) {
  static yy_audio_adapter adapter = {"rc15_es8388_16k", false, true, true, false, false, NULL, audio_attach, audio_detach};
  adapter.present = audio_available();
  return adapter.present ? &adapter : NULL;
}

const yy_ringer_adapter *yy_platform_ringer_adapter(void) { return &k_ringer; }

const char *yy_esp_idf_target(void) { return "esp32s3"; }
