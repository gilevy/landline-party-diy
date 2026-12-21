/*
 * Audit of the firmware's open link items against the contract v0.2 revision 7 link (src/r7.c).
 *
 * An earlier review listed hazards that were open in the v0 core at the pin: an unseen late hello_ok, the
 * server hangup echo (T-2), unscoped errors, ack identity and credit, flow order, the uplink split (Y-2), the
 * generation floor (V-1) and ring retry. The device build never talks to the v0 core directly; everything goes
 * through the revision 7 link. Each test below drives one of those hazards through the link and states what must
 * happen. They are host tests: they prove the link logic, not a device and not a server.
 */
#include "yy_r7.h"

#include <stdio.h>
#include <string.h>

static int g_failed;
static int g_passed;
static yy_kit g_kit;
static yy_r7_link g_link;
static yy_media_region g_media;
static int g_actuate;
static int g_detach;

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

#define CONN "11111111-1111-4111-8111-111111111111"
#define CONN_B "22222222-2222-4222-8222-222222222222"
#define SESSION "33333333-3333-4333-8333-333333333333"
#define SESSION_B "44444444-4444-4444-8444-444444444444"

#define SOCKET_READY "{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"
#define HELLO_OK_S(session, intent, epoch, gen) \
  "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" session "\",\"generation\":" gen ",\"intentId\":\"" intent \
  "\",\"socketEpoch\":" epoch ",\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"
#define HELLO_OK(intent, epoch, gen) HELLO_OK_S(SESSION, intent, epoch, gen)
#define FLOW "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}"
#define READY "{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":true}"
#define HANGUP_S(session, reason, cause, gen, epoch, next) \
  "{\"v\":0,\"type\":\"hangup\",\"reason\":\"" reason "\",\"cause\":\"" cause "\",\"scope\":\"session\",\"generation\":" gen \
  ",\"sessionId\":\"" session "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":" epoch \
  ",\"nextSocketEpoch\":" next "}"
#define HANGUP_ECHO(gen, epoch, next) HANGUP_S(SESSION, "local", "hook", gen, epoch, next)
#define ATTEMPT_CLOSED(intent, epoch, next, reason) \
  "{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"" intent "\",\"socketEpoch\":" epoch ",\"nextSocketEpoch\":" next \
  ",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"" reason "\"}"
#define ERROR_MSG(conn, token, scope, terminal, gen, session, intent, epoch) \
  "{\"v\":0,\"type\":\"error\",\"error\":\"" token "\",\"scope\":\"" scope "\",\"terminal\":" terminal ",\"generation\":" gen \
  ",\"sessionId\":" session ",\"intentId\":" intent ",\"socketEpoch\":" epoch ",\"serverEpoch\":2,\"connectionId\":\"" conn "\"}"
#define AUDIO_OUT(seq, bytes) "{\"v\":0,\"type\":\"audio_out\",\"seq\":" seq ",\"format\":\"pcm_s16le_24000\",\"byteLength\":" bytes "}"

static yy_result ingest(const char *json) { return yy_r7_ingest(&g_link, json, strlen(json)); }

static void expect_poll_at(const char *want, int line) {
  yy_r7_frame frame;
  yy_result polled = yy_r7_poll(&g_link, &frame);
  expect_result(polled, YY_OK, line);
  if (polled == YY_OK && strcmp(frame.json, want) != 0) {
    fprintf(stderr, "FAIL line %d: polled %s want %s\n", line, frame.json, want);
    g_failed++;
  } else {
    g_passed++;
  }
}
#define EXPECT_POLL(want) expect_poll_at((want), __LINE__)

static void expect_empty_at(int line) {
  yy_r7_frame frame;
  expect_result(yy_r7_poll(&g_link, &frame), YY_EMPTY, line);
}
#define EXPECT_EMPTY() expect_empty_at(__LINE__)

static bool try_actuate(void *ctx, const char *ring_id) {
  (void)ctx;
  (void)ring_id;
  g_actuate++;
  return true;
}
static const yy_ringer_adapter k_ringer = {"audit_ringer", true, NULL, try_actuate, NULL};

