#include "yy_firmware.h"

#include <stdio.h>
#include <string.h>

static int g_failed;
static int g_passed;
static yy_kit g_kit;
static yy_media_region g_media;
static int g_attach;
static int g_detach;
static int g_actuate;
static int g_answer_calls;
static int g_actuate_yes;
static int g_answer_yes;

static void expect_true(int condition, int line, const char *text) {
  if (!condition) {
    fprintf(stderr, "FAIL line %d: %s\n", line, text);
    g_failed++;
  } else {
    g_passed++;
  }
}

static void expect_result(yy_result got, yy_result want, int line) {
  if (got != want) {
    fprintf(stderr, "FAIL line %d: result %d want %d\n", line, (int)got, (int)want);
    g_failed++;
  } else {
    g_passed++;
  }
}

#define EXPECT(cond) expect_true((cond) ? 1 : 0, __LINE__, #cond)
#define EXPECT_R(got, want) expect_result((got), (want), __LINE__)

static void send_offhook_at(int line) {
  yy_control_frame frame;
  yy_parsed parsed;
  int guard = 0;
  int found = 0;
  while (guard < 8 && yy_poll_control(&g_kit, &frame) == YY_OK) {
    guard++;
    if (yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK && parsed.kind == YY_PARSED_OFFHOOK) {
      found = 1;
      break;
    }
  }
  expect_true(found, line, "polled offhook");
}
#define send_offhook() send_offhook_at(__LINE__)

static void reset_kit(bool event_no911) {
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = 7u;
  cfg.event_no911 = event_no911;
  yy_kit_init(&g_kit, &cfg);
  memset(&g_media, 0, sizeof g_media);
  g_attach = 0;
  g_detach = 0;
  g_actuate = 0;
  g_answer_calls = 0;
  g_actuate_yes = 1;
  g_answer_yes = 0;
}

static int on_attach(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  g_attach++;
  return 0;
}

static void on_detach(void *ctx) {
  (void)ctx;
  g_detach++;
}

static bool try_actuate(void *ctx, const char *ring_id) {
  (void)ctx;
  (void)ring_id;
  g_actuate++;
  return g_actuate_yes != 0;
}

static bool observe_answered(void *ctx, const char *ring_id) {
  (void)ctx;
  (void)ring_id;
  g_answer_calls++;
  return g_answer_yes != 0;
}

static yy_audio_adapter test_audio(bool claims_sound) {
  yy_audio_adapter adapter;
  memset(&adapter, 0, sizeof adapter);
  adapter.name = "host_test_double";
  adapter.present = true;
  adapter.supports_device_uplink_pcm_s16le_16000 = true;
  adapter.supports_device_downlink_pcm_s16le_24000 = true;
  adapter.supports_legacy_pcmu = false;
  adapter.claims_sound = claims_sound;
  adapter.on_attach = on_attach;
  adapter.on_detach = on_detach;
  return adapter;
}

static yy_ringer_adapter test_ringer(void) {
  yy_ringer_adapter adapter;
  memset(&adapter, 0, sizeof adapter);
  adapter.name = "host_test_ringer";
  adapter.present = true;
  adapter.try_actuate = try_actuate;
  adapter.observe_answered = observe_answered;
  return adapter;
}

static void bind_audio_and_media(yy_audio_adapter *adapter) {
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_INTERNAL), YY_ERR_POOL);
  EXPECT(yy_media_pool(&g_kit) == YY_POOL_NONE);
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_PSRAM), YY_OK);
  EXPECT(yy_media_pool(&g_kit) == YY_POOL_PSRAM);
  EXPECT(yy_control_pool(&g_kit) == YY_POOL_INTERNAL);
  EXPECT_R(yy_bind_audio_adapter(&g_kit, adapter), YY_OK);
}

static yy_media_offer device_offer(yy_direction direction, bool with_mime) {
  yy_media_offer offer;
  memset(&offer, 0, sizeof offer);
  offer.plane = YY_PLANE_DEVICE_CONTRACT;
  offer.direction = direction;
  if (direction == YY_DIR_UPLINK) {
    offer.format = YY_FMT_PCM_S16LE_16000;
    offer.sample_rate_hz = 16000u;
    if (with_mime) {
      offer.mime_present = true;
      memcpy(offer.mime, "audio/pcm;rate=16000", 21);
    }
  } else {
    offer.format = YY_FMT_PCM_S16LE_24000;
    offer.sample_rate_hz = 24000u;
    if (with_mime) {
      offer.mime_present = true;
      memcpy(offer.mime, "audio/pcm;rate=24000", 21);
    }
  }
  return offer;
}

static int forbidden_fragment(const char *json) {
  static const char *const banned[] = {"sessionId", "kitId", "apiKey", "prompt", "transcript", "bytes", "\"audio\""};
  size_t i;
  for (i = 0u; i < 7u; i++) {
    if (strstr(json, banned[i]) != NULL) return 1;
  }
  return 0;
}

static void test_agent_first_occupies_without_gather(void) {
  yy_control_frame frame;
  yy_parsed parsed;
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *revision_two =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":2,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *ready = "{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":true}";
  const char *ringing = "{\"v\":0,\"type\":\"status\",\"status\":\"ringing\",\"agentReady\":false}";
  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(!yy_local_agent_ready(&g_kit));
  EXPECT(!yy_wire_connected(&g_kit));
  EXPECT(!yy_flow_pinned(&g_kit));
  EXPECT(!g_kit.gathering);
  EXPECT(!g_kit.inserted_greeting);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_parse_device_message(frame.json, frame.length, &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO);
  EXPECT(parsed.credential_generation == 7u);
  EXPECT(!forbidden_fragment(frame.json));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_parse_device_message(frame.json, frame.length, &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_OFFHOOK);
  EXPECT(strcmp(parsed.id_a, "intent_offhook") == 0);
  EXPECT(!forbidden_fragment(frame.json));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT(yy_flow_pinned(&g_kit));
  EXPECT(strcmp(g_kit.entry_type, "agent") == 0);
  EXPECT(strcmp(g_kit.entry_step_id, "agent_entry") == 0);
  EXPECT(g_kit.flow_revision == 1u);
  EXPECT(!g_kit.gathering);
  EXPECT(!g_kit.inserted_greeting);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, revision_two, strlen(revision_two)), YY_ERR_COPY_SHARED_UNRESOLVED);
  EXPECT(g_kit.conflict_copy_shared);
  EXPECT(g_kit.flow_revision == 1u);
  EXPECT_R(yy_propose_save_or_apply(&g_kit, 9u), YY_ERR_SAVE_APPLY_UNRESOLVED);
  EXPECT(g_kit.flow_revision == 1u);
  EXPECT(g_kit.conflict_save_apply);
  EXPECT_R(yy_ingest_server_json(&g_kit, ready, strlen(ready)), YY_OK);
  EXPECT(g_kit.server_reported_agent_ready);
  EXPECT(!yy_local_agent_ready(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, ringing, strlen(ringing)), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit));
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_other"), YY_ERR_BUSY);
  EXPECT(yy_occupied(&g_kit));
}

