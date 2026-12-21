#include "yy_r7.h"

#include <stdio.h>
#include <string.h>

/*
 * Host tests for the contract v0.2 revision 7 link (src/r7.c). The server datagrams below are the shapes a local
 * Worker at revision 7 sends; several were captured from one. The v0 core has its own suite in host_test.c.
 */

static int g_failed;
static int g_passed;
static yy_kit g_kit;
static yy_r7_link g_link;
static yy_media_region g_media;
static int g_actuate;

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

static yy_result ingest(const char *json) { return yy_r7_ingest(&g_link, json, strlen(json)); }

static yy_result parse(const char *json, yy_r7_msg *out) { return yy_r7_parse_server(json, strlen(json), out); }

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
  expect_true(frame.length == strlen(frame.json), line, "frame length");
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

static const yy_ringer_adapter k_ringer = {"r7_test_ringer", true, NULL, try_actuate, NULL};

static int on_attach(void *ctx, yy_direction direction) {
  (void)ctx;
  (void)direction;
  return 0;
}

static void on_detach(void *ctx) { (void)ctx; }

static const yy_audio_adapter k_audio = {"r7_test_audio", true, true, true, false, false, NULL, on_attach, on_detach};

static void reset(void) {
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = 3u;
  yy_kit_init(&g_kit, &cfg);
  yy_r7_init(&g_link, &g_kit);
  memset(&g_media, 0, sizeof g_media);
  g_actuate = 0;
}

/* Connect, send hello, and receive socket_ready at socket epoch 1. */
static void connect_ready(void) {
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"), YY_OK);
  EXPECT(yy_r7_ready(&g_link));
}

#define HELLO_OK(intent, epoch, gen) \
  "{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" SESSION "\",\"generation\":" gen ",\"intentId\":\"" intent \
  "\",\"socketEpoch\":" epoch ",\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"
#define FLOW "{\"v\":0,\"type\":\"flow_assigned\",\"flowId\":\"flow_agent_first_desk\",\"revision\":1,\"entryStepId\":\"agent_entry\",\"entryType\":\"agent\"}"

