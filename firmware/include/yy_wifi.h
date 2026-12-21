#ifndef YY_WIFI_H
#define YY_WIFI_H

/*
 * Wi-Fi decisions that do not need the radio: which settings each "forget" erases, what the kit does at boot,
 * which setup page it serves, and F-8b, the fall-back that opens the setup hotspot when the stored Wi-Fi cannot be
 * joined. Host-testable C, no heap. The platform (esp/main/net.c, portal.c, store.c) does what these say.
 *
 * F-8b reverses a rule this firmware kept until rc22d: "a stored Wi-Fi never opens the hotspot", which meant
 * jamming the Wi-Fi could never open it. Now a kit with stored Wi-Fi opens it by itself when that network has
 * refused it, by name or by password, for YY_WIFI_FALLBACK_MS. The mitigations are listed in
 * docs/BOARD-RC15.md ("Rule reversed"). Rules kept here, whatever the platform does:
 *   - Only "not found" and "authentication failed" count (yy_wifi_fail_class). An attempt still in progress, a
 *     slow join, a beacon loss or any other reason never starts the clock and never opens the hotspot.
 *   - The clock starts with the attempt that first failed that way since the network was last up (or since boot)
 *     and runs until the network is up again; it is not reset by other failures.
 *   - Never while the line is in use: handset up, a ring wanted or driven, or a Worker call bound. It waits.
 *   - Never once the hotspot has shut for good in this power-up (its time ran out, or ten refused forms).
 *   - At most once per run of failures: after it closes (the network came back, or Wi-Fi was set on the console),
 *     the network must have been up again before a new run can open it.
 *   - The stored network keeps being tried in the background while the hotspot is open, but not while a page
 *     request is being served or a phone joined to the hotspot has used the page in the last
 *     YY_WIFI_AP_PAUSE_MAX_MS (a station scan takes the shared radio off the hotspot's channel), and less often
 *     than without the hotspot. A phone that only sits on the hotspot cannot hold the kit offline.
 *   - The network coming back while the hotspot is open closes the hotspot.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define YY_WIFI_FALLBACK_MS 60000u
#define YY_WIFI_FALLBACK_MIN_MS 20000u
#define YY_WIFI_FALLBACK_MAX_MS 600000u
/* Between station attempts: without the hotspot, and in the background while it is open. */
#define YY_WIFI_RETRY_MS 5000u
#define YY_WIFI_BG_RETRY_MS 15000u
/* An attempt that has had no answer for this long is taken as over (and not as a failure that counts). */
#define YY_WIFI_ATTEMPT_STALL_MS 30000u
/* A phone joined to the hotspot with no page request for this long no longer pauses station attempts. */
#define YY_WIFI_AP_PAUSE_MAX_MS 120000u
/*
 * The stored network up without a break for this long gives the hotspot a fresh allowance (once per such run).
 * So router outages over the weeks cannot use it up for good, while a jammer who drops the link now and then cannot
 * refill it: the link has to have been up a whole day first.
 */
#define YY_WIFI_REFILL_MS 86400000u
/* A hotspot that failed to open is tried again after this long. */
#define YY_WIFI_OPEN_RETRY_MS 30000u

/* ---- the settings each forget erases ---- */

/* The kit's settings keys, as stored. ap_pass (the hotspot password, on the label) is never in any forget. */
#define YY_KEY_SSID "ssid"
#define YY_KEY_PASS "pass"
/* The Wi-Fi name and password as one record, so a save is a single write (yy_wifi_pack). Read before ssid/pass. */
#define YY_KEY_WIFI "wifi"
#define YY_KEY_HOST "host"
#define YY_KEY_TOKEN "token"
#define YY_KEY_GENERATION "gen"

typedef enum yy_forget_scope {
  /* `wifi forget`: the Wi-Fi name and password, nothing else. */
  YY_FORGET_WIFI = 0,
  /* `forget`: the Wi-Fi and the Worker link (host, token, generation). */
  YY_FORGET_ALL
} yy_forget_scope;

/* The keys `scope` erases, in order. Returns how many; *keys points at a fixed list. */
size_t yy_forget_keys(yy_forget_scope scope, const char *const **keys);

/*
 * The Wi-Fi record: name, a zero byte, password, a zero byte. One NVS write stores both, so a power cut can never
 * leave the old name with the new password. False (and nothing written) if either is out of range.
 */
#define YY_WIFI_SSID_MAX 32u
#define YY_WIFI_PASS_MAX 64u
#define YY_WIFI_RECORD_MAX (YY_WIFI_SSID_MAX + YY_WIFI_PASS_MAX + 2u)
bool yy_wifi_pack(const char *ssid, const char *pass, uint8_t *out, size_t cap, size_t *len);
/* False, with both outputs empty, for anything that is not exactly such a record with a name of 1 to 32 bytes. */
bool yy_wifi_unpack(const uint8_t *rec, size_t len, char *ssid, size_t ssid_cap, char *pass, size_t pass_cap);

/* ---- boot and page ---- */