static int on_attach(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  return 0;
}
static void on_detach(void *ctx) {
  (void)ctx;
  g_detach++;
}
static const yy_audio_adapter k_audio = {"audit_audio", true, true, true, false, false, NULL, on_attach, on_detach};

static void reset(void) {
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = 3u;
  yy_kit_init(&g_kit, &cfg);
  yy_r7_init(&g_link, &g_kit);
  memset(&g_media, 0, sizeof g_media);
  g_actuate = 0;
  g_detach = 0;
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_PSRAM), YY_OK);
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &k_audio), YY_OK);
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &k_ringer), YY_OK);
}

static void connect_ready(void) {
  yy_r7_frame frame;
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_R(yy_r7_poll(&g_link, &frame), YY_OK);
  EXPECT_R(ingest(SOCKET_READY), YY_OK);
}

/* What the device build does once an attempt is bound: offer both directions. */
static void negotiate(void) {
  yy_media_offer offer;
  memset(&offer, 0, sizeof offer);
  offer.plane = YY_PLANE_DEVICE_CONTRACT;
  offer.mime_present = true;
  offer.direction = YY_DIR_UPLINK;
  offer.format = YY_FMT_PCM_S16LE_16000;
  offer.sample_rate_hz = 16000u;
  memcpy(offer.mime, "audio/pcm;rate=16000", 21);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_OK);
  offer.direction = YY_DIR_DOWNLINK;
  offer.format = YY_FMT_PCM_S16LE_24000;
  offer.sample_rate_hz = 24000u;
  memcpy(offer.mime, "audio/pcm;rate=24000", 21);
  EXPECT_R(yy_negotiate_media(&g_kit, &offer), YY_OK);
}

/* Off-hook with `intent`, offhook frame polled at `epoch`, bound to SESSION at `gen`, flow pinned, agent ready. */
#define BIND_CALL(intent, epoch, gen) \
  do { \
    EXPECT_R(yy_r7_offhook(&g_link, intent), YY_OK); \
    EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"" intent "\",\"socketEpoch\":" epoch "}"); \
    EXPECT_R(ingest(HELLO_OK(intent, epoch, gen)), YY_OK); \
    EXPECT_R(ingest(FLOW), YY_OK); \
    EXPECT_R(ingest(READY), YY_OK); \
    negotiate(); \
  } while (0)

/* ---- 1. An unseen late hello_ok after an announced pre-bind close ---- */