static void test_parser_accepts_revision_7_datagrams(void) {
  yy_r7_msg msg;
  EXPECT_R(parse("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_SOCKET_READY && msg.server_epoch == 2u && msg.socket_epoch == 1u);
  EXPECT(strcmp(msg.connection_id, CONN) == 0);
  EXPECT_R(parse("{\"v\":0,\"type\":\"pong\",\"nonce\":\"n1\",\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"serverEpoch\":2}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_PONG && strcmp(msg.id_a, "n1") == 0);
  EXPECT_R(parse("{\"v\":0,\"type\":\"status\",\"status\":\"idle\",\"agentReady\":false}", &msg), YY_OK);
  EXPECT_R(parse("{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"intent_a\",\"socketEpoch\":1,\"nextSocketEpoch\":2,\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"refused\"}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_ATTEMPT_CLOSED && msg.next_socket_epoch == 2u && strcmp(msg.token, "refused") == 0);
  /* Captured: nulls for the correlators an attempt error does not have. */
  EXPECT_R(parse("{\"v\":0,\"type\":\"error\",\"error\":\"opt_in_required\",\"scope\":\"attempt\",\"terminal\":true,\"generation\":null,\"sessionId\":null,\"intentId\":\"intent_a\",\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_ERROR && msg.terminal && !msg.has_generation && !msg.has_session && msg.has_intent);
  EXPECT(strcmp(msg.token, "opt_in_required") == 0 && strcmp(msg.token_b, "attempt") == 0);
  EXPECT_R(parse("{\"v\":0,\"type\":\"error\",\"error\":\"unsupported\",\"scope\":\"session\",\"terminal\":false,\"generation\":4,\"sessionId\":\"" SESSION "\",\"intentId\":null,\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"expectedSeq\":7}", &msg), YY_OK);
  EXPECT(msg.has_expected_seq && msg.expected_seq == 7u && msg.has_generation && msg.generation == 4u);
  EXPECT_R(parse(HELLO_OK("intent_a", "1", "4"), &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_HELLO_OK && msg.generation == 4u && strcmp(msg.session_id, SESSION) == 0);
  EXPECT_R(parse(FLOW, &msg), YY_OK);
  EXPECT_R(parse("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4800}", &msg), YY_OK);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_in\",\"seq\":3}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_ACK && msg.has_seq && msg.seq == 3u);
  EXPECT_R(parse("{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\",\"cause\":\"hook\",\"scope\":\"session\",\"generation\":4,\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"nextSocketEpoch\":2}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_HANGUP && strcmp(msg.token_b, "hook") == 0 && msg.next_socket_epoch == 2u);
  /* The ring deadline is server epoch milliseconds, which does not fit uint32. */
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_0011223344556677\",\"deadline\":1794409176554}", &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_RING && msg.deadline_ms == 1794409176554ull);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_a1\",\"reason\":\"no_answer\"}", &msg), YY_OK);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring_clear\",\"ringId\":\"ring_a1\"}", &msg), YY_OK);
}

static void test_parser_fails_closed(void) {
  yy_r7_msg msg;
  /* A ring never carries a dial target, a kit id, or any extra key. */
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\",\"deadline\":5,\"targetId\":\"desk\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\",\"deadline\":5,\"kitId\":\"kit_x\"}", &msg), YY_ERR_UNTRUSTED);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"911\",\"deadline\":5}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\",\"deadline\":9007199254740992}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_a1\",\"reason\":\"retry\"}", &msg), YY_ERR_INVALID);
  /* The v0 hello_ok shape is not a revision 7 bind. */
  EXPECT_R(parse("{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"s1\",\"generation\":1}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse(HELLO_OK("intent_a", "0", "4"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse(HELLO_OK("intent_a", "1", "0"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"status\",\"status\":\"idle\",\"agentReady\":false,\"token\":\"x\"}", &msg), YY_ERR_UNTRUSTED);
  EXPECT_R(parse("{\"v\":0,\"type\":\"status\",\"status\":\"idle\",\"agentReady\":null}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"playback_clear\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":1,\"type\":\"status\",\"status\":\"idle\",\"agentReady\":false}", &msg), YY_ERR_UNSUPPORTED_VERSION);
  /* An unknown error string is not success, and a hangup must be session-scoped. */
  EXPECT_R(parse("{\"v\":0,\"type\":\"error\",\"error\":\"fine\",\"scope\":\"attempt\",\"terminal\":false,\"generation\":null,\"sessionId\":null,\"intentId\":null,\"socketEpoch\":null,\"serverEpoch\":2,\"connectionId\":null}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4802}", &msg), YY_ERR_TOO_LARGE);
  EXPECT_R(parse("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcmu_8000\",\"byteLength\":160}", &msg), YY_ERR_UNSUPPORTED_MEDIA);
  /* The v0 parser still rejects null and wide numbers; only the revision 7 scan reads them. */
  {
    yy_parsed v0;
    const char *wide = "{\"v\":0,\"type\":\"audio_out\",\"seq\":4294967296,\"format\":\"pcm_s16le_24000\",\"byteLength\":2}";
    const char *null_value = "{\"v\":0,\"type\":\"ack\",\"ref\":null}";
    EXPECT_R(yy_parse_server_message(wide, strlen(wide), &v0), YY_ERR_INVALID);
    EXPECT_R(yy_parse_server_message(null_value, strlen(null_value), &v0), YY_ERR_INVALID);
  }
}

static void test_bind_needs_all_four_correlators(void) {
  reset();
  EXPECT_EMPTY();
  /* Off-hook before the socket is ready occupies at once; the offhook frame waits for socket_ready. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_EMPTY();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"), YY_OK);
  /* flow_assigned before a bind is late on every epoch, including the first. */
  EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_EMPTY();
  EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
  EXPECT(!yy_flow_pinned(&g_kit));
  /* Each mismatch is rejected and changes nothing, including an unsolicited maximum generation. */
  EXPECT_R(ingest(HELLO_OK("intent_b", "1", "4")), YY_ERR_STALE);
  EXPECT_R(ingest(HELLO_OK("intent_a", "2", "4")), YY_ERR_STALE);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" SESSION "\",\"generation\":4,\"intentId\":\"intent_a\",\"socketEpoch\":1,\"serverEpoch\":3,\"connectionId\":\"" CONN "\"}"), YY_ERR_STALE);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" SESSION "\",\"generation\":4294967295,\"intentId\":\"intent_a\",\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN_B "\"}"), YY_ERR_STALE);
  EXPECT(g_link.diag.hello_rejected == 5u);
  EXPECT(!yy_session_bound(&g_kit) && !yy_r7_bound(&g_link));
  EXPECT(g_kit.highest_rejected_generation == 0u && g_kit.closed_generation == 0u);
  /* The matching hello binds, even though a larger generation was just refused. */
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_OK);
  EXPECT(yy_session_bound(&g_kit) && yy_r7_bound(&g_link));
  EXPECT(g_link.wire_generation == 4u);
  /* A replay of the same bind is idempotent; another session for the same attempt is refused. */
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_IGNORED_DUPLICATE);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "5")), YY_ERR_CROSS_SESSION);
  EXPECT(g_link.wire_generation == 4u);
  EXPECT_R(ingest(FLOW), YY_OK);
  EXPECT(yy_flow_pinned(&g_kit));
  EXPECT_R(ingest("{\"v\":0,\"type\":\"status\",\"status\":\"in_call\",\"agentReady\":true}"), YY_OK);
  EXPECT(g_kit.server_reported_agent_ready && !yy_local_agent_ready(&g_kit));
}

