/*
 * Host test for src/wifi.c (forget scopes, boot choice, the Wi-Fi-only page, F-8b) and the Wi-Fi-only form in
 * src/portal.c. A fake settings store stands in for NVS; it applies exactly the key lists the core hands out.
 */
#include "yy_portal.h"
#include "yy_wifi.h"

#include <stdio.h>
#include <string.h>

static int g_checks;
static int g_failed;

#define CHECK(cond) \
  do { \
    g_checks++; \
    if (!(cond)) { \
      g_failed++; \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond); \
    } \
  } while (0)

/* ---- a fake settings store ---- */

typedef struct fake_store {
  char ssid[33];
  char pass[65];
  char host[97];
  char token[257];
  char gen[11];
  char ap_pass[16];
  char wifi_rec[4];
} fake_store;

static char *slot(fake_store *s, const char *key) {
  if (strcmp(key, YY_KEY_WIFI) == 0) return s->wifi_rec;
  if (strcmp(key, YY_KEY_SSID) == 0) return s->ssid;
  if (strcmp(key, YY_KEY_PASS) == 0) return s->pass;
  if (strcmp(key, YY_KEY_HOST) == 0) return s->host;
  if (strcmp(key, YY_KEY_TOKEN) == 0) return s->token;
  if (strcmp(key, YY_KEY_GENERATION) == 0) return s->gen;
  return NULL;
}

static void forget(fake_store *s, yy_forget_scope scope) {
  const char *const *keys = NULL;
  size_t n = yy_forget_keys(scope, &keys);
  size_t i;
  for (i = 0u; i < n; i++) {
    char *v = slot(s, keys[i]);
    CHECK(v != NULL);
    if (v != NULL) v[0] = '\0';
  }
}

static bool has_link(const fake_store *s) { return s->host[0] != '\0' && s->token[0] != '\0' && s->gen[0] != '\0'; }

/* What portal.c does with a posted form: the page mode from the store, the parse, then store_set_setup. */
static yy_portal_result post(fake_store *s, const char *body) {
  yy_portal_form form;
  bool wifi_only = yy_wifi_page_wifi_only(has_link(s));
  yy_portal_result r = yy_portal_parse_form_mode(body, strlen(body), wifi_only, &form);
  if (r == YY_PORTAL_OK) {
    if (form.has_link) {
      snprintf(s->host, sizeof s->host, "%s", form.host);
      snprintf(s->token, sizeof s->token, "%s", form.token);
      snprintf(s->gen, sizeof s->gen, "%u", (unsigned)form.generation);
    }
    snprintf(s->pass, sizeof s->pass, "%s", form.pass);
    snprintf(s->ssid, sizeof s->ssid, "%s", form.ssid);
  }
  return r;
}

static void linked_store(fake_store *s) {
  memset(s, 0, sizeof *s);
  snprintf(s->ssid, sizeof s->ssid, "HomeNet");
  snprintf(s->pass, sizeof s->pass, "home-password-1");
  snprintf(s->host, sizeof s->host, "kits.example.workers.dev");
  snprintf(s->token, sizeof s->token, "tok_0123456789abcdef0123");
  snprintf(s->gen, sizeof s->gen, "7");
  snprintf(s->ap_pass, sizeof s->ap_pass, "abcd-efgh-jkmn");
}

static void test_forget_scopes(void) {
  const char *const *keys = NULL;
  size_t n;
  size_t i;
  fake_store s;
  n = yy_forget_keys(YY_FORGET_WIFI, &keys);
  CHECK(n == 3u && strcmp(keys[0], "wifi") == 0 && strcmp(keys[1], "ssid") == 0 && strcmp(keys[2], "pass") == 0);
  n = yy_forget_keys(YY_FORGET_ALL, &keys);
  CHECK(n == 6u);
  for (i = 0u; i < n; i++) CHECK(strcmp(keys[i], "ap_pass") != 0);
  CHECK(yy_forget_keys(YY_FORGET_WIFI, NULL) == 0u);
  /* `wifi forget`: the Wi-Fi goes, the Worker host, token and generation stay, and so does the label password. */
  linked_store(&s);
  forget(&s, YY_FORGET_WIFI);
  CHECK(s.ssid[0] == '\0' && s.pass[0] == '\0');
  CHECK(strcmp(s.host, "kits.example.workers.dev") == 0 && strcmp(s.token, "tok_0123456789abcdef0123") == 0);
  CHECK(strcmp(s.gen, "7") == 0 && strcmp(s.ap_pass, "abcd-efgh-jkmn") == 0 && has_link(&s));
  /* Then the boot opens the hotspot, with the Wi-Fi-only page. */
  CHECK(yy_wifi_boot_choice(s.ssid[0] != '\0', false) == YY_BOOT_HOTSPOT);
  CHECK(yy_wifi_page_wifi_only(has_link(&s)));
  /* `forget` (unchanged): everything but the label password. */
  linked_store(&s);
  forget(&s, YY_FORGET_ALL);
  CHECK(s.ssid[0] == '\0' && s.pass[0] == '\0' && s.host[0] == '\0' && s.token[0] == '\0' && s.gen[0] == '\0');
  CHECK(strcmp(s.ap_pass, "abcd-efgh-jkmn") == 0);
  CHECK(!yy_wifi_page_wifi_only(has_link(&s)));
}

