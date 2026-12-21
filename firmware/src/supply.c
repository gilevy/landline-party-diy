#include "yy_supply.h"

#include <stddef.h>

void yy_supply_init(yy_supply *supply, uint16_t hold_mv) {
  if (supply == NULL) return;
  supply->hold_mv = hold_mv < 4000u ? 4000u : hold_mv > 5200u ? 5200u : hold_mv;
  supply->fault = false;
  supply->latched = false;
  supply->low_run = 0u;
  supply->ring_min_mv = 0u;
  supply->min_started = false;
  supply->blocks = 0u;
}

static void refuse(yy_supply *supply) {
  supply->fault = true;
  supply->blocks++;
}

bool yy_supply_step(yy_supply *supply, bool want, bool rm, const yy_supply_reading *reading) {
  if (supply == NULL || reading == NULL) return false;
  if (rm && reading->ok && reading->loaded) {
    /*
     * A sample taken with RM high throughout: the supply was carrying the ring, whatever has happened to the
     * request since. A sample during which RM fell says nothing either way and is left out: it neither counts
     * towards a sag nor ends a run of low samples.
     * (A request withdrawn in mid-burst still holds RM through the stop.) Every such sample is judged on its own,
     * not through the average, which lags by several samples. The run of low samples is kept across the gaps
     * between bursts: only a good sample under load ends it. A sample taken with RM
     * low says nothing about the supply under load and is never judged here, however long it is then reused.
     */
    if (!supply->min_started || reading->raw_mv < supply->ring_min_mv) supply->ring_min_mv = reading->raw_mv;
    supply->min_started = true;
    if (reading->raw_mv < supply->hold_mv) {
      /* One low sample may be noise on the ADC. Two in a row under load are a sag. */
      if (supply->low_run < YY_SUPPLY_SAG_SAMPLES) supply->low_run++;
      if (supply->low_run >= YY_SUPPLY_SAG_SAMPLES) supply->latched = true;
    } else {
      supply->low_run = 0u;
    }
  }
  if (!want) {
    supply->fault = false;
    if (!rm) supply->min_started = false;
    return false;
  }
  if (supply->fault) return false;
  if (supply->latched) {
    refuse(supply);
    return false;
  }
  if (!reading->ok) {
    /* No reading, no ring. A failed read says nothing about the supply, so it is not remembered. */
    refuse(supply);
    return false;
  }
  /*
   * With RM low there is no ring load: before the first burst and in the gaps. A weak source must show the hold
   * level on the averaged reading or this request ends, but nothing is held against the supply for it.
   */
  if (!rm && !reading->strong_source && reading->avg_mv < supply->hold_mv) refuse(supply);
  return !supply->fault;
}