static void test_hook_down_and_stale_termination(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_OK);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  /* A quick re-lift occupies at once, but its offhook waits until the server has answered the hook-down. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT(yy_occupied(&g_kit));
  EXPECT_EMPTY();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\",\"cause\":\"hook\",\"scope\":\"session\",\"generation\":4,\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"nextSocketEpoch\":2}"), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ack\",\"ref\":\"hangup\",\"generation\":4,\"sessionId\":\"" SESSION "\",\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"), YY_IGNORED_LATE);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  /* A's termination delivered again after B was polled changes nothing in B. A's hello cannot bind B either. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\",\"cause\":\"hook\",\"scope\":\"session\",\"generation\":4,\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"nextSocketEpoch\":2}"), YY_IGNORED_LATE);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT(yy_occupied(&g_kit) && g_link.attempt_active && !g_link.attempt_bound);
  /* Two stale deliveries so far: the scoped ack that followed the hangup echo, and the repeated hangup. */
  EXPECT(g_link.diag.stale_termination == 2u);
  EXPECT_R(ingest(HELLO_OK("intent_b", "2", "5")), YY_OK);
  EXPECT(yy_session_bound(&g_kit) && g_link.wire_generation == 5u);
  /* The server ends the bound session. The handset is still off-hook, so the kit stays occupied and silent. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hangup\",\"reason\":\"policy\",\"cause\":\"server\",\"scope\":\"session\",\"generation\":5,\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":2,\"nextSocketEpoch\":3}"), YY_OK);
  EXPECT(yy_occupied(&g_kit) && !yy_session_bound(&g_kit) && !yy_r7_bound(&g_link));
  EXPECT_R(ingest(FLOW), YY_IGNORED_LATE);
  /* Hook-down after the server already closed the call sends nothing: there is nothing left to end there. */
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_c"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_c\",\"socketEpoch\":3}");
}

static void test_refused_attempt_and_cancel(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  /* Captured from a local Worker: a kit that has not opted in to AI is refused. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"intent_a\",\"socketEpoch\":1,\"nextSocketEpoch\":2,\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"refused\"}"), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"opt_in_required\",\"scope\":\"attempt\",\"terminal\":true,\"generation\":null,\"sessionId\":null,\"intentId\":\"intent_a\",\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"), YY_ERR_SERVER_REFUSED);
  EXPECT(strcmp(g_link.last_error, "opt_in_required") == 0);
  EXPECT(yy_occupied(&g_kit) && !g_link.attempt_active);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "4")), YY_ERR_STALE);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_EMPTY();
  /* Cancel of a pending attempt is scoped to its epoch and waits for attempt_closed before the next offhook. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  EXPECT_R(yy_r7_cancel(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"cancel\",\"socketEpoch\":2}");
  EXPECT(yy_occupied(&g_kit));
  EXPECT_R(ingest("{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"intent_b\",\"socketEpoch\":2,\"nextSocketEpoch\":3,\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"local\"}"), YY_OK);
  EXPECT(g_link.socket_epoch == 3u && !g_link.awaiting_close);
  /* A hook-down the server has nothing for is answered by a stale_generation error; the wait still ends. */
  g_link.awaiting_close = true;
  g_link.closing_epoch = 2u;
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"stale_generation\",\"scope\":\"attempt\",\"terminal\":false,\"generation\":null,\"sessionId\":null,\"intentId\":null,\"socketEpoch\":2,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"), YY_ERR_STALE);
  EXPECT(!g_link.awaiting_close);
}