static void test_boot_choice(void) {
  CHECK(yy_wifi_boot_choice(true, false) == YY_BOOT_JOIN);
  CHECK(yy_wifi_boot_choice(true, true) == YY_BOOT_JOIN);
  CHECK(yy_wifi_boot_choice(false, false) == YY_BOOT_HOTSPOT);
  CHECK(yy_wifi_boot_choice(false, true) == YY_BOOT_HOTSPOT_SPENT);
}

static void test_hotspot_save_keeps_link(void) {
  fake_store s;
  /* After `wifi forget` the page is Wi-Fi only: saving it replaces only the Wi-Fi. */
  linked_store(&s);
  forget(&s, YY_FORGET_WIFI);
  CHECK(post(&s, "ssid=VenueNet&pass=venue-pass-22") == YY_PORTAL_OK);
  CHECK(strcmp(s.ssid, "VenueNet") == 0 && strcmp(s.pass, "venue-pass-22") == 0);
  CHECK(strcmp(s.host, "kits.example.workers.dev") == 0 && strcmp(s.token, "tok_0123456789abcdef0123") == 0);
  CHECK(strcmp(s.gen, "7") == 0);
  /* The F-8b hotspot opens with the old Wi-Fi still stored: the same. */
  linked_store(&s);
  CHECK(post(&s, "ssid=VenueNet&pass=") == YY_PORTAL_OK);
  CHECK(strcmp(s.ssid, "VenueNet") == 0 && s.pass[0] == '\0' && has_link(&s) && strcmp(s.gen, "7") == 0);
  /* A linked kit refuses any link field, filled or empty, and keeps everything as it was. */
  {
    static const char *const bodies[] = {
        "ssid=Evil&pass=evil-pass-1&code=yy1%3Aevil.example.com%3A1%3Atok_aaaaaaaaaaaaaaaaaaaa",
        "ssid=Evil&pass=evil-pass-1&host=evil.example.com&token=tok_aaaaaaaaaaaaaaaaaaaa&generation=9",
        "ssid=Evil&pass=evil-pass-1&code=",
        "ssid=Evil&pass=evil-pass-1&host=",
        "ssid=Evil&pass=evil-pass-1&token=&generation=",
        "code=yy1%3Aevil.example.com%3A1%3Atok_aaaaaaaaaaaaaaaaaaaa&ssid=Evil&pass=",
    };
    size_t i;
    for (i = 0u; i < sizeof bodies / sizeof bodies[0]; i++) {
      linked_store(&s);
      CHECK(post(&s, bodies[i]) == YY_PORTAL_LINK_REFUSED);
      CHECK(strcmp(s.ssid, "HomeNet") == 0 && strcmp(s.host, "kits.example.workers.dev") == 0);
      CHECK(strcmp(s.token, "tok_0123456789abcdef0123") == 0 && strcmp(s.gen, "7") == 0);
    }
  }
  /* The refusal names the form, never a value. */
  CHECK(strstr(yy_portal_result_text(YY_PORTAL_LINK_REFUSED), "Evil") == NULL);
  CHECK(strstr(yy_portal_result_text(YY_PORTAL_LINK_REFUSED), "already linked") != NULL);
  /* A kit with no link still takes a setup code, as before. */
  memset(&s, 0, sizeof s);
  CHECK(post(&s, "ssid=Home&pass=home-pass-1&code=yy1%3Akits.example.workers.dev%3A3%3Atok_bbbbbbbbbbbbbbbbbbbb") ==
        YY_PORTAL_OK);
  CHECK(has_link(&s) && strcmp(s.gen, "3") == 0);
  /* Bad Wi-Fi fields are still refused by name in the Wi-Fi-only form, and nothing is stored. */
  linked_store(&s);
  forget(&s, YY_FORGET_WIFI);
  CHECK(post(&s, "ssid=&pass=") == YY_PORTAL_BAD_SSID);
  CHECK(post(&s, "ssid=Venue&pass=short") == YY_PORTAL_BAD_PASS);
  CHECK(s.ssid[0] == '\0' && has_link(&s));
}

