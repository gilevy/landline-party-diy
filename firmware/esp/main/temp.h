#pragma once
/*
 * Board temperature on v1.9-rc18 and later: the TMP102 at 0x48, read every 5 s on the codec's I2C bus. What the
 * readings mean and what follows from them is src/thermal.c (include/yy_thermal.h), host-tested: above the
 * fall-back level the SLIC is powered down between looks at the hook switch while the line is idle, above the
 * no-ring level no new ring starts, and three failed reads in a row are "no reading". This file reads the sensor
 * (pointer register 0, then two bytes: it never writes the configuration), logs, and publishes the result for the
 * line task, the LEDs and `status`.
 *
 * Not started on rc15 or an unknown board: there is no sensor, the answers below stay false, and the SLIC keeps
 * the build's idle setting. On rc18 and later, no reading is a fault (src/thermal.c).
 */
#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "yy_thermal.h"

/*
 * Call on every board taken for rc18 or later, even with no bus (`bus` NULL): it says the sensor is expected, so
 * that no reading counts as a fault. Starts the poll on `bus`, the shared bus from boardvar.c.
 */
void temp_start(i2c_master_bus_handle_t bus);

/*
 * For the line task, every pass. All false on a board without the sensor (temp_start never called). On one with
 * it, no reading (none yet, three failed reads in a row, or no poll at all) is a sensor fault, and the line is then
 * kept as if warm: temp_fallback and temp_no_ring are on. A call or a ring in progress is never cut.
 */
bool temp_sensor_fault(void);
/* All four at once, from one copy of the readings: what the line task uses every pass. */
void temp_policy(yy_heat_policy *out);
/*
 * An unknown board: no sensor is polled, so there is no reading. The idle line is powered down between looks;
 * rings are allowed (src/thermal.c, yy_heat_policy_get).
 */
void temp_start_unknown(void);
/* At or over the no-ring level (60 C), from a real reading. */
bool temp_too_warm(void);
/* The idle line is to be powered down between looks: the fall-back level, or a sensor fault. */
bool temp_fallback(void);
/* No new ring may start: the no-ring level, or a sensor fault. */
bool temp_no_ring(void);

typedef struct temp_status {
  /* The poll is running (the board has, or is said to have, the sensor). */
  bool polling;
  /* A reading is current; and whether there has ever been one. */
  bool have;
  bool ever;
  /* Thousandths of a degree Celsius: the latest, and the lowest and highest since start. */
  int32_t last_mc;
  int32_t min_mc;
  int32_t max_mc;
  bool fallback;
  bool no_ring;
  bool hot;
  uint32_t reads_ok;
  uint32_t reads_failed;
  uint32_t fallback_entries;
  /* The levels in force, thousandths of a degree. */
  int32_t fallback_mc;
  int32_t no_ring_mc;
  int32_t hot_mc;
  int32_t hysteresis_mc;
  /* The temperature register as last read well (two bytes, MSB first). The sensor sits on ground copper next to
     the SLIC and reads with an offset to the case air; not calibrated. */
  uint16_t last_raw;
} temp_status;
void temp_get(temp_status *out);
