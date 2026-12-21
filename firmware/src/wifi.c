#include "yy_wifi.h"

#include <string.h>

static const char *const k_wifi_keys[] = {YY_KEY_WIFI, YY_KEY_SSID, YY_KEY_PASS};
static const char *const k_all_keys[] = {YY_KEY_WIFI, YY_KEY_SSID, YY_KEY_PASS, YY_KEY_HOST, YY_KEY_TOKEN, YY_KEY_GENERATION};

size_t yy_forget_keys(yy_forget_scope scope, const char *const **keys) {
  if (keys == NULL) return 0u;
  if (scope == YY_FORGET_WIFI) {
    *keys = k_wifi_keys;
    return sizeof k_wifi_keys / sizeof k_wifi_keys[0];
  }
  *keys = k_all_keys;
  return sizeof k_all_keys / sizeof k_all_keys[0];
}

yy_wifi_boot yy_wifi_boot_choice(bool has_wifi, bool hotspot_spent) {
  if (has_wifi) return YY_BOOT_JOIN;
  return hotspot_spent ? YY_BOOT_HOTSPOT_SPENT : YY_BOOT_HOTSPOT;
}

bool yy_wifi_page_wifi_only(bool has_link) { return has_link; }

yy_wifi_fail yy_wifi_fail_class(uint32_t reason) {
  switch (reason) {
    case 2u:
    case 15u:
    case 201u:
    case 202u:
    case 204u:
    case 205u:
    case 210u:
    case 211u:
    case 212u:
      return YY_WIFI_FAIL_COUNTS;
    default:
      return YY_WIFI_FAIL_OTHER;
  }
}

void yy_wififb_default_config(yy_wififb_config *cfg) {
  if (cfg == NULL) return;
  cfg->fallback_ms = YY_WIFI_FALLBACK_MS;
  cfg->retry_ms = YY_WIFI_RETRY_MS;
  cfg->bg_retry_ms = YY_WIFI_BG_RETRY_MS;
}

void yy_wififb_init(yy_wififb *fb, const yy_wififb_config *cfg, bool has_stored_wifi) {
  if (fb == NULL) return;
  memset(fb, 0, sizeof *fb);
  yy_wififb_default_config(&fb->cfg);
  if (cfg != NULL) fb->cfg = *cfg;
  if (fb->cfg.fallback_ms < YY_WIFI_FALLBACK_MIN_MS) fb->cfg.fallback_ms = YY_WIFI_FALLBACK_MIN_MS;
  if (fb->cfg.fallback_ms > YY_WIFI_FALLBACK_MAX_MS) fb->cfg.fallback_ms = YY_WIFI_FALLBACK_MAX_MS;
  if (fb->cfg.retry_ms < 1000u) fb->cfg.retry_ms = 1000u;
  if (fb->cfg.bg_retry_ms < fb->cfg.retry_ms) fb->cfg.bg_retry_ms = fb->cfg.retry_ms;
  fb->active = has_stored_wifi;
}

void yy_wififb_attempt_refused(yy_wififb *fb) {
  if (fb != NULL) fb->attempting = false;
}

void yy_wififb_open_failed(yy_wififb *fb, uint32_t now_ms) {
  if (fb == NULL || !fb->opened) return;
  fb->opened = false;
  fb->opens--;
  fb->open_failures++;
  fb->open_wait = true;
  fb->open_retry_ms = now_ms + YY_WIFI_OPEN_RETRY_MS;
}

static size_t bounded_len(const char *s, size_t max) {
  size_t n = 0u;
  while (n <= max && s[n] != '\0') n++;
  return n;
}

bool yy_wifi_pack(const char *ssid, const char *pass, uint8_t *out, size_t cap, size_t *len) {
  size_t ns;
  size_t np;
  if (len != NULL) *len = 0u;
  if (ssid == NULL || pass == NULL || out == NULL || len == NULL) return false;
  ns = bounded_len(ssid, YY_WIFI_SSID_MAX);
  np = bounded_len(pass, YY_WIFI_PASS_MAX);
  if (ns == 0u || ns > YY_WIFI_SSID_MAX || np > YY_WIFI_PASS_MAX || ns + np + 2u > cap) return false;
  memcpy(out, ssid, ns);
  out[ns] = 0u;
  memcpy(out + ns + 1u, pass, np);
  out[ns + 1u + np] = 0u;
  *len = ns + np + 2u;
  return true;
}

