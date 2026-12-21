#ifndef YY_OTA_H
#define YY_OTA_H

/*
 * When the kit takes a firmware update the Worker offers (`firmware_offer`), and what it tells the Worker about it
 * (`firmware_status`). Host-testable C, no clock and no flash: the platform (esp/main/ota.c) does the download and
 * the restart, and calls in here to ask whether now is a safe time.
 *
 * The rules:
 * - Only a version newer than the running one, that fits the update slot, and only on an image that can verify
 *   one (capacity > 0: an update slot exists and the running image is signed).
 * - A download starts only while the line is idle: on-hook, not ringing, no call or ring in progress. If the line
 *   stops being idle during it, the download is abandoned and tried again once it is idle.
 * - After a good download the kit restarts only once the line has been idle for YY_OTA_RESTART_IDLE_MS, counted
 *   from the first look after the download finished. `line_idle` false at any step starts the count again.
 * - Every change is reported, latest only: a status not yet sent is replaced by a newer one.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "yy_firmware.h"
#include "yy_version.h"

#define YY_OTA_RESTART_IDLE_MS 5000u
/*
 * At most this much of one step's elapsed time counts towards YY_OTA_RESTART_IDLE_MS. A step that took longer (the
 * link task held up in a TLS handshake, say) did not look at the line meanwhile, so the 5 s must be made of at
 * least 50 looks at an idle line.
 */
#define YY_OTA_IDLE_STEP_MAX_MS 100u
/* A new image on trial is kept only after its connection has been admitted for this long without a restart. */
#define YY_OTA_TRIAL_PROOF_MS 60000u
#define YY_OTA_REASON_MAX 16u
/* Largest firmware_status frame: a 32-character version and the longest reason, well inside YY_R7_FRAME_BYTES. */
#define YY_OTA_STATUS_BYTES 160u

typedef enum yy_ota_state {
  YY_OTA_IDLE = 0,
  /* Accepted; waits for an idle line. */
  YY_OTA_WAITING,
  YY_OTA_DOWNLOADING,
  /* Installed in the other slot; restarts into it once the line has been idle long enough. */
  YY_OTA_RESTARTING,
  YY_OTA_FAILED
} yy_ota_state;

typedef enum yy_ota_action {
  YY_OTA_DO_NOTHING = 0,
  /* Begin downloading `version` now. */
  YY_OTA_DO_START,
  /* Abandon the download in progress, then report YY_OTA_ABANDONED. */
  YY_OTA_DO_ABORT,
  /* Restart into the new image now. */
  YY_OTA_DO_RESTART
} yy_ota_action;

typedef enum yy_ota_outcome {
  YY_OTA_INSTALLED = 0,
  /* The platform stopped it because the line was needed. Not a failure: it waits and tries again. */
  YY_OTA_ABANDONED,
  YY_OTA_FAILED_DOWNLOAD,
  /* Not a kit image for this chip, a bad checksum, or a signature the running image does not trust. */
  YY_OTA_FAILED_IMAGE,
  /* The image is fine but holds another version than the one offered. */
  YY_OTA_FAILED_VERSION
} yy_ota_outcome;

typedef struct yy_ota {
  yy_ota_state state;
  /* Bytes the update slot holds. 0: this image cannot install updates. */
  uint32_t capacity;
  uint32_t size;
  uint32_t idle_ms;
  /* false until the first look at the line after the download finished: time before it never counts. */
  bool idle_counting;
  bool status_due;
  char running[YY_FIRMWARE_VERSION_MAX + 1u];
  char version[YY_FIRMWARE_VERSION_MAX + 1u];
  /* The latest status to report: "waiting", "downloading", "restarting", "failed", "refused", "rolled_back". */
  char status_state[16];
  char status_version[YY_FIRMWARE_VERSION_MAX + 1u];
  char status_reason[YY_OTA_REASON_MAX + 1u];
} yy_ota;

/* MAJOR.MINOR.PATCH[-tag], as in yy_version.h. Shared with yy_r7_set_firmware_version. */
bool yy_ota_version_valid(const char *version);

/*
 * Semantic-version order: *out is <0, 0 or >0 as a is older than, the same as, or newer than b. A tagged version is
 * older than the same version without a tag; tags compare by dot-separated part, numbers by value and below words.
 * YY_ERR_INVALID if either is not a valid version.
 */
yy_result yy_ota_compare(const char *a, const char *b, int *out);

/* `running` empty or invalid, or capacity 0, means every offer is refused as unsupported. */
void yy_ota_init(yy_ota *ota, const char *running, uint32_t capacity);

/*
 * One offer from the Worker. YY_OK when accepted or already in hand; otherwise a refusal is queued as status and
 * the result says why (YY_ERR_UNSUPPORTED_CAPABILITY, YY_ERR_STALE for not newer, YY_ERR_TOO_LARGE, YY_ERR_BUSY).
 */
yy_result yy_ota_offer(yy_ota *ota, const char *version, uint32_t size_bytes);

/* What the platform should do now. `line_idle` is the whole of "safe": see the rules above. */
yy_ota_action yy_ota_step(yy_ota *ota, bool line_idle, uint32_t elapsed_ms);

/* How the download the platform started ended. */
void yy_ota_download_done(yy_ota *ota, yy_ota_outcome outcome);

/* At boot: the previous update did not prove itself and the kit went back to the image before it. Reported once. */
void yy_ota_rolled_back(yy_ota *ota, const char *version);

/*
 * Whether a new image on trial has proved itself: the Worker admitted its connection (yy_r7_admitted) and it has
 * stayed up YY_OTA_TRIAL_PROOF_MS, its audio path started, and its line task is running. Until then a reset goes
 * back to the previous image.
 */
bool yy_ota_trial_proved(uint32_t admitted_ms, bool audio_ok, bool line_ok);

/* What to do when the settings partition (NVS) will not open at start-up. */
typedef enum yy_ota_nvs_failure { YY_NVS_NO_FREE_PAGES = 0, YY_NVS_NEWER_FORMAT } yy_ota_nvs_failure;
typedef enum yy_ota_nvs_action {
  /* Leave it as it is and run without settings. A build that can read it gets them back; `forget` erases it. */
  YY_NVS_KEEP = 0,
  /* This image is on trial: go back to the previous one, which could read them. Nothing is erased. */
  YY_NVS_ROLL_BACK
} yy_ota_nvs_action;
/*
 * Never erases settings: a full or unreadable partition may be one that an update explains (a newer image wrote it,
 * or this one is on trial), and the kit cannot tell. On trial it goes back to the previous image; otherwise it keeps
 * them untouched. Only a person erases them, with `forget` on the console.
 */
yy_ota_nvs_action yy_ota_nvs_decision(yy_ota_nvs_failure failure, bool on_trial, bool after_rollback);

/* Writes the pending firmware_status frame and clears it. false when nothing is due. */
bool yy_ota_take_status(yy_ota *ota, char *json, size_t cap);

#endif