static void test_hangup_and_cancel_suppress_late(void) {
  yy_audio_adapter audio = test_audio(true);
  yy_control_frame frame;
  yy_parsed parsed;
  yy_media_offer up = device_offer(YY_DIR_UPLINK, false);
  yy_media_offer down = device_offer(YY_DIR_DOWNLINK, true);
  uint8_t uplink[2] = {0x10u, 0x20u};
  uint8_t payload[2] = {0x30u, 0x40u};
  uint32_t seq = 99u;
  const char *hello = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *audio0 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  const char *audio1 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":1,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  const char *ack = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_ready\"}";
  reset_kit(false);
  bind_audio_and_media(&audio);
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
  EXPECT_R(yy_negotiate_media(&g_kit, &down), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello, strlen(hello)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(!yy_wire_connected(&g_kit));
  EXPECT(!yy_local_agent_ready(&g_kit));
  EXPECT_R(yy_submit_uplink(&g_kit, uplink, sizeof uplink, &seq), YY_OK);
  EXPECT(seq == 0u);
  EXPECT_R(yy_ingest_server_json(&g_kit, audio0, strlen(audio0)), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, payload, sizeof payload), YY_OK);
  EXPECT(!yy_playback_implemented());
  EXPECT(g_attach == 2);
  {
    unsigned queued = 0u;
    while (queued < YY_CONTROL_SLOTS) {
      char nonce[16];
      yy_result ping;
      snprintf(nonce, sizeof nonce, "n%u", queued);
      ping = yy_local_ping(&g_kit, nonce);
      if (ping != YY_OK) break;
      queued++;
    }
    EXPECT(queued == YY_CONTROL_SLOTS - 1u);
  }
  EXPECT_R(yy_local_ping(&g_kit, "ping_full"), YY_ERR_BACKPRESSURE);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_detach == 1);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_flow_pinned(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_parse_device_message(frame.json, frame.length, &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);
  EXPECT_R(yy_ingest_server_json(&g_kit, audio1, strlen(audio1)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 1u, payload, sizeof payload), YY_IGNORED_LATE);
  EXPECT(!yy_flow_pinned(&g_kit));
  EXPECT(!yy_playback_implemented());
  EXPECT(g_media.downlink[0][0] == 0u);
}

static void test_cancel_keeps_hook_and_drops_media(void) {
  yy_control_frame frame;
  yy_parsed parsed;
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *audio0 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(yy_flow_pinned(&g_kit));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_parse_device_message(frame.json, frame.length, &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_CANCEL);
  EXPECT_R(yy_ingest_server_json(&g_kit, audio0, strlen(audio0)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  EXPECT(g_kit.flow_revision == 1u);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_late"), YY_ERR_BUSY);
}

static void test_epoch_dedup_and_no_resurrection(void) {
  yy_audio_adapter audio = test_audio(false);
  uint8_t sample[2] = {0x11u, 0x22u};
  uint32_t seq = 0u;
  yy_media_offer up = device_offer(YY_DIR_UPLINK, true);
  const char *hello = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *again = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *other = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-bbbb\",\"generation\":3}";
  const char *stale = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *newer = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-cccc\",\"generation\":4}";
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *ack = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_ready\"}";
  reset_kit(false);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello, strlen(hello)), YY_ERR_NOT_OCCUPIED);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_wire_connected(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
  bind_audio_and_media(&audio);
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello, strlen(hello)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(g_kit.bound_generation == 2u);
  EXPECT(strcmp(g_kit.session_id, "sess-aaaa") == 0);
  EXPECT(!yy_wire_connected(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, again, strlen(again)), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, other, strlen(other)), YY_ERR_CROSS_SESSION);
  EXPECT(strcmp(g_kit.session_id, "sess-aaaa") == 0);
  EXPECT(g_kit.bound_generation == 2u);
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
  EXPECT(g_media.uplink[0][0] == 0x11u);
  EXPECT_R(yy_link_lost(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_flow_pinned(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT(g_media.uplink[0][0] == 0u);
  EXPECT_R(yy_try_resume(&g_kit, 2u), YY_ERR_NO_RESURRECTION);
  EXPECT_R(yy_link_hello(&g_kit), YY_OK);
  EXPECT(g_kit.resume_refused);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_flow_pinned(&g_kit));
  EXPECT(!yy_wire_connected(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, stale, strlen(stale)), YY_ERR_NO_RESURRECTION);
  EXPECT_R(yy_ingest_server_json(&g_kit, newer, strlen(newer)), YY_ERR_NO_RESURRECTION);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
}

static void test_ring_truth_and_busy(void) {
  yy_ringer_adapter ringer = test_ringer();
  yy_audio_adapter audio = test_audio(false);
  reset_kit(false);
  EXPECT(g_kit.diag.ignored_late == 0u);
  EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_absent"), YY_ERR_RING_NOT_OFFERED);
  EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_absent"), YY_ERR_RING_NOT_OFFERED);
  EXPECT_R(yy_ring_withdraw(&g_kit, "ring_absent"), YY_ERR_RING_NOT_OFFERED);
  EXPECT(g_kit.diag.ignored_late == 0u);
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &audio), YY_OK);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  EXPECT(g_kit.ring_outstanding);
  EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_front"), YY_OK);
  EXPECT(g_kit.ring_transport_delivered);
  EXPECT(!yy_local_ringing(&g_kit));
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT(g_actuate == 0);
  EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_front"), YY_ERR_ADAPTER_ABSENT);
  EXPECT(!yy_local_ringing(&g_kit));
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_ERR_RING_ANSWER_UNRESOLVED);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT(g_kit.conflict_ring_answer);
  EXPECT_R(yy_ring_retry(&g_kit), YY_ERR_RING_RETRY_UNRESOLVED);
  EXPECT_R(yy_choose_ring_target(&g_kit), YY_ERR_RING_RETRY_UNRESOLVED);
  EXPECT(strcmp(g_kit.ring_id, "ring_front") == 0);
  EXPECT(g_kit.conflict_ring_retry);
  EXPECT(g_actuate == 0);
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
  g_actuate_yes = 1;
  g_answer_yes = 0;
  EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_front"), YY_OK);
  EXPECT(g_actuate == 1);
  /* The adapter rang and did not report the call answered, so local_ringing stays true. That is the actuated state. N-12 is the refused answer report below. */
  EXPECT(yy_local_ringing(&g_kit));
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT(!yy_occupied(&g_kit));
  EXPECT_R(yy_ring_offer(&g_kit, "ring_next"), YY_ERR_RING_RETRY_UNRESOLVED);
  EXPECT(strcmp(g_kit.ring_id, "ring_front") == 0);

  reset_kit(false);
  ringer = test_ringer();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  g_actuate_yes = 1;
  g_answer_yes = 1;
  EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_front"), YY_ERR_RING_ANSWER_UNRESOLVED);
  EXPECT(g_kit.adapter_reported_answer);
  EXPECT(g_kit.answer_report_rejected);
  EXPECT(g_answer_calls == 1);
  EXPECT(!yy_call_answered(&g_kit));
  EXPECT(!yy_occupied(&g_kit));
  /* OPEN N-12: a refused answer report leaves local_ringing true. Ring answer and retry stay unresolved. */
  EXPECT(yy_local_ringing(&g_kit));

  reset_kit(false);
  ringer = test_ringer();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  g_actuate = 0;
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_ERR_BUSY);
  EXPECT(g_actuate == 0);
  EXPECT(!yy_local_ringing(&g_kit));
  send_offhook();
  {
    const char *remote = "{\"v\":0,\"type\":\"hangup\",\"reason\":\"policy\"}";
    /* OPEN R-1: this echo is after the off-hook was polled. It still suppresses. Not an accepted rule. */
    EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_OK);
  }
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_ERR_BUSY);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  {
    uint32_t late = g_kit.diag.ignored_late;
    EXPECT(g_kit.suppress_late);
    EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_absent"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 1u);
    EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_absent"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 2u);
    EXPECT_R(yy_ring_withdraw(&g_kit, "ring_absent"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 3u);
    EXPECT(!g_kit.ring_outstanding);
  }
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit));

  reset_kit(false);
  ringer = test_ringer();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
  EXPECT(!g_kit.suppress_late);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_x"), YY_OK);
  EXPECT(g_kit.ring_outstanding);
  EXPECT(strcmp(g_kit.ring_id, "ring_x") == 0);
  {
    uint32_t late = g_kit.diag.ignored_late;
    EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_y"), YY_ERR_RING_NOT_OFFERED);
    EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_y"), YY_ERR_RING_NOT_OFFERED);
    EXPECT_R(yy_ring_withdraw(&g_kit, "ring_y"), YY_ERR_RING_NOT_OFFERED);
    EXPECT(g_kit.diag.ignored_late == late);
    EXPECT(g_kit.ring_outstanding);
    EXPECT(strcmp(g_kit.ring_id, "ring_x") == 0);
    EXPECT(!g_kit.ring_transport_delivered);
    EXPECT(!g_kit.ring_adapter_actuated);
    EXPECT(!yy_local_ringing(&g_kit));
    EXPECT(!yy_call_answered(&g_kit));
    EXPECT(g_actuate == 0);
    /* The matching id is the outstanding ring. That result is not the AA-1 classification. */
    EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_x"), YY_OK);
    EXPECT(g_kit.ring_transport_delivered);
    EXPECT(g_kit.diag.ignored_late == late);
  }

  reset_kit(false);
  ringer = test_ringer();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_aa1"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(g_kit.call_completed);
  EXPECT(g_kit.suppress_late);
  EXPECT(!g_kit.ring_outstanding);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_x"), YY_OK);
  EXPECT(g_kit.suppress_late);
  EXPECT(g_kit.ring_outstanding);
  EXPECT(strcmp(g_kit.ring_id, "ring_x") == 0);
  {
    uint32_t late = g_kit.diag.ignored_late;
    /* OPEN AA-1: suppress_late survives the completed call, and ring_offer does not clear it. A different id is late and counted. ring_x stays outstanding. This records the split. It does not choose a ring rule. */
    EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_y"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 1u);
    EXPECT_R(yy_ring_apply_adapter(&g_kit, "ring_y"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 2u);
    EXPECT_R(yy_ring_withdraw(&g_kit, "ring_y"), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == late + 3u);
    EXPECT(g_kit.ring_outstanding);
    EXPECT(strcmp(g_kit.ring_id, "ring_x") == 0);
    EXPECT(!g_kit.ring_transport_delivered);
    EXPECT(!g_kit.ring_adapter_actuated);
    EXPECT(!yy_local_ringing(&g_kit));
    EXPECT(!yy_call_answered(&g_kit));
    EXPECT(g_actuate == 0);
    /* The matching id still delivers. That is ring_x, not a hazard and not a fix. */
    EXPECT_R(yy_ring_note_transport_delivered(&g_kit, "ring_x"), YY_OK);
    EXPECT(g_kit.ring_transport_delivered);
    EXPECT(strcmp(g_kit.ring_id, "ring_x") == 0);
    EXPECT(g_kit.diag.ignored_late == late + 3u);
  }
}

