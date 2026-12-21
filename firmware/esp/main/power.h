#pragma once
/*
 * Supply check before ringing, from the rc15 pin map. Ringing draws close to half an amp from USB. The kit reads
 * what the USB-C source advertises on the CC pins (GPIO1, GPIO2) and the +5V rail after the eFuse (GPIO3).
 *
 * This file only takes the readings. Whether a ring may start or go on is decided by src/supply.c, which is
 * host-tested: a strong source or a held rail while RM is low, every sample taken with RM high judged
 * alone, and a sag under load remembered until restart. There is no override.
 */
#include <stdbool.h>
#include <stdint.h>

#include "yy_supply.h"

typedef enum { POWER_SOURCE_UNKNOWN = 0, POWER_SOURCE_DEFAULT, POWER_SOURCE_1A5, POWER_SOURCE_3A } power_source;

typedef struct power_status {
  bool adc_ok;
  power_source source;
  int cc_mv;
  int rail_mv;
  /* The latest single +5V reading (not averaged): whether it succeeded, its value, and how old it is. */
  bool raw_ok;
  int raw_mv;
  int64_t raw_age_us;
} power_status;

void power_init(void);
/* Call every 20 ms: the +5V divider is slow and must not be sampled faster than about 50 Hz. */
void power_sample(void);
/* The newest readings, for the supply decision. Line task only. */
void power_reading(yy_supply_reading *out);
void power_get(power_status *out);