static void test_late_hello_after_prebind_close(void) {
  reset();
  connect_ready();
  /* Attempt A is announced, then the handset goes down before any hello_ok is seen. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  /* A's hello_ok arrives while the kit is idle: it binds nothing. */
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT(!yy_occupied(&g_kit) && !yy_session_bound(&g_kit));
  /* The handset is lifted again. B waits for the server's answer to A's hook-down, then goes out at epoch 2. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_EMPTY();
  /* A's hello_ok arrives now, never seen before, with B occupied but not yet announced. */
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT_R(ingest(ATTEMPT_CLOSED("intent_a", "1", "2", "local")), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  /* And again with B announced. Every way of dressing A's hello up as B's is refused. */
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT_R(ingest(HELLO_OK("intent_a", "2", "4")), YY_ERR_STALE);
  EXPECT_R(ingest(HELLO_OK("intent_b", "1", "4")), YY_ERR_STALE);
  EXPECT(!yy_session_bound(&g_kit) && !yy_r7_bound(&g_link));
  EXPECT(g_link.attempt_active && yy_occupied(&g_kit));
  /* None of those refusals reached the core, so they left no generation floor behind. */
  EXPECT(g_kit.highest_rejected_generation == 0u);
  /* B's own hello binds, at a generation lower than the one just refused. */
  EXPECT_R(ingest(HELLO_OK_S(SESSION_B, "intent_b", "2", "2")), YY_OK);
  EXPECT(yy_session_bound(&g_kit) && g_link.wire_generation == 2u);
  EXPECT(strcmp(g_link.wire_session, SESSION_B) == 0);
}

/* ---- 2. T-2: the server's echo of the previous hangup, after the next off-hook ---- */

static void test_hangup_echo_after_next_offhook(void) {
  reset();
  connect_ready();
  BIND_CALL("intent_a", "1", "4");
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  /* One drain: the hook-down goes out, B's offhook is held back behind it. */
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_EMPTY();
  EXPECT_R(ingest(HANGUP_ECHO("4", "1", "2")), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  EXPECT(yy_occupied(&g_kit));
  /* The echo is delivered again after B is announced, and once more after B is bound. B is untouched both times. */
  EXPECT_R(ingest(HANGUP_ECHO("4", "1", "2")), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit) && g_link.attempt_active);
  EXPECT_R(ingest(HELLO_OK_S(SESSION_B, "intent_b", "2", "5")), YY_OK);
  EXPECT_R(ingest(HANGUP_ECHO("4", "1", "2")), YY_IGNORED_LATE);
  EXPECT_R(ingest(HANGUP_S(SESSION, "policy", "server", "4", "2", "3")), YY_IGNORED_LATE);
  EXPECT_R(ingest(HANGUP_S(SESSION_B, "policy", "server", "4", "2", "3")), YY_IGNORED_LATE);
  EXPECT(yy_occupied(&g_kit) && yy_session_bound(&g_kit) && yy_r7_bound(&g_link));
  /* Only the termination that names B's epoch, session and generation ends B. */
  EXPECT_R(ingest(HANGUP_S(SESSION_B, "policy", "server", "5", "2", "3")), YY_OK);
  EXPECT(!yy_session_bound(&g_kit) && !yy_r7_bound(&g_link));
}

/* ---- 3. Errors while an attempt or a session is live ---- */

static void test_errors_do_not_end_live_work(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  /* An error from another connection, or about another attempt, does nothing here. */
  EXPECT(ingest(ERROR_MSG(CONN_B, "busy", "attempt", "true", "null", "null", "\"intent_a\"", "1")) != YY_OK);
  EXPECT(ingest(ERROR_MSG(CONN, "stale_generation", "attempt", "true", "null", "null", "\"intent_z\"", "1")) != YY_OK);
  EXPECT(ingest(ERROR_MSG(CONN, "rate_limited", "connection", "false", "null", "null", "null", "null")) != YY_OK);
  EXPECT(g_link.attempt_active && yy_occupied(&g_kit));
  /* Even a terminal error naming this attempt does not close it. The server's attempt_closed does. */
  EXPECT(ingest(ERROR_MSG(CONN, "opt_in_required", "attempt", "true", "null", "null", "\"intent_a\"", "1")) != YY_OK);
  EXPECT(g_link.attempt_active);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_OK);
  EXPECT_R(ingest(FLOW), YY_OK);
  /* A session error (backpressure, unsupported frame) never ends the call or unbinds the session. */
  EXPECT(ingest(ERROR_MSG(CONN, "backpressure", "session", "false", "4", "\"" SESSION "\"", "null", "1")) != YY_OK);
  EXPECT(ingest(ERROR_MSG(CONN, "unsupported", "session", "true", "4", "\"" SESSION "\"", "null", "1")) != YY_OK);
  EXPECT(ingest(ERROR_MSG(CONN, "provider_unavailable", "session", "true", "9", "\"" SESSION_B "\"", "null", "7")) != YY_OK);
  EXPECT(yy_session_bound(&g_kit) && yy_r7_bound(&g_link) && yy_occupied(&g_kit) && yy_flow_pinned(&g_kit));
  EXPECT(g_link.diag.errors_seen == 7u);
  /* An error string the contract does not list is not accepted at all. */
  EXPECT_R(ingest(ERROR_MSG(CONN, "made_up", "session", "true", "4", "\"" SESSION "\"", "null", "1")), YY_ERR_INVALID);
  /* Nothing was queued for the server in response to any of them. */
  EXPECT_EMPTY();
}