static void test_media_fail_closed(void) {
  yy_audio_adapter audio = test_audio(true);
  yy_audio_adapter legacy;
  yy_media_offer offer;
  yy_parsed parsed;
  uint8_t pcm[3200];
  uint8_t odd[1] = {0x01u};
  uint8_t relay[YY_LEGACY_RELAY_FRAME_BYTES];
  uint32_t seq = 0u;
  const char *bad_format =
      "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcmu_8000\",\"byteLength\":160}";
  const char *odd_down =
      "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":3}";
  const char *too_big =
      "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4802}";
  const char *device_odd =
      "{\"v\":0,\"type\":\"audio_in\",\"seq\":0,\"format\":\"pcm_s16le_16000\",\"byteLength\":1}";
  const char *device_big =
      "{\"v\":0,\"type\":\"audio_in\",\"seq\":0,\"format\":\"pcm_s16le_16000\",\"byteLength\":3201}";
  const char *hello = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *seq0 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  const char *seq0_again = seq0;
  const char *seq2 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":2,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  const char *seq1 = "{\"v\":0,\"type\":\"audio_out\",\"seq\":1,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  uint8_t payload[2] = {0x55u, 0x66u};
  memset(pcm, 0x5au, sizeof pcm);
  memset(relay, 0u, sizeof relay);
  memset(relay, 0x5u, YY_LEGACY_RELAY_HEADER_BYTES);
  reset_kit(false);
  memset(&legacy, 0, sizeof legacy);
  legacy.name = "legacy_pcmu";
  legacy.present = true;
  legacy.supports_legacy_pcmu = true;
  legacy.supports_device_uplink_pcm_s16le_16000 = true;
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &legacy), YY_ERR_LEGACY_PCMU_REJECTED);
  EXPECT(g_kit.audio == NULL);
  bind_audio_and_media(&audio);
  memset(&offer, 0, sizeof offer);
  offer.plane = YY_PLANE_LEGACY_RELAY;
  offer.direction = YY_DIR_UPLINK;
  offer.format = YY_FMT_PCMU_8000;
  offer.sample_rate_hz = YY_LEGACY_RELAY_RATE_HZ;
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_ERR_LEGACY_PCMU_REJECTED);
  offer.plane = YY_PLANE_PROVIDER;
  offer.format = YY_FMT_PCM_S16LE_16000;
  offer.sample_rate_hz = 16000u;
  offer.mime_present = true;
  memcpy(offer.mime, "audio/pcm;rate=16000", 21);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_ERR_UNSUPPORTED_MEDIA);
  offer = device_offer(YY_DIR_DOWNLINK, false);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_ERR_UNSUPPORTED_MEDIA);
  offer = device_offer(YY_DIR_DOWNLINK, true);
  memcpy(offer.mime, "audio/pcm;rate=16000", 21);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_ERR_UNSUPPORTED_MEDIA);
  offer = device_offer(YY_DIR_UPLINK, false);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_OK);
  offer = device_offer(YY_DIR_DOWNLINK, true);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_OK);
  EXPECT(!yy_sample_conversion_implemented());
  EXPECT(!yy_playback_implemented());
  EXPECT(audio.claims_sound);
  EXPECT_R(yy_parse_device_message(device_odd, strlen(device_odd), &parsed), YY_OK);
  EXPECT(parsed.byte_length == 1u);
  EXPECT_R(yy_parse_device_message(device_big, strlen(device_big), &parsed), YY_ERR_TOO_LARGE);
  EXPECT_R(yy_parse_server_message(bad_format, strlen(bad_format), &parsed), YY_ERR_UNSUPPORTED_MEDIA);
  EXPECT_R(yy_parse_server_message(odd_down, strlen(odd_down), &parsed), YY_ERR_UNSUPPORTED_MEDIA);
  EXPECT_R(yy_parse_server_message(too_big, strlen(too_big), &parsed), YY_ERR_TOO_LARGE);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_submit_uplink(&g_kit, odd, sizeof odd, &seq), YY_ERR_UNSUPPORTED_MEDIA);
  EXPECT_R(yy_submit_uplink(&g_kit, pcm, 3200u, &seq), YY_OK);
  EXPECT(seq == 0u);
  EXPECT_R(yy_ingest_legacy_relay_frame(&g_kit, relay, sizeof relay), YY_ERR_LEGACY_PCMU_REJECTED);
  EXPECT_R(yy_ingest_legacy_relay_frame(&g_kit, pcm, 3200u), YY_ERR_LEGACY_PCMU_REJECTED);
  EXPECT(g_kit.diag.legacy_frames_rejected == 2u);
  EXPECT(!yy_playback_implemented());
  EXPECT(g_kit.diag.uplink_frames == 1u);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, seq0, strlen(seq0)), YY_ERR_NO_SESSION);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello, strlen(hello)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, seq0, strlen(seq0)), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, payload, sizeof payload), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, payload, sizeof payload), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, seq0_again, strlen(seq0_again)), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, seq2, strlen(seq2)), YY_ERR_GAP);
  EXPECT_R(yy_ingest_server_json(&g_kit, seq1, strlen(seq1)), YY_OK);
  EXPECT(!yy_playback_implemented());
  EXPECT(g_kit.diag.downlink_descriptors == 2u);
  EXPECT_R(yy_note_provider_barge_in(&g_kit), YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(!yy_playback_implemented());
}

