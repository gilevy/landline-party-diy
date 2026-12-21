#include "portal.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "esp_attr.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "net.h"
#include "sdkconfig.h"
#include "store.h"
#include "yy_portal.h"
#include "yy_wifi.h"

/* The address ESP-IDF gives its own access point. Checked against the interface when the hotspot comes up. */
#define KIT_IP "192.168.4.1"
#define KIT_URL "http://" KIT_IP "/"
/* A refused form may be a typing mistake. Ten in one opening is someone guessing, or a broken client. */
#define REFUSED_MAX 10u
#define DNS_PACKET_MAX 512

static const char *TAG = "yy_portal";

/* Marks a hotspot that shut without a save. In memory that a restart, a crash or a watchdog reset leaves alone and
   only a real power-up clears, so nothing but taking the power away opens the hotspot a second time. */
#define CLOSED_MARK 0x59594b43u
static RTC_NOINIT_ATTR uint32_t g_closed_mark;
/*
 * This power-up's allowance (CONFIG_YY_PORTAL_MINUTES and REFUSED_MAX refused forms in all, shared by every
 * opening: at boot, and each F-8b opening after it), kept the same way, open or closed. A restart or crash, while
 * open or between two openings, carries on with what was left; only a power-up or `wifi forget` gives a fresh one.
 * The bookkeeping is src/wifi.c (yy_allowance_*, host-tested).
 */
static RTC_NOINIT_ATTR yy_hotspot_allowance g_allow;

static atomic_bool g_open;
static atomic_bool g_started;
static atomic_bool g_saved;
/* Wi-Fi was stored some other way (the USB console) while the hotspot was open. */
static atomic_bool g_wifi_set;
static atomic_uint g_refused;
static int64_t g_deadline_us;
static httpd_handle_t g_httpd;
static int g_dns = -1;
/*
 * This opening is the F-8b fall-back's: the station runs beside it (APSTA) and must not be stopped with it. And the
 * page serves the Wi-Fi fields only (the kit is already linked to its Worker), whoever opened it.
 */
static atomic_bool g_fallback;
static atomic_bool g_wifi_only;
/* The stored network is back (net.c): the portal task shuts the hotspot, not for good. */
static atomic_bool g_close_req;
/* `wifi forget` asks the portal task to shut the hotspot; the task clears g_task_live as it ends. */
static atomic_bool g_forget_req;
static atomic_bool g_task_live;
/* Phones joined to the hotspot, and page requests being served: station attempts wait for both to be 0. */
static atomic_int g_stations;
static atomic_int g_inflight;
/* When a page request last began or ended, or the hotspot opened (esp_timer microseconds). */
static _Atomic int64_t g_last_req_us;
static esp_netif_t *g_ap_netif;
static bool g_ap_events;

/* ---- the page ---- */

/*
 * One page. No script, nothing loaded from elsewhere, and no value stored on the kit or typed in an earlier attempt
 * is ever put into it. The first %s is a fixed sentence chosen by this file. The second is the list of nearby
 * network names found when the hotspot opened, each escaped by yy_portal_ssid_option (host-tested): they are
 * suggestions for the Wi-Fi name box, which still takes typing, since a hidden network is not in any list.
 */
#define NETWORKS_MAX 20u
#define NETWORKS_BYTES (NETWORKS_MAX * (YY_PORTAL_OPTION_MAX - 1u) + 1u)
static char g_networks[NETWORKS_BYTES];
static const char k_page[] =
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Kit setup</title>"
    "<style>body{font:16px system-ui,sans-serif;max-width:28em;margin:1.5em auto;padding:0 1em}"
    "label{display:block;margin:1em 0 .2em}input{width:100%%;box-sizing:border-box;font:inherit;padding:.5em}"
    "button{margin-top:1.5em;font:inherit;padding:.6em 1.2em}p.note{color:#555;font-size:.9em}"
    "p.msg{font-weight:600}details{margin-top:1em}summary{color:#555;font-size:.9em}</style></head><body>"
    "<h1>Kit setup</h1>"
    "<p class=\"msg\">%s</p>"
    "<form method=\"post\" action=\"/save\" autocomplete=\"off\">"
    "<label for=\"ssid\">Wi-Fi name</label>"
    "<input id=\"ssid\" name=\"ssid\" list=\"nets\" maxlength=\"32\" required autocapitalize=\"none\" "
    "autocorrect=\"off\"><datalist id=\"nets\">%s</datalist>"
    "<label for=\"pass\">Wi-Fi password</label>"
    "<input id=\"pass\" name=\"pass\" type=\"password\" maxlength=\"64\" autocomplete=\"off\">"
    "%s"
    "<button type=\"submit\">Save and restart</button></form>"
    "<p class=\"note\">Nothing typed here is shown again. This page closes by itself.</p>"
    "</body></html>";

