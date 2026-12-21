#pragma once
/*
 * The SLIC control pins, which are the same on v1.9-rc15 and v1.9-rc18 and later (the rc22d event kits). Pin
 * numbers come from Kconfig (defaults are rc15's, which rc22d shares). Sources: docs/PINMAP-RC15.md and
 * docs/BOARD-RC22D.md. The codec pins are driven by audio_io.c, the LEDs by led_io.c. board_init also switches
 * GPIO39's internal pull-up off and holds GPIO4 low until the board variant is known.
 *
 * Every change the line task or the guard makes to the pins goes through src/pins.c under one lock, which times
 * the stop hold and the SLIC's wake time on the clock at the moment of the write.
 *
 * Ring mode can be left in five ways besides the line task doing it, and each one ends it F/R high first, then RM
 * low more than 10 ms later, then the SLIC powered down:
 *   - the guard: the line task has not checked in for 150 ms. The guard finishes the stop itself, then the line
 *     task takes the pins back and starts the line again from "powered down";
 *   - a commanded restart: the shutdown handler locks the line task out of the pins for good, then stops;
 *   - a crash (the panic handler is wrapped; the other core is already stalled by then);
 *   - a brownout (its handler resets through a ROM call, which is wrapped);
 *   - boot (a software reset leaves the pins as they were).
 */
#include <stdbool.h>
#include <stdint.h>

/* Brings the SLIC pins to rest in the safe order and holds the SLIC in power-down. Call once, before any task. */
void board_init(void);
/* Starts the guard. Call once the line task is about to run. */
void board_guard_start(void);
/* The line task calls this every step. While it stops arriving the guard holds the pins safe. */
void board_guard_kick(void);
uint32_t board_guard_trips(void);
/*
 * The line task asks for the pins before every step. NOT_OURS: the guard is in the middle of a stop or a restart
 * has begun; do not step the line. REGAINED: the guard finished a stop and the pins are handed back by this call;
 * forget the ring that was being driven (yy_line_force_rest) before stepping.
 */
typedef enum { BOARD_LINE_OURS = 0, BOARD_LINE_REGAINED, BOARD_LINE_NOT_OURS } board_line_claim;
board_line_claim board_line_claim_pins(void);
/*
 * The line task's outputs: SLIC power (true releases power-down, GPIO21 low), ring mode and forward/reverse.
 * Ignored while the guard or a restart holds the pins.
 */
void board_apply_line(bool slic_on, bool rm, bool fr);
/*
 * What the RM pin is doing, whoever last wrote it: its level now, and the total time it has been high since boot.
 * The line task accounts for burst length, rest and the supply check from this, not from what it asked for.
 */
void board_ring_pin(bool *rm_now, int64_t *rm_high_us);
/*
 * SHK, read as low until the SLIC has been powered for 100 ms. `valid` says whether the sample means anything:
 * false while the SLIC is powered down or still waking.
 */
bool board_shk_high(bool *valid);