static void test_capability_and_malformed_bounds(void) {
  yy_capability_view view;
  yy_capability_verdict verdict;
  yy_step_fact fact;
  yy_parsed parsed;
  static char big[2200];
  const char *steps[] = {"play", "gather", "branch", "dial", "hangup", "agent"};
  const char *version = "{\"v\":1,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":2}";
  const char *untrusted =
      "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":2,\"prompt\":\"x\"}";
  const char *extra = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_ready\",\"extra\":1}";
  const char *play =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_schema_all_steps\",\"revision\":1,"
      "\"entryStepId\":\"play_notice\",\"entryType\":\"play\"}";
  size_t i;
  reset_kit(false);
  memset(&view, 0, sizeof view);
  view.contract_version = "v0";
  view.provider_id = "gemini-live";
  view.adapter = "test_only_not_a_live_client";
  view.mode = "realtime_native_audio";
  view.model_id = "gemini-3.8-live";
  view.live_transport = "not_opened";
  view.input_encoding = "pcm_s16le";
  view.output_encoding = "pcm_s16le";
  view.input_rate_hz = 16000u;
  view.output_rate_hz = 24000u;
  view.caller_selectable_model = false;
  EXPECT_R(yy_check_capability(&view, &verdict), YY_OK);
  EXPECT(verdict.label_matches_draft_allowlist);
  EXPECT(!verdict.model_verified);
  EXPECT(!verdict.socket_opened);
  EXPECT(!verdict.live_transport_opened);
  EXPECT(!verdict.firmware_is_provider_client);
  EXPECT(!verdict.peer_claimed_transport_open);
  view.model_id = "gemini-3.8-live-extended-thinking";
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(!verdict.model_verified);
  view.model_id = "gemini-3.8-live";
  view.provider_id = "other-provider";
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_CAPABILITY);
  view.provider_id = "gemini-live";
  view.adapter = "live_client";
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_CAPABILITY);
  view.adapter = "test_only_not_a_live_client";
  view.live_transport = "opened";
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(verdict.peer_claimed_transport_open);
  EXPECT(!verdict.live_transport_opened);
  EXPECT(!verdict.socket_opened);
  view.live_transport = "not_opened";
  view.caller_selectable_model = true;
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_CAPABILITY);
  view.contract_version = "v1";
  EXPECT_R(yy_check_capability(&view, &verdict), YY_ERR_UNSUPPORTED_VERSION);
  for (i = 0u; i < 6u; i++) {
    EXPECT(yy_describe_step(steps[i], &fact));
    EXPECT(strcmp(fact.execution, "schema_only") == 0);
    EXPECT(!fact.firmware_executes);
  }
  EXPECT(!yy_describe_step("not_a_step", &fact));
  {
    const char *device_claim = "{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_ok\",\"kitId\":\"ab\"}";
    EXPECT_R(yy_parse_device_message(device_claim, strlen(device_claim), &parsed), YY_ERR_UNTRUSTED);
  }
  EXPECT(sizeof(yy_kit) == 2800u);
  EXPECT(sizeof(yy_kit) <= YY_HOST_CONTROL_STRUCT_REGRESSION_CAP);
  EXPECT(sizeof(yy_media_region) == 25600u);
  EXPECT_R(yy_parse_server_message(version, strlen(version), &parsed), YY_ERR_UNSUPPORTED_VERSION);
  EXPECT_R(yy_parse_server_message(untrusted, strlen(untrusted), &parsed), YY_ERR_UNTRUSTED);
  EXPECT_R(yy_parse_server_message(extra, strlen(extra), &parsed), YY_ERR_INVALID);
  EXPECT_R(yy_ingest_server_json(&g_kit, play, strlen(play)), YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(!yy_flow_pinned(&g_kit));
  memset(big, '{', sizeof big);
  EXPECT_R(yy_ingest_server_json(&g_kit, big, 2048u), YY_ERR_INVALID);
  EXPECT_R(yy_ingest_server_json(&g_kit, big, 2049u), YY_ERR_TOO_LARGE);
  for (i = 0u; i < 1000u; i++) {
    EXPECT_R(yy_ingest_server_json(&g_kit, "{", 1u), YY_ERR_INVALID);
  }
  EXPECT(g_kit.diag.rejected_malformed >= 1000u);
  EXPECT(yy_internal_audio_payload_bytes(&g_kit) == 0u);
  EXPECT(sizeof(yy_kit) < sizeof(yy_media_region));
  EXPECT(sizeof(yy_kit) <= YY_HOST_CONTROL_STRUCT_REGRESSION_CAP);
  EXPECT(yy_core_heap_calls() == 0u);
  EXPECT(yy_platform_audio_adapter() == NULL);
  EXPECT(yy_platform_ringer_adapter() == NULL);
  EXPECT(strcmp(yy_esp_idf_target(), "absent") == 0);
  EXPECT(!yy_live_socket_implemented());
  EXPECT(!yy_hardware_ready());
  EXPECT(!yy_six_kit_ready());
  EXPECT(!yy_deployed());
  EXPECT(!yy_live_provider_proof());
  EXPECT(!yy_firmware_records_audio());
  EXPECT(!yy_firmware_exports_transcripts());
  EXPECT(!yy_firmware_uses_nand());
  EXPECT(!yy_public_ai_opt_in());
}

static void test_emergency_not_in_flow(void) {
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"emergency_label\",\"entryType\":\"agent\"}";
  reset_kit(false);
  EXPECT(!yy_event_no911(&g_kit));
  EXPECT(!yy_emergency_ready());
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT(strcmp(g_kit.entry_step_id, "emergency_label") == 0);
  EXPECT_R(yy_platform_emergency_attempt(&g_kit), YY_ERR_EMERGENCY_NOT_PROVISIONED);
  EXPECT(g_kit.diag.emergency_refused == 1u);
  EXPECT(!g_kit.gathering);
  EXPECT(strcmp(g_kit.flow_id, "flow_agent_first_desk") == 0);
  EXPECT(!yy_emergency_ready());
  EXPECT(!yy_event_no911(&g_kit));
  reset_kit(true);
  EXPECT(yy_event_no911(&g_kit));
  EXPECT_R(yy_platform_emergency_attempt(&g_kit), YY_ERR_EVENT_NO911);
  EXPECT(!yy_emergency_ready());
  EXPECT(!yy_flow_pinned(&g_kit));
}

static void test_ack_table_and_pong(void) {
  static const char *refs[] = {"ack_00", "ack_01", "ack_02", "ack_03", "ack_04", "ack_05", "ack_06", "ack_07", "ack_08"};
  char json[96];
  size_t i;
  yy_control_frame frame;
  yy_parsed parsed;
  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  {
    const char *pong = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"nonce_1\"}";
    const char *other = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"nonce_2\"}";
    EXPECT_R(yy_local_ping(&g_kit, "nonce_1"), YY_OK);
    send_offhook();
    EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
    EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
    EXPECT(parsed.kind == YY_PARSED_PING);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_ERR_STALE);
    EXPECT_R(yy_ingest_server_json(&g_kit, other, strlen(other)), YY_ERR_STALE);
  }
  for (i = 0u; i < 8u; i++) {
    snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ack\",\"ref\":\"%s\"}", refs[i]);
    EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_OK);
  }
  snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ack\",\"ref\":\"%s\"}", refs[0]);
  EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_IGNORED_DUPLICATE);
  snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ack\",\"ref\":\"%s\"}", refs[8]);
  /* OPEN Finding 1 / B-2: the 9th distinct ref is a dead end. Kind versus id is not decided. */
  EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_ERR_ACK_CAP);
  EXPECT(g_kit.diag.ack_cap == 1u);
}

static int attach_fail(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  g_attach++;
  return 1;
}

