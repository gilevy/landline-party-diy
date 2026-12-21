#ifndef YY_SUPPLY_H
#define YY_SUPPLY_H

/*
 * Whether the USB supply may carry a ring, following the rc15 pin map and Hardware's bring-up figures.
 *
 * Ringing draws close to half an amp, and a weak source reads a healthy 5 V until that load arrives. There is no
 * dummy load on the board, so the test under load is the ring itself:
 *   - With RM low (before a ring and in the gaps between bursts): a source advertising 1.5 A or 3.0 A may ring.
 *     Any other may ring only while +5V, averaged, is at the hold level. Failing this ends the request and is not
 *     remembered: there was no load, so it says little about the supply.
 *   - With RM high: every sample taken is judged on its own, with no averaging, for every source. Two in a row
 *     below the hold level (the device samples every 20 to 35 ms) end the ring and are remembered: no further ring is tried until the kit restarts, which is what
 *     replugging the cable does. A supply that sagged once will sag again.
 *   - A reading that fails ends the ring request and is not remembered.
 *
 * Host-testable C. The platform supplies the readings; this decides.
 */

#include <stdbool.h>
#include <stdint.h>

/*
 * Low samples in a row under ring load that count as a sag. One alone is let go as possible ADC noise (
 * 2026-11-12, until the bench shows how clean the readings are); it still shows in ring_min_mv.
 */
#define YY_SUPPLY_SAG_SAMPLES 2u

typedef struct yy_supply_reading {
  /* False when the ADC could not be read. Nothing can be vouched for. */
  bool ok;
  /* The source advertises 1.5 A or 3.0 A on a CC pin. */
  bool strong_source;
  /* +5V in millivolts: the newest sample, and the average of about four. */
  uint32_t raw_mv;
  uint32_t avg_mv;
  /*
   * The sample was taken in this step, with the RM pin high from before the reading until after it. False for a
   * sample carried over from an earlier step, one taken with RM low, and one during which RM fell.
   */
  bool loaded;
} yy_supply_reading;

typedef struct yy_supply {
  uint16_t hold_mv;
  /* This ring request has been refused or ended. Cleared when the request is dropped. */
  bool fault;
  /* A ring sagged under load. No ring until restart. */
  bool latched;
  /* Samples in a row, taken with RM high, that were below the hold level. */
  uint8_t low_run;
  /* Lowest +5V seen in ring mode during the latest request that rang. 0 = no ring yet. */
  uint32_t ring_min_mv;
  bool min_started;
  uint32_t blocks;
} yy_supply;

/* hold_mv is clamped to the pin map's 4000 to 5200 mV. */
void yy_supply_init(yy_supply *supply, uint16_t hold_mv);

/*
 * One step, at the line task's pace. `want` is the ring request and `rm` is true while the ring-mode pin is high.
 * Returns whether the ring may go on.
 */
bool yy_supply_step(yy_supply *supply, bool want, bool rm, const yy_supply_reading *reading);

#endif
