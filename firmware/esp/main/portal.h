#pragma once
/*
 * Wi-Fi setup without a computer: when the kit has no Wi-Fi stored it opens a hotspot of its own for a few
 * minutes, with one page on which the owner types the Wi-Fi name and password and, if the kit is not yet linked,
 * the Worker host and the kit credential (a kit already linked serves the Wi-Fi fields only). Since rc22d (F-8b) a
 * kit WITH Wi-Fi stored also opens it, by itself, when that network has refused it for CONFIG_YY_AUTO_PORTAL_S
 * (net.c, src/wifi.c): a deliberate reversal of the old rule (see "Rule reversed" in docs/BOARD-RC15.md).
 * Everything typed is checked by src/portal.c (host-tested) before it is stored.
 *
 * Security's rules for this, and where each is kept:
 *   - A hotspot password per kit. Made on the kit from the chip's random number generator the first time it is
 *     needed, with the radio on so the generator has real entropy, and kept in the kit's flash. Nothing in the
 *     repository goes into it: no default, no salt, no serial number. It is shown only by the `portal` console
 *     command, for the label that goes on the kit, and survives `forget` so the label stays true.
 *   - The hotspot shuts itself off: as soon as settings are saved (the kit then restarts onto the owner's Wi-Fi),
 *     after CONFIG_YY_PORTAL_MINUTES in all in one power-up (every opening shares that one allowance) whether or
 *     not anyone connected, after ten refused requests to save (counted across openings), if Wi-Fi is set on the
 *     console meanwhile, and (F-8b) when the stored Wi-Fi comes back. The radio goes off first, so no request in
 *     progress can hold it up. Shut by the clock or by refusals, it stays shut through restarts and crashes until
 *     the power is taken away, or until `wifi forget`, which re-arms it.
 *   - Nothing typed is ever sent back or logged. The page is fixed text plus a list of nearby network names
 *     (found once when the hotspot opens, escaped by host-tested code, never logged); a refused form
 *     names the field, never its content; the web server's own request logging is turned off; this firmware's
 *     own copies of the form are wiped (the web server's and the Wi-Fi driver's internal buffers are not ours
 *     to wipe). The Wi-Fi password and the kit token are never printed anywhere. The Wi-Fi name and the Worker
 *     host are not secrets: `status` on the USB console shows them, as it always has.
 *   - Every field has a length limit and a character rule, the request body has one of its own, and so do the
 *     request line and headers (the web server's). Requests for any other host, or posted from any other origin,
 *     are not acted on.
 *
 * The hotspot is WPA2 with that password, so the page itself is plain HTTP inside an encrypted link. It carries no
 * call audio and no connection to the Worker; the kit is not on the internet while it is open.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* From app_main, before anything else here: a real power-up clears the hotspot's "closed for good" mark. */
void portal_boot(void);
/* Opens the hotspot. Call once, from app_main, only when no Wi-Fi is stored. */
void portal_start(void);
/*
 * F-8b, from net.c: opens the hotspot beside the running station (the stored Wi-Fi keeps being tried). False if it
 * did not open (shut for good in this power-up, or it could not start). The page is Wi-Fi only whenever a Worker
 * link is stored, here as at boot. Shares the power-up's allowance and refusal count with every other opening.
 */
bool portal_open_fallback(void);
/*
 * The stored Wi-Fi has been up a whole day without a break (src/wifi.c): a fresh allowance, as a power-up would
 * give. Not while the hotspot is open. False if it was open.
 */
bool portal_refill(void);
/* F-8b: the stored Wi-Fi is back. An open fall-back hotspot shuts (not for good). */
void portal_close_fallback(void);
/* The hotspot shut for good in this power-up (time used up, or ten refused forms): it opens again only after one. */
bool portal_spent(void);
/* Clears the "closed for good" mark and any carried-over time: as a power-up would. For `wifi forget` only. */
void portal_rearm(void);
/*
 * `wifi forget` (F-8): erases the Wi-Fi name and password only (the Worker host, credential and
 * generation stay), clears the closed mark, and restarts; with no Wi-Fi stored the hotspot then opens at boot with
 * the Wi-Fi-only page. Returns only if the erase failed (nothing is changed then).
 */
void portal_forget_wifi_and_restart(void);

typedef struct portal_status {
  /* The hotspot is up and the page is being served. */
  bool open;
  /* It was opened in this power-up (and may have shut since). */
  bool started;
  uint32_t seconds_left;
  uint32_t refused;
  /* This opening is the F-8b fall-back's (beside the station). */
  bool fallback;
  /* The page serves the Wi-Fi fields only (a Worker link is stored). */
  bool wifi_only;
  /* Shut for good in this power-up. */
  bool spent;
  /* A phone is joined, or a page request is being served. */
  bool ap_busy;
  /* Milliseconds since a page request last began or ended (or since it opened); 0 while one is served. */
  uint32_t ap_quiet_ms;
} portal_status;
void portal_get_status(portal_status *out);

/*
 * The hotspot's name and password, for the console only. Read-only: returns false if the kit has no password yet.
 * One is made only by portal_start(), with the radio running.
 */
bool portal_label(char *name, size_t name_cap, char *pass, size_t pass_cap);
/* Wi-Fi was stored by other means (the console). An open hotspot shuts. */
void portal_wifi_stored(void);