/* ---- 4. Ack identity and credit ---- */

static void test_acks_and_credit(void) {
  uint8_t pcm[8] = {1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u};
  char json[96];
  unsigned n;
  reset();
  connect_ready();
  BIND_CALL("intent_a", "1", "4");
  /* The core alone refused the ninth distinct ack in an epoch. Through the link, acks for audio never reach it. */
  for (n = 0u; n < 40u; n++) {
    snprintf(json, sizeof json, "{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_in\",\"seq\":%u}", n);
    EXPECT_R(ingest(json), YY_OK);
  }
  EXPECT(yy_session_bound(&g_kit) && g_kit.diag.ack_cap == 0u);
  /* Downlink credit: one ack per released slot, carrying that slot's seq and the bound generation. */
  EXPECT_R(ingest(AUDIO_OUT("0", "8")), YY_OK);
  EXPECT_R(ingest(AUDIO_OUT("1", "8")), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, pcm, sizeof pcm), YY_OK);
  /* A slot whose bytes have not arrived cannot be released for credit. */
  EXPECT_R(yy_r7_release_downlink(&g_link, 1u), YY_ERR_PAYLOAD_MISMATCH);
  EXPECT(g_kit.down_count == 2u);
  EXPECT_R(yy_r7_release_downlink(&g_link, 0u), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":0,\"generation\":4}");
  EXPECT(yy_r7_release_downlink(&g_link, 0u) != YY_OK);
  /* A repeat of a descriptor already taken is not acked again. */
  EXPECT(ingest(AUDIO_OUT("1", "8")) != YY_OK);
  EXPECT_EMPTY();
  /* A gap in the descriptor sequence reserves nothing, and its credit goes straight back so the window stays whole. */
  EXPECT(ingest(AUDIO_OUT("5", "8")) != YY_OK);
  EXPECT(g_kit.down_count == 1u);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":5,\"generation\":4}");
  /* The server carries on from the frame after the lost one, and so does the kit. */
  EXPECT(g_kit.downlink_expected_seq == 6u);
  /* Frame 1 is still held. A repeat of its descriptor, now behind the sequence, gets no second credit. */
  EXPECT_R(ingest(AUDIO_OUT("1", "8")), YY_ERR_STALE);
  EXPECT_EMPTY();
  /* A wild sequence number is refused and acked, and does not drag the sequence after it. */
  EXPECT(ingest(AUDIO_OUT("4294967294", "8")) != YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":4294967294,\"generation\":4}");
  EXPECT(g_kit.downlink_expected_seq == 6u);
  /* The window is four frames. A fifth is refused rather than overwriting one. */
  EXPECT_R(ingest(AUDIO_OUT("6", "8")), YY_OK);
  EXPECT_R(ingest(AUDIO_OUT("7", "8")), YY_OK);
  EXPECT_R(ingest(AUDIO_OUT("8", "8")), YY_OK);
  EXPECT_R(ingest(AUDIO_OUT("9", "8")), YY_ERR_BACKPRESSURE);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":9,\"generation\":4}");
  /* Bytes whose length does not match the oldest open descriptor are refused. */
  EXPECT(yy_ingest_downlink_payload(&g_kit, 1u, pcm, 6u) != YY_OK);
  /* The kit gives that frame up: the slot is freed and the credit returned, so the window does not shrink. */
  EXPECT_R(yy_r7_discard_downlink(&g_link, 1u), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":1,\"generation\":4}");
  EXPECT(yy_r7_discard_downlink(&g_link, 1u) != YY_OK);
  EXPECT_EMPTY();
  /* The refused frame is not offered again; the one after it is taken. */
  EXPECT_R(ingest(AUDIO_OUT("10", "8")), YY_OK);
  /* The call ends. No credit can be given for the old session, and old frames do not leak into the next call. */
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT(g_detach >= 1);
  EXPECT(yy_r7_release_downlink(&g_link, 2u) != YY_OK);
  EXPECT(yy_r7_discard_downlink(&g_link, 2u) != YY_OK);
  EXPECT(yy_ingest_downlink_payload(&g_kit, 2u, pcm, sizeof pcm) != YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_release_downlink(&g_link, 2u), YY_ERR_NO_SESSION);
  EXPECT_R(yy_r7_discard_downlink(&g_link, 2u), YY_ERR_NO_SESSION);
  EXPECT_R(ingest(HANGUP_ECHO("4", "1", "2")), YY_OK);
  EXPECT_EMPTY();
  BIND_CALL("intent_b", "2", "9");
  EXPECT(g_kit.down_count == 0u);
  /* The new session's sequence starts again at 0, and its credit carries the new generation. */
  EXPECT_R(ingest(AUDIO_OUT("0", "8")), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, pcm, sizeof pcm), YY_OK);
  EXPECT_R(yy_r7_release_downlink(&g_link, 0u), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":0,\"generation\":9}");
}