bool yy_wifi_unpack(const uint8_t *rec, size_t len, char *ssid, size_t ssid_cap, char *pass, size_t pass_cap) {
  const uint8_t *z1;
  size_t ns;
  size_t np;
  if (ssid != NULL && ssid_cap > 0u) ssid[0] = '\0';
  if (pass != NULL && pass_cap > 0u) pass[0] = '\0';
  if (rec == NULL || ssid == NULL || pass == NULL || len < 3u || len > YY_WIFI_RECORD_MAX) return false;
  z1 = memchr(rec, 0, len);
  if (z1 == NULL) return false;
  ns = (size_t)(z1 - rec);
  np = len - ns - 2u;
  /* Exactly two zero bytes: after the name, and at the very end. */
  if (ns == 0u || ns > YY_WIFI_SSID_MAX || ns + 2u > len || np > YY_WIFI_PASS_MAX || rec[len - 1u] != 0u ||
      memchr(rec + ns + 1u, 0, np) != NULL || ns + 1u > ssid_cap || np + 1u > pass_cap) {
    return false;
  }
  memcpy(ssid, rec, ns);
  ssid[ns] = '\0';
  memcpy(pass, rec + ns + 1u, np);
  pass[np] = '\0';
  return true;
}

uint32_t yy_wififb_failing_ms(const yy_wififb *fb, uint32_t now_ms) {
  if (fb == NULL || !fb->failing) return 0u;
  return now_ms - fb->failing_since_ms;
}

yy_wififb_out yy_wififb_step(yy_wififb *fb, const yy_wififb_input *in) {
  yy_wififb_out out = {false, false, false, false};
  uint32_t gap;
  if (fb == NULL || in == NULL || !fb->active) return out;

  /* A day on the stored network without a break refills the hotspot's allowance, once per such run. */
  if (in->sta_up) {
    if (!fb->up_run) {
      fb->up_run = true;
      fb->up_since_ms = in->now_ms;
      fb->refilled = false;
    } else if (!fb->refilled && !in->hotspot_open && in->now_ms - fb->up_since_ms >= YY_WIFI_REFILL_MS) {
      fb->refilled = true;
      fb->refills++;
      out.refill_allowance = true;
    }
  } else {
    fb->up_run = false;
  }

  /* What the latest attempt came to. */
  if (in->sta_up) {
    fb->attempting = false;
    fb->failing = false;
    fb->opened = false;
  } else if (in->ended != YY_WIFI_FAIL_NONE) {
    if (in->ended == YY_WIFI_FAIL_COUNTS) {
      fb->counted++;
      /* The clock starts with the attempt that failed, not with the news of it. */
      if (!fb->failing) {
        fb->failing = true;
        /* Only an attempt still pending is the one that failed. A link that was up and then dropped has no
           attempt of its own: its last join may be hours old, so the clock starts now. */
        fb->failing_since_ms = fb->attempting ? fb->attempt_ms : in->now_ms;
      }
    }
    /* The gap to the next attempt runs from here: a slow refusal is not followed by another at once. */
    if (fb->attempting) fb->gap_from_ms = in->now_ms;
    fb->attempting = false;
  } else if (fb->attempting && in->now_ms - fb->attempt_ms >= YY_WIFI_ATTEMPT_STALL_MS) {
    /* No answer at all: over, and not counted. */
    fb->attempting = false;
    fb->gap_from_ms = in->now_ms;
  }

  if (in->hotspot_open && in->sta_up) {
    /* The stored network is back. */
    out.close_hotspot = true;
    fb->closes++;
  } else if (!in->hotspot_open && !in->sta_up && fb->failing && !fb->opened && !in->hotspot_spent &&
             !in->line_busy && in->now_ms - fb->failing_since_ms >= fb->cfg.fallback_ms &&
             (!fb->open_wait || (int32_t)(in->now_ms - fb->open_retry_ms) >= 0)) {
    fb->open_wait = false;
    out.open_hotspot = true;
    fb->opened = true;
    fb->opens++;
    /* Opening the hotspot drops any station attempt in progress. */
    fb->attempting = false;
    return out;
  }

  /* A joined phone pauses attempts, but only while it is using the page: one that sits on the hotspot by itself
     (a phone that remembers it) stops pausing them after YY_WIFI_AP_PAUSE_MAX_MS without a page request. */
  if (!in->sta_up && !fb->attempting &&
      !(in->hotspot_open && in->ap_busy && in->ap_quiet_ms < YY_WIFI_AP_PAUSE_MAX_MS)) {
    gap = in->hotspot_open ? fb->cfg.bg_retry_ms : fb->cfg.retry_ms;
    if (!fb->tried_once || in->now_ms - fb->gap_from_ms >= gap) {
      out.sta_try = true;
      fb->attempting = true;
      fb->tried_once = true;
      fb->attempt_ms = in->now_ms;
      fb->gap_from_ms = in->now_ms;
    }
  }
  return out;
}