/*
 * The link part of the page: served only to a kit with no Worker link stored. A kit that is already linked serves
 * the Wi-Fi fields alone, and refuses a form that carries any of these (src/portal.c, host-tested).
 */
static const char k_link_fields[] =
    "<label for=\"code\">Setup code</label>"
    "<input id=\"code\" name=\"code\" type=\"password\" maxlength=\"376\" autocomplete=\"off\" "
    "autocapitalize=\"none\" autocorrect=\"off\" spellcheck=\"false\">"
    "<p class=\"note\">Paste the code that starts with yy1: here.%s</p>"
    "<details><summary>Enter the three values separately instead</summary>"
    "<label for=\"host\">Worker host</label>"
    "<input id=\"host\" name=\"host\" maxlength=\"96\" autocapitalize=\"none\" autocorrect=\"off\" "
    "placeholder=\"my-worker.example.workers.dev\">"
    "<label for=\"token\">Kit token</label>"
    "<input id=\"token\" name=\"token\" type=\"password\" maxlength=\"256\" autocomplete=\"off\">"
    "<label for=\"generation\">Credential generation</label>"
    "<input id=\"generation\" name=\"generation\" inputmode=\"numeric\" maxlength=\"10\">"
    "</details>";

/* The page plus the longest message this file passes. */
static char g_page[sizeof k_page + sizeof k_link_fields + 200u + NETWORKS_BYTES];

static const char k_done[] =
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Kit setup</title>"
    "<style>body{font:16px system-ui,sans-serif;max-width:28em;margin:1.5em auto;padding:0 1em}</style></head>"
    "<body><h1>Saved</h1><p>The kit is restarting and will join your Wi-Fi. This hotspot is now closed.</p>"
    "</body></html>";

static void no_store(httpd_req_t *req) {
  httpd_resp_set_type(req, "text/html; charset=utf-8");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
  httpd_resp_set_hdr(req, "Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  /*
   * Not "no-referrer": with that policy a browser sends "Origin: null" when the form is posted, and the save
   * check, which wants the kit's own origin, would refuse the owner's own form. "same-origin" keeps the referrer
   * from going anywhere else and leaves the Origin header as it should be.
   */
  httpd_resp_set_hdr(req, "Referrer-Policy", "same-origin");
}

/* A reply with no page in it: an error or a redirect. Nothing in it may be run, framed, guessed at or kept. */
static void plain_headers(httpd_req_t *req) {
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
  httpd_resp_set_hdr(req, "Content-Security-Policy", "default-src 'none'");
}

static esp_err_t refuse(httpd_req_t *req, httpd_err_code_t error, const char *text) {
  plain_headers(req);
  return httpd_resp_send_err(req, error, text);
}

/* The web server's own refusals (a method or path it has no handler for, a request it cannot parse). */
static esp_err_t on_server_error(httpd_req_t *req, httpd_err_code_t error) {
  plain_headers(req);
  httpd_resp_send_err(req, error, NULL);
  /* As the server's default does: the connection is closed after any of these. */
  return ESP_FAIL;
}

static esp_err_t send_page(httpd_req_t *req, const char *status, const char *message) {
  /* The link part, with its note: only while the saved settings can be read does a linked kit keep its link. */
  static char link[sizeof k_link_fields + 64u];
  int n = snprintf(link, sizeof link, k_link_fields, store_unreadable() ? "" : " Leave it empty if this kit was already linked.");
  if (n < 0 || (size_t)n >= sizeof link) return refuse(req, HTTPD_500_INTERNAL_SERVER_ERROR, "error");
  n = snprintf(g_page, sizeof g_page, k_page, message, g_networks, atomic_load(&g_wifi_only) ? "" : link);
  if (n < 0 || (size_t)n >= sizeof g_page) return refuse(req, HTTPD_500_INTERNAL_SERVER_ERROR, "error");
  httpd_resp_set_status(req, status);
  no_store(req);
  return httpd_resp_send(req, g_page, n);
}

/* Whether a request header names this kit. A missing Host is refused; a missing Origin is allowed. */
static bool header_is_kit(httpd_req_t *req, const char *name, bool origin, bool required) {
  char value[64];
  size_t len = httpd_req_get_hdr_value_len(req, name);
  if (len == 0u) return !required;
  if (len >= sizeof value) return false;
  if (httpd_req_get_hdr_value_str(req, name, value, sizeof value) != ESP_OK) return false;
  return yy_portal_is_kit(value, len, KIT_IP, origin);
}

static esp_err_t redirect(httpd_req_t *req) {
  httpd_resp_set_status(req, "302 Found");
  httpd_resp_set_hdr(req, "Location", KIT_URL);
  plain_headers(req);
  /* Some phones only treat a redirect as a sign-in page if it has a body. */
  return httpd_resp_send(req, "Kit setup: " KIT_URL, HTTPD_RESP_USE_STRLEN);
}

/*
 * The setup page and /save answer only a request that came in on the hotspot (to 192.168.4.1), and only while
 * the station is not up. The web server listens on every interface, so without this a client on the home network
 * could reach /save, with no hotspot password, in the moment between the station getting its address and the
 * F-8b hotspot shutting.
 */
static bool on_hotspot(httpd_req_t *req) {
  static const uint8_t kit[4] = {192, 168, 4, 1};
  struct sockaddr_storage local;
  socklen_t len = sizeof local;
  uint8_t ip[4];
  int fd = httpd_req_to_sockfd(req);
  if (fd < 0 || getsockname(fd, (struct sockaddr *)&local, &len) != 0) return false;
  if (local.ss_family == AF_INET) {
    memcpy(ip, &((struct sockaddr_in *)&local)->sin_addr.s_addr, 4u);
  } else if (local.ss_family == AF_INET6) {
    /* An IPv4 address carried as IPv6 (::ffff:a.b.c.d), as lwIP may report it. Anything else is not the hotspot. */
    const uint8_t *a = ((struct sockaddr_in6 *)&local)->sin6_addr.s6_addr;
    static const uint8_t mapped[12] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff};
    if (memcmp(a, mapped, sizeof mapped) != 0) return false;
    memcpy(ip, a + 12, 4u);
  } else {
    return false;
  }
  return yy_portal_request_allowed(ip, kit, net_up());
}