static void test_fail_class(void) {
  static const uint32_t counts[] = {2u, 15u, 201u, 202u, 204u, 205u, 210u, 211u, 212u};
  static const uint32_t other[] = {0u, 1u, 3u, 8u, 14u, 200u, 203u, 206u, 207u, 208u, 209u, 213u, 999u};
  size_t i;
  for (i = 0u; i < sizeof counts / sizeof counts[0]; i++) CHECK(yy_wifi_fail_class(counts[i]) == YY_WIFI_FAIL_COUNTS);
  for (i = 0u; i < sizeof other / sizeof other[0]; i++) CHECK(yy_wifi_fail_class(other[i]) == YY_WIFI_FAIL_OTHER);
}

/* ---- F-8b: the machine against a scripted network, stepped every 250 ms as net.c does ---- */

typedef enum net_kind { NET_MISSING = 0, NET_SLOW, NET_OTHER_FAIL, NET_PRESENT } net_kind;

typedef struct sim {
  yy_wififb fb;
  uint32_t now;
  net_kind net;
  /* How long an attempt takes to end, and for NET_SLOW how long until the network answers at all. */
  uint32_t attempt_takes_ms;
  bool attempt_pending;
  uint32_t attempt_ends_at;
  uint32_t attempt_started;
  bool up;
  bool line_busy;
  bool hotspot_open;
  bool hotspot_spent;
  unsigned refills;
  bool ap_busy;
  /* Since the joined phone last used the page. 0 = it is using it now. */
  uint32_t ap_quiet_ms;
  uint32_t opened_at;
  unsigned opens;
  unsigned closes;
  unsigned tries;
  unsigned tries_while_busy;
} sim;

static void sim_init(sim *s, bool stored) {
  yy_wififb_config cfg;
  memset(s, 0, sizeof *s);
  yy_wififb_default_config(&cfg);
  yy_wififb_init(&s->fb, &cfg, stored);
  s->attempt_takes_ms = 3000u;
}

static void sim_step(sim *s) {
  yy_wififb_input in;
  yy_wififb_out out;
  memset(&in, 0, sizeof in);
  s->now += 250u;
  in.now_ms = s->now;
  if (s->attempt_pending && s->now >= s->attempt_ends_at) {
    s->attempt_pending = false;
    if (s->net == NET_PRESENT) s->up = true;
    else in.ended = s->net == NET_MISSING ? YY_WIFI_FAIL_COUNTS : YY_WIFI_FAIL_OTHER;
  }
  if (s->up && s->net != NET_PRESENT) {
    /* The joined network went away: the driver reports the drop with a reason, which counts if it is gone. */
    s->up = false;
    if (s->net == NET_MISSING) in.ended = YY_WIFI_FAIL_COUNTS;
  }
  in.sta_up = s->up;
  in.line_busy = s->line_busy;
  in.hotspot_open = s->hotspot_open;
  in.hotspot_spent = s->hotspot_spent;
  in.ap_busy = s->ap_busy;
  in.ap_quiet_ms = s->ap_quiet_ms;
  out = yy_wififb_step(&s->fb, &in);
  if (out.open_hotspot) {
    CHECK(!s->hotspot_open && !s->line_busy && !s->hotspot_spent && !s->up);
    s->hotspot_open = true;
    s->opened_at = s->now;
    s->opens++;
    /* Opening the hotspot drops the attempt in progress. */
    s->attempt_pending = false;
  }
  if (out.refill_allowance) {
    CHECK(s->up && !s->hotspot_open);
    s->refills++;
  }
  if (out.close_hotspot) {
    CHECK(s->hotspot_open && s->up);
    s->hotspot_open = false;
    s->closes++;
  }
  if (out.sta_try) {
    /* A new attempt over one still going only once that one has been silent for the stall time. */
    CHECK(!s->attempt_pending || s->now - s->attempt_started >= YY_WIFI_ATTEMPT_STALL_MS);
    s->attempt_started = s->now;
    if (s->hotspot_open && s->ap_busy && s->ap_quiet_ms < YY_WIFI_AP_PAUSE_MAX_MS) s->tries_while_busy++;
    s->tries++;
    s->attempt_pending = true;
    /* A slow network takes its time to answer, then joins. */
    s->attempt_ends_at = s->now + s->attempt_takes_ms;
  }
}