static void test_ring(void) {
  reset();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &k_ringer), YY_OK);
  connect_ready();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\",\"deadline\":1794409176554}"), YY_OK);
  EXPECT(yy_r7_ring_outstanding(&g_link) && yy_local_ringing(&g_kit) && g_actuate == 1);
  EXPECT(!yy_occupied(&g_kit) && !yy_call_answered(&g_kit));
  /* Status is not hook position and does not stop the ringer. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"status\",\"status\":\"idle\",\"agentReady\":false}"), YY_OK);
  EXPECT(yy_local_ringing(&g_kit));
  /* A cancel for another ring id leaves this ring alone. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_zz\",\"reason\":\"cancelled\"}"), YY_ERR_RING_NOT_OFFERED);
  EXPECT(yy_local_ringing(&g_kit));
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring_cancel\",\"ringId\":\"ring_a1\",\"reason\":\"no_answer\"}"), YY_OK);
  EXPECT(!yy_r7_ring_outstanding(&g_link) && !yy_local_ringing(&g_kit));
  EXPECT(strcmp(g_link.last_ring_reason, "no_answer") == 0);
  /* Not a call hangup: nothing completed, nothing queued, and no retry. */
  EXPECT(!g_kit.call_completed);
  EXPECT_EMPTY();

  /* Hook-down while only ringing sends one unscoped hangup; the server answers with ring_clear. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_b2\",\"deadline\":5}"), YY_OK);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT(!yy_local_ringing(&g_kit) && !g_kit.call_completed);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\"}");
  /* That ring_clear is the expected answer, not an error; a second one for the same ring has nothing to clear. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring_clear\",\"ringId\":\"ring_b2\"}"), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring_clear\",\"ringId\":\"ring_b2\"}"), YY_ERR_RING_NOT_OFFERED);
  EXPECT_EMPTY();

  /* Off-hook while ringing answers with an ordinary offhook and stops this kit's own ringer. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_c3\",\"deadline\":5}"), YY_OK);
  EXPECT(yy_local_ringing(&g_kit));
  EXPECT_R(yy_r7_offhook(&g_link, "intent_answer"), YY_OK);
  EXPECT(yy_occupied(&g_kit) && !yy_local_ringing(&g_kit) && !yy_r7_ring_outstanding(&g_link));
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_answer\",\"socketEpoch\":1}");
  /* A ring while a call is up is refused locally and never rings. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_d4\",\"deadline\":5}"), YY_ERR_BUSY);
  EXPECT(!yy_local_ringing(&g_kit));

  /* Without a ringer adapter the ring is recorded and nothing claims to sound. */
  reset();
  connect_ready();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_e5\",\"deadline\":5}"), YY_OK);
  EXPECT(yy_r7_ring_outstanding(&g_link) && !yy_local_ringing(&g_kit));
  /* A dropped socket ends the ring. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(!yy_r7_ring_outstanding(&g_link) && !yy_r7_ready(&g_link));
}

static void test_new_connection_resets_and_ping(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "9")), YY_OK);
  EXPECT_R(yy_r7_ping(&g_link, "n1"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"n1\"}");
  EXPECT(g_kit.armed_ping_count == 1u);
  /* A pong for another connection retires nothing; the matching one does. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"pong\",\"nonce\":\"n1\",\"connectionId\":\"" CONN_B "\",\"socketEpoch\":1,\"serverEpoch\":2}"), YY_ERR_STALE);
  EXPECT(g_kit.armed_ping_count == 1u);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"pong\",\"nonce\":\"n1\",\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"serverEpoch\":2}"), YY_OK);
  EXPECT(g_kit.armed_ping_count == 0u);
  /* A rate-limited ping is retired by the refusal that names its nonce. The call is untouched. */
  EXPECT_R(yy_r7_ping(&g_link, "n2"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"n2\"}");
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"rate_limited\",\"scope\":\"connection\",\"terminal\":false,\"generation\":null,\"sessionId\":null,\"intentId\":null,\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"nonce\":\"n2\"}"), YY_ERR_BACKPRESSURE);
  EXPECT(g_kit.armed_ping_count == 0u && yy_session_bound(&g_kit));

  /* The socket drops and a new one opens. Generation 1 on the new connection binds; the old connection does not. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(!yy_occupied(&g_kit));
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN_B "\",\"serverEpoch\":1,\"socketEpoch\":1}"), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN_B "\",\"serverEpoch\":1,\"socketEpoch\":1}"), YY_IGNORED_DUPLICATE);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HELLO_OK("intent_b", "1", "1")), YY_ERR_STALE);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"hello_ok\",\"sessionId\":\"" SESSION "\",\"generation\":1,\"intentId\":\"intent_b\",\"socketEpoch\":1,\"serverEpoch\":1,\"connectionId\":\"" CONN_B "\"}"), YY_OK);
  EXPECT(yy_session_bound(&g_kit) && g_link.wire_generation == 1u && g_link.core_generation == 2u);
}

static void test_downlink_credit_ack(void) {
  yy_media_offer down;
  uint8_t pcm[4] = {1u, 2u, 3u, 4u};
  reset();
  memset(&down, 0, sizeof down);
  down.plane = YY_PLANE_DEVICE_CONTRACT;
  down.direction = YY_DIR_DOWNLINK;
  down.format = YY_FMT_PCM_S16LE_24000;
  down.sample_rate_hz = 24000u;
  down.mime_present = true;
  memcpy(down.mime, "audio/pcm;rate=24000", 21);
  EXPECT_R(yy_bind_media(&g_kit, &g_media, YY_POOL_PSRAM), YY_OK);
  EXPECT_R(yy_bind_audio_adapter(&g_kit, &k_audio), YY_OK);
  connect_ready();
  EXPECT_R(yy_r7_release_downlink(&g_link, 0u), YY_ERR_NO_SESSION);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_R(yy_negotiate_media(&g_kit, &down), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  /* A descriptor before the bind reserves nothing. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4}"), YY_IGNORED_LATE);
  EXPECT(g_kit.down_count == 0u);
  EXPECT_R(ingest(HELLO_OK("intent_a", "1", "6")), YY_OK);
  EXPECT_R(ingest(FLOW), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"audio_out\",\"seq\":0,\"format\":\"pcm_s16le_24000\",\"byteLength\":4}"), YY_OK);
  EXPECT_R(yy_ingest_downlink_payload(&g_kit, 0u, pcm, sizeof pcm), YY_OK);
  EXPECT(g_kit.down_count == 1u);
  /* Releasing an unknown seq frees nothing and queues no ack. Releasing the slot queues exactly one. */
  EXPECT(yy_r7_release_downlink(&g_link, 9u) != YY_OK);
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_release_downlink(&g_link, 0u), YY_OK);
  EXPECT(g_kit.down_count == 0u);
  EXPECT_POLL("{\"v\":0,\"type\":\"ack\",\"ref\":\"audio_out\",\"seq\":0,\"generation\":6}");
  EXPECT(yy_r7_release_downlink(&g_link, 0u) != YY_OK);
  EXPECT_EMPTY();
  EXPECT(g_link.diag.acks_queued == 1u);
  /* Credit is not playback, and nothing here claims sound. */
  EXPECT(!yy_playback_implemented() && !yy_local_agent_ready(&g_kit));
}