static esp_err_t on_get(httpd_req_t *req) {
  /*
   * Phones probe a well-known address to see whether they are online. Every name resolves to the kit, and every
   * such request is sent to the setup page, which is what makes the phone show it. Only the exact page, asked of
   * the kit by its own address, is served.
   */
  esp_err_t err;
  if (req->content_len > 0u) return refuse(req, HTTPD_400_BAD_REQUEST, "refused");
  if (!on_hotspot(req)) return refuse(req, HTTPD_403_FORBIDDEN, "closed");
  if (!header_is_kit(req, "Host", false, true) || strcmp(req->uri, "/") != 0) return redirect(req);
  atomic_fetch_add(&g_inflight, 1);
  atomic_store(&g_last_req_us, esp_timer_get_time());
  err = send_page(req, "200 OK",
                  atomic_load(&g_wifi_only) ? "This kit is already linked to its Worker. Type the Wi-Fi it should use."
                  : store_unreadable()
                      ? "This kit's saved settings could not be read. Saving replaces all of them: paste the setup code "
                        "too, even if this kit was linked before."
                      : "Type your Wi-Fi details below.");
  atomic_store(&g_last_req_us, esp_timer_get_time());
  atomic_fetch_sub(&g_inflight, 1);
  return err;
}

/* True from the moment any reason to shut exists, before the portal task has acted on it. Nothing is stored then. */
static bool closing(void) {
  return !atomic_load(&g_open) || atomic_load(&g_saved) || atomic_load(&g_wifi_set) || atomic_load(&g_close_req) ||
         atomic_load(&g_forget_req) ||
         atomic_load(&g_refused) >= REFUSED_MAX || esp_timer_get_time() >= g_deadline_us;
}

/* The media type alone, in any letter case, with or without parameters after it. */
static bool is_form_type(const char *type) {
  static const char want[] = "application/x-www-form-urlencoded";
  size_t n = sizeof want - 1u;
  return strncasecmp(type, want, n) == 0 && (type[n] == '\0' || type[n] == ';' || type[n] == ' ');
}

static esp_err_t save(httpd_req_t *req, bool *accepted);

/* Every request to /save that does not end in stored settings counts as refused, whatever the reason. */
static esp_err_t on_save(httpd_req_t *req) {
  bool accepted = false;
  esp_err_t err;
  if (closing() || !on_hotspot(req)) return refuse(req, HTTPD_403_FORBIDDEN, "closed");
  atomic_fetch_add(&g_inflight, 1);
  atomic_store(&g_last_req_us, esp_timer_get_time());
  err = save(req, &accepted);
  if (!accepted) atomic_fetch_add(&g_refused, 1u);
  atomic_store(&g_last_req_us, esp_timer_get_time());
  atomic_fetch_sub(&g_inflight, 1);
  return err;
}