static void sim_run(sim *s, uint32_t ms) {
  uint32_t end = s->now + ms;
  while (s->now < end) sim_step(s);
}

static void test_missing_network_opens_after_timeout(void) {
  sim s;
  sim_init(&s, true);
  s.net = NET_MISSING;
  /* The first attempt starts at the first step (250 ms); the clock runs from there. */
  sim_run(&s, 250u + YY_WIFI_FALLBACK_MS - 250u);
  CHECK(s.opens == 0u && !s.hotspot_open);
  sim_run(&s, 250u);
  CHECK(s.opens == 1u && s.hotspot_open && s.opened_at == 250u + YY_WIFI_FALLBACK_MS);
  CHECK(yy_wififb_failing_ms(&s.fb, s.now) >= YY_WIFI_FALLBACK_MS);
  /* Background tries go on while it is open, but at the slower pace. */
  {
    unsigned before = s.tries;
    sim_run(&s, 60000u);
    CHECK(s.tries - before >= 3u && s.tries - before <= 4u);
  }
  /* Never while a phone is joined to the hotspot or a page is being served. */
  s.ap_busy = true;
  {
    unsigned before = s.tries;
    sim_run(&s, 120000u);
    CHECK(s.tries == before && s.tries_while_busy == 0u);
  }
  s.ap_busy = false;
  /* The home network comes back: the next background try joins it and the hotspot closes. */
  s.net = NET_PRESENT;
  sim_run(&s, YY_WIFI_BG_RETRY_MS + 4000u);
  CHECK(s.up && !s.hotspot_open && s.closes == 1u && s.opens == 1u);
  /* It stays closed while the network is fine. */
  sim_run(&s, 600000u);
  CHECK(s.opens == 1u && !s.hotspot_open);
}

/* Review finding: a link that had been up for an hour drops with a counting reason. The clock must start at the
   drop, not at the join an hour earlier, so the hotspot still waits the whole fallback time. */
static void test_drop_after_long_link_waits_full_time(void) {
  sim s;
  uint32_t dropped_at;
  sim_init(&s, true);
  s.net = NET_PRESENT;
  sim_run(&s, 3600000u);
  CHECK(s.up && s.opens == 0u);
  s.net = NET_MISSING;
  sim_step(&s);
  dropped_at = s.now;
  CHECK(!s.up && s.opens == 0u && !s.hotspot_open);
  sim_run(&s, YY_WIFI_FALLBACK_MS - 500u);
  CHECK(s.opens == 0u && !s.hotspot_open);
  sim_run(&s, 1000u);
  CHECK(s.opens == 1u && s.hotspot_open && s.opened_at - dropped_at >= YY_WIFI_FALLBACK_MS);
}

/* Review finding: a phone that remembers the hotspot joins it by itself and never opens the page. Attempts pause
   only while the page is in use, so the kit still finds its own network again. */
static void test_idle_phone_on_hotspot_does_not_stall(void) {
  sim s;
  unsigned before;
  sim_init(&s, true);
  s.net = NET_MISSING;
  sim_run(&s, YY_WIFI_FALLBACK_MS + 1000u);
  CHECK(s.hotspot_open);
  s.ap_busy = true;
  s.ap_quiet_ms = YY_WIFI_AP_PAUSE_MAX_MS - 1u;
  before = s.tries;
  sim_run(&s, 60000u);
  CHECK(s.tries == before);
  s.ap_quiet_ms = YY_WIFI_AP_PAUSE_MAX_MS;
  sim_run(&s, 60000u);
  CHECK(s.tries - before >= 3u);
  s.net = NET_PRESENT;
  sim_run(&s, YY_WIFI_BG_RETRY_MS + 4000u);
  CHECK(s.up && !s.hotspot_open && s.closes == 1u);
}

