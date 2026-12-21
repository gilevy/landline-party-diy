/*
 * Host test for the audio pump (src/pump.c) against a simulated Worker.
 *
 * The simulated Worker follows worker/backend/src/do/device-link.ts for the parts that matter here: it reserves at
 * most two uplink descriptors and expects each one's bytes next, hands the kit at most four downlink frames at a
 * time, holds the rest, and sends more only as `audio_out` acks return credit. The simulated platform is a play
 * buffer and a capture source. Nothing here is a real Worker, a real socket or a real codec.
 */
#include "yy_pump.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_checks;
static int g_failed;

#define CHECK(cond) \
  do { \
    g_checks++; \
    if (!(cond)) { \
      g_failed++; \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond); \
    } \
  } while (0)

#define CONN "11111111-1111-4111-8111-111111111111"
#define SESSION "33333333-3333-4333-8333-333333333333"

/* ---- messages in flight from the simulated Worker to the kit ---- */

#define MSG_MAX 4096
typedef struct msg {
  bool binary;
  size_t len;
  char data[YY_DOWNLINK_FRAME_MAX + 8u];
} msg;
static msg g_to_kit[MSG_MAX];
static unsigned g_to_kit_head;
static unsigned g_to_kit_count;

static void to_kit(bool binary, const void *data, size_t len) {
  msg *m;
  if (g_to_kit_count >= MSG_MAX || len > YY_DOWNLINK_FRAME_MAX) {
    CHECK(0);
    return;
  }
  m = &g_to_kit[(g_to_kit_head + g_to_kit_count++) % MSG_MAX];
  m->binary = binary;
  m->len = len;
  memcpy(m->data, data, len);
  m->data[len] = '\0';
}

static void to_kit_text(const char *json) { to_kit(false, json, strlen(json)); }

/* ---- simulated Worker ---- */

typedef struct sim_worker {
  /* uplink */
  uint32_t next_uplink_seq;
  uint32_t reserved_seq[2];
  uint32_t reserved_len[2];
  unsigned reserved;
  uint32_t uplink_frames;
  uint32_t uplink_bytes;
  uint32_t uplink_errors;
  bool expect_binary;
  /* downlink */
  uint32_t downlink_seq;
  uint32_t window_seq[4];
  unsigned window;
  uint8_t held[200][4800];
  uint32_t held_len[200];
  unsigned held_head;
  unsigned held_count;
  uint32_t acks;
  uint32_t last_ack_seq;
  bool acks_in_order;
  uint32_t frames_handed;
  /* control */
  uint32_t generation;
  uint32_t epoch;
  bool hangup_seen;
  uint32_t text_after_hangup;
  uint32_t binary_after_hangup;
  bool fail_sends;
  /* A send that returns false after this many more sends. 0 = never. */
  unsigned fail_after;
} sim_worker;

static sim_worker g_w;

static void worker_send_frame(const uint8_t *bytes, uint32_t len) {
  char json[128];
  snprintf(json, sizeof json, "{\"v\":0,\"type\":\"audio_out\",\"seq\":%u,\"format\":\"pcm_s16le_24000\",\"byteLength\":%u}",
           (unsigned)g_w.downlink_seq, (unsigned)len);
  g_w.window_seq[g_w.window++] = g_w.downlink_seq++;
  g_w.frames_handed++;
  to_kit_text(json);
  to_kit(true, bytes, len);
}

static void worker_drain(void) {
  while (g_w.held_count > 0u && g_w.window < 4u) {
    worker_send_frame(g_w.held[g_w.held_head], g_w.held_len[g_w.held_head]);
    g_w.held_head = (g_w.held_head + 1u) % 200u;
    g_w.held_count--;
  }
}

/* Provider audio arrives at the Worker: `bytes` of 24 kHz PCM, split into frames of at most 4800 bytes. */
static void worker_provider_audio(const uint8_t *bytes, uint32_t len) {
  uint32_t at = 0u;
  while (at < len) {
    uint32_t n = len - at > 4800u ? 4800u : len - at;
    if (g_w.held_count == 0u && g_w.window < 4u) {
      worker_send_frame(bytes + at, n);
    } else if (g_w.held_count < 200u) {
      unsigned slot = (g_w.held_head + g_w.held_count++) % 200u;
      memcpy(g_w.held[slot], bytes + at, n);
      g_w.held_len[slot] = n;
    } else {
      CHECK(0);
    }
    at += n;
  }
}