static esp_err_t save(httpd_req_t *req, bool *accepted) {
  /* One request at a time: the web server has a single task. Wiped before this function returns. */
  static char body[YY_PORTAL_BODY_MAX];
  static yy_portal_form form;
  /* Room for the type and a charset parameter. */
  char type[80];
  char message[160];
  size_t got = 0u;
  yy_portal_result result;
  bool stored = false;

  /* Asked of this kit by its own address, and not posted by a page from somewhere else. */
  if (!header_is_kit(req, "Host", false, true) || !header_is_kit(req, "Origin", true, false)) {
    return refuse(req, HTTPD_403_FORBIDDEN, "refused");
  }
  if (httpd_req_get_hdr_value_str(req, "Content-Type", type, sizeof type) != ESP_OK || !is_form_type(type)) {
    return refuse(req, HTTPD_400_BAD_REQUEST, "refused");
  }
  if (req->content_len > sizeof body) {
    return refuse(req, HTTPD_413_CONTENT_TOO_LARGE, "too long");
  }
  while (got < req->content_len) {
    int n = httpd_req_recv(req, body + got, req->content_len - got);
    if (n <= 0) {
      /* Timed out or closed part-way. Nothing is kept. */
      yy_portal_wipe(body, sizeof body);
      return ESP_FAIL;
    }
    got += (size_t)n;
  }
  /* A kit already linked takes the Wi-Fi fields only: any link field refuses the whole form. */
  {
    /*
     * The page mode again, now: a link stored after the page was served (on the console, meanwhile) makes this a
     * Wi-Fi-only save too, so the link cannot be replaced by a form from a page that was served before it existed.
     */
    static store_settings now;
    bool read_ok = store_load_checked(&now);
    bool wifi_only =
        !store_unreadable() && yy_wifi_save_wifi_only(atomic_load(&g_wifi_only), read_ok, store_has_link(&now));
    yy_portal_wipe(&now, sizeof now);
    result = yy_portal_parse_form_mode(body, got, wifi_only, &form);
  }
  yy_portal_wipe(body, sizeof body);
  /*
   * With the old settings unreadable, saving replaces all of them, the Worker link and credential included, and a
   * kit with Wi-Fi but no link would never open this page again. So here the setup code is required.
   */
  if (result == YY_PORTAL_OK && store_unreadable() && !form.has_link) {
    yy_portal_wipe(&form, sizeof form);
    return send_page(req, "400 Bad Request",
                     "This kit's saved settings could not be read, so saving replaces all of them. Please paste the setup "
                     "code too (or fill in the three values).");
  }
  if (result == YY_PORTAL_OK && !closing()) {
    /*
     * Stored only after every field has passed, and all or nothing: the Wi-Fi name goes in last, and it is the
     * Wi-Fi name that tells the next power-up the kit is set up. The store applies its own limits again.
     */
    stored = store_set_setup(form.ssid, form.pass, form.has_link ? form.host : NULL, form.token, form.generation);
  }
  yy_portal_wipe(&form, sizeof form);
  /* The parse and the store are this task's deepest calls. A number only: how much of its stack was never used. */
  ESP_LOGI(TAG, "setup page: %u bytes of stack never used", (unsigned)uxTaskGetStackHighWaterMark(NULL));
  if (result != YY_PORTAL_OK) {
    /* Names the field. Never repeats what was typed. */
    snprintf(message, sizeof message, "That was not saved. Please check %s.", yy_portal_result_text(result));
    return send_page(req, "400 Bad Request", message);
  }
  if (!stored) {
    return send_page(req, "500 Internal Server Error", "That could not be stored on the kit. Please try again.");
  }
  *accepted = true;
  /* The owner's own save: the next power-up's hotspot, if one is ever needed, starts with a fresh allowance. */
  portal_rearm();
  atomic_store(&g_saved, true);
  no_store(req);
  return httpd_resp_send(req, k_done, HTTPD_RESP_USE_STRLEN);
}

static bool start_web(void) {
  static const httpd_uri_t save = {.uri = "/save", .method = HTTP_POST, .handler = on_save};
  static const httpd_uri_t any = {.uri = "/*", .method = HTTP_GET, .handler = on_get};
  httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
  /*
   * The web server never prints a request line, a header or a body at these levels. Its warnings can name a URI,
   * and a careless client could put what was typed into one, so they are off too.
   */
  esp_log_level_set("httpd", ESP_LOG_NONE);
  esp_log_level_set("httpd_uri", ESP_LOG_NONE);
  esp_log_level_set("httpd_parse", ESP_LOG_NONE);
  esp_log_level_set("httpd_txrx", ESP_LOG_NONE);
  esp_log_level_set("httpd_sess", ESP_LOG_NONE);
  cfg.stack_size = 6144;
  cfg.max_open_sockets = 4;
  cfg.max_uri_handlers = 2;
  cfg.lru_purge_enable = true;
  cfg.recv_wait_timeout = 5;
  cfg.send_wait_timeout = 5;
  cfg.uri_match_fn = httpd_uri_match_wildcard;
  if (httpd_start(&g_httpd, &cfg) != ESP_OK) return false;
  for (int e = 0; e < HTTPD_ERR_CODE_MAX; e++) {
    if (httpd_register_err_handler(g_httpd, (httpd_err_code_t)e, on_server_error) != ESP_OK) return false;
  }
  return httpd_register_uri_handler(g_httpd, &save) == ESP_OK && httpd_register_uri_handler(g_httpd, &any) == ESP_OK;
}