/* Codex finding: the allowance lived in RAM, so a restart between openings handed out a fresh 10 minutes. */
static void test_allowance_survives_restart(void) {
  yy_hotspot_allowance a;
  uint32_t left = 0u;
  uint32_t refused = 0u;
  const uint32_t full = 600u;
  memset(&a, 0xa5, sizeof a);
  /* Power-up: whatever was in memory is gone. */
  yy_allowance_boot(&a, true);
  yy_allowance_open(&a, full, 10u, &left, &refused);
  CHECK(left == full && refused == 0u);
  /* It shuts with 300 s left and 4 refusals; the kit restarts (not a power-up) and it opens again. */
  yy_allowance_note(&a, 300u, 4u, false);
  yy_allowance_boot(&a, false);
  yy_allowance_open(&a, full, 10u, &left, &refused);
  CHECK(left == 300u && refused == 4u);
  /* A crash while open keeps what it had at the last note. */
  yy_allowance_note(&a, 120u, 6u, true);
  yy_allowance_boot(&a, false);
  CHECK(a.open_mark == YY_ALLOW_OPEN_MARK);
  yy_allowance_open(&a, full, 10u, &left, &refused);
  CHECK(left == 120u && refused == 6u);
  /* A note never hands time or refusals back. */
  yy_allowance_note(&a, 500u, 1u, true);
  CHECK(a.left_s == 120u && a.refused == 6u);
  /* Used up: spent through any number of restarts, until a power-up or `wifi forget`. */
  yy_allowance_note(&a, 0u, 6u, false);
  yy_allowance_boot(&a, false);
  CHECK(yy_allowance_spent(&a, full, 10u));
  yy_allowance_rearm(&a);
  CHECK(!yy_allowance_spent(&a, full, 10u));
  yy_allowance_open(&a, full, 10u, &left, &refused);
  CHECK(left == full && refused == 0u);
  yy_allowance_note(&a, 400u, 10u, false);
  CHECK(yy_allowance_spent(&a, full, 10u));
  yy_allowance_boot(&a, true);
  CHECK(!yy_allowance_spent(&a, full, 10u));
  /* Damaged after a brownout: the right mark with values out of range is a fresh allowance, not a bigger one. */
  a.mark = YY_ALLOW_MARK;
  a.left_s = 99999u;
  a.refused = 3u;
  a.open_mark = 0u;
  CHECK(!yy_allowance_spent(&a, full, 10u));
  yy_allowance_open(&a, full, 10u, &left, &refused);
  CHECK(left == full && refused == 0u);
}

/* Codex finding: a failed read of the link keys looked like an unlinked kit and served the full page. */
static void test_settings_read_errors(void) {
  yy_setting_read keys[5] = {YY_SETTING_PRESENT, YY_SETTING_PRESENT, YY_SETTING_PRESENT, YY_SETTING_PRESENT,
                             YY_SETTING_PRESENT};
  CHECK(yy_settings_read_ok(keys, 5u));
  /* A fresh kit: nothing stored is a good read. */
  keys[2] = keys[3] = keys[4] = YY_SETTING_MISSING;
  CHECK(yy_settings_read_ok(keys, 5u));
  CHECK(!yy_wifi_page_wifi_only_checked(true, false));
  /* The token read failed: not a good read, and the page is Wi-Fi only even though no link was seen. */
  keys[3] = YY_SETTING_ERROR;
  CHECK(!yy_settings_read_ok(keys, 5u));
  CHECK(yy_wifi_page_wifi_only_checked(false, false));
  CHECK(yy_wifi_page_wifi_only_checked(true, true));
  CHECK(!yy_settings_read_ok(NULL, 1u));
}

/* Second review: router outages used up the allowance for good. A whole day up refills it, once per run, and a
   link that keeps dropping (a jammer) never does. */
static void test_refill_after_a_day_up(void) {
  sim s;
  uint32_t t;
  sim_init(&s, true);
  s.net = NET_PRESENT;
  sim_run(&s, 60000u);
  CHECK(s.up && s.refills == 0u);
  sim_run(&s, YY_WIFI_REFILL_MS - 60000u - 5000u);
  CHECK(s.refills == 0u);
  sim_run(&s, 10000u);
  CHECK(s.refills == 1u);
  /* Once per run: another day up without a break gives nothing more. */
  sim_run(&s, YY_WIFI_REFILL_MS);
  CHECK(s.refills == 1u);
  /* Drops every 12 hours: never a whole day up, never a refill. */
  for (t = 0u; t < 6u; t++) {
    s.net = NET_MISSING;
    sim_run(&s, 30000u);
    s.net = NET_PRESENT;
    sim_run(&s, YY_WIFI_REFILL_MS / 2u);
  }
  CHECK(s.refills == 1u);
  /* A day up after the last drop: one more. */
  sim_run(&s, YY_WIFI_REFILL_MS);
  CHECK(s.refills == 2u);
}