#define HANGUP_ECHO(gen, epoch, next) \
  "{\"v\":0,\"type\":\"hangup\",\"reason\":\"local\",\"cause\":\"hook\",\"scope\":\"session\",\"generation\":" gen \
  ",\"sessionId\":\"" SESSION "\",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"socketEpoch\":" epoch \
  ",\"nextSocketEpoch\":" next "}"
#define ATTEMPT_CLOSED(intent, epoch, next) \
  "{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"" intent "\",\"socketEpoch\":" epoch ",\"nextSocketEpoch\":" next \
  ",\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"local\"}"
#define PONG(nonce, epoch) \
  "{\"v\":0,\"type\":\"pong\",\"nonce\":\"" nonce "\",\"connectionId\":\"" CONN "\",\"socketEpoch\":" epoch ",\"serverEpoch\":2}"

/* Review finding 1: a hello_ok the core refuses must not poison every later bind. */
static void test_hello_crossing_a_hook_down_does_not_block_later_binds(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  /* The hook goes down, and the server's hello_ok for A arrives before the hangup frame has been polled out. */
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT(ingest(HELLO_OK("intent_a", "1", "4")) != YY_OK);
  EXPECT(!yy_session_bound(&g_kit) && !yy_r7_bound(&g_link));
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HANGUP_ECHO("4", "1", "2")), YY_OK);
  /* The next call on the same connection still binds. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  EXPECT_R(ingest(HELLO_OK("intent_b", "2", "5")), YY_OK);
  EXPECT(yy_session_bound(&g_kit) && yy_r7_bound(&g_link));
  /* Same race on a quick re-lift: A's hello lands while B's offhook is queued but not polled. */
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":2}");
  EXPECT_R(ingest(HANGUP_ECHO("5", "2", "3")), YY_OK);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_c"), YY_OK);
  EXPECT_R(ingest(HELLO_OK("intent_b", "2", "5")), YY_ERR_STALE);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_c\",\"socketEpoch\":3}");
  EXPECT_R(ingest(HELLO_OK("intent_c", "3", "6")), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
  /* And after a reconnect. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_d"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_d\",\"socketEpoch\":1}");
  EXPECT_R(ingest(HELLO_OK("intent_d", "1", "1")), YY_OK);
  EXPECT(yy_session_bound(&g_kit));
}

/* Review finding 2: a server that never answers a hook-down must not hold the next offhook forever. */
static void test_silent_server_after_hook_down(void) {
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_tick(&g_link, YY_R7_CLOSE_WAIT_MS - 1u), YY_OK);
  EXPECT_EMPTY();
  EXPECT(g_link.awaiting_close);
  /* At the limit the link stops waiting on the hook-down and asks the server which epoch it is on. */
  EXPECT_R(yy_r7_tick(&g_link, 1u), YY_OK);
  EXPECT(!g_link.awaiting_close && g_link.resync_pending && g_link.diag.close_timeouts == 1u);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"r7sync1\"}");
  EXPECT_EMPTY();
  /* The server had closed A, so its epoch is 2. The pong says so and the held offhook goes out at 2. */
  EXPECT_R(ingest(PONG("r7sync1", "2")), YY_OK);
  EXPECT(g_link.socket_epoch == 2u && g_link.diag.resync_adopted == 1u);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  EXPECT_R(ingest(PONG("r7sync1", "2")), YY_IGNORED_LATE);

  /* No pong either: after a second wait the offhook goes out anyway instead of being held forever. */
  reset();
  connect_ready();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  EXPECT_R(yy_r7_tick(&g_link, YY_R7_CLOSE_WAIT_MS), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"r7sync1\"}");
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_tick(&g_link, YY_R7_CLOSE_WAIT_MS), YY_OK);
  EXPECT(!g_link.resync_pending);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":1}");
  /* The server refuses that offhook as stale and opens nothing. The attempt ends here and the link resyncs. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"stale_generation\",\"scope\":\"attempt\",\"terminal\":false,\"generation\":null,\"sessionId\":null,\"intentId\":\"intent_b\",\"socketEpoch\":1,\"serverEpoch\":2,\"connectionId\":\"" CONN "\"}"), YY_ERR_STALE);
  EXPECT(!g_link.attempt_active && g_link.resync_pending && yy_occupied(&g_kit));
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"r7sync2\"}");
  EXPECT_R(ingest(PONG("r7sync2", "2")), YY_OK);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_EMPTY();
  EXPECT_R(yy_r7_offhook(&g_link, "intent_c"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_c\",\"socketEpoch\":2}");
  /* A tick with nothing pending does nothing. */
  EXPECT_R(yy_r7_tick(&g_link, 60000u), YY_OK);
  EXPECT(g_link.diag.close_timeouts == 1u && g_link.attempt_active);
}

