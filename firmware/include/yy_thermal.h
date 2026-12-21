#ifndef YY_THERMAL_H
#define YY_THERMAL_H

/*
 * Board temperature from the TMP102 (U10, I2C address 0x48) that v1.9-rc18 and later boards carry, and what the
 * kit does about it. Host-testable C: the platform reads the sensor's temperature register every
 * YY_THERMAL_POLL_MS and passes the two bytes, or the fact that the read failed, to yy_thermal_sample.
 *
 * The sensor sits on ground copper next to the SLIC module. It is not a calibrated air or junction reading, and
 * every level below is provisional until a board has been soaked with thermocouples beside it.
 *
 *   reading                 what changes                                          clears at
 *   >= fallback (55 C)      the SLIC is powered down between looks at the hook     <= fallback - hysteresis (50 C)
 *                           switch while the line is idle (`fallback`)
 *   >= no-ring (60 C)       no new ring starts (`no_ring`); a ring or a call in    <= no-ring - hysteresis (55 C),
 *                           progress is never interrupted                           two readings in a row
 *   >= hot (70 C)           flagged and logged loudly (`hot`); nothing else        <= hot - hysteresis (65 C)
 *
 * Reads that fail: after YY_THERMAL_FAIL_LIMIT in a row there is "no reading" (`have` false), as there is before
 * the first good reading. The three flags above keep their last values (one that was on clears only on a good
 * reading at or below its clear level), and no reading is itself a fault: yy_thermal_keep_idle_off and
 * yy_thermal_refuse_rings are on while it lasts. The line task uses those two, not the flags.
 */

#include <stdbool.h>
#include <stdint.h>

#define YY_TMP102_ADDR 0x48u
/* The temperature register. Reading it changes nothing in the sensor. */
#define YY_TMP102_REG_TEMP 0x00u
#define YY_THERMAL_POLL_MS 5000u
#define YY_THERMAL_FAIL_LIMIT 3u

/*
 * TMP102 temperature register, power-up format: 12 bits, two's complement, left-justified in the two bytes,
 * 0.0625 C per count. Returns thousandths of a degree Celsius, rounded toward zero.
 */
int32_t yy_tmp102_to_mc(uint8_t msb, uint8_t lsb);
/*
 * Whether the two bytes can be a 12-bit reading at all: the four low bits are zero in that format, and the part is
 * specified for -40 to +125 C. Anything else (a bus that read back all ones, the 13-bit format nobody set) is
 * treated as a failed read rather than believed. So is exactly 0x0000 (power-up value, or SDA held low).
 */
bool yy_tmp102_plausible(uint8_t msb, uint8_t lsb);

typedef struct yy_thermal_config {
  /* All in thousandths of a degree Celsius. */
  int32_t fallback_mc;
  int32_t no_ring_mc;
  int32_t hot_mc;
  /* How far below its level a reading must fall for a condition to clear. */
  int32_t hysteresis_mc;
  /* One log line every this many good readings (12 = once a minute). 0 = never. */
  uint16_t log_every;
} yy_thermal_config;

typedef struct yy_thermal {
  /* The levels in force. */
  yy_thermal_config cfg;
  /* A reading is current: fewer than YY_THERMAL_FAIL_LIMIT failures since the last good one. */
  bool have;
  /* At least one good reading since yy_thermal_init. */
  bool ever;
  uint8_t fails;
  int32_t last_mc;
  /* Lowest and highest good reading since init, for the bench. Meaningless until `ever`. */
  int32_t min_mc;
  int32_t max_mc;
  bool fallback;
  bool no_ring;
  /* Readings in a row at or below no-ring's clear level while it stands (it clears at the second). */
  uint8_t no_ring_cool;
  bool hot;
  uint32_t reads_ok;
  uint32_t reads_failed;
  uint32_t fallback_entries;
  uint16_t since_log;
} yy_thermal;

/* What one sample changed, or-ed together. */
#define YY_THERMAL_EV_READING 0x01u  /* a reading was lost, or came back */
#define YY_THERMAL_EV_FALLBACK 0x02u /* `fallback` changed */
#define YY_THERMAL_EV_NO_RING 0x04u  /* `no_ring` changed */
#define YY_THERMAL_EV_HOT 0x08u      /* `hot` changed */
#define YY_THERMAL_EV_LOG 0x10u      /* time for the periodic log line (and on the first good reading) */