/* ---- the hotspot ---- */

static void hotspot_name(char *out, size_t cap) {
  uint8_t mac[6] = {0};
  /* The last two bytes of the address the kit broadcasts anyway: enough to tell two kits apart, and no secret. */
  (void)esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
  snprintf(out, cap, "YadaYada-Kit-%02X%02X", mac[4], mac[5]);
}

/*
 * The stored password, or, with `make` set, a new one. Only open_hotspot() passes `make`, straight after it has
 * itself started the radio: that is when the chip's generator has real entropy. Nothing else can cause a password
 * to be made.
 */
static bool hotspot_password(char *out, size_t cap, bool make) {
  uint8_t random[12];
  bool ok;
  if (store_get_ap_pass(out, cap) && yy_portal_ap_password_ok(out)) return true;
  yy_portal_wipe(out, cap);
  if (!make) return false;
  esp_fill_random(random, sizeof random);
  ok = yy_portal_ap_password(random, sizeof random, out, cap) && store_set_ap_pass(out);
  yy_portal_wipe(random, sizeof random);
  if (!ok) yy_portal_wipe(out, cap);
  return ok;
}

/*
 * One look for nearby networks, while the radio is up as a station and before the hotspot exists. The strongest
 * NETWORKS_MAX names, each once, go into the page's list. Their names are never logged. If the scan fails the list
 * is empty and the name is typed, as before.
 */
static void find_networks(void) {
  static wifi_ap_record_t found[NETWORKS_MAX];
  uint16_t count = NETWORKS_MAX;
  size_t at = 0u;
  uint16_t i;
  uint16_t k;
  g_networks[0] = '\0';
  if (esp_wifi_scan_start(NULL, true) != ESP_OK) return;
  if (esp_wifi_scan_get_ap_records(&count, found) != ESP_OK) {
    (void)esp_wifi_clear_ap_list();
    return;
  }
  if (count > NETWORKS_MAX) count = NETWORKS_MAX;
  /* Strongest first, as the driver returns them. */
  for (i = 0u; i < count; i++) {
    size_t len = strnlen((const char *)found[i].ssid, sizeof found[i].ssid);
    bool repeat = false;
    for (k = 0u; k < i && !repeat; k++) {
      repeat = strnlen((const char *)found[k].ssid, sizeof found[k].ssid) == len &&
               memcmp(found[k].ssid, found[i].ssid, len) == 0;
    }
    if (repeat || NETWORKS_BYTES - at < YY_PORTAL_OPTION_MAX) continue;
    at += yy_portal_ssid_option(found[i].ssid, len, g_networks + at, NETWORKS_BYTES - at);
  }
  ESP_LOGI(TAG, "%u nearby networks found for the setup page's list", (unsigned)count);
}

bool portal_label(char *name, size_t name_cap, char *pass, size_t pass_cap) {
  hotspot_name(name, name_cap);
  return hotspot_password(pass, pass_cap, false);
}

void portal_wifi_stored(void) { atomic_store(&g_wifi_set, true); }

static void shut(const char *why, bool for_good) {
  int64_t left;
  if (!atomic_exchange(&g_open, false)) return;
  /*
   * The radio first. Stopping the web server waits for a request in progress, and a client that feeds a body one
   * byte at a time could hold that up; with the hotspot gone such a request dies within its receive timeout. An
   * F-8b opening drops only the hotspot: the station beside it keeps trying the stored network.
   */
  if (atomic_load(&g_fallback)) {
    /*
     * Back to the station alone. Started again too: a failed opening may have left the radio stopped (it is
     * stopped while the access point is configured), and a stopped station could never rejoin the stored network.
     * Starting a radio that is already running changes nothing.
     */
    (void)esp_wifi_set_mode(WIFI_MODE_STA);
    (void)esp_wifi_start();
  } else {
    esp_wifi_stop();
  }
  atomic_store(&g_stations, 0);
  left = g_deadline_us - esp_timer_get_time();
  /* What is left goes back to the record that outlives a restart. Never during a save (that re-armed it). */
  if (!atomic_load(&g_saved)) {
    yy_allowance_note(&g_allow, left > 0 ? (uint32_t)(left / 1000000) : 0u, atomic_load(&g_refused), false);
  }
  /* The allowance is spent: shut for good, whatever the reason. */
  if (yy_allowance_spent(&g_allow, (uint32_t)CONFIG_YY_PORTAL_MINUTES * 60u, REFUSED_MAX)) for_good = true;
  if (for_good) g_closed_mark = CLOSED_MARK;
  ESP_LOGW(TAG, "setup hotspot closed: %s", why);
  if (g_httpd != NULL) {
    httpd_stop(g_httpd);
    g_httpd = NULL;
  }
  if (g_dns >= 0) {
    close(g_dns);
    g_dns = -1;
  }
}