typedef enum yy_wifi_boot {
  /* Join the stored network (F-8b may open the hotspot later). */
  YY_BOOT_JOIN = 0,
  /* No Wi-Fi stored: open the setup hotspot now. */
  YY_BOOT_HOTSPOT,
  /* No Wi-Fi stored, but the hotspot shut for good earlier in this power-up: stay closed. */
  YY_BOOT_HOTSPOT_SPENT
} yy_wifi_boot;
yy_wifi_boot yy_wifi_boot_choice(bool has_wifi, bool hotspot_spent);

/*
 * Whether the setup page offers (and accepts) only the Wi-Fi fields. True whenever a Worker link is stored: a
 * kit that is already linked never takes a new host, token or setup code from the hotspot, whoever opened it.
 */
bool yy_wifi_page_wifi_only(bool has_link);

/* ---- F-8b ---- */

typedef enum yy_wifi_fail {
  YY_WIFI_FAIL_NONE = 0,
  /* Any reason that does not count: beacon lost, association refused, left on purpose, unknown. */
  YY_WIFI_FAIL_OTHER,
  /* The network was not found, or refused the password. */
  YY_WIFI_FAIL_COUNTS
} yy_wifi_fail;

/*
 * The ESP-IDF station disconnect reason codes that count, by number so this stays host-testable:
 * 15 4WAY_HANDSHAKE_TIMEOUT and 204 HANDSHAKE_TIMEOUT (how a wrong WPA2 password usually shows), 202 AUTH_FAIL,
 * 2 AUTH_EXPIRE and 205 CONNECTION_FAIL (how some routers, and WPA3/SAE, refuse a wrong password; BENCH-OPEN on
 * WPA2, mixed and WPA3 routers), 201 NO_AP_FOUND, 210 NO_AP_FOUND_W_COMPATIBLE_SECURITY,
 * 211 NO_AP_FOUND_IN_AUTHMODE_THRESHOLD and 212 NO_AP_FOUND_IN_RSSI_THRESHOLD (ESP-IDF v5.4 numbering). Everything
 * else is YY_WIFI_FAIL_OTHER, including 200 BEACON_TIMEOUT, 203 ASSOC_FAIL and 8 ASSOC_LEAVE (the kit's own
 * disconnect).
 */
yy_wifi_fail yy_wifi_fail_class(uint32_t reason);

typedef struct yy_wififb_config {
  uint32_t fallback_ms;
  uint32_t retry_ms;
  uint32_t bg_retry_ms;
} yy_wififb_config;

typedef struct yy_wififb_input {
  uint32_t now_ms;
  /* The station has an address. */
  bool sta_up;
  /* The latest attempt ended (since the previous step), and how. NONE if no attempt ended. */
  yy_wifi_fail ended;
  bool line_busy;
  /* The hotspot is open (opened by this machine), and whether it has shut for good in this power-up. */
  bool hotspot_open;
  bool hotspot_spent;
  /* A phone is joined to the hotspot, or a page request is being served. */
  bool ap_busy;
  /* Milliseconds since the last page request began or ended (or since the hotspot opened); 0 during one. */
  uint32_t ap_quiet_ms;
} yy_wififb_input;

typedef struct yy_wififb_out {
  bool open_hotspot;
  bool close_hotspot;
  /* Start one station attempt now. */
  bool sta_try;
  /* The stored network has been up for YY_WIFI_REFILL_MS without a break: give the hotspot a fresh allowance. */
  bool refill_allowance;
} yy_wififb_out;

typedef struct yy_wififb {
  yy_wififb_config cfg;
  bool active;
  bool attempting;
  bool tried_once;
  uint32_t attempt_ms;
  /* The clock: when the first attempt of this run of counting failures began. */
  bool failing;
  uint32_t failing_since_ms;
  /* This run of failures has opened the hotspot once already. */
  bool opened;
  /* A failed opening: not again before this time. */
  bool open_wait;
  uint32_t open_retry_ms;
  /* When the latest attempt ended (or began, while one is pending): the retry gap runs from here. */
  uint32_t gap_from_ms;
  uint32_t open_failures;
  uint32_t opens;
  uint32_t closes;
  uint32_t counted;
  /* Since when the stored network has been up without a break, and whether this run has refilled already. */
  bool up_run;
  uint32_t up_since_ms;
  bool refilled;
  uint32_t refills;
} yy_wififb;

void yy_wififb_default_config(yy_wififb_config *cfg);
/* `has_stored_wifi` false: the machine does nothing at all (the boot path owns the hotspot then). */
void yy_wififb_init(yy_wififb *fb, const yy_wififb_config *cfg, bool has_stored_wifi);
yy_wififb_out yy_wififb_step(yy_wififb *fb, const yy_wififb_input *in);
/* The platform could not start the attempt it was told to: it is not pending. */
void yy_wififb_attempt_refused(yy_wififb *fb);
/*
 * The platform could not open the hotspot it was told to (the web server, the DNS socket or a task did not start).
 * It is tried again YY_WIFI_OPEN_RETRY_MS later, if the reasons to open still hold then.
 */