/* ---- 5 and 6. Flow order and the uplink split (Y-2): one rule on every epoch ---- */

static void test_flow_and_uplink_need_a_bound_session(void) {
  uint8_t pcm[1280];
  uint32_t seq = 99u;
  int epoch;
  memset(pcm, 0, sizeof pcm);
  reset();
  /* Before anything is connected, and before any off-hook. */
  EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
  connect_ready();
  for (epoch = 1; epoch <= 2; epoch++) {
    const char *offhook = epoch == 1 ? "{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}"
                                     : "{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}";
    /* Idle. */
    EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
    /* Off-hook, not yet announced. */
    EXPECT_R(yy_r7_offhook(&g_link, epoch == 1 ? "intent_a" : "intent_b"), YY_OK);
    EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
    EXPECT_R(ingest(AUDIO_OUT("0", "8")), YY_IGNORED_LATE);
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
    /* Announced, not yet bound. This is where the first epoch used to differ from later ones. */
    EXPECT_POLL(offhook);
    EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
    EXPECT_R(ingest(AUDIO_OUT("0", "8")), YY_IGNORED_LATE);
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
    EXPECT(!yy_flow_pinned(&g_kit) && g_kit.up_count == 0u && g_kit.down_count == 0u && seq == 99u);
    EXPECT_EMPTY();
    /* Bound: flow pins, and uplink is accepted once media is negotiated. */
    EXPECT_R(ingest(epoch == 1 ? HELLO_OK("intent_a", "1", "4") : HELLO_OK("intent_b", "2", "5")), YY_OK);
    EXPECT_R(ingest(FLOW), YY_OK);
    EXPECT(yy_flow_pinned(&g_kit));
    negotiate();
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_OK);
    EXPECT(seq == 0u && g_kit.up_count == 1u);
    EXPECT_POLL("{\"v\":0,\"type\":\"audio_in\",\"seq\":0,\"format\":\"pcm_s16le_16000\",\"byteLength\":1280}");
    EXPECT_R(yy_release_uplink(&g_kit, 0u), YY_OK);
    /* A frame queued just before the handset goes down is not sent after the hangup. */
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_OK);
    EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
    EXPECT_POLL(epoch == 1 ? "{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}" : "{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":2}");
    EXPECT_EMPTY();
    EXPECT(g_kit.up_count == 0u);
    EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
    EXPECT_R(ingest(epoch == 1 ? HANGUP_ECHO("4", "1", "2") : HANGUP_ECHO("5", "2", "3")), YY_OK);
    seq = 99u;
  }
  /* The server ends a bound session while the handset stays up: uplink and downlink stop at once. */
  BIND_CALL("intent_c", "3", "6");
  EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_OK);
  EXPECT_R(ingest(HANGUP_S(SESSION, "provider_failure", "server", "6", "3", "4")), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_r7_submit_uplink(&g_link, pcm, sizeof pcm, &seq), YY_ERR_NO_SESSION);
  EXPECT_R(ingest(AUDIO_OUT("0", "8")), YY_IGNORED_LATE);
  EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
}