/* Second review: the page mode is checked again at save, and a failed save puts back what was read before. */
static void test_save_rechecks_link_and_undo(void) {
  CHECK(!yy_wifi_save_wifi_only(false, true, false));
  /* A link stored on the console after the full page was served: the save is Wi-Fi only. */
  CHECK(yy_wifi_save_wifi_only(false, true, true));
  CHECK(yy_wifi_save_wifi_only(false, false, false));
  CHECK(yy_wifi_save_wifi_only(true, true, false));
  CHECK(yy_setup_undo_choice(true, true) == YY_UNDO_RESTORE);
  CHECK(yy_setup_undo_choice(false, true) == YY_UNDO_RESTORE);
  CHECK(yy_setup_undo_choice(true, false) == YY_UNDO_ERASE);
  CHECK(yy_setup_undo_choice(false, false) == YY_UNDO_LEAVE);
}

/* Third review: a hotspot that failed to open (web server, DNS socket, task) was never tried again. */
static void test_failed_open_is_retried(void) {
  sim s;
  uint32_t failed_at;
  sim_init(&s, true);
  s.net = NET_MISSING;
  sim_run(&s, YY_WIFI_FALLBACK_MS + 1000u);
  CHECK(s.opens == 1u && s.hotspot_open);
  /* The platform reports that it did not open. */
  s.hotspot_open = false;
  s.opens = 0u;
  failed_at = s.now;
  yy_wififb_open_failed(&s.fb, s.now);
  sim_run(&s, YY_WIFI_OPEN_RETRY_MS - 500u);
  CHECK(s.opens == 0u && !s.hotspot_open);
  sim_run(&s, 1000u);
  CHECK(s.opens == 1u && s.hotspot_open && s.opened_at - failed_at >= YY_WIFI_OPEN_RETRY_MS);
  /* A report with no opening pending changes nothing. */
  yy_wififb_open_failed(&s.fb, s.now);
  yy_wififb_open_failed(&s.fb, s.now);
  CHECK(s.fb.open_failures == 2u);
}

/* Third review: the 5 s gap ran from the start of an attempt, so a refusal that took 8 s was followed by the next
   attempt at once. It runs from the end now. */
static void test_retry_gap_from_attempt_end(void) {
  sim s;
  uint32_t first_end;
  unsigned before;
  sim_init(&s, true);
  s.net = NET_MISSING;
  s.attempt_takes_ms = 8000u;
  sim_step(&s);
  CHECK(s.tries == 1u);
  first_end = s.attempt_ends_at;
  while (s.now < first_end) sim_step(&s);
  before = s.tries;
  sim_run(&s, YY_WIFI_RETRY_MS - 500u);
  CHECK(s.tries == before);
  sim_run(&s, 1000u);
  CHECK(s.tries == before + 1u && s.attempt_started - first_end >= YY_WIFI_RETRY_MS);
}