/* 55 / 60 / 70 C, 5 C hysteresis, a log line every 12 readings. */
void yy_thermal_default_config(yy_thermal_config *cfg);
/*
 * A configuration that is out of range or out of order (fallback 35..60 C, fallback <= no-ring <= hot <= 125 C,
 * hysteresis 1..20 C) is replaced whole by the defaults.
 */
void yy_thermal_init(yy_thermal *th, const yy_thermal_config *cfg);
/* One poll. `read_ok` false: the bus read failed, and the bytes are ignored. Returns YY_THERMAL_EV_* bits. */
unsigned yy_thermal_sample(yy_thermal *th, bool read_ok, uint8_t msb, uint8_t lsb);

/*
 * No reading is a fault on a board that has the sensor: nothing then shows that the board is cool, so the kit acts
 * as if it were warm. From yy_thermal_init until the first good reading, and from the
 * YY_THERMAL_FAIL_LIMIT-th failed read in a row until the next good one, `have` is false and both of these are on:
 * the idle line is powered down between looks, as at the fall-back level, and no new ring starts, as at the
 * no-ring level. A call or a ring in progress is never cut. When good readings return, the levels and their
 * hysteresis decide again from the first one.
 */
bool yy_thermal_sensor_fault(const yy_thermal *th);
/* The idle line is to be powered down between looks: the fall-back level, or no reading. */
bool yy_thermal_keep_idle_off(const yy_thermal *th);
/* No new ring may start: the no-ring level, or no reading. */
bool yy_thermal_refuse_rings(const yy_thermal *th);

/*
 * What the line task does about heat, per board (the platform says which kind it is on):
 *   - no sensor (a board taken for rc15): nothing, ever;
 *   - sensor (rc18 and later): the levels above, and no reading (`have` false, or no poll at all) is a fault that
 *     keeps the idle line powered down and refuses new rings;
 *   - unknown board (it may be an rc22d whose bus is dead): there is no reading to go on, so the idle line is
 *     powered down between looks, but rings are allowed. On an rc22d in its enclosure, ringing added no heat
 *     (three bursts, 32.1 C to 30.8 C, Nov 2026); the warmth comes from the SLIC powered at idle and from calls.
 *     The 4.1 s rest and the 35 s cap still apply. Refusing rings would leave an rc15 whose settings were lost
 *     unable to ring until someone types at the console.
 */
typedef enum yy_heat_board { YY_HEAT_NO_SENSOR = 0, YY_HEAT_SENSOR, YY_HEAT_UNKNOWN } yy_heat_board;
typedef struct yy_heat_policy {
  /* No temperature reading where one is wanted. */
  bool fault;
  /* At or over the no-ring level, from a real reading. */
  bool too_warm;
  bool keep_idle_off;
  bool refuse_rings;
} yy_heat_policy;
/* `polling`: the sensor poll is running. `th` may be NULL when it is not. */
void yy_heat_policy_get(yy_heat_board board, bool polling, const yy_thermal *th, yy_heat_policy *out);

/*
 * "No new ring starts", judged on the line's own state rather than on the request: a ring the line is already
 * driving (`ringing`, the line's state from its last step) goes on, and anything else is held back while
 * `no_ring` stands. A request held back starts ringing once `no_ring` clears, if it is still raised; back-to-back
 * requests cannot slip a new ring past a hot board, since the line stops ringing between them.
 *
 * `gen` names the request: the platform changes it for every new ring offer or ring test. A change means a new
 * request even when `want` never fell (a withdraw and a new offer inside one line pass, or during a stop hold). The
 * gate then holds the request back while the line still reports `ringing`, which the line clears as soon as it
 * sees the request withdrawn (yy_line's end_ring; the line finishes any stop hold itself, and its rest rules apply
 * after). From the first pass the line is not ringing, the new request is judged as new.
 */
typedef struct yy_ring_gate {
  uint32_t gen;
  /* `gen` changed and the line has not yet stopped ringing: held back until it has. */
  bool ending;
  bool blocked;
  /* Times a request was held back (counted once each time holding back begins). */
  uint32_t refused;
} yy_ring_gate;
void yy_ring_gate_init(yy_ring_gate *gate);
/*
 * One step, at the line task's pace. Returns the ring request as the line may see it: want && (ringing || !no_ring),
 * and false from a change of `gen` until the line no longer reports `ringing`.
 */
bool yy_ring_gate_step(yy_ring_gate *gate, bool want, uint32_t gen, bool no_ring, bool ringing);

#endif