static uint32_t field(const char *json, const char *key) {
  const char *at = strstr(json, key);
  return at == NULL ? 0xffffffffu : (uint32_t)strtoul(at + strlen(key), NULL, 10);
}

static bool worker_text(void *ctx, const char *json, size_t len) {
  char reply[512];
  (void)ctx;
  (void)len;
  if (g_w.fail_sends) return false;
  if (g_w.fail_after > 0u && --g_w.fail_after == 0u) {
    g_w.fail_sends = true;
    return false;
  }
  if (g_w.hangup_seen && strstr(json, "\"type\":\"ping\"") == NULL) g_w.text_after_hangup++;
  /* A descriptor must be followed by its bytes before anything else. */
  CHECK(!g_w.expect_binary);
  if (strstr(json, "\"type\":\"hello\"") != NULL) {
    to_kit_text("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}");
  } else if (strstr(json, "\"type\":\"offhook\"") != NULL) {
    const char *intent = strstr(json, "\"intentId\":\"");
    char id[80] = "";
    if (intent != NULL) sscanf(intent + 12, "%79[^\"]", id);
    g_w.epoch = field(json, "\"socketEpoch\":");
    g_w.generation++;
    g_w.hangup_seen = false;
    g_w.next_uplink_seq = 0u;
    g_w.reserved = 0u;
    g_w.downlink_seq = 0u;
    g_w.window = 0u;
    g_w.held_count = 0u;
    snprintf(reply, sizeof reply,
             "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" SESSION "\",\"generation\":%u,\"intentId\":\"%s\","
             "\"socketEpoch\":%u,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}",
             (unsigned)g_w.generation, id, (unsigned)g_w.epoch);
    to_kit_text(reply);
    to_kit_text("{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":false}");
    to_kit_text("{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,"
                "\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}");
  } else if (strstr(json, "\"type\":\"audio_in\"") != NULL) {
    uint32_t seq = field(json, "\"seq\":");
    uint32_t bytes = field(json, "\"byteLength\":");
    if (g_w.reserved >= 2u || seq != g_w.next_uplink_seq + g_w.reserved) {
      g_w.uplink_errors++;
    } else {
      g_w.reserved_seq[g_w.reserved] = seq;
      g_w.reserved_len[g_w.reserved] = bytes;
      g_w.reserved++;
      g_w.expect_binary = true;
      snprintf(reply, sizeof reply, "{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_in\",\"seq\":%u}", (unsigned)seq);
      to_kit_text(reply);
    }
  } else if (strstr(json, "\"type\":\"ack\"") != NULL && strstr(json, "\"ref\":\"audio_out\"") != NULL) {
    uint32_t seq = field(json, "\"seq\":");
    unsigned i;
    /* Credit must name a frame in the window and the bound generation. */
    CHECK(field(json, "\"generation\":") == g_w.generation);
    for (i = 0u; i < g_w.window; i++) {
      if (g_w.window_seq[i] == seq) break;
    }
    CHECK(i < g_w.window);
    if (i < g_w.window) {
      if (g_w.acks > 0u && seq != g_w.last_ack_seq + 1u) g_w.acks_in_order = false;
      g_w.last_ack_seq = seq;
      g_w.acks++;
      memmove(&g_w.window_seq[i], &g_w.window_seq[i + 1u], (g_w.window - i - 1u) * sizeof g_w.window_seq[0]);
      g_w.window--;
      worker_drain();
    }
  } else if (strstr(json, "\"type\":\"hangup\"") != NULL) {
    g_w.hangup_seen = true;
    g_w.held_count = 0u;
    g_w.window = 0u;
    snprintf(reply, sizeof reply,
             "{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\",\"cause\":\"hook\",\"scope\":\"session\",\"generation\":%u,"
             "\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":%u,"
             "\"nextSocketEpoch\":%u}",
             (unsigned)g_w.generation, (unsigned)g_w.epoch, (unsigned)g_w.epoch + 1u);
    to_kit_text(reply);
  }
  return true;
}

/* Every uplink sample the Worker received, in order, so a test can compare it with what was captured. */
#define UP_KEEP 200000u
static int16_t g_up[UP_KEEP];
static uint32_t g_up_n;

