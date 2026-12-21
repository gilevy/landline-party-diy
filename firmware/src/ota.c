#include "yy_ota.h"

#include <stdio.h>
#include <string.h>

static void copy_text(char *dest, size_t cap, const char *src) {
  size_t n = strlen(src);
  if (n >= cap) n = cap - 1u;
  memcpy(dest, src, n);
  dest[n] = '\0';
}

/* One dot-separated number: 0, or 1 to 65535 with no leading zero. Advances *p past it. */
static bool version_number(const char **p) {
  uint32_t value = 0u;
  size_t digits = 0u;
  if (**p == '0') {
    (*p)++;
    return !(**p >= '0' && **p <= '9');
  }
  while (**p >= '0' && **p <= '9') {
    value = value * 10u + (uint32_t)(**p - '0');
    (*p)++;
    if (++digits > 5u || value > 65535u) return false;
  }
  return digits > 0u;
}

bool yy_ota_version_valid(const char *version) {
  const char *p = version;
  size_t tag = 0u;
  if (version == NULL || strlen(version) > YY_FIRMWARE_VERSION_MAX) return false;
  if (!version_number(&p) || *p++ != '.') return false;
  if (!version_number(&p) || *p++ != '.') return false;
  if (!version_number(&p)) return false;
  if (*p == '\0') return true;
  if (*p++ != '-') return false;
  for (; *p != '\0'; p++, tag++) {
    bool alnum = (*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z');
    if (!alnum && (tag == 0u || (*p != '.' && *p != '-'))) return false;
  }
  return tag >= 1u && tag <= 16u;
}

/* A run of characters up to `stop` or the end. */
typedef struct part {
  const char *at;
  size_t len;
} part;

static part next_part(const char **p, char stop) {
  part out;
  out.at = *p;
  out.len = 0u;
  while ((*p)[0] != '\0' && (*p)[0] != stop) {
    (*p)++;
    out.len++;
  }
  return out;
}

static bool all_digits(part x) {
  size_t i;
  for (i = 0u; i < x.len; i++) {
    if (x.at[i] < '0' || x.at[i] > '9') return false;
  }
  return x.len > 0u;
}

/* Same rule as the Worker's TAG_ID: not empty, and a number has no leading zero. */
static bool tag_part_ok(part x) {
  if (x.len == 0u) return false;
  return !(all_digits(x) && x.len > 1u && x.at[0] == '0');
}

/* Numbers without leading zeros, compared exactly: longer is bigger, then character by character. */
static int compare_digits(part x, part y) {
  int diff;
  if (x.len != y.len) return x.len < y.len ? -1 : 1;
  diff = memcmp(x.at, y.at, x.len);
  return diff < 0 ? -1 : diff > 0 ? 1 : 0;
}

static int compare_words(part x, part y) {
  size_t n = x.len < y.len ? x.len : y.len;
  int diff = memcmp(x.at, y.at, n);
  if (diff != 0) return diff < 0 ? -1 : 1;
  return x.len == y.len ? 0 : x.len < y.len ? -1 : 1;
}

/* Splits a valid version at its dash. Every tag part must pass tag_part_ok. */
static bool orderable(const char *version, const char **tag) {
  const char *dash;
  const char *p;
  if (!yy_ota_version_valid(version)) return false;
  dash = strchr(version, '-');
  *tag = dash == NULL ? NULL : dash + 1;
  if (*tag == NULL) return true;
  p = *tag;
  for (;;) {
    part x = next_part(&p, '.');
    if (!tag_part_ok(x)) return false;
    if (*p == '\0') return true;
    p++;
  }
}

/* A validated core number (at most 65535). Advances *p past it. */
static uint32_t core_number(const char **p) {
  uint32_t value = 0u;
  while (**p >= '0' && **p <= '9') {
    value = value * 10u + (uint32_t)(**p - '0');
    (*p)++;
  }
  return value;
}

yy_result yy_ota_compare(const char *a, const char *b, int *out) {
  const char *tag_a;
  const char *tag_b;
  const char *pa = a;
  const char *pb = b;
  int i;
  if (out == NULL || a == NULL || b == NULL || !orderable(a, &tag_a) || !orderable(b, &tag_b)) return YY_ERR_INVALID;
  for (i = 0; i < 3; i++) {
    uint32_t x = core_number(&pa);
    uint32_t y = core_number(&pb);
    if (x != y) {
      *out = x < y ? -1 : 1;
      return YY_OK;
    }
    /* Past the dot. After the patch number the tags were found already. */
    if (i < 2) {
      pa++;
      pb++;
    }
  }
  if (tag_a == NULL || tag_b == NULL) {
    *out = tag_a != NULL ? -1 : tag_b != NULL ? 1 : 0;
    return YY_OK;
  }
  pa = tag_a;
  pb = tag_b;
  for (;;) {
    part x;
    part y;
    bool x_num;
    bool y_num;
    int diff;
    if (*pa == '\0' || *pb == '\0') {
      *out = *pa == '\0' && *pb == '\0' ? 0 : *pa == '\0' ? -1 : 1;
      return YY_OK;
    }
    x = next_part(&pa, '.');
    y = next_part(&pb, '.');
    x_num = all_digits(x);
    y_num = all_digits(y);
    if (x_num && y_num) diff = compare_digits(x, y);
    else if (x_num != y_num) diff = x_num ? -1 : 1;
    else diff = compare_words(x, y);
    if (diff != 0) {
      *out = diff;
      return YY_OK;
    }
    if (*pa == '.') pa++;
    if (*pb == '.') pb++;
  }
}

static void report(yy_ota *ota, const char *state, const char *version, const char *reason) {
  copy_text(ota->status_state, sizeof ota->status_state, state);
  copy_text(ota->status_version, sizeof ota->status_version, version);
  copy_text(ota->status_reason, sizeof ota->status_reason, reason != NULL ? reason : "");
  ota->status_due = true;
}

void yy_ota_init(yy_ota *ota, const char *running, uint32_t capacity) {
  const char *unused;
  if (ota == NULL) return;
  memset(ota, 0, sizeof *ota);
  if (running != NULL && orderable(running, &unused)) copy_text(ota->running, sizeof ota->running, running);
  ota->capacity = ota->running[0] != '\0' ? capacity : 0u;
}

yy_result yy_ota_offer(yy_ota *ota, const char *version, uint32_t size_bytes) {
  int order = 0;
  if (ota == NULL || version == NULL || !yy_ota_version_valid(version)) return YY_ERR_INVALID;
  if (ota->state != YY_OTA_IDLE && ota->state != YY_OTA_FAILED) {
    /* The same offer again (the Worker may resend it) changes nothing. Another one waits for this to finish. */
    if (strcmp(version, ota->version) == 0) return YY_OK;
    report(ota, "refused", version, "busy");
    return YY_ERR_BUSY;
  }
  if (ota->capacity == 0u) {
    report(ota, "refused", version, "unsupported");
    return YY_ERR_UNSUPPORTED_CAPABILITY;
  }
  if (yy_ota_compare(version, ota->running, &order) != YY_OK || order <= 0) {
    report(ota, "refused", version, "not_newer");
    return YY_ERR_STALE;
  }
  if (size_bytes == 0u || size_bytes > ota->capacity) {
    report(ota, "refused", version, "too_large");
    return YY_ERR_TOO_LARGE;
  }
  copy_text(ota->version, sizeof ota->version, version);
  ota->size = size_bytes;
  ota->idle_ms = 0u;
  ota->state = YY_OTA_WAITING;
  report(ota, "waiting", version, NULL);
  return YY_OK;
}

yy_ota_action yy_ota_step(yy_ota *ota, bool line_idle, uint32_t elapsed_ms) {
  if (ota == NULL) return YY_OTA_DO_NOTHING;
  switch (ota->state) {
    case YY_OTA_WAITING:
      if (!line_idle) return YY_OTA_DO_NOTHING;
      ota->state = YY_OTA_DOWNLOADING;
      report(ota, "downloading", ota->version, NULL);
      return YY_OTA_DO_START;
    case YY_OTA_DOWNLOADING:
      return line_idle ? YY_OTA_DO_NOTHING : YY_OTA_DO_ABORT;
    case YY_OTA_RESTARTING:
      if (!line_idle) {
        ota->idle_ms = 0u;
        ota->idle_counting = true;
        return YY_OTA_DO_NOTHING;
      }
      /* The step that first sees the finished download only starts the count: its elapsed time came before. */
      if (!ota->idle_counting) {
        ota->idle_counting = true;
        return YY_OTA_DO_NOTHING;
      }
      ota->idle_ms += elapsed_ms > YY_OTA_IDLE_STEP_MAX_MS ? YY_OTA_IDLE_STEP_MAX_MS : elapsed_ms;
      return ota->idle_ms >= YY_OTA_RESTART_IDLE_MS ? YY_OTA_DO_RESTART : YY_OTA_DO_NOTHING;
    default:
      return YY_OTA_DO_NOTHING;
  }
}

void yy_ota_download_done(yy_ota *ota, yy_ota_outcome outcome) {
  if (ota == NULL || ota->state != YY_OTA_DOWNLOADING) return;
  switch (outcome) {
    case YY_OTA_INSTALLED:
      ota->state = YY_OTA_RESTARTING;
      ota->idle_ms = 0u;
      ota->idle_counting = false;
      report(ota, "restarting", ota->version, NULL);
      return;
    case YY_OTA_ABANDONED:
      ota->state = YY_OTA_WAITING;
      report(ota, "waiting", ota->version, "line_busy");
      return;
    case YY_OTA_FAILED_IMAGE:
      ota->state = YY_OTA_FAILED;
      report(ota, "failed", ota->version, "invalid_image");
      return;
    case YY_OTA_FAILED_VERSION:
      ota->state = YY_OTA_FAILED;
      report(ota, "failed", ota->version, "wrong_version");
      return;
    case YY_OTA_FAILED_DOWNLOAD:
    default:
      ota->state = YY_OTA_FAILED;
      report(ota, "failed", ota->version, "download_failed");
      return;
  }
}

void yy_ota_rolled_back(yy_ota *ota, const char *version) {
  if (ota == NULL || version == NULL || !yy_ota_version_valid(version)) return;
  report(ota, "rolled_back", version, NULL);
}

bool yy_ota_trial_proved(uint32_t admitted_ms, bool audio_ok, bool line_ok) {
  return admitted_ms >= YY_OTA_TRIAL_PROOF_MS && audio_ok && line_ok;
}

yy_ota_nvs_action yy_ota_nvs_decision(yy_ota_nvs_failure failure, bool on_trial, bool after_rollback) {
  (void)failure;
  (void)after_rollback;
  return on_trial ? YY_NVS_ROLL_BACK : YY_NVS_KEEP;
}

bool yy_ota_take_status(yy_ota *ota, char *json, size_t cap) {
  int wrote;
  if (ota == NULL || json == NULL || !ota->status_due) return false;
  if (ota->status_reason[0] != '\0') {
    wrote = snprintf(json, cap, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"%s\",\"state\":\"%s\",\"reason\":\"%s\"}",
                     ota->status_version, ota->status_state, ota->status_reason);
  } else {
    wrote = snprintf(json, cap, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"%s\",\"state\":\"%s\",\"reason\":null}",
                     ota->status_version, ota->status_state);
  }
  if (wrote < 0 || (size_t)wrote >= cap) return false;
  ota->status_due = false;
  return true;
}