static bool allowance_valid(const yy_hotspot_allowance *a, uint32_t full_s, uint32_t refused_max) {
  return a->mark == YY_ALLOW_MARK && a->left_s <= full_s && a->refused <= refused_max &&
         (a->open_mark == 0u || a->open_mark == YY_ALLOW_OPEN_MARK);
}

void yy_allowance_boot(yy_hotspot_allowance *a, bool power_on) {
  if (a != NULL && power_on) memset(a, 0, sizeof *a);
}

void yy_allowance_rearm(yy_hotspot_allowance *a) {
  if (a != NULL) memset(a, 0, sizeof *a);
}

void yy_allowance_open(yy_hotspot_allowance *a, uint32_t full_s, uint32_t refused_max, uint32_t *left_s,
                       uint32_t *refused) {
  if (a == NULL) return;
  if (!allowance_valid(a, full_s, refused_max)) {
    a->mark = YY_ALLOW_MARK;
    a->left_s = full_s;
    a->refused = 0u;
  }
  a->open_mark = YY_ALLOW_OPEN_MARK;
  if (left_s != NULL) *left_s = a->left_s;
  if (refused != NULL) *refused = a->refused;
}

void yy_allowance_note(yy_hotspot_allowance *a, uint32_t left_s, uint32_t refused, bool still_open) {
  if (a == NULL || a->mark != YY_ALLOW_MARK) return;
  /* Never more than it had: a late or odd value cannot hand time back. */
  if (left_s < a->left_s) a->left_s = left_s;
  if (refused > a->refused) a->refused = refused;
  a->open_mark = still_open ? YY_ALLOW_OPEN_MARK : 0u;
}

bool yy_allowance_spent(const yy_hotspot_allowance *a, uint32_t full_s, uint32_t refused_max) {
  if (a == NULL || !allowance_valid(a, full_s, refused_max)) return false;
  return a->left_s == 0u || a->refused >= refused_max;
}

bool yy_settings_read_ok(const yy_setting_read *keys, size_t n) {
  size_t i;
  if (keys == NULL && n > 0u) return false;
  for (i = 0u; i < n; i++) {
    if (keys[i] != YY_SETTING_PRESENT && keys[i] != YY_SETTING_MISSING) return false;
  }
  return true;
}

bool yy_wifi_page_wifi_only_checked(bool read_ok, bool has_link) { return !read_ok || yy_wifi_page_wifi_only(has_link); }

bool yy_wifi_save_wifi_only(bool page_wifi_only, bool read_ok, bool has_link_now) {
  return page_wifi_only || yy_wifi_page_wifi_only_checked(read_ok, has_link_now);
}

yy_setup_undo yy_setup_undo_choice(bool with_link, bool read_ok) {
  if (read_ok) return YY_UNDO_RESTORE;
  return with_link ? YY_UNDO_ERASE : YY_UNDO_LEAVE;
}

bool yy_setup_restore_link(bool with_link) { return with_link; }

bool yy_portal_request_allowed(const uint8_t local_ip[4], const uint8_t kit_ip[4], bool sta_up) {
  if (local_ip == NULL || kit_ip == NULL || sta_up) return false;
  return memcmp(local_ip, kit_ip, 4u) == 0;
}

yy_forget_outcome yy_forget_result(bool read_ok, bool wifi_after) {
  return read_ok && !wifi_after ? YY_FORGET_DONE : YY_FORGET_UNSURE;
}