/* Answers DNS, and watches for the three reasons to shut. */
static void portal_task(void *arg) {
  static const uint8_t ip[4] = {192, 168, 4, 1};
  static uint8_t in[DNS_PACKET_MAX];
  static uint8_t out[DNS_PACKET_MAX + 16];
  (void)arg;
  for (;;) {
    struct sockaddr_in from;
    socklen_t from_len = sizeof from;
    int n;
    if (atomic_load(&g_saved)) {
      /* Let the "Saved" page reach the phone, then close and restart onto the owner's Wi-Fi. */
      vTaskDelay(pdMS_TO_TICKS(1500));
      atomic_store(&g_open, false);
      esp_wifi_stop();
      ESP_LOGW(TAG, "setup hotspot closed: settings saved");
      /* Straight to the restart: nothing waits on the web server here. */
      esp_restart();
    }
    if (atomic_load(&g_wifi_set)) {
      shut("Wi-Fi was set on the console", false);
      break;
    }
    if (atomic_load(&g_forget_req)) {
      shut("the Wi-Fi was forgotten on the console", false);
      break;
    }
    if (atomic_exchange(&g_close_req, false)) {
      shut("the stored Wi-Fi is back", false);
      break;
    }
    if (esp_timer_get_time() >= g_deadline_us) {
      shut("time ran out. Take the power away and put it back to open it again", true);
      break;
    }
    if (atomic_load(&g_refused) >= REFUSED_MAX) {
      shut("too many refused forms. Take the power away and put it back to open it again", true);
      break;
    }
    if (!atomic_load(&g_saved)) {
      int64_t left = g_deadline_us - esp_timer_get_time();
      yy_allowance_note(&g_allow, left > 0 ? (uint32_t)(left / 1000000) : 0u, atomic_load(&g_refused), true);
    }
    /* The socket has a receive timeout, so the checks above run at least twice a second. */
    n = recvfrom(g_dns, in, sizeof in, 0, (struct sockaddr *)&from, &from_len);
    if (n > 0) {
      size_t reply = yy_portal_dns_answer(in, (size_t)n, ip, out, sizeof out);
      if (reply > 0u) (void)sendto(g_dns, out, reply, 0, (struct sockaddr *)&from, from_len);
    }
  }
  if (atomic_load(&g_saved)) {
    /*
     * A save was stored in the same moment the hotspot shut for another reason. The kit is set up: restart onto
     * the owner's Wi-Fi, as after any save, instead of sitting there with the radio off.
     */
    portal_rearm();
    ESP_LOGW(TAG, "settings were saved as the hotspot shut: restarting");
    vTaskDelay(pdMS_TO_TICKS(200));
    esp_restart();
  }
  atomic_store(&g_task_live, false);
  vTaskDelete(NULL);
}

static bool start_dns(void) {
  struct sockaddr_in addr;
  struct timeval timeout = {.tv_sec = 0, .tv_usec = 500000};
  g_dns = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  if (g_dns < 0) return false;
  memset(&addr, 0, sizeof addr);
  addr.sin_family = AF_INET;
  addr.sin_port = htons(53);
  /* The hotspot's own address: a DNS query from the home network gets no answer. */
  addr.sin_addr.s_addr = htonl(0xC0A80401u); /* 192.168.4.1 */
  if (bind(g_dns, (struct sockaddr *)&addr, sizeof addr) != 0 ||
      setsockopt(g_dns, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout) != 0) {
    close(g_dns);
    g_dns = -1;
    return false;
  }
  return true;
}

/* AP station events: phones joining and leaving the hotspot. */
static void on_ap_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
  (void)arg;
  (void)base;
  (void)data;
  if (id == WIFI_EVENT_AP_STACONNECTED) {
    atomic_fetch_add(&g_stations, 1);
  } else if (id == WIFI_EVENT_AP_STADISCONNECTED) {
    if (atomic_fetch_sub(&g_stations, 1) <= 0) atomic_store(&g_stations, 0);
  }
}

void portal_boot(void) {
  /*
   * A hotspot that timed out, or was shut for refused forms, stays shut through a restart command, a crash and a
   * watchdog reset. Only a power-up clears the mark. (After a brownout the mark may read as anything; anything
   * but the mark opens the hotspot, as a power-up would.)
   */
  bool power_on = esp_reset_reason() == ESP_RST_POWERON;
  if (power_on) g_closed_mark = 0u;
  yy_allowance_boot(&g_allow, power_on);
}

