#pragma once
/*
 * Which board this is, decided once at boot: the stored override (NVS namespace "yy_board", key "variant"), then
 * a probe for the TMP102 at 0x48 on the codec's I2C bus, then, if that is silent, a probe of the codec at 0x10.
 * The decision itself, and what fails closed, is src/variant.c (include/yy_variant.h), host-tested. This file reads
 * the override, owns the I2C bus, runs the probes and reports.
 *
 * The I2C bus is created here and kept: the probes, the codec (audio_io.c) and the temperature poll (temp.c) all
 * use this one handle. The driver serialises their transactions.
 */
#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "yy_variant.h"

/* Makes the shared bus. Call once, before audio_init. NULL if it did not come up. */
i2c_master_bus_handle_t boardvar_bus_start(void);
/*
 * Decides the variant. Call once, after store_init (NVS) and audio_init (so the codec has its clocks when it is
 * probed), and before the LEDs and the temperature poll are started.
 */
void boardvar_detect(void);
/* The decision. Never NULL; before boardvar_detect it reads as an unknown board. */
const yy_variant_result *boardvar_get(void);
/* The shared bus, or NULL if it did not come up. */
i2c_master_bus_handle_t boardvar_bus(void);

/*
 * The override as it is stored now (it takes effect at the next start). 0 = none stored ("not found");
 * YY_VARIANT_OVERRIDE_ACK_ONLY for any other read failure, or after an erase.
 */
uint8_t boardvar_stored_override(void);
/* Stores 1 (rc15) or 2 (rc18 or later), or erases the key for 0. Nothing else is accepted. */
bool boardvar_store_override(uint8_t value);
/* store.c erased NVS: marks the board's type as lost (YY_VARIANT_OVERRIDE_ACK_ONLY). Call right after the erase. */
void boardvar_identity_lost(void);
/*
 * After each temperature read: a latch asked for at boot is stored on the first plausible reading (and tried again
 * on later ones if the write fails). Cheap when nothing is pending. True on the call that stored it.
 */
bool boardvar_latch_on_reading(bool read_ok, uint8_t msb, uint8_t lsb);
/* Makes the lock that guards the board-type writes. Call once from app_main, before store_init and any task. */
void boardvar_early_init(void);