/* Third review: the Wi-Fi name and password are one record, one write. */
static void test_wifi_record(void) {
  uint8_t rec[YY_WIFI_RECORD_MAX];
  size_t len = 0u;
  char ssid[YY_WIFI_SSID_MAX + 1u];
  char pass[YY_WIFI_PASS_MAX + 1u];
  char longname[YY_WIFI_SSID_MAX + 2u];
  char longpass[YY_WIFI_PASS_MAX + 2u];
  CHECK(yy_wifi_pack("NewNet", "new-password-9", rec, sizeof rec, &len) && len == 6u + 14u + 2u);
  CHECK(yy_wifi_unpack(rec, len, ssid, sizeof ssid, pass, sizeof pass));
  CHECK(strcmp(ssid, "NewNet") == 0 && strcmp(pass, "new-password-9") == 0);
  /* An open network. */
  CHECK(yy_wifi_pack("Open", "", rec, sizeof rec, &len) && len == 6u);
  CHECK(yy_wifi_unpack(rec, len, ssid, sizeof ssid, pass, sizeof pass) && pass[0] == '\0');
  /* The longest of each fits exactly. */
  memset(longname, 'n', sizeof longname);
  longname[YY_WIFI_SSID_MAX] = '\0';
  memset(longpass, 'p', sizeof longpass);
  longpass[YY_WIFI_PASS_MAX] = '\0';
  CHECK(yy_wifi_pack(longname, longpass, rec, sizeof rec, &len) && len == YY_WIFI_RECORD_MAX);
  CHECK(yy_wifi_unpack(rec, len, ssid, sizeof ssid, pass, sizeof pass));
  /* One too long, or no name: nothing. */
  longname[YY_WIFI_SSID_MAX] = 'n';
  longname[YY_WIFI_SSID_MAX + 1u] = '\0';
  CHECK(!yy_wifi_pack(longname, "", rec, sizeof rec, &len) && len == 0u);
  CHECK(!yy_wifi_pack("", "x", rec, sizeof rec, &len));
  /* Damaged records are refused whole and leave both outputs empty. */
  CHECK(yy_wifi_pack("Net", "pw-123456", rec, sizeof rec, &len));
  CHECK(!yy_wifi_unpack(rec, len - 1u, ssid, sizeof ssid, pass, sizeof pass) && ssid[0] == '\0' && pass[0] == '\0');
  rec[5] = 0u;
  CHECK(!yy_wifi_unpack(rec, len, ssid, sizeof ssid, pass, sizeof pass));
  CHECK(!yy_wifi_unpack(rec, 2u, ssid, sizeof ssid, pass, sizeof pass));
  rec[0] = 0u;
  CHECK(!yy_wifi_unpack(rec, len, ssid, sizeof ssid, pass, sizeof pass));
  CHECK(!yy_wifi_unpack(NULL, len, ssid, sizeof ssid, pass, sizeof pass));
}

/* Review findings: the page only on the hotspot, a Wi-Fi-only rollback leaves the link alone, honest forget. */
static void test_review_findings(void) {
  static const uint8_t kit[4] = {192u, 168u, 4u, 1u};
  static const uint8_t home[4] = {192u, 168u, 1u, 42u};
  /* A phone on the hotspot, station not joined: served. */
  CHECK(yy_portal_request_allowed(kit, kit, false));
  /* Arrived on the station side (the home network), even with a forged Host header: refused. */
  CHECK(!yy_portal_request_allowed(home, kit, false));
  /* The stored Wi-Fi is back and the hotspot has not closed yet: refused, whoever asks. */
  CHECK(!yy_portal_request_allowed(kit, kit, true));
  CHECK(!yy_portal_request_allowed(NULL, kit, false));
  CHECK(!yy_setup_restore_link(false));
  CHECK(yy_setup_restore_link(true));
  CHECK(yy_forget_result(true, false) == YY_FORGET_DONE);
  CHECK(yy_forget_result(true, true) == YY_FORGET_UNSURE);
  CHECK(yy_forget_result(false, false) == YY_FORGET_UNSURE);
}

static void test_slow_or_other_never_opens(void) {
  sim s;
  /* Slow: the first attempt takes 25 s and then joins. */
  sim_init(&s, true);
  s.net = NET_PRESENT;
  s.attempt_takes_ms = 25000u;
  sim_run(&s, 300000u);
  CHECK(s.opens == 0u && s.up);
  /* Slow and failing in other ways for 55 s, then it joins: still no hotspot. */
  sim_init(&s, true);
  s.net = NET_OTHER_FAIL;
  s.attempt_takes_ms = 8000u;
  sim_run(&s, 55000u);
  s.net = NET_PRESENT;
  sim_run(&s, 300000u);
  CHECK(s.opens == 0u && s.up);
  /* Not found for 50 s, then found: under the timeout, no hotspot. */
  sim_init(&s, true);
  s.net = NET_MISSING;
  sim_run(&s, 50000u);
  s.net = NET_PRESENT;
  sim_run(&s, 300000u);
  CHECK(s.opens == 0u && s.up);
  /* An attempt with no answer at all, ever: not a failure that counts. */
  sim_init(&s, true);
  s.net = NET_SLOW;
  s.attempt_takes_ms = 0xffffffffu;
  sim_run(&s, 600000u);
  CHECK(s.opens == 0u && s.tries >= 2u);
  /* Failures of other kinds only (beacon lost, association refused): never. */
  sim_init(&s, true);
  s.net = NET_OTHER_FAIL;
  sim_run(&s, 600000u);
  CHECK(s.opens == 0u && s.tries > 50u);
  /* A router restart: up, then not found for 50 s, then back. No hotspot. */
  sim_init(&s, true);
  s.net = NET_PRESENT;
  sim_run(&s, 10000u);
  CHECK(s.up);
  s.net = NET_MISSING;
  sim_run(&s, 50000u);
  s.net = NET_PRESENT;
  sim_run(&s, 20000u);
  CHECK(s.opens == 0u && s.up);
  /* A second short outage long after the first: its own clock, not the first one's. */
  sim_run(&s, 300000u);
  s.net = NET_MISSING;
  sim_run(&s, 50000u);
  CHECK(s.opens == 0u && yy_wififb_failing_ms(&s.fb, s.now) < 50000u);
  s.net = NET_PRESENT;
  sim_run(&s, 20000u);
  CHECK(s.opens == 0u && s.up && yy_wififb_failing_ms(&s.fb, s.now) == 0u);
  /* The same router down longer than the timeout: the hotspot opens ("after a lost link"). */
  s.net = NET_MISSING;
  sim_run(&s, YY_WIFI_FALLBACK_MS + 10000u);
  CHECK(s.opens == 1u && s.hotspot_open);
}