static void test_review_regressions(void) {
  yy_audio_adapter audio = test_audio(false);
  yy_audio_adapter failing;
  yy_media_offer up = device_offer(YY_DIR_UPLINK, false);
  yy_media_offer down = device_offer(YY_DIR_DOWNLINK, true);
  yy_control_frame frame;
  yy_parsed parsed;
  yy_media_region other_region;
  uint8_t sample[2] = {0x11u, 0x22u};
  uint32_t seq = 0u;
  char json[96];
  const char *flow =
      "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
      "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
  const char *hello1 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";
  const char *hello2 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-bbbb\",\"generation\":2}";
  const char *busy = "{\"v\":0,\"type\":\"error\",\"error\":\"busy\"}";
  const char *nul =
      "{\"v\":0,\"type\":\"hello_ok\\u0000zzz\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";
  const char *c1 = "{\"v\":0,\"type\":\"hello_ok\\u001f\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";
  const char *del =
      "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess\\u007f\",\"generation\":1}";
  const char *provider = "{\"v\":0,\"type\":\"error\",\"error\":\"provider_unavailable\"}";
  const char *ring_msg = "{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_front\"}";
  const char *clear_msg = "{\"v\":0,\"type\":\"playback_clear\"}";
  unsigned i;

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  for (i = 0u; i < 8u; i++) {
    snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_%02u\"}", i);
    EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_OK);
  }
  {
    const char *ninth = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_08\"}";
    const char *fresh = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_new\"}";
    const char *again = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_00\"}";
    /* OPEN Finding 1 / B-2: the 9th distinct ref is a dead end. Kind versus id is not decided. */
    EXPECT_R(yy_ingest_server_json(&g_kit, ninth, strlen(ninth)), YY_ERR_ACK_CAP);
    EXPECT(g_kit.diag.ack_cap == 1u);
    EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
    send_offhook();
    EXPECT_R(yy_ingest_server_json(&g_kit, fresh, strlen(fresh)), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, again, strlen(again)), YY_OK);
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_ERR_NO_RESURRECTION);
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_IGNORED_LATE);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_ERR_NO_RESURRECTION);
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, hello2, strlen(hello2)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!g_kit.unbound_close_pending);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello2, strlen(hello2)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_c"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_kit.unbound_close_pending);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_d"), YY_OK);
  send_offhook();
  {
    const char *hello3 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-cccc\",\"generation\":3}";
    /* OPEN F2: announced pre-bind close. This hello still binds. The marker is not a fix. */
    EXPECT_R(yy_ingest_server_json(&g_kit, hello3, strlen(hello3)), YY_OK);
  }
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(yy_hello_correlation_unresolved(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, busy, strlen(busy)), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_parse_device_message(frame.json, frame.length, &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == YY_PARSED_OFFHOOK);
  /* OPEN B-3: a live announced error code is unscoped. Not an accepted rule. */
  EXPECT_R(yy_ingest_server_json(&g_kit, busy, strlen(busy)), YY_ERR_BUSY);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, busy, strlen(busy)), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_IGNORED_DUPLICATE);

  reset_kit(false);
  EXPECT_R(yy_link_hello(&g_kit), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, busy, strlen(busy)), YY_IGNORED_LATE);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO);

  reset_kit(false);
  for (i = 0u; i < 8u; i++) {
    snprintf(json, sizeof json, "n%u", i);
    EXPECT_R(yy_local_ping(&g_kit, json), YY_OK);
  }
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_IGNORED_DUPLICATE);

  reset_kit(false);
  bind_audio_and_media(&audio);
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
  EXPECT(g_attach == 1);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
  EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
  EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_ERR_BACKPRESSURE);
  EXPECT_R(yy_release_uplink(&g_kit, 0u), YY_OK);
  EXPECT(g_media.uplink[0][0] == 0u);
  EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
  EXPECT(seq == 2u);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
  EXPECT_R(yy_negotiate_media(&g_kit, &down), YY_OK);
  for (i = 0u; i < 4u; i++) {
    snprintf(json, sizeof json,
             "{\"v\":0,\"type\":\"audio_out\",\"seq\":%u,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}", i);
    EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_OK);
  }
  {
    const char *fifth =
        "{\"v\":0,\"type\":\"audio_out\",\"seq\":4,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
    EXPECT_R(yy_ingest_server_json(&g_kit, fifth, strlen(fifth)), YY_ERR_BACKPRESSURE);
    EXPECT_R(yy_release_downlink(&g_kit, 0u), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, fifth, strlen(fifth)), YY_OK);
  }

  reset_kit(false);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);
  EXPECT(!g_kit.call_completed);
  EXPECT(!g_kit.ring_outstanding);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  EXPECT_R(yy_ring_withdraw(&g_kit, "ring_front"), YY_OK);
  EXPECT(!g_kit.ring_outstanding);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  EXPECT_R(yy_parse_server_message(nul, strlen(nul), &parsed), YY_ERR_INVALID);
  EXPECT_R(yy_parse_server_message(c1, strlen(c1), &parsed), YY_ERR_INVALID);
  EXPECT_R(yy_parse_server_message(del, strlen(del), &parsed), YY_ERR_INVALID);
  /* OPEN B-3: provider_unavailable is a v0.1 error token. The v0 parser rejects it. Not adoption. */
  EXPECT_R(yy_parse_server_message(provider, strlen(provider), &parsed), YY_ERR_INVALID);
  /* OPEN Finding 15: ring is not a device command in this core. */
  EXPECT_R(yy_parse_server_message(ring_msg, strlen(ring_msg), &parsed), YY_ERR_INVALID);
  /* OPEN P8 / Finding 15: playback_clear is not parsed. Playout is not implemented. */
  EXPECT_R(yy_parse_server_message(clear_msg, strlen(clear_msg), &parsed), YY_ERR_INVALID);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_local_ping(&g_kit, "n_drop"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  {
    const char *pong = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n_drop\"}";
    EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_ERR_STALE);
  }

  reset_kit(false);
  memset(&failing, 0, sizeof failing);
  failing.name = "attach_fails";
  failing.present = true;
  failing.supports_device_uplink_pcm_s16le_16000 = true;
  failing.on_attach = attach_fail;
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &failing), YY_OK);
  g_attach = 0;
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_ERR_ATTACH_FAILED);
  EXPECT(!g_kit.uplink_negotiated);
  EXPECT(g_attach == 1);
  memset(&up.mime, 'A', sizeof up.mime);
  up.mime_present = true;
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &audio), YY_OK);
  EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_ERR_UNSUPPORTED_MEDIA);
  memset(&other_region, 0, sizeof other_region);
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_PSRAM), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_bind_media(&g_kit, &other_region, YY_POOL_PSRAM), YY_ERR_BUSY);
  EXPECT(g_kit.media == &g_media);
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_INTERNAL), YY_ERR_POOL);
  EXPECT(g_kit.media == &g_media);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  send_offhook();
  /* OPEN F8: the first epoch can still pin a flow before hello_ok. Receive order is not ratified. */
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
  EXPECT(yy_flow_pinned(&g_kit));
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_next"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_IGNORED_LATE);
  EXPECT(!yy_flow_pinned(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, hello2, strlen(hello2)), YY_IGNORED_LATE);
  EXPECT(!yy_session_bound(&g_kit));
}

