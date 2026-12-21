#ifndef YY_PORTAL_H
#define YY_PORTAL_H

/*
 * The parts of the Wi-Fi setup portal that take bytes from strangers, kept free of the platform so they can be
 * tested on the host under the sanitizers: the setup form, the DNS answer that sends every name to the kit, and
 * the hotspot password.
 *
 * Rules, from Security's review of the plan:
 *   - Every field has a length limit and a character rule, checked here before anything is stored. A form that
 *     breaks any of them is refused whole and nothing of it is kept.
 *   - Nothing here echoes a typed value back or logs one. The one thing from outside that reaches the page is the
 *     names of nearby networks, escaped by yy_portal_ssid_option. The result of parsing is a code that names a field, never its
 *     content. On any failure the output is wiped.
 *   - The hotspot password comes from the chip's random number generator, one per kit. Nothing in this repository
 *     goes into it.
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define YY_PORTAL_SSID_MAX 32u
#define YY_PORTAL_PASS_MAX 64u
#define YY_PORTAL_HOST_MAX 96u
#define YY_PORTAL_TOKEN_MIN 16u
#define YY_PORTAL_TOKEN_MAX 256u
/*
 * The setup code: the Worker host, the credential generation and the kit token in one piece of text, so that the
 * owner copies one thing and not three. "yy1:" HOST ":" GENERATION ":" TOKEN, each part under the same rule as
 * its own field. The token comes last because it is the only part that may hold a colon.
 */
#define YY_PORTAL_CODE_PREFIX "yy1:"
#define YY_PORTAL_CODE_MAX (4u + YY_PORTAL_HOST_MAX + 1u + 10u + 1u + YY_PORTAL_TOKEN_MAX)
/*
 * The longest form body accepted. A real setup code form, its colons encoded, is under 900 bytes, and the
 * three-field form at most about 1200. A form can still pass and not fit: a code box filled with pasted no-break
 * spaces counts as empty but encodes to six bytes each. Such a form is refused as YY_PORTAL_BAD_FORM.
 */
#define YY_PORTAL_BODY_MAX 2048u

typedef struct yy_portal_form {
  char ssid[YY_PORTAL_SSID_MAX + 1u];
  char pass[YY_PORTAL_PASS_MAX + 1u];
  /*
   * The Worker host and the kit credential: all three given, or all three left empty (Wi-Fi only). They come
   * from the three fields or from the setup code, never both.
   */
  char host[YY_PORTAL_HOST_MAX + 1u];
  char token[YY_PORTAL_TOKEN_MAX + 1u];
  uint32_t generation;
  bool has_link;
} yy_portal_form;

typedef enum yy_portal_result {
  YY_PORTAL_OK = 0,
  /* Too long, not form-encoded, a field twice, or a field this form does not have. */
  YY_PORTAL_BAD_FORM,
  YY_PORTAL_BAD_SSID,
  YY_PORTAL_BAD_PASS,
  YY_PORTAL_BAD_HOST,
  YY_PORTAL_BAD_TOKEN,
  YY_PORTAL_BAD_GENERATION,
  /* A setup code that is not "yy1:host:generation:token", or one given together with any of those three fields. */
  YY_PORTAL_BAD_CODE,
  /* Some but not all of host, token and generation. */
  YY_PORTAL_PARTIAL_LINK,
  /* A Wi-Fi-only form (the kit is already linked) that carries a code, host, token or generation field. */
  YY_PORTAL_LINK_REFUSED
} yy_portal_result;

/*
 * Reads an application/x-www-form-urlencoded body with the fields ssid, pass, code, host, token and generation.
 *   ssid        1 to 32 bytes, no control characters.
 *   pass        empty (an open network), 8 to 63 printable ASCII characters, or exactly 64 hex digits.
 *   host        a bare host name of at most 96 characters: letters, digits, dots and hyphens, with at least one dot.
 *   token       16 to 256 printable ASCII characters, no spaces.
 *   generation  decimal digits only, 1 to 4294967295.
 *   code        the setup code above, in place of host, token and generation. Spaces, tabs, line ends, no-break spaces
 *               and byte-order marks around it are dropped, since it is pasted. Its parts are checked exactly as the three fields are.
 * `body` need not be terminated. On anything but YY_PORTAL_OK, `out` is all zeros.
 */
yy_portal_result yy_portal_parse_form(const char *body, size_t len, yy_portal_form *out);
/*
 * The same, for the page a kit serves when it is already linked to its Worker (yy_wifi_page_wifi_only): with
 * `wifi_only` true only ssid and pass may appear. A code, host, token or generation field, even an empty one, makes
 * it YY_PORTAL_LINK_REFUSED, so `has_link` is always false and the stored link is never touched.
 */
yy_portal_result yy_portal_parse_form_mode(const char *body, size_t len, bool wifi_only, yy_portal_form *out);

/* A short name for the field a result points at, for the page shown to the person. Never a value. */
const char *yy_portal_result_text(yy_portal_result result);

/* Overwrites a form, or any buffer that held one, in a way the compiler may not remove. */
void yy_portal_wipe(void *mem, size_t len);

/*
 * The hotspot password: twelve characters from 32 that cannot be misread (no l, o, 0 or 1), in three groups of
 * four, from twelve random bytes. Sixty bits. `out` must hold YY_PORTAL_AP_PASS_LEN + 1 bytes. Returns false, and
 * writes nothing usable, if `random_len` is under twelve or `cap` is too small.
 */
#define YY_PORTAL_AP_PASS_LEN 14u
bool yy_portal_ap_password(const uint8_t *random, size_t random_len, char *out, size_t cap);
/* Whether a stored hotspot password has the shape above. Anything else is thrown away and made again. */
bool yy_portal_ap_password_ok(const char *pass);

/*
 * Answers a DNS query so that every name leads to the kit, which is what makes a phone open the setup page by
 * itself. Takes one question, of any name. An A question gets `ip`; any other type gets an empty answer. Returns
 * the length of the reply written to `out`, or 0 when the packet is not a plain query this will answer (it is then
 * dropped, with no reply).
 */
size_t yy_portal_dns_answer(const uint8_t *query, size_t len, const uint8_t ip[4], uint8_t *out, size_t cap);

/*
 * Whether a Host or Origin header names the kit itself. `value` is the header's content, `len` its length, `ip`
 * the kit's address as text ("192.168.4.1"). With `origin` true the value must be "http://" followed by that
 * address; otherwise the address alone. An optional ":80" is allowed in both.
 */
bool yy_portal_is_kit(const char *value, size_t len, const char *ip, bool origin);

/*
 * One entry for the page's list of nearby networks: `<option value="NAME">`. A network's name is chosen by
 * whoever set it up, so it is a stranger's text going into the kit's own page. The name is written with every
 * character that means something to HTML replaced (& < > " '), and is left out altogether if it is empty, longer
 * than 32 bytes, holds a control character, or is not valid UTF-8 (the page is). Returns the length written, not
 * counting the terminator, or 0 if the name is left out or `cap` is too small; `out` is then an empty string.
 * YY_PORTAL_OPTION_MAX is room for the longest entry.
 */
#define YY_PORTAL_OPTION_MAX (15u + 32u * 6u + 2u + 1u)
size_t yy_portal_ssid_option(const uint8_t *ssid, size_t len, char *out, size_t cap);

#endif