void yy_wififb_open_failed(yy_wififb *fb, uint32_t now_ms);
/* Milliseconds the clock has run, 0 when it is not running. For `status`. */
uint32_t yy_wififb_failing_ms(const yy_wififb *fb, uint32_t now_ms);


/* ---- the hotspot's allowance, kept through restarts and crashes ---- */

/*
 * The setup hotspot gets CONFIG_YY_PORTAL_MINUTES and ten refused forms in all per power-up, shared by every
 * opening. The platform keeps this struct in memory that survives a restart, a crash and a watchdog reset but not a
 * power-up (RTC_NOINIT), so a software restart between two openings cannot hand out a fresh allowance. Its content
 * is untrusted after a brownout: anything without the right mark, or out of range, counts as a power-up.
 */
#define YY_ALLOW_MARK 0x59594241u
#define YY_ALLOW_OPEN_MARK 0x59594f50u
typedef struct yy_hotspot_allowance {
  uint32_t mark;
  /* Seconds left of the allowance, and forms refused so far. */
  uint32_t left_s;
  uint32_t refused;
  /* The hotspot was open when this was last written (a restart or crash while open). */
  uint32_t open_mark;
} yy_hotspot_allowance;

/* At boot. A real power-up clears it; any other reset keeps it. */
void yy_allowance_boot(yy_hotspot_allowance *a, bool power_on);
/* `wifi forget`: as a power-up would. */
void yy_allowance_rearm(yy_hotspot_allowance *a);
/*
 * An opening starts: what it may use. A missing or damaged record is a fresh allowance (`full_s`, no refusals).
 * Marks the record as open.
 */
void yy_allowance_open(yy_hotspot_allowance *a, uint32_t full_s, uint32_t refused_max, uint32_t *left_s,
                       uint32_t *refused);
/* While open, and when it shuts: what is left now. `still_open` false clears the open mark. */
void yy_allowance_note(yy_hotspot_allowance *a, uint32_t left_s, uint32_t refused, bool still_open);
/* The allowance is used up in this power-up (no time left, or `refused_max` refusals). */
bool yy_allowance_spent(const yy_hotspot_allowance *a, uint32_t full_s, uint32_t refused_max);

/* ---- reading the settings ---- */

/* How one stored setting read: there, never stored, or the read failed (storage error). */
typedef enum yy_setting_read { YY_SETTING_PRESENT = 0, YY_SETTING_MISSING, YY_SETTING_ERROR } yy_setting_read;
/* A read of the settings is good only if no key failed. A key that was never stored is not a failure. */
bool yy_settings_read_ok(const yy_setting_read *keys, size_t n);
/*
 * The page mode from a read that may have failed: a failed read is Wi-Fi only, so a storage error can never make a
 * linked kit look unlinked and offer its host and token for replacement.
 */
bool yy_wifi_page_wifi_only_checked(bool read_ok, bool has_link);
/*
 * At save time, the page mode again: Wi-Fi only if the page was served that way, or if the settings now show a link
 * (or cannot be read). A link stored after the page opened (the console, meanwhile) is never overwritten.
 */
bool yy_wifi_save_wifi_only(bool page_wifi_only, bool read_ok, bool has_link_now);

/* What a save that failed part-way does with the keys it may have written. */
typedef enum yy_setup_undo {
  /* Put every key back as it was read before the save (a key that was missing is erased). */
  YY_UNDO_RESTORE = 0,
  /* Erase every key the save writes: the kit opens its hotspot again at the next boot. */
  YY_UNDO_ERASE,
  /* Leave the keys as they are: nothing certain is known about them. */
  YY_UNDO_LEAVE
} yy_setup_undo;
/*
 * With a good read before the save, restore it, whatever the save was. Without one: a save with a link erases all
 * it writes (a half-written link must not stay), a Wi-Fi-only save leaves the keys alone.
 */
yy_setup_undo yy_setup_undo_choice(bool with_link, bool read_ok);
/* A restore after a failed save puts back the link keys only if that save wrote them (it had a host). */
bool yy_setup_restore_link(bool with_link);

/*
 * The setup page and its save are served only to a request that arrived on the hotspot itself (its local address is
 * the kit's own 192.168.4.1), and never while the station is joined: the web server listens on every interface, so
 * without this a device on the home network could reach the page in the moment between the stored Wi-Fi coming
 * back and the hotspot closing, without knowing the label password.
 */
bool yy_portal_request_allowed(const uint8_t local_ip[4], const uint8_t kit_ip[4], bool sta_up);

/* What `wifi forget` may report, from a read of the settings after the erase. */
typedef enum yy_forget_outcome {
  /* The read shows no Wi-Fi: forgotten, restart into the hotspot. */
  YY_FORGET_DONE = 0,
  /* Wi-Fi is still there, or the read failed: it may be partly erased. Not "nothing changed". */
  YY_FORGET_UNSURE
} yy_forget_outcome;
yy_forget_outcome yy_forget_result(bool read_ok, bool wifi_after);

#endif
