#pragma once
/*
 * Updates over the air: the download into the other app slot, the trial boot after it, and the restart. When to
 * do any of it is decided in src/ota.c (host-tested) and driven by the link task.
 *
 * The image comes from the owner's Worker at https://<host>/v0/device/firmware/<version>, with the same device
 * credential the socket uses. ESP-IDF checks it before it is made bootable: an ESP32-S3 app image, its checksum
 * and hash, and an RSA signature by a key that also signed the image now running (sdkconfig.defaults). Nothing
 * is burned into the chip; any build can still be flashed over USB.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "yy_ota.h"

/* At start-up, before NVS and the link task: reads the slots and this image's state. Touches no settings. */
void ota_boot(void);
/* Bytes the update slot holds, or 0 when this image cannot take updates (no second slot, or it is unsigned). */
uint32_t ota_capacity(void);
/* The version that was tried and rolled back, if the slot not running holds one. */
bool ota_rolled_back(char *version, size_t cap);
/* An earlier update was rolled back (the other slot holds an image marked invalid). */
bool ota_after_rollback(void);
/* This image was just installed and has not proved itself yet. A reset now boots the previous one. */
bool ota_on_trial(void);
/* This image reached the Worker: keep it. */
void ota_keep(void);
/*
 * This image did not prove itself: go back to the previous one now. Always restarts the chip, with this image left
 * unconfirmed, so the bootloader goes back if marking it invalid failed. Never confirms it. Returns at once, doing
 * nothing, when this image is not on trial.
 */
void ota_give_up(void);
/* Starts the download in its own task. false when one is already running or the task could not start. */
bool ota_start(const char *host, const char *token, const char *version, uint32_t size_bytes);
/* Asks the download to stop. It reports YY_OTA_ABANDONED when it has. */
void ota_abort(void);
/* From the line task, on every look that finds the handset lifted or the bell ringing: stops a running download. */
void ota_line_busy(void);
/* true once, when the download task has finished, with how it ended. */
bool ota_finished(yy_ota_outcome *outcome);