/* Review finding 3: an unscoped ack for a ring-only hook-down must not confirm a later scoped close. */
static void test_unscoped_ack_and_missed_epoch(void) {
  reset();
  EXPECT_R(yy_bind_ringer_adapter(&g_kit, &k_ringer), YY_OK);
  connect_ready();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ring\",\"ringId\":\"ring_a1\",\"deadline\":5}"), YY_OK);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\"}");
  /* Before the server answers that, the user lifts and drops the handset again. */
  EXPECT_R(yy_r7_offhook(&g_link, "intent_a"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_a\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":1}");
  EXPECT_R(yy_r7_offhook(&g_link, "intent_b"), YY_OK);
  /* The ring had already expired, so the ring-only hook-down is answered by an unscoped ack. It is not A's close. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ack\",\"ref\":\"hangup\"}"), YY_OK);
  EXPECT(g_link.awaiting_close);
  EXPECT_EMPTY();
  EXPECT_R(ingest(ATTEMPT_CLOSED("intent_a", "1", "2")), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_b\",\"socketEpoch\":2}");
  /* With no ring-only hook-down out, an unscoped ack does confirm a scoped close. */
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hangup\",\"socketEpoch\":2}");
  EXPECT_R(ingest("{\"v\":0,\"type\":\"ack\",\"ref\":\"hangup\"}"), YY_OK);
  EXPECT(!g_link.awaiting_close);
  /* A termination for an attempt this link is not in changes no attempt, but its epoch is still adopted. */
  EXPECT_R(ingest(ATTEMPT_CLOSED("intent_zz", "2", "3")), YY_IGNORED_LATE);
  EXPECT(g_link.socket_epoch == 3u);
  EXPECT_R(ingest(HANGUP_ECHO("9", "3", "4")), YY_IGNORED_LATE);
  EXPECT(g_link.socket_epoch == 4u);
  /* A platform pong ahead of the link's epoch is adopted when idle, never while an attempt is live. */
  EXPECT_R(yy_r7_ping(&g_link, "n1"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"n1\"}");
  EXPECT_R(ingest(PONG("n1", "6")), YY_OK);
  EXPECT(g_link.socket_epoch == 6u);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_c"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_c\",\"socketEpoch\":6}");
  EXPECT_R(yy_r7_ping(&g_link, "n2"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"n2\"}");
  EXPECT_R(ingest(PONG("n2", "9")), YY_OK);
  EXPECT(g_link.socket_epoch == 6u && g_link.attempt_epoch == 6u);
}

static void test_kit_info_follows_hello_when_a_version_is_set(void) {
  reset();
  /* Without a version, nothing follows the hello (connect_ready's sequence above). */
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_EMPTY();

  reset();
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "1.4.0-rc.2"), YY_OK);
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"1.4.0-rc.2\"}");
  EXPECT_EMPTY();
  /* Once per connection: a reconnect sends both again. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"1.4.0-rc.2\"}");
  /*
   * An old Worker answers kit_info exactly as device-link.ts does for any unparsed message: attempt scope, not
   * terminal, every correlator null. The link reports it, stays up, and the next offhook still goes out.
   */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"), YY_OK);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"unsupported\",\"scope\":\"attempt\",\"terminal\":false,"
                  "\"generation\":null,\"sessionId\":null,\"intentId\":null,\"socketEpoch\":null,\"serverEpoch\":2,"
                  "\"connectionId\":\"" CONN "\"}"),
           YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(yy_r7_ready(&g_link));
  EXPECT_R(yy_r7_offhook(&g_link, "intent_after_info"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_after_info\",\"socketEpoch\":1}");

  EXPECT_R(yy_r7_set_firmware_version(&g_link, YY_FIRMWARE_VERSION), YY_OK);
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "65535.0.0"), YY_OK);
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "2.0.0-beta.1"), YY_OK);
  {
    const char *bad[] = {"", "1.2", "v1.2.3", "01.2.3", "65536.0.0", "1.2.3+b", "1.2.3-", "1.2.3-.a", "1.2.3-\"x", "1.2.3-aaaaaaaaaaaaaaaaa"};
    size_t i;
    for (i = 0u; i < sizeof bad / sizeof bad[0]; i++) EXPECT_R(yy_r7_set_firmware_version(&g_link, bad[i]), YY_ERR_INVALID);
  }
  EXPECT_R(yy_r7_set_firmware_version(&g_link, NULL), YY_ERR_INVALID);
}

#define OFFER(version, size) "{\"v\":0,\"type\":\"firmware_offer\",\"version\":\"" version "\",\"sizeBytes\":" size "}"
#define STATUS(version, state, reason) \
  "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"" version "\",\"state\":\"" state "\",\"reason\":" reason "}"