static bool worker_binary(void *ctx, const void *data, size_t len) {
  (void)ctx;
  if (g_w.fail_sends) return false;
  if (g_up_n + len / 2u <= UP_KEEP) {
    memcpy(&g_up[g_up_n], data, len - len % 2u);
    g_up_n += (uint32_t)(len / 2u);
  }
  if (g_w.hangup_seen) g_w.binary_after_hangup++;
  /* Bytes are only ever sent straight after their descriptor, and at the declared length. */
  CHECK(g_w.expect_binary);
  CHECK(g_w.reserved > 0u && g_w.reserved_len[0] == len);
  g_w.expect_binary = false;
  if (g_w.reserved > 0u) {
    g_w.next_uplink_seq = g_w.reserved_seq[0] + 1u;
    g_w.reserved_seq[0] = g_w.reserved_seq[1];
    g_w.reserved_len[0] = g_w.reserved_len[1];
    g_w.reserved--;
    g_w.uplink_frames++;
    g_w.uplink_bytes += (uint32_t)len;
  }
  return true;
}

/* ---- simulated platform audio ---- */

#define PLAY_CAP 16000u
typedef struct sim_audio {
  bool wanted;
  bool live;
  /* Frames of delay between "call wanted" and "live", as the real audio task has. */
  unsigned live_delay;
  unsigned starts;
  unsigned ends;
  uint32_t play_used;
  uint32_t played_total;
  uint32_t pushes_while_not_live;
  uint32_t capture_available;
  uint32_t captured_total;
} sim_audio;

static sim_audio g_a;

static void a_start(void *ctx) {
  (void)ctx;
  g_a.wanted = true;
  g_a.starts++;
}
static void a_end(void *ctx) {
  (void)ctx;
  g_a.wanted = false;
  g_a.live = false;
  g_a.play_used = 0u;
  g_a.ends++;
}
static bool a_live(void *ctx) {
  (void)ctx;
  return g_a.wanted && g_a.live;
}
static uint32_t a_space(void *ctx) {
  (void)ctx;
  return PLAY_CAP - g_a.play_used;
}
/* Every sample handed to the play buffer, in order. */
#define PLAYED_KEEP 100000u
static int16_t g_played[PLAYED_KEEP];
static uint32_t g_played_n;

static bool a_push(void *ctx, const int16_t *samples, uint32_t count) {
  (void)ctx;
  if (!a_live(NULL)) {
    g_a.pushes_while_not_live++;
    return false;
  }
  if (count > PLAY_CAP - g_a.play_used) return false;
  if (g_played_n + count <= PLAYED_KEEP) {
    memcpy(&g_played[g_played_n], samples, count * sizeof samples[0]);
    g_played_n += count;
  }
  g_a.play_used += count;
  g_a.played_total += count;
  return true;
}
/* What the simulated microphone hears: sample k of the capture stream. Never silent, never periodic for long. */
static int16_t captured_sample(uint32_t k) { return (int16_t)((int)(k % 2003u) - 1000 + (int)((k * 7919u) % 601u) - 300); }

static uint32_t a_used(void *ctx) {
  (void)ctx;
  return a_live(NULL) ? g_a.capture_available : 0u;
}
static uint32_t a_pop(void *ctx, int16_t *samples, uint32_t count) {
  uint32_t i;
  (void)ctx;
  if (!a_live(NULL) || count > g_a.capture_available) return 0u;
  for (i = 0u; i < count; i++) samples[i] = captured_sample(g_a.captured_total + i);
  g_a.capture_available -= count;
  g_a.captured_total += count;
  return count;
}

static const yy_pump_io k_io = {NULL, worker_text, worker_binary, a_start, a_end, a_live, a_space, a_push, a_used, a_pop};

/* ---- the kit under test ---- */

static yy_kit g_kit;
static yy_r7_link g_link;
static yy_pump g_pump;
static yy_media_region g_media;

static int attach(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  return 0;
}
static void detach(void *ctx) { (void)ctx; }
static const yy_audio_adapter k_adapter = {"pump_test_audio", true, true, true, false, false, NULL, attach, detach};