bool portal_spent(void) {
  return g_closed_mark == CLOSED_MARK || yy_allowance_spent(&g_allow, (uint32_t)CONFIG_YY_PORTAL_MINUTES * 60u, REFUSED_MAX);
}

void portal_rearm(void) {
  g_closed_mark = 0u;
  yy_allowance_rearm(&g_allow);
}

/*
 * Opens the hotspot. `fallback` false: at boot with no Wi-Fi stored, the radio not yet started, access point only.
 * True: F-8b, beside the running station (APSTA), which keeps trying the stored network.
 */
static bool open_hotspot(bool fallback) {
  wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
  wifi_config_t cfg;
  esp_netif_ip_info_t ip;
  store_settings stored;
  char name[33];
  char pass[YY_PORTAL_AP_PASS_LEN + 1u];
  bool ok;
  bool radio;
  uint32_t budget_s;

  if (atomic_load(&g_open)) return true;
  if (portal_spent()) {
    ESP_LOGW(TAG, "setup hotspot stays closed until the kit is powered off and on");
    return false;
  }
  /* With the settings partition unreadable, Wi-Fi must not try to use it, or it would not start at all. */
  if (store_unreadable()) init.nvs_enable = 0;
  /*
   * The page mode: Wi-Fi only whenever a Worker link is stored (src/wifi.c). Only flags are kept from this read. If
   * the settings cannot be read at all, a link may be there that this read missed: Wi-Fi only, so a failed read
   * can never offer a linked kit's host and token for replacement. The exception is a partition this build cannot
   * open at all (store_unreadable): there the save replaces every setting, so the page asks for the link too.
   */
  {
    bool read_ok = store_load_checked(&stored);
    /* Unreadable settings are replaced whole by the save, so that page asks for the link too (store.c). */
    atomic_store(&g_wifi_only,
                 !store_unreadable() && yy_wifi_page_wifi_only_checked(read_ok, store_has_link(&stored)));
  }
  yy_portal_wipe(&stored, sizeof stored);
  atomic_store(&g_fallback, fallback);
  atomic_store(&g_close_req, false);
  atomic_store(&g_forget_req, false);
  atomic_store(&g_wifi_set, false);
  if (g_ap_netif == NULL) g_ap_netif = esp_netif_create_default_wifi_ap();
  if (g_ap_netif == NULL) {
    ESP_LOGE(TAG, "setup hotspot not opened: Wi-Fi did not start");
    return false;
  }
  if (!fallback && (esp_wifi_init(&init) != ESP_OK || esp_wifi_set_storage(WIFI_STORAGE_RAM) != ESP_OK)) {
    ESP_LOGE(TAG, "setup hotspot not opened: Wi-Fi did not start");
    return false;
  }
  if (!g_ap_events) {
    g_ap_events = esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_AP_STACONNECTED, on_ap_event, NULL) == ESP_OK &&
                  esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_AP_STADISCONNECTED, on_ap_event, NULL) == ESP_OK;
  }
  /*
   * The radio runs as a station first. It joins nothing and offers no network (at boot); in a fall-back it is the
   * station that was already running, not joined. That gives the random number generator its entropy before the
   * password is made, and means the hotspot never appears, even for a moment, with a default name or no password.
   * While it is up it looks once for nearby networks (an ordinary scan, a couple of seconds).
   */
  radio = fallback || (esp_wifi_set_mode(WIFI_MODE_STA) == ESP_OK && esp_wifi_start() == ESP_OK);
  /* Only with the radio really running is a password made. A stored one is used as it is. */
  ok = hotspot_password(pass, sizeof pass, radio);
  if (radio && ok) find_networks();
  /* The access point is configured with the radio stopped, so it starts with its own name and password. */
  (void)esp_wifi_stop();
  if (!ok) {
    yy_portal_wipe(pass, sizeof pass);
    ESP_LOGE(TAG, "setup hotspot not opened: no password could be made");
    if (fallback) (void)esp_wifi_start();
    return false;
  }
  hotspot_name(name, sizeof name);
  memset(&cfg, 0, sizeof cfg);
  memcpy(cfg.ap.ssid, name, strlen(name));
  cfg.ap.ssid_len = (uint8_t)strlen(name);
  memcpy(cfg.ap.password, pass, strlen(pass));
  yy_portal_wipe(pass, sizeof pass);
  cfg.ap.authmode = WIFI_AUTH_WPA2_PSK;
  cfg.ap.pmf_cfg.capable = true;
  /* Channel 1. In a fall-back the station shares the radio: see net.c on the channel. */
  cfg.ap.channel = 1;
  /* The owner's phone, and room for it to reconnect. */
  cfg.ap.max_connection = 2;
  atomic_store(&g_stations, 0);
  ok = esp_wifi_set_mode(fallback ? WIFI_MODE_APSTA : WIFI_MODE_AP) == ESP_OK &&
       esp_wifi_set_config(WIFI_IF_AP, &cfg) == ESP_OK && esp_wifi_start() == ESP_OK;
  yy_portal_wipe(&cfg, sizeof cfg);
  /* The page, the redirects and the DNS answers all name one address. Do not serve if it is not the kit's. */
  ok = ok && esp_netif_get_ip_info(g_ap_netif, &ip) == ESP_OK && ip.ip.addr == ESP_IP4TOADDR(192, 168, 4, 1);
  {
    /* What this power-up has left, through any restarts and crashes since it (src/wifi.c). */
    uint32_t refused_so_far = 0u;
    budget_s = 0u;
    yy_allowance_open(&g_allow, (uint32_t)CONFIG_YY_PORTAL_MINUTES * 60u, REFUSED_MAX, &budget_s, &refused_so_far);
    atomic_store(&g_refused, refused_so_far);
  }
  g_deadline_us = esp_timer_get_time() + (int64_t)budget_s * 1000000;
  atomic_store(&g_last_req_us, esp_timer_get_time());
  atomic_store(&g_open, true);
  atomic_store(&g_started, true);
  ok = ok && start_web() && start_dns();
  if (ok) {
    atomic_store(&g_task_live, true);
    ok = xTaskCreate(portal_task, "yy_portal", 4096, NULL, 4, NULL) == pdPASS;
    if (!ok) atomic_store(&g_task_live, false);
  }
  if (!ok) {
    shut("it could not be started", false);
    return false;
  }
  /* The name is public. The password is not printed here: `portal` on the USB console shows it. */
  ESP_LOGW(TAG, "setup hotspot \"%s\" is open for %u s (%s page)", name, (unsigned)budget_s,
           atomic_load(&g_wifi_only) ? "Wi-Fi-only" : "full setup");
  return true;
}

