#include "yy_r7.h"
#include <assert.h>
#include <string.h>

static char feed(yy_pulse *p, bool high, int ms) {
  char digit = 0;
  while (ms > 0) {
    char next = yy_pulse_sample(p, true, high, true, 5);
    if (next) { assert(!digit); digit = next; }
    ms -= 5;
  }
  return digit;
}

int main(void) {
  yy_pulse p = {0};
  assert(!feed(&p, false, 200) && !feed(&p, true, 300));
  for (int i = 1; i <= 11; ++i) {
    for (int j = 0; j < i; ++j) {
      assert(!feed(&p, false, 60));
      assert(!feed(&p, true, 40));
    }
    assert(feed(&p, true, 200) == (i == 11 ? 0 : '0' + i % 10));
  }
  for (int ms = 20; ms <= 105; ms += 5) {
    assert(!feed(&p, false, ms));
    assert(feed(&p, true, 200) == (ms >= 25 && ms <= 95 ? '1' : 0));
  }
  assert(!feed(&p, false, 60) && !feed(&p, true, 120));
  assert(!feed(&p, false, 60) && !feed(&p, true, 200));
  assert(!feed(&p, false, 50) && !yy_pulse_sample(&p, true, true, true, 41) && !feed(&p, true, 200));
  assert(!feed(&p, false, 50) && !yy_pulse_sample(&p, false, false, true, 5) && !feed(&p, true, 700));
  yy_digit_queue q = {0};
  for (int i = 0; i < 16; i++) assert(yy_digit_push(&q, '2'));
  assert(!yy_digit_push(&q, '1'));
  yy_digit_flush(&q);
  assert(!yy_digit_pop(&q));
  yy_r7_link link;
  yy_kit kit = {0};
  yy_r7_frame frame;
  yy_r7_init(&link, &kit);
  link.digits = &q;
  link.transport_up = link.hello_sent = true;
  const char *ready = "{\"v\":0,\"type\":\"socket_ready\",\"connectionId\":\"kit\",\"socketEpoch\":1,\"serverEpoch\":1}";
  link.own_count = YY_R7_OWN_SLOTS;
  assert(yy_r7_ingest(&link, ready, strlen(ready)) == YY_OK);
  for (unsigned i = 0; i < YY_R7_OWN_SLOTS; ++i) {
    assert(yy_r7_poll(&link, &frame) == YY_OK && !strstr(frame.json, "yy_rotary_v1"));
  }
  assert(yy_r7_poll(&link, &frame) == YY_OK && strstr(frame.json, "yy_rotary_v1"));
  const char *legacy = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"yy_rotary_v1\",\"connectionId\":\"kit\",\"socketEpoch\":1,\"serverEpoch\":1}";
  assert(yy_r7_ingest(&link, legacy, strlen(legacy)) == YY_OK && !link.rotary_supported);
  link.attempt_bound = true;
  assert(yy_digit_push(&q, '3'));
  assert(yy_r7_poll(&link, &frame) != YY_OK);
  yy_digit_flush(&q);
  const char *modern = "{\"v\":0,\"type\":\"pong\",\"nonce\":\"yy_rotary_v1\",\"rotary\":true,\"connectionId\":\"kit\",\"socketEpoch\":1,\"serverEpoch\":1}";
  assert(yy_r7_ingest(&link, modern, strlen(modern)) == YY_OK && link.rotary_supported);
  assert(yy_digit_push(&q, '0'));
  assert(yy_r7_poll(&link, &frame) == YY_OK);
  assert(strstr(frame.json, "\"digit\":\"0\"") != NULL);
  assert(yy_r7_connected(&link) == YY_OK && !link.rotary_supported);
  return 0;
}