static void reset(void) {
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = 3u;
  memset(&g_w, 0, sizeof g_w);
  g_w.acks_in_order = true;
  memset(&g_a, 0, sizeof g_a);
  g_to_kit_head = g_to_kit_count = 0u;
  g_played_n = 0u;
  g_up_n = 0u;
  memset(&g_media, 0, sizeof g_media);
  yy_kit_init(&g_kit, &cfg);
  CHECK(yy_bind_audio_adapter(&g_kit, &k_adapter) == YY_OK);
  CHECK(yy_bind_media(&g_kit, &g_media, YY_POOL_PSRAM) == YY_OK);
  yy_r7_init(&g_link, &g_kit);
  yy_pump_init(&g_pump, &g_link, &k_io, true);
  CHECK(g_pump.audio);
}

/* One pass of the device's link loop: receive, step, send. `play_drain` samples leave the play buffer (20 ms = 160). */
static bool loop(uint32_t play_drain, uint32_t capture_add) {
  bool ok;
  while (g_to_kit_count > 0u) {
    msg *m = &g_to_kit[g_to_kit_head];
    g_to_kit_head = (g_to_kit_head + 1u) % MSG_MAX;
    g_to_kit_count--;
    if (m->binary) yy_pump_on_binary(&g_pump, m->data, m->len);
    else (void)yy_r7_ingest(&g_link, m->data, m->len);
  }
  /* The platform's audio task: goes live a little after it is asked, plays, and captures. */
  if (g_a.wanted && !g_a.live) {
    if (g_a.live_delay == 0u) g_a.live = true;
    else g_a.live_delay--;
  }
  if (a_live(NULL)) {
    g_a.play_used = g_a.play_used > play_drain ? g_a.play_used - play_drain : 0u;
    g_a.capture_available += capture_add;
    if (g_a.capture_available > 1600u) g_a.capture_available = 1600u;
  }
  yy_pump_step(&g_pump, true);
  ok = yy_pump_flush(&g_pump);
  return ok;
}

static void loops(unsigned count, uint32_t play_drain, uint32_t capture_add) {
  unsigned i;
  for (i = 0u; i < count; i++) CHECK(loop(play_drain, capture_add));
}

static void connect_and_call(const char *intent, unsigned live_delay) {
  CHECK(yy_r7_connected(&g_link) == YY_OK);
  loops(2u, 0u, 0u);
  CHECK(yy_r7_ready(&g_link));
  g_a.live_delay = live_delay;
  CHECK(yy_r7_offhook(&g_link, intent) == YY_OK);
  loops(3u, 0u, 0u);
  CHECK(yy_r7_bound(&g_link));
}