static void test_second_review(void) {
  yy_control_frame frame;
  yy_parsed parsed;
  const char *hello1 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";
  const char *hello2 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-bbbb\",\"generation\":2}";
  const char *hello5 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-cccc\",\"generation\":5}";
  const char *hello6 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-dddd\",\"generation\":6}";
  const char *pong = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n_sent\"}";
  const char *pong_queued = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n_wait\"}";
  const char *del =
      "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\\u007f\",\"generation\":1}";
  const char *newline =
      "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\\n\",\"generation\":1}";
  const char *clean = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT(g_kit.closed_generation == 1u);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!g_kit.unbound_close_pending);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_c"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_kit.unbound_close_pending);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_d"), YY_OK);
  send_offhook();
  /* OPEN F2: announced pre-bind close. This hello still binds. The marker is not a fix. */
  EXPECT_R(yy_ingest_server_json(&g_kit, hello2, strlen(hello2)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(yy_hello_correlation_unresolved(&g_kit));
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT(!g_kit.unbound_close_pending);

  reset_kit(false);
  EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
  EXPECT_R(yy_link_lost(&g_kit), YY_OK);
  EXPECT(!g_kit.call_completed);
  EXPECT(!g_kit.require_fresh_session);
  EXPECT(!g_kit.ring_outstanding);
  EXPECT_R(yy_link_hello(&g_kit), YY_OK);
  EXPECT(!g_kit.resume_refused);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, hello5, strlen(hello5)), YY_IGNORED_LATE);
  EXPECT(g_kit.highest_rejected_generation == 5u);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello5, strlen(hello5)), YY_ERR_NO_RESURRECTION);
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, hello6, strlen(hello6)), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_link_lost(&g_kit), YY_OK);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "n_sent"), YY_OK);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_OK);
  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "n_wait"), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong_queued, strlen(pong_queued)), YY_ERR_STALE);

  EXPECT_R(yy_parse_server_message(del, strlen(del), &parsed), YY_ERR_INVALID);
  EXPECT_R(yy_parse_server_message(newline, strlen(newline), &parsed), YY_ERR_INVALID);
  EXPECT_R(yy_parse_server_message(clean, strlen(clean), &parsed), YY_OK);
  EXPECT(parsed.kind == YY_PARSED_HELLO_OK);

  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "n_sent"), YY_OK);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_ERR_STALE);

  reset_kit(false);
  {
    yy_audio_adapter audio = test_audio(false);
    yy_audio_adapter other = test_audio(false);
    const char *flow =
        "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
        "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}";
    const char *remote = "{\"v\":0,\"type\":\"hangup\",\"reason\":\"policy\"}";
    EXPECT_R(yy_bind_audio_adapter(&g_kit, &audio), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_offhook"), YY_OK);
    EXPECT_R(yy_bind_audio_adapter(&g_kit, &other), YY_ERR_BUSY);
    EXPECT(g_kit.audio == &audio);
    send_offhook();
    EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, flow, strlen(flow)), YY_OK);
    /* OPEN P22: server hangup while the hook is up clears the session and leaves the handset occupied. Not an accepted rule. */
    EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_OK);
    EXPECT(yy_occupied(&g_kit));
    EXPECT(yy_flow_pinned(&g_kit));
    EXPECT(!yy_session_bound(&g_kit));
    EXPECT(g_kit.session_id[0] == '\0');
    EXPECT(g_kit.bound_generation == 0u);
    EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_next"), YY_OK);
    send_offhook();
    EXPECT_R(yy_ingest_server_json(&g_kit, hello2, strlen(hello2)), YY_OK);
    EXPECT(yy_session_bound(&g_kit));
    EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  }

  reset_kit(false);
  {
    yy_ringer_adapter ringer = test_ringer();
    const char *idle_ack = "{\"v\":0,\"type\":\"ack\",\"ref\":\"ack_idle\"}";
    const char *pong_one = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n_one\"}";
    const char *pong_two = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n_two\"}";
    const char *controls[] = {"\\b", "\\f", "\\r", "\\t"};
    char raw[96];
    size_t n;
    EXPECT_R(yy_ingest_server_json(&g_kit, idle_ack, strlen(idle_ack)), YY_IGNORED_LATE);
    EXPECT(g_kit.seen_ack_count == 0u);
    EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_OK);
    EXPECT_R(yy_ring_offer(&g_kit, "ring_front"), YY_OK);
    EXPECT_R(yy_bind_ringer_adapter(&g_kit, &ringer), YY_ERR_BUSY);
    EXPECT(g_kit.ringer == &ringer);
    reset_kit(false);
    EXPECT_R(yy_local_ping(&g_kit, "n_one"), YY_OK);
    EXPECT_R(yy_local_ping(&g_kit, "n_two"), YY_OK);
    EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong_one, strlen(pong_one)), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong_two, strlen(pong_two)), YY_ERR_STALE);
    EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong_two, strlen(pong_two)), YY_OK);
    for (n = 0u; n < 4u; n++) {
      snprintf(raw, sizeof raw, "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"ab%s\",\"generation\":1}", controls[n]);
      EXPECT_R(yy_parse_server_message(raw, strlen(raw), &parsed), YY_ERR_INVALID);
    }
    snprintf(raw, sizeof raw, "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"ab%c\",\"generation\":1}", 0x7f);
    EXPECT_R(yy_parse_server_message(raw, strlen(raw), &parsed), YY_ERR_INVALID);
    snprintf(raw, sizeof raw, "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"ab%c\",\"generation\":1}", 0x80);
    EXPECT_R(yy_parse_server_message(raw, strlen(raw), &parsed), YY_ERR_INVALID);
    snprintf(raw, sizeof raw, "{\"%c\":\"x\",\"v\":0}", 0x7f);
    EXPECT_R(yy_parse_server_message(raw, strlen(raw), &parsed), YY_ERR_INVALID);
    snprintf(raw, sizeof raw, "{\"%c\":\"x\",\"v\":0}", 0x80);
    EXPECT_R(yy_parse_server_message(raw, strlen(raw), &parsed), YY_ERR_INVALID);
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_HANGUP);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_kit.unbound_close_pending);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  /* OPEN F2: announced pre-bind close. This hello still binds. The marker is not a fix. */
  EXPECT_R(yy_ingest_server_json(&g_kit, hello1, strlen(hello1)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(yy_hello_correlation_unresolved(&g_kit));
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));
  EXPECT(yy_occupied(&g_kit));
}

static void expect_polled(yy_parsed_kind kind) {
  yy_control_frame frame;
  yy_parsed parsed;
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_OK);
  EXPECT(yy_parse_device_message(frame.json, frame.length, &parsed) == YY_OK);
  EXPECT(parsed.kind == kind);
}

