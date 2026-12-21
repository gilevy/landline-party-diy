#ifndef YY_PULSE_H
#define YY_PULSE_H
#include <stdbool.h>
#include <stdint.h>
#include <stdatomic.h>

/* The line task owns the decoder. A high SHK is a closed loop. */
typedef struct yy_pulse {
  uint32_t pickup_ms;
  uint32_t make_ms;
  uint32_t break_ms;
  uint8_t pulses;
  bool discard;
} yy_pulse;

char yy_pulse_sample(yy_pulse *p, bool offhook, bool high, bool valid, uint32_t ms);

typedef struct yy_digit_queue {
  atomic_uint written;
  atomic_uint read;
  char digits[16];
} yy_digit_queue;

bool yy_digit_push(yy_digit_queue *q, char digit);
char yy_digit_pop(yy_digit_queue *q);
void yy_digit_flush(yy_digit_queue *q);
#endif