static void test_firmware_offer_and_status(void) {
  yy_r7_msg msg;
  EXPECT_R(parse(OFFER("0.3.0", "1207456"), &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_FIRMWARE_OFFER && msg.byte_length == 1207456u && strcmp(msg.version, "0.3.0") == 0);
  EXPECT_R(parse(OFFER("0.3.0", "0"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse(OFFER("v0.3", "10"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"firmware_offer\",\"version\":\"0.3.0\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"firmware_offer\",\"version\":\"0.3.0\",\"sizeBytes\":10,\"sha256\":\"x\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"firmware_offer\",\"version\":\"0.3.0\",\"sizeBytes\":\"10\"}", &msg), YY_ERR_INVALID);

  /* Updates not set up (no slot, or an unsigned image): refused, and said so after kit_info. */
  reset();
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "0.2.0"), YY_OK);
  yy_ota_init(&g_link.ota, "0.2.0", 0u);
  connect_ready();
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"0.2.0\"}");
  EXPECT_EMPTY();
  EXPECT_R(ingest(OFFER("0.3.0", "1000")), YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT_POLL(STATUS("0.3.0", "refused", "\"unsupported\""));
  EXPECT_EMPTY();
  EXPECT(yy_r7_ready(&g_link));

  reset();
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "0.2.0"), YY_OK);
  yy_ota_init(&g_link.ota, "0.2.0", 0x400000u);
  /* A rollback found at boot is reported after the first kit_info. */
  yy_ota_rolled_back(&g_link.ota, "0.2.1");
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"0.2.0\"}");
  EXPECT_POLL(STATUS("0.2.1", "rolled_back", "null"));
  EXPECT_EMPTY();
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"), YY_OK);
  EXPECT_R(ingest(OFFER("0.3.0", "1207456")), YY_OK);
  EXPECT_POLL(STATUS("0.3.0", "waiting", "null"));

  /* Never while the handset is up, ringing, or a call attempt is open. */
  EXPECT(yy_r7_ota_step(&g_link, true, false, 5u) == YY_OTA_DO_NOTHING);
  EXPECT(yy_r7_ota_step(&g_link, false, true, 5u) == YY_OTA_DO_NOTHING);
  EXPECT_R(yy_r7_offhook(&g_link, "intent_ota"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"offhook\",\"intentId\":\"intent_ota\",\"socketEpoch\":1}");
  EXPECT(yy_r7_ota_step(&g_link, false, false, 5u) == YY_OTA_DO_NOTHING);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"attempt_closed\",\"intentId\":\"intent_ota\",\"socketEpoch\":1,\"nextSocketEpoch\":2,"
                  "\"serverEpoch\":2,\"connectionId\":\"" CONN "\",\"reason\":\"refused\"}"),
           YY_OK);
  EXPECT_EMPTY();
  /* Refused, but the handset is still up until it is put down. */
  EXPECT(yy_r7_ota_step(&g_link, false, false, 5u) == YY_OTA_DO_NOTHING);
  EXPECT_R(yy_r7_onhook(&g_link), YY_OK);
  EXPECT_EMPTY();
  EXPECT(yy_r7_ota_step(&g_link, false, false, 5u) == YY_OTA_DO_START);
  EXPECT_POLL(STATUS("0.3.0", "downloading", "null"));
  EXPECT(yy_r7_ota_step(&g_link, true, false, 5u) == YY_OTA_DO_ABORT);
  yy_ota_download_done(&g_link.ota, YY_OTA_ABANDONED);
  /* A status not yet sent waits for the next connection, after its hello and kit_info. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"0.2.0\"}");
  EXPECT_POLL(STATUS("0.3.0", "waiting", "\"line_busy\""));
  EXPECT_EMPTY();
  /* The Worker sending the same offer again on the new connection changes nothing. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":2}"), YY_OK);
  EXPECT_R(ingest(OFFER("0.3.0", "1207456")), YY_OK);
  EXPECT_EMPTY();
  EXPECT_R(ingest(OFFER("0.2.0", "1207456")), YY_ERR_BUSY);
  EXPECT_POLL(STATUS("0.2.0", "refused", "\"busy\""));
}

#define KIT_INFO_OK(version) "{\"v\":0,\"type\":\"kit_info_ok\",\"firmwareVersion\":\"" version "\"}"

static void connect_with_kit_info(void) {
  EXPECT_R(yy_r7_connected(&g_link), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"hello\",\"credentialGeneration\":3,\"contractRevision\":7}");
  EXPECT_POLL("{\"v\":0,\"type\":\"kit_info\",\"firmwareVersion\":\"0.2.0\"}");
  EXPECT_R(ingest("{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"" CONN "\",\"serverEpoch\":2,\"socketEpoch\":1}"), YY_OK);
}

static void test_admitted_needs_kit_info_ok(void) {
  reset();
  /* Without a version this link sends no kit_info, so it can never count itself admitted. */
  connect_ready();
  EXPECT_R(ingest(KIT_INFO_OK("0.2.0")), YY_ERR_STALE);
  EXPECT(!yy_r7_admitted(&g_link));
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "0.2.0"), YY_OK);
  /* socket_ready comes before the Worker looks at the hello, so it proves nothing. */
  connect_with_kit_info();
  EXPECT(!yy_r7_admitted(&g_link));
  /* A refused hello: terminal error, then the Worker closes. No pong ever comes. */
  EXPECT_R(ingest("{\"v\":0,\"type\":\"error\",\"error\":\"unsupported\",\"scope\":\"connection\",\"terminal\":true,"
                  "\"generation\":null,\"sessionId\":null,\"intentId\":null,\"socketEpoch\":null,\"serverEpoch\":2,"
                  "\"connectionId\":\"" CONN "\"}"),
           YY_ERR_UNSUPPORTED_CAPABILITY);
  EXPECT(!yy_r7_admitted(&g_link));
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);

  connect_with_kit_info();
  /* The Worker answers a ping on a socket whose hello it held back (rate limit): a pong proves nothing. */
  EXPECT_R(yy_r7_ping(&g_link, "k00000001"), YY_OK);
  EXPECT_POLL("{\"v\":0,\"type\":\"ping\",\"nonce\":\"k00000001\"}");
  (void)ingest("{\"v\":0,\"type\":\"pong\",\"nonce\":\"k00000001\",\"connectionId\":\"" CONN "\",\"socketEpoch\":1,\"serverEpoch\":2}");
  EXPECT(!yy_r7_admitted(&g_link));
  /* An answer naming another version is not this kit_info's. Malformed ones are refused. */
  EXPECT_R(ingest(KIT_INFO_OK("0.3.0")), YY_ERR_STALE);
  EXPECT(!yy_r7_admitted(&g_link));
  EXPECT_R(ingest("{\"v\":0,\"type\":\"kit_info_ok\",\"firmwareVersion\":\"0.2.0\",\"extra\":1}"), YY_ERR_INVALID);
  EXPECT_R(ingest("{\"v\":0,\"type\":\"kit_info_ok\",\"firmwareVersion\":\"v0.2\"}"), YY_ERR_INVALID);
  EXPECT(!yy_r7_admitted(&g_link));
  EXPECT_R(ingest(KIT_INFO_OK("0.2.0")), YY_OK);
  EXPECT(yy_r7_admitted(&g_link));
  /* A new connection has to prove it again. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(!yy_r7_admitted(&g_link));
  connect_with_kit_info();
  EXPECT(!yy_r7_admitted(&g_link));
}

#define AUDIO_SETTINGS(n) "{\"v\":0,\"type\":\"audio_settings\",\"roomFilter\":" n "}"

static void test_audio_settings(void) {
  yy_r7_msg msg;
  EXPECT_R(parse(AUDIO_SETTINGS("0"), &msg), YY_OK);
  EXPECT(msg.kind == YY_R7_AUDIO_SETTINGS && msg.byte_length == 0u);
  EXPECT_R(parse(AUDIO_SETTINGS("100"), &msg), YY_OK);
  EXPECT(msg.byte_length == 100u);
  EXPECT_R(parse(AUDIO_SETTINGS("101"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse(AUDIO_SETTINGS("-1"), &msg), YY_ERR_INVALID);
  EXPECT_R(parse(AUDIO_SETTINGS("\"50\""), &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"audio_settings\"}", &msg), YY_ERR_INVALID);
  EXPECT_R(parse("{\"v\":0,\"type\":\"audio_settings\",\"roomFilter\":5,\"extra\":1}", &msg), YY_ERR_INVALID);

  reset();
  EXPECT(g_link.room_filter == -1);
  EXPECT_R(yy_r7_set_firmware_version(&g_link, "0.2.0"), YY_OK);
  connect_with_kit_info();
  /* Not before this connection is admitted. */
  EXPECT_R(ingest(AUDIO_SETTINGS("30")), YY_ERR_STALE);
  EXPECT(g_link.room_filter == -1);
  EXPECT_R(ingest(KIT_INFO_OK("0.2.0")), YY_OK);
  EXPECT_R(ingest(AUDIO_SETTINGS("30")), YY_OK);
  EXPECT(g_link.room_filter == 30);
  EXPECT_R(ingest(AUDIO_SETTINGS("0")), YY_OK);
  EXPECT(g_link.room_filter == 0);
  /* Kept over a reconnect: the Worker sends it again on the next one. */
  EXPECT_R(yy_r7_disconnected(&g_link), YY_OK);
  EXPECT(g_link.room_filter == 0);
}

int main(void) {
  test_parser_accepts_revision_7_datagrams();
  test_parser_fails_closed();
  test_bind_needs_all_four_correlators();
  test_hook_down_and_stale_termination();
  test_refused_attempt_and_cancel();
  test_ring();
  test_new_connection_resets_and_ping();
  test_downlink_credit_ack();
  test_hello_crossing_a_hook_down_does_not_block_later_binds();
  test_silent_server_after_hook_down();
  test_unscoped_ack_and_missed_epoch();
  test_kit_info_follows_hello_when_a_version_is_set();
  test_firmware_offer_and_status();
  test_admitted_needs_kit_info_ok();
  test_audio_settings();
  printf("R7_MEASUREMENT link_bytes=%zu msg_bytes=%zu frame_bytes=%u contract_revision=%u\n", sizeof(yy_r7_link),
         sizeof(yy_r7_msg), YY_R7_FRAME_BYTES, YY_R7_CONTRACT_REVISION);
  printf("R7_TESTS passed=%d failed=%d\n", g_passed, g_failed);
  return g_failed == 0 ? 0 : 1;
}