static void agent_ready(void) { to_kit_text("{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":true}"); }

/* ---- tests ---- */

/* Speech from the model: sample k of a 24 kHz stream, as bytes. Distinct everywhere, so order and content show. */
static void fill_speech(uint8_t *bytes, uint32_t len, uint32_t first_sample) {
  uint32_t i;
  for (i = 0u; i + 1u < len; i += 2u) {
    uint32_t k = first_sample + i / 2u;
    int16_t v = (int16_t)((int)(k % 4001u) - 2000 + (int)((k * 7919u) % 1001u) - 500);
    memcpy(bytes + i, &v, 2u);
  }
}

/* What was played is exactly the 24 kHz stream `speech` put through the 3:1 converter once, start to end. */
static void check_played_is(const uint8_t *speech, uint32_t len) {
  static int16_t in[240000];
  static int16_t want[PLAYED_KEEP];
  yy_decim3 d;
  size_t made;
  CHECK(len / 2u <= sizeof in / sizeof in[0]);
  memcpy(in, speech, len);
  yy_decim3_init(&d);
  made = yy_decim3_process(&d, in, len / 2u, want, PLAYED_KEEP);
  CHECK(made == g_played_n);
  CHECK(made > 0u && memcmp(want, g_played, made * sizeof want[0]) == 0);
}

/* What the Worker received is exactly the captured stream put through the 1:2 converter, with nothing missing. */
static void check_uplink_is_the_capture(void) {
  static int16_t in[UP_KEEP / 2u];
  static int16_t want[UP_KEEP];
  yy_interp2 u;
  uint32_t i;
  size_t made;
  CHECK(g_up_n > 0u && g_up_n % 2u == 0u && g_up_n <= UP_KEEP);
  for (i = 0u; i < g_up_n / 2u; i++) in[i] = captured_sample(i);
  yy_interp2_init(&u);
  made = yy_interp2_process(&u, in, g_up_n / 2u, want, UP_KEEP);
  CHECK(made == g_up_n);
  CHECK(memcmp(want, g_up, g_up_n * sizeof want[0]) == 0);
}

static void test_audio_waits_for_the_agent(void) {
  static uint8_t speech[4800];
  reset();
  connect_and_call("intent_a", 0u);
  /* Bound, but the agent is not ready: no call audio, and nothing is sent up however much is captured. */
  g_a.capture_available = 1600u;
  loops(10u, 160u, 160u);
  CHECK(g_a.starts == 0u && g_w.uplink_frames == 0u && g_w.uplink_errors == 0u);
  agent_ready();
  loops(3u, 160u, 160u);
  CHECK(g_a.starts == 1u && g_pump.call_audio);
  loops(50u, 160u, 160u);
  CHECK(g_w.uplink_frames > 20u && g_w.uplink_errors == 0u);
  /* Each uplink frame is 40 ms of 16 kHz audio. */
  CHECK(g_w.uplink_bytes == g_w.uplink_frames * 1280u);
  (void)speech;
}

static void test_uplink_keeps_to_the_worker_rules(void) {
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  /* Ten seconds of capture arriving in real time, with the loop running every 20 ms. */
  loops(500u, 160u, 160u);
  /* 160 samples per loop at 8 kHz is one 320-sample frame every other loop. */
  CHECK(g_w.uplink_frames >= 245u && g_w.uplink_frames <= 250u);
  CHECK(g_w.uplink_errors == 0u);
  CHECK(g_w.next_uplink_seq == g_w.uplink_frames);
  CHECK(g_kit.up_count == 0u);
  /* And what arrived is the captured audio itself, converted, in order, with nothing missing or repeated. */
  CHECK(g_up_n == g_w.uplink_frames * 640u);
  check_uplink_is_the_capture();
  /* The link falls behind and capture piles up: frames still go out one descriptor and its bytes at a time. */
  g_a.capture_available = 1600u;
  loops(5u, 160u, 0u);
  CHECK(g_w.uplink_errors == 0u && g_kit.up_count == 0u);
}

static void test_downlink_in_real_time(void) {
  static uint8_t speech[50u * 4800u];
  unsigned i;
  fill_speech(speech, sizeof speech, 0u);
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(3u, 160u, 0u);
  /* Five seconds of speech arriving at the Worker 100 ms at a time, every 100 ms. */
  for (i = 0u; i < 50u; i++) {
    worker_provider_audio(speech + i * 4800u, 4800u);
    loops(5u, 160u, 0u);
  }
  loops(10u, 160u, 0u);
  CHECK(g_w.frames_handed == 50u && g_w.acks == 50u && g_w.acks_in_order);
  CHECK(g_w.held_count == 0u && g_w.window == 0u && g_kit.down_count == 0u);
  /* Every 24 kHz sample came out as one 8 kHz sample in three: 5 s is 40000 samples. */
  CHECK(g_a.played_total == 40000u);
  CHECK(g_pump.frames_played == 50u && g_pump.dropped_bytes == 0u);
  CHECK(g_a.pushes_while_not_live == 0u);
  /* The same speech, in the same order: not silence, not frames swapped. */
  check_played_is(speech, sizeof speech);
}

static void test_downlink_burst_is_held_not_lost(void) {
  static uint8_t speech[480000];
  fill_speech(speech, sizeof speech, 0u);
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(3u, 160u, 0u);
  /* The model delivers ten seconds of speech in one go, as fast as the network carries it. */
  for (unsigned i = 0u; i < 10u; i++) worker_provider_audio(speech + i * 48000u, 48000u);
  CHECK(g_w.frames_handed == 4u && g_w.held_count == 96u);
  /* The kit's two-second buffer fills, then the kit stops returning credit and the Worker holds the rest. */
  loops(20u, 0u, 0u);
  CHECK(g_a.play_used > 15000u);
  CHECK(g_w.held_count > 50u);
  CHECK(g_w.window == 4u || g_kit.down_count > 0u);
  {
    uint32_t before = g_w.acks;
    loops(20u, 0u, 0u);
    /* Nothing more is acked while the buffer is full: frames wait in the core's four slots. */
    CHECK(g_w.acks == before);
  }
  /* Playing in real time drains it. All ten seconds arrive, in order, with nothing dropped. */
  loops(600u, 160u, 0u);
  CHECK(g_w.acks == 100u && g_w.acks_in_order && g_w.held_count == 0u);
  CHECK(g_a.played_total == 80000u);
  CHECK(g_pump.dropped_bytes == 0u);
  check_played_is(speech, sizeof speech);
}

static void test_playback_waits_until_the_audio_task_is_live(void) {
  static uint8_t speech[4800];
  reset();
  connect_and_call("intent_a", 5u);
  agent_ready();
  worker_provider_audio(speech, sizeof speech);
  worker_provider_audio(speech, sizeof speech);
  /* The platform has been asked for call audio but is not live yet. Frames are kept, not pushed and not acked. */
  loops(3u, 160u, 0u);
  CHECK(g_a.starts == 1u && !g_a.live);
  CHECK(g_w.acks == 0u && g_a.pushes_while_not_live == 0u && g_kit.down_count == 2u);
  loops(10u, 160u, 0u);
  /* Two 100 ms frames: 2 x 800 samples at 8 kHz. */
  CHECK(g_a.live && g_w.acks == 2u && g_a.played_total == 1600u);
}

static void test_bad_frames_cost_a_gap_not_the_window(void) {
  static uint8_t speech[4800];
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(3u, 160u, 0u);
  /* Bytes with no descriptor waiting: counted and dropped. */
  to_kit(true, speech, 100u);
  loops(1u, 160u, 0u);
  CHECK(g_pump.dropped_bytes == 100u);
  /* A descriptor whose bytes arrive at the wrong length: the frame is given up and its credit returned. */
  g_w.window_seq[g_w.window++] = g_w.downlink_seq++;
  to_kit_text("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4800}");
  to_kit(true, speech, 4000u);
  loops(2u, 160u, 0u);
  CHECK(g_w.acks == 1u && g_w.window == 0u && g_kit.down_count == 0u);
  CHECK(g_pump.dropped_bytes == 4100u && g_a.played_total == 0u);
  /* The call carries on. */
  worker_provider_audio(speech, sizeof speech);
  loops(3u, 160u, 0u);
  CHECK(g_w.acks == 2u && g_a.played_total == 800u);
  /*
   * A descriptor out of sequence (the Worker skipped three numbers): that frame is refused, acked and its bytes
   * dropped. The frames after it are played; one lost frame does not silence the rest of the call.
   */
  g_w.downlink_seq += 3u;
  worker_provider_audio(speech, sizeof speech);
  loops(3u, 160u, 0u);
  CHECK(g_w.acks == 3u && g_w.window == 0u && g_kit.down_count == 0u);
  CHECK(g_a.played_total == 800u && g_pump.dropped_bytes == 4100u + 4800u);
  worker_provider_audio(speech, sizeof speech);
  worker_provider_audio(speech, sizeof speech);
  loops(6u, 160u, 0u);
  CHECK(g_w.acks == 5u && g_a.played_total == 2400u);
}

static void test_hangup_stops_everything(void) {
  static uint8_t speech[48000];
  static const yy_media_region empty;
  fill_speech(speech, sizeof speech, 0u);
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(3u, 160u, 160u);
  /* More speech than the play buffer holds, so frames are still waiting in the slots when the handset goes down. */
  worker_provider_audio(speech, sizeof speech);
  worker_provider_audio(speech, sizeof speech);
  worker_provider_audio(speech, sizeof speech);
  loops(12u, 0u, 160u);
  CHECK(g_a.starts == 1u && g_w.uplink_frames > 0u && g_kit.down_count > 0u);
  /* The handset goes down in the middle of both streams, with speech sitting in the frame slots. */
  CHECK(memcmp(&g_media, &empty, sizeof empty) != 0);
  g_a.capture_available = 1600u;
  CHECK(yy_r7_onhook(&g_link) == YY_OK);
  loops(5u, 160u, 160u);
  CHECK(g_w.hangup_seen);
  /* The hook-down is the last thing sent for that call: no audio descriptor or bytes follow it. */
  CHECK(g_w.text_after_hangup == 0u && g_w.binary_after_hangup == 0u);
  CHECK(g_a.ends == 1u && !g_pump.call_audio);
  CHECK(g_kit.up_count == 0u && g_kit.down_count == 0u);
  /* Nothing of the call is left in the frame slots. */
  {
    static const yy_media_region zero;
    CHECK(memcmp(&g_media, &zero, sizeof zero) == 0);
  }
  /* The next call starts clean, with sequence numbers from zero on both sides. */
  CHECK(yy_r7_offhook(&g_link, "intent_b") == YY_OK);
  loops(3u, 0u, 0u);
  CHECK(yy_r7_bound(&g_link));
  agent_ready();
  worker_provider_audio(speech, 4800u);
  loops(60u, 160u, 160u);
  CHECK(g_a.starts == 2u && g_w.uplink_errors == 0u && g_w.uplink_frames > 0u);
  CHECK(g_w.acks >= 1u);
}

static void test_server_ends_the_session(void) {
  static uint8_t speech[4800];
  char json[400];
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(10u, 160u, 160u);
  CHECK(g_a.starts == 1u);
  snprintf(json, sizeof json,
           "{\"v\":0,\"type\":\"hangup\",\"reason\":\"provider_failure\",\"cause\":\"server\",\"scope\":\"session\","
           "\"generation\":%u,\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\","
           "\"socketEpoch\":1,\"nextSocketEpoch\":2}",
           (unsigned)g_w.generation);
  to_kit_text(json);
  {
    uint32_t sent = g_w.uplink_frames;
    g_a.capture_available = 1600u;
    loops(10u, 160u, 160u);
    /* The handset is still up, but with no session there is no call audio and nothing more goes up. */
    CHECK(g_a.ends == 1u && !g_pump.call_audio && yy_occupied(&g_kit));
    CHECK(g_w.uplink_frames <= sent + 1u);
  }
  /* Late audio for the dead session is not played. */
  to_kit_text("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4800}");
  to_kit(true, speech, sizeof speech);
  {
    uint32_t played = g_a.played_total;
    loops(3u, 160u, 0u);
    CHECK(g_a.played_total == played);
  }
}

static void test_a_failed_send_is_reported(void) {
  reset();
  connect_and_call("intent_a", 0u);
  agent_ready();
  loops(5u, 160u, 160u);
  /* The socket fails part-way through an uplink frame. The caller is told, so it can drop the link. */
  g_w.fail_after = 2u;
  g_a.capture_available = 1600u;
  {
    bool ok = true;
    unsigned i;
    for (i = 0u; i < 10u && ok; i++) ok = loop(160u, 160u);
    CHECK(!ok);
  }
  /* The link is dropped and reconnected. Call audio stops, and the kit is consistent again. */
  g_w.fail_sends = false;
  g_w.expect_binary = false;
  CHECK(yy_r7_disconnected(&g_link) == YY_OK);
  yy_pump_step(&g_pump, false);
  CHECK(g_a.ends == 1u && !g_pump.call_audio);
  CHECK(g_kit.up_count == 0u && g_kit.down_count == 0u);
}

static void test_no_audio_path(void) {
  static uint8_t speech[4800];
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = 3u;
  memset(&g_w, 0, sizeof g_w);
  memset(&g_a, 0, sizeof g_a);
  g_to_kit_head = g_to_kit_count = 0u;
  yy_kit_init(&g_kit, &cfg);
  yy_r7_init(&g_link, &g_kit);
  /* No media region bound: the pump runs the link and leaves audio alone. */
  yy_pump_init(&g_pump, &g_link, &k_io, true);
  CHECK(!g_pump.audio);
  connect_and_call("intent_a", 0u);
  agent_ready();
  to_kit(true, speech, sizeof speech);
  loops(10u, 160u, 160u);
  CHECK(g_a.starts == 0u && g_w.uplink_frames == 0u && g_pump.dropped_bytes == 4800u);
  /* Null arguments are refused quietly. */
  yy_pump_step(NULL, true);
  yy_pump_on_binary(NULL, speech, 4u);
  CHECK(!yy_pump_flush(NULL));
}

int main(void) {
  test_audio_waits_for_the_agent();
  test_uplink_keeps_to_the_worker_rules();
  test_downlink_in_real_time();
  test_downlink_burst_is_held_not_lost();
  test_playback_waits_until_the_audio_task_is_live();
  test_bad_frames_cost_a_gap_not_the_window();
  test_hangup_stops_everything();
  test_server_ends_the_session();
  test_a_failed_send_is_reported();
  test_no_audio_path();
  printf("pump_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