void portal_start(void) {
  if (atomic_load(&g_started)) return;
  ESP_LOGW(TAG, "no Wi-Fi set: opening the setup hotspot");
  (void)open_hotspot(false);
}

bool portal_open_fallback(void) { return open_hotspot(true); }

bool portal_refill(void) {
  if (atomic_load(&g_open)) return false;
  portal_rearm();
  return true;
}

void portal_close_fallback(void) {
  if (atomic_load(&g_open) && atomic_load(&g_fallback)) atomic_store(&g_close_req, true);
}

void portal_forget_wifi_and_restart(void) {
  store_settings after;
  bool erased = store_erase_wifi();
  bool read_ok;
  int waited_ms = 0;
  /*
   * An open hotspot is shut first, by its own task, and that task is let finish. Only then is the allowance
   * re-armed: a task still running could otherwise write its time back, or set the closed mark, after the re-arm.
   * Saves are refused from the moment of the request (closing()).
   */
  atomic_store(&g_forget_req, true);
  while (atomic_load(&g_task_live) && waited_ms < 5000) {
    vTaskDelay(pdMS_TO_TICKS(50));
    waited_ms += 50;
  }
  /* What is stored now decides what to say: an erase can fail part way, and a save could have landed meanwhile. */
  read_ok = store_load_checked(&after);
  if (!erased || yy_forget_result(read_ok, read_ok && store_has_wifi(&after)) != YY_FORGET_DONE) {
    ESP_LOGE(TAG, "the Wi-Fi may be only partly erased: check `status`, then run `wifi forget` again");
    atomic_store(&g_forget_req, false);
    return;
  }
  /* Like a power-up for the hotspot: a fresh allowance, opened at the next boot since no Wi-Fi is stored now. */
  portal_rearm();
  ESP_LOGW(TAG, "Wi-Fi forgotten (the Worker host and credential are kept): restarting into the setup hotspot");
  vTaskDelay(pdMS_TO_TICKS(100));
  esp_restart();
}

void portal_get_status(portal_status *out) {
  int64_t left = g_deadline_us - esp_timer_get_time();
  out->started = atomic_load(&g_started);
  out->open = atomic_load(&g_open);
  out->seconds_left = out->open && left > 0 ? (uint32_t)(left / 1000000) : 0u;
  out->refused = atomic_load(&g_refused);
  out->fallback = out->open && atomic_load(&g_fallback);
  out->wifi_only = atomic_load(&g_wifi_only);
  out->spent = portal_spent();
  out->ap_busy = out->open && (atomic_load(&g_stations) > 0 || atomic_load(&g_inflight) > 0);
  {
    int64_t quiet = esp_timer_get_time() - atomic_load(&g_last_req_us);
    out->ap_quiet_ms = atomic_load(&g_inflight) > 0 || quiet <= 0 ? 0u
                       : quiet / 1000 > (int64_t)UINT32_MAX ? UINT32_MAX
                                                            : (uint32_t)(quiet / 1000);
  }
}