static void test_queue_ownership(void) {
  yy_control_frame frame;
  const char *hello_a = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-aaaa\",\"generation\":1}";
  const char *hello_b = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-bbbb\",\"generation\":2}";
  const char *remote = "{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\"}";
  const char *busy = "{\"v\":0,\"type\":\"error\",\"error\":\"busy\"}";
  const char *status = "{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":true}";
  const char *ack = "{\"v\":0,\"type\":\"ack\",\"ref\":\"hangup\"}";
  const char *audio = "{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
  const char *pong1 = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n1\"}";
  const char *pong2 = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"n2\"}";

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 0u);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 0u);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(g_kit.priority_count == 0u);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_x"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_CANCEL);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_HANGUP);
  expect_polled(YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_kit.priority_count == 1u);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_HANGUP);
  expect_polled(YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_poll_control(&g_kit, &frame), YY_EMPTY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  expect_polled(YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_CANCEL);
  expect_polled(YY_PARSED_CANCEL);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_a, strlen(hello_a)), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  expect_polled(YY_PARSED_DEVICE_HANGUP);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(!g_kit.suppress_late);
  expect_polled(YY_PARSED_HELLO);
  expect_polled(YY_PARSED_OFFHOOK);
  EXPECT(g_kit.offhook_announced);
  /* OPEN R-1: post-poll server hangup still suppresses this attempt. Not an accepted rule. */
  EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_OK);
  EXPECT(g_kit.suppress_late);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(!yy_session_bound(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_b, strlen(hello_b)), YY_IGNORED_LATE);

  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "n1"), YY_OK);
  expect_polled(YY_PARSED_PING);
  EXPECT_R(yy_local_ping(&g_kit, "n2"), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong1, strlen(pong1)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong2, strlen(pong2)), YY_ERR_STALE);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_IGNORED_LATE);
  EXPECT(g_kit.seen_ack_count == 0u);
  EXPECT_R(yy_ingest_server_json(&g_kit, status, strlen(status)), YY_IGNORED_LATE);
  EXPECT(!g_kit.server_reported_agent_ready);
  EXPECT_R(yy_ingest_server_json(&g_kit, busy, strlen(busy)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, audio, strlen(audio)), YY_IGNORED_LATE);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_OK);
  EXPECT(g_kit.seen_ack_count == 1u);
  EXPECT_R(yy_ingest_server_json(&g_kit, status, strlen(status)), YY_OK);
  EXPECT(g_kit.server_reported_agent_ready);
  EXPECT(!yy_local_agent_ready(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_a, strlen(hello_a)), YY_OK);
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  EXPECT(g_kit.offhook_announced);
  EXPECT(g_kit.priority_count == 0u);
  /* OPEN T-2: one drain already announced B. The echo still suppresses B. Not an accepted rule. */
  EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_OK);
  EXPECT(g_kit.suppress_late);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_ingest_server_json(&g_kit, ack, strlen(ack)), YY_IGNORED_LATE);
  EXPECT(g_kit.seen_ack_count == 0u);
  EXPECT_R(yy_ingest_server_json(&g_kit, status, strlen(status)), YY_IGNORED_LATE);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_b, strlen(hello_b)), YY_IGNORED_LATE);
  EXPECT(g_kit.highest_rejected_generation == 2u);

  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "n1"), YY_OK);
  expect_polled(YY_PARSED_PING);
  EXPECT_R(yy_local_ping(&g_kit, "n2"), YY_OK);
  expect_polled(YY_PARSED_PING);
  EXPECT(g_kit.armed_ping_count == 2u);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong1, strlen(pong1)), YY_OK);
  EXPECT(g_kit.armed_ping_count == 1u);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong2, strlen(pong2)), YY_OK);
  EXPECT(g_kit.armed_ping_count == 0u);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong1, strlen(pong1)), YY_ERR_STALE);
  EXPECT_R(yy_local_ping(&g_kit, "n1"), YY_OK);
  EXPECT_R(yy_local_ping(&g_kit, "n1"), YY_IGNORED_DUPLICATE);
  expect_polled(YY_PARSED_PING);
  EXPECT_R(yy_local_ping(&g_kit, "n1"), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_local_ping(&g_kit, "n2"), YY_OK);
  expect_polled(YY_PARSED_PING);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong2, strlen(pong2)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, pong1, strlen(pong1)), YY_OK);
  EXPECT_R(yy_local_ping(&g_kit, "q1"), YY_OK);
  EXPECT_R(yy_local_ping(&g_kit, "q2"), YY_OK);
  EXPECT(g_kit.control_count == 2u);
  EXPECT(g_kit.armed_ping_count == 0u);
  expect_polled(YY_PARSED_PING);
  EXPECT(g_kit.armed_ping_count == 1u);
  EXPECT(g_kit.control_count == 1u);

  reset_kit(false);
  {
    unsigned n;
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char nonce[16];
      snprintf(nonce, sizeof nonce, "p%u", n);
      EXPECT_R(yy_local_ping(&g_kit, nonce), YY_OK);
      expect_polled(YY_PARSED_PING);
    }
    EXPECT(g_kit.armed_ping_count == YY_CONTROL_SLOTS);
    EXPECT_R(yy_local_ping(&g_kit, "p0"), YY_IGNORED_DUPLICATE);
    EXPECT_R(yy_local_ping(&g_kit, "p_new"), YY_OK);
    EXPECT(g_kit.control_count == 1u);
    expect_polled(YY_PARSED_PING);
    EXPECT(g_kit.armed_ping_count == YY_CONTROL_SLOTS);
    EXPECT(g_kit.control_count == 0u);
    {
      const char *oldest = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"p0\"}";
      const char *newest = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"p_new\"}";
      EXPECT_R(yy_ingest_server_json(&g_kit, oldest, strlen(oldest)), YY_ERR_STALE);
      EXPECT_R(yy_ingest_server_json(&g_kit, newest, strlen(newest)), YY_OK);
      EXPECT(g_kit.diag.ping_evicted == 1u);
    }
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT(g_kit.offhook_announced);
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(g_kit.local_cancel_latched);
  EXPECT_R(yy_link_lost(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT(!g_kit.offhook_announced);
  EXPECT(!g_kit.local_cancel_latched);
  EXPECT(g_kit.armed_ping_count == 0u);
  EXPECT(g_kit.priority_count == 0u);

  reset_kit(false);
  EXPECT_R(yy_local_ping(&g_kit, "idle1"), YY_OK);
  expect_polled(YY_PARSED_PING);
  EXPECT(g_kit.armed_ping_count == 1u);
  EXPECT_R(yy_link_lost(&g_kit), YY_OK);
  EXPECT(g_kit.armed_ping_count == 0u);
  {
    const char *pong = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"idle1\"}";
    EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_ERR_STALE);
  }

  reset_kit(false);
  {
    yy_control_frame bad;
    uint32_t before;
    const char *pong = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"gone\"}";
    EXPECT_R(yy_local_ping(&g_kit, "gone"), YY_OK);
    g_kit.control[g_kit.control_head].json[0] = 'x';
    before = g_kit.diag.ping_nonce_unreadable;
    EXPECT_R(yy_poll_control(&g_kit, &bad), YY_OK);
    EXPECT(g_kit.diag.ping_nonce_unreadable == before + 1u);
    EXPECT(g_kit.diag.rejected_malformed == 0u);
    EXPECT(g_kit.armed_ping_count == 0u);
    EXPECT_R(yy_ingest_server_json(&g_kit, pong, strlen(pong)), YY_ERR_STALE);
  }

  reset_kit(false);
  {
    unsigned n;
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char nonce[16];
      snprintf(nonce, sizeof nonce, "q%u", n);
      EXPECT_R(yy_local_ping(&g_kit, nonce), YY_OK);
    }
    EXPECT(g_kit.control_count == YY_CONTROL_SLOTS);
    EXPECT(g_kit.armed_ping_count == 0u);
    EXPECT_R(yy_local_ping(&g_kit, "qfull"), YY_ERR_BACKPRESSURE);
    EXPECT(g_kit.control_count == YY_CONTROL_SLOTS);
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  /* OPEN R-1: the first server hangup after the off-hook was polled still suppresses. Not an accepted rule. */
  EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_OK);
  EXPECT(g_kit.suppress_late);
  EXPECT_R(yy_ingest_server_json(&g_kit, remote, strlen(remote)), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_ERR_BUSY);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_a, strlen(hello_a)), YY_OK);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_b, strlen(hello_b)), YY_ERR_CROSS_SESSION);
  EXPECT(g_kit.highest_rejected_generation == 2u);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_b"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_b, strlen(hello_b)), YY_ERR_NO_RESURRECTION);
  {
    const char *hello3 = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-cccc\",\"generation\":3}";
    EXPECT_R(yy_ingest_server_json(&g_kit, hello3, strlen(hello3)), YY_OK);
  }
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(!yy_hello_correlation_unresolved(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  {
    yy_parsed parsed;
    const char *unauth = "{\"v\":0,\"type\":\"error\",\"error\":\"unauthorized\"}";
    const char *forbidden = "{\"v\":0,\"type\":\"error\",\"error\":\"unauthorized\",\"kitId\":\"kit_a\"}";
    /* OPEN B-3: a live announced error code is unscoped. Not an accepted rule. */
    EXPECT_R(yy_ingest_server_json(&g_kit, unauth, strlen(unauth)), YY_ERR_UNAUTHORIZED);
    EXPECT_R(yy_parse_server_message(forbidden, strlen(forbidden), &parsed), YY_ERR_UNTRUSTED);
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_floor"), YY_OK);
  send_offhook();
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_a, strlen(hello_a)), YY_OK);
  {
    /* OPEN V-1 / N-3: a cross-session maximum generation pins the floor. No ceiling was added. */
    const char *poison = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-poison\",\"generation\":4294967295}";
    const char *later = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-later\",\"generation\":3}";
    EXPECT_R(yy_ingest_server_json(&g_kit, poison, strlen(poison)), YY_ERR_CROSS_SESSION);
    EXPECT(g_kit.highest_rejected_generation == 4294967295u);
    EXPECT(yy_session_bound(&g_kit));
    EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_next"), YY_OK);
    send_offhook();
    EXPECT_R(yy_ingest_server_json(&g_kit, later, strlen(later)), YY_ERR_NO_RESURRECTION);
    EXPECT(!yy_session_bound(&g_kit));
  }

  reset_kit(false);
  {
    unsigned n;
    uint32_t evicted_before = g_kit.diag.ping_evicted;
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char nonce[16];
      snprintf(nonce, sizeof nonce, "p%u", n);
      EXPECT_R(yy_local_ping(&g_kit, nonce), YY_OK);
      expect_polled(YY_PARSED_PING);
    }
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char nonce[16];
      snprintf(nonce, sizeof nonce, "q%u", n);
      EXPECT_R(yy_local_ping(&g_kit, nonce), YY_OK);
    }
    EXPECT(g_kit.armed_ping_count == YY_CONTROL_SLOTS);
    EXPECT(g_kit.control_count == YY_CONTROL_SLOTS);
    EXPECT_R(yy_local_ping(&g_kit, "p0"), YY_IGNORED_DUPLICATE);
    EXPECT_R(yy_local_ping(&g_kit, "q0"), YY_IGNORED_DUPLICATE);
    EXPECT(g_kit.control_count == YY_CONTROL_SLOTS);
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) expect_polled(YY_PARSED_PING);
    EXPECT(g_kit.control_count == 0u);
    EXPECT(g_kit.armed_ping_count == YY_CONTROL_SLOTS);
    EXPECT(g_kit.diag.ping_evicted == evicted_before + YY_CONTROL_SLOTS);
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char json[64];
      snprintf(json, sizeof json, "{\"v\":0,\"type\":\"pong\",\"nonce\":\"p%u\"}", n);
      EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_ERR_STALE);
    }
    for (n = 0u; n < YY_CONTROL_SLOTS; n++) {
      char json[64];
      snprintf(json, sizeof json, "{\"v\":0,\"type\":\"pong\",\"nonce\":\"q%u\"}", n);
      EXPECT_R(yy_ingest_server_json(&g_kit, json, strlen(json)), YY_OK);
    }
    EXPECT(g_kit.armed_ping_count == 0u);
  }

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  g_kit.priority_count = 1u;
  g_kit.priority[0].kind = YY_SLOT_HANGUP;
  g_kit.priority[0].length = 1u;
  EXPECT_R(yy_local_hangup(&g_kit), YY_ERR_BACKPRESSURE);
  EXPECT(g_kit.diag.backpressure == 1u);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.offhook_announced);
  EXPECT(strcmp(g_kit.intent_id, "intent_a") == 0);
  g_kit.priority_count = 0u;
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(!yy_occupied(&g_kit));

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_a"), YY_OK);
  send_offhook();
  g_kit.priority_count = 1u;
  g_kit.priority[0].kind = YY_SLOT_HANGUP;
  g_kit.priority[0].length = 1u;
  EXPECT_R(yy_local_cancel(&g_kit), YY_ERR_BACKPRESSURE);
  EXPECT(g_kit.diag.backpressure == 1u);
  EXPECT(yy_occupied(&g_kit));
  EXPECT(g_kit.offhook_announced);
  EXPECT(!g_kit.local_cancel_latched);
  EXPECT(g_kit.priority_count == 1u);
  g_kit.priority_count = 0u;
  EXPECT_R(yy_local_cancel(&g_kit), YY_OK);
  EXPECT(g_kit.local_cancel_latched);
  EXPECT(g_kit.priority_count == 1u);
  EXPECT(g_kit.priority[g_kit.priority_head].kind == YY_SLOT_CANCEL);

  reset_kit(false);
  EXPECT_R(yy_link_hello(&g_kit), YY_OK);
  EXPECT(g_kit.control_count == 1u);
  EXPECT_R(yy_link_hello(&g_kit), YY_IGNORED_DUPLICATE);
  EXPECT(g_kit.control_count == 1u);
  EXPECT(g_kit.diag.ignored_duplicate == 1u);
  expect_polled(YY_PARSED_HELLO);

  reset_kit(false);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_seen"), YY_OK);
  send_offhook();
  EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
  EXPECT(g_kit.unbound_close_pending);
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_a, strlen(hello_a)), YY_ERR_NO_RESURRECTION);
  EXPECT(g_kit.highest_rejected_generation == 1u);
  EXPECT_R(yy_local_offhook(&g_kit, "intent_next"), YY_OK);
  send_offhook();
  /* OPEN E-9: gen1 was seen and refused. gen2 still binds and the marker stays true. Not one hello_ok per off-hook. */
  EXPECT_R(yy_ingest_server_json(&g_kit, hello_b, strlen(hello_b)), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  EXPECT(yy_hello_correlation_unresolved(&g_kit));

  reset_kit(false);
  {
    yy_audio_adapter uplink_audio = test_audio(false);
    yy_media_offer up = device_offer(YY_DIR_UPLINK, false);
    uint8_t sample[2] = {1u, 2u};
    uint32_t seq = 99u;
    const char *bound = "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"sess-uplink\",\"generation\":4}";
    bind_audio_and_media(&uplink_audio);
    EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_up_a"), YY_OK);
    /* OPEN F8-class / Y-2: the first epoch accepts uplink before poll or bind. This records the asymmetry. It does not choose a receive order. */
    EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
    EXPECT(seq == 0u);
    EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
    EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_up_b"), YY_OK);
    {
      uint32_t late = g_kit.diag.ignored_late;
      EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_IGNORED_LATE);
      EXPECT(g_kit.diag.ignored_late == late + 1u);
      send_offhook();
      EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_IGNORED_LATE);
      EXPECT(g_kit.diag.ignored_late == late + 2u);
    }
    EXPECT_R(yy_ingest_server_json(&g_kit, bound, strlen(bound)), YY_OK);
    EXPECT(!yy_hello_correlation_unresolved(&g_kit));
    EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
    EXPECT(seq == 0u);
  }

  reset_kit(false);
  {
    yy_audio_adapter post_audio = test_audio(false);
    yy_media_offer up = device_offer(YY_DIR_UPLINK, false);
    uint8_t sample[2] = {3u, 4u};
    uint32_t seq = 99u;
    bind_audio_and_media(&post_audio);
    EXPECT_R(yy_negotiate_media(&g_kit, &up), YY_OK);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_up_poll"), YY_OK);
    send_offhook();
    /* OPEN Y-2: first epoch, after the poll and before bind. Flow is late before the poll in every epoch. Uplink is accepted here. Not a receive order. */
    EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_OK);
    EXPECT(seq == 0u);
    EXPECT(!yy_session_bound(&g_kit));
    EXPECT(g_kit.diag.ignored_late == 0u);
  }

  reset_kit(false);
  {
    uint8_t sample[2] = {5u, 6u};
    uint32_t seq = 99u;
    EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_ERR_NOT_OCCUPIED);
    EXPECT(g_kit.diag.ignored_late == 0u);
    EXPECT_R(yy_local_offhook(&g_kit, "intent_idle_up"), YY_OK);
    EXPECT_R(yy_local_hangup(&g_kit), YY_OK);
    EXPECT(g_kit.call_completed);
    EXPECT(!yy_occupied(&g_kit));
    EXPECT_R(yy_submit_uplink(&g_kit, sample, sizeof sample, &seq), YY_IGNORED_LATE);
    EXPECT(g_kit.diag.ignored_late == 1u);
  }
}

int main(void) {
  test_agent_first_occupies_without_gather();
  test_hangup_and_cancel_suppress_late();
  test_cancel_keeps_hook_and_drops_media();
  test_epoch_dedup_and_no_resurrection();
  test_ring_truth_and_busy();
  test_media_fail_closed();
  test_capability_and_malformed_bounds();
  test_emergency_not_in_flow();
  test_ack_table_and_pong();
  test_review_regressions();
  test_second_review();
  test_queue_ownership();
  printf(
      "HOST_MEASUREMENT abi=lp64 control_bytes=%zu media_bytes=%zu parsed_bytes=%zu uplink_cap=%u "
      "downlink_cap=%u json_cap=%u legacy_frame=%u control_slots=%u downlink_slots=%u esp_idf=%s heap_calls=%u\n",
      sizeof(yy_kit), sizeof(yy_media_region), sizeof(yy_parsed), YY_UPLINK_FRAME_MAX, YY_DOWNLINK_FRAME_MAX,
      YY_JSON_MAX, YY_LEGACY_RELAY_FRAME_BYTES, YY_CONTROL_SLOTS, YY_DOWNLINK_SLOTS, yy_esp_idf_target(),
      yy_core_heap_calls());
  printf("TESTS passed=%d failed=%d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