static void test_never_during_a_call(void) {
  sim s;
  sim_init(&s, true);
  s.net = NET_MISSING;
  s.line_busy = true;
  sim_run(&s, 10u * YY_WIFI_FALLBACK_MS);
  CHECK(s.opens == 0u);
  /* The call ends: it opens on the next step. */
  s.line_busy = false;
  sim_run(&s, 250u);
  CHECK(s.opens == 1u && s.hotspot_open);
}

static void test_spent_and_once_per_run(void) {
  sim s;
  /* Shut for good earlier in this power-up: never again, though the network stays missing. */
  sim_init(&s, true);
  s.net = NET_MISSING;
  s.hotspot_spent = true;
  sim_run(&s, 10u * YY_WIFI_FALLBACK_MS);
  CHECK(s.opens == 0u && s.tries > 10u);
  /* Opened, then shut without the network coming back (Wi-Fi set on the console, or its time ran out): not
     opened again in the same run of failures. */
  sim_init(&s, true);
  s.net = NET_MISSING;
  sim_run(&s, YY_WIFI_FALLBACK_MS + 1000u);
  CHECK(s.opens == 1u);
  s.hotspot_open = false;
  sim_run(&s, 10u * YY_WIFI_FALLBACK_MS);
  CHECK(s.opens == 1u);
  /* The network up again starts a new run: a later loss can open it once more. */
  s.net = NET_PRESENT;
  sim_run(&s, 20000u);
  CHECK(s.up);
  s.net = NET_MISSING;
  sim_run(&s, YY_WIFI_FALLBACK_MS + 10000u);
  CHECK(s.opens == 2u);
  /* No stored Wi-Fi: the machine does nothing at all (the boot path owns the hotspot). */
  sim_init(&s, false);
  s.net = NET_MISSING;
  sim_run(&s, 10u * YY_WIFI_FALLBACK_MS);
  CHECK(s.opens == 0u && s.tries == 0u);
  /* Settings are held to their limits; a refused attempt is not left pending. */
  {
    yy_wififb fb;
    yy_wififb_config cfg = {1u, 1u, 1u};
    yy_wififb_init(&fb, &cfg, true);
    CHECK(fb.cfg.fallback_ms == YY_WIFI_FALLBACK_MIN_MS && fb.cfg.retry_ms == 1000u && fb.cfg.bg_retry_ms == 1000u);
    fb.attempting = true;
    yy_wififb_attempt_refused(&fb);
    CHECK(!fb.attempting);
    CHECK(yy_wififb_failing_ms(NULL, 0u) == 0u);
  }
}

int main(void) {
  test_forget_scopes();
  test_boot_choice();
  test_hotspot_save_keeps_link();
  test_fail_class();
  test_missing_network_opens_after_timeout();
  test_slow_or_other_never_opens();
  test_review_findings();
  test_failed_open_is_retried();
  test_retry_gap_from_attempt_end();
  test_wifi_record();
  test_refill_after_a_day_up();
  test_save_rechecks_link_and_undo();
  test_allowance_survives_restart();
  test_settings_read_errors();
  test_drop_after_long_link_waits_full_time();
  test_idle_phone_on_hotspot_does_not_stall();
  test_never_during_a_call();
  test_spent_and_once_per_run();
  printf("wifi_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
