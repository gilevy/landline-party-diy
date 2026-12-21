#include "yy_pulse.h"

static void abort_digit(yy_pulse *p) {
  p->discard = true;
  p->make_ms = p->break_ms = p->pulses = 0;
}

char yy_pulse_sample(yy_pulse *p, bool offhook, bool high, bool valid, uint32_t ms) {
  if (!offhook) {
    *p = (yy_pulse){0};
    return 0;
  }
  if (p->pickup_ms < 500u) {
    p->pickup_ms += ms < 500u ? ms : 500u;
    return 0;
  }
  if (!valid || ms > 40u) {
    abort_digit(p);
    return 0;
  }
  /* After a bad sample ignore the rest of the train until a full quiet gap. */
  if (p->discard) {
    p->make_ms = high ? p->make_ms + ms : 0;
    if (p->make_ms >= 150u) p->discard = false;
    return 0;
  }
  if (!high) {
    if (p->pulses && p->make_ms > 100u) {
      abort_digit(p);
      return 0;
    }
    p->make_ms = 0;
    p->break_ms += ms;
    if (p->break_ms > 95u) abort_digit(p);
    return 0;
  }
  if (p->break_ms) {
    if (p->break_ms < 25u || p->pulses >= 10u) {
      abort_digit(p);
      return 0;
    }
    p->pulses++;
    p->break_ms = 0;
  }
  if (p->pulses && (p->make_ms += ms) >= 150u) {
    char digit = (char)('0' + p->pulses % 10u);
    p->pulses = 0;
    p->make_ms = 0;
    return digit;
  }
  return 0;
}

/* One producer, one consumer. The consumer alone flushes on a session boundary. */
bool yy_digit_push(yy_digit_queue *q, char digit) {
  unsigned w = atomic_load(&q->written);
  if (digit < '0' || digit > '9' || w - atomic_load(&q->read) >= 16u) return false;
  q->digits[w % 16u] = digit;
  atomic_store(&q->written, w + 1u);
  return true;
}

char yy_digit_pop(yy_digit_queue *q) {
  unsigned r = atomic_load(&q->read);
  if (r == atomic_load(&q->written)) return 0;
  char digit = q->digits[r % 16u];
  q->digits[r % 16u] = 0;
  atomic_store(&q->read, r + 1u);
  return digit;
}

void yy_digit_flush(yy_digit_queue *q) {
  atomic_store(&q->read, atomic_load(&q->written));
}