/* ---- 7. V-1: no wire generation can pin a floor ---- */

static void test_wire_generation_cannot_pin_a_floor(void) {
  reset();
  connect_ready();
  /* A real session at the largest generation the wire can carry. */
  BIND_CALL("intent_a", "1", "4294967295");
  EXPECT(g_link.wire_generation == 4294967295u);
  /* The core was given the link's own small counter, never the wire number. */
  EXPECT(g_kit.highest_rejected_generation < 100u && g_kit.closed_generation < 100u);
  /* A second session for the same attempt, also at the maximum, is refused without reaching the core. */
  EXPECT_R(ingest(HELLO_OK_S(SESSION_B, "intent_a", "1", "4294967295")), YY_ERR_CROSS_SESSION);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HANGUP_ECHO("4294967295", "1", "2")), YY_OK);
  /* The next call binds at generation 1. Nothing was pinned. */
  BIND_CALL("intent_b", "2", "1");
  EXPECT(yy_session_bound(&g_kit) && g_link.wire_generation == 1u);
  EXPECT(g_kit.highest_rejected_generation < 100u);
  /* The same holds across a reconnect and a server restart (new connection id, lower server epoch numbers). */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(!yy_session_bound(&g_kit));
  connect_ready();
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  BIND_CALL("intent_c", "1", "1");
  EXPECT(yy_session_bound(&g_kit));
}

/* ---- 8. Ring answer and retry: the locked product rule ---- */

static void test_ring_first_offhook_wins_no_retry(void) {
  reset();
  connect_ready();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_one\",\"deadline\":1794409176554}"), YY_OK);
  EXPECT(yy_local_ringing(&g_kit) && g_actuate == 1);
  /* A second offer while one is outstanding, the same ring again or a different one, starts nothing new. */
  EXPECT(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_one\",\"deadline\":1794409176554}") != YY_OK);
  EXPECT(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_two\",\"deadline\":1794409176554}") != YY_OK);
  EXPECT(g_actuate == 1 && strcmp(g_kit.ring_id, "ring_one") == 0);
  /* Ending some other ring leaves this one ringing. */
  EXPECT(ingest("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_two\",\"reason\":\"no_answer\"}") != YY_OK);
  EXPECT(yy_local_ringing(&g_kit));
  /* Off-hook answers: the ringer stops and an ordinary offhook goes out. There is no ring-specific answer frame. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit) && !yy_r7_ring_outstanding(&g_link));
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_EMPTY();
  /* A ring offered while the handset is up is refused, and does not ring. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_three\",\"deadline\":1794409176554}"), YY_ERR_BUSY);
  EXPECT(g_actuate == 1 && !yy_local_ringing(&g_kit));
  /* No answer: the server withdraws the ring and nothing on the kit retries it. */
  EXPECT_R(ingest(ATTEMPT_CLOSED("intent_a", "1", "2", "refused")), YY_OK);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_four\",\"deadline\":1794409176554}"), YY_OK);
  EXPECT(yy_local_ringing(&g_kit) && g_actuate == 2);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_four\",\"reason\":\"no_answer\"}"), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit) && !yy_r7_ring_outstanding(&g_link));
  EXPECT_R(yy_r7_tick(&g_link, 60000u), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit) && g_actuate == 2);
  EXPECT_EMPTY();
  /* A dropped socket ends a ring too. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_five\",\"deadline\":1794409176554}"), YY_OK);
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit) && !yy_r7_ring_outstanding(&g_link));
}

int main(void) {
  test_late_hello_after_prebind_close();
  test_hangup_echo_after_next_offhook();
  test_errors_do_not_end_live_work();
  test_acks_and_credit();
  test_flow_and_uplink_need_a_bound_session();
  test_wire_generation_cannot_pin_a_floor();
  test_ring_first_offhook_wins_no_retry();
  printf("R7_AUDIT passed=%d failed=%d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
