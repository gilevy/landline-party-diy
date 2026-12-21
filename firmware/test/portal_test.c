/* Host test for the setup portal's input handling in src/portal.c. No radio, no sockets. */
#include "yy_portal.h"

#include <stdio.h>
#include <stdlib.h>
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

static uint32_t g_seed = 12345u;
static uint32_t rnd(uint32_t n) {
  g_seed = g_seed * 1103515245u + 12345u;
  return (g_seed >> 16) % n;
}

static bool all_zero(const void *mem, size_t len) {
  const unsigned char *p = (const unsigned char *)mem;
  size_t i;
  for (i = 0u; i < len; i++) {
    if (p[i] != 0u) return false;
  }
  return true;
}

/* Parses a C string. The body is copied to a heap block of its exact size, so a read past it is caught. */
static yy_portal_result parse(const char *body, yy_portal_form *out) {
  size_t len = strlen(body);
  char *exact = (char *)malloc(len > 0u ? len : 1u);
  yy_portal_result r;
  if (exact == NULL) abort();
  memcpy(exact, body, len);
  r = yy_portal_parse_form(exact, len, out);
  free(exact);
  /* Whatever was wrong, nothing of the form is left behind. */
  if (r != YY_PORTAL_OK) CHECK(all_zero(out, sizeof *out));
  return r;
}

static void repeat(char *out, char c, size_t n) {
  memset(out, c, n);
  out[n] = '\0';
}

static void test_a_good_form(void) {
  yy_portal_form f;
  CHECK(parse("ssid=Home+Net&pass=correct%20horse&host=kit.example.workers.dev&token=abcdefghijklmnop&generation=7",
              &f) == YY_PORTAL_OK);
  CHECK(strcmp(f.ssid, "Home Net") == 0 && strcmp(f.pass, "correct horse") == 0);
  CHECK(strcmp(f.host, "kit.example.workers.dev") == 0 && strcmp(f.token, "abcdefghijklmnop") == 0);
  CHECK(f.generation == 7u && f.has_link);
  /* Wi-Fi only: the link fields absent, or present and empty. Any order. */
  CHECK(parse("pass=12345678&ssid=a", &f) == YY_PORTAL_OK);
  CHECK(strcmp(f.ssid, "a") == 0 && !f.has_link && f.generation == 0u && f.host[0] == '\0');
  CHECK(parse("ssid=a&pass=&host=&token=&generation=", &f) == YY_PORTAL_OK);
  CHECK(!f.has_link && f.pass[0] == '\0');
  /* An open network has no password. A name may be UTF-8. */
  CHECK(parse("ssid=caf%C3%A9", &f) == YY_PORTAL_OK);
  CHECK(strcmp(f.ssid, "caf\xc3\xa9") == 0);
  CHECK(parse("ssid=a&generation=4294967295&host=a.b&token=0123456789abcdef", &f) == YY_PORTAL_OK);
  CHECK(f.generation == 4294967295u);
}

static void test_limits_on_every_field(void) {
  yy_portal_form f;
  static char body[4096];
  static char value[2048];
  /* Wi-Fi name: 1 to 32 bytes. */
  repeat(value, 'n', 32u);
  snprintf(body, sizeof body, "ssid=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_OK && strlen(f.ssid) == 32u);
  repeat(value, 'n', 33u);
  snprintf(body, sizeof body, "ssid=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("pass=12345678", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a%0Ab", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a%7Fb", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a%00b", &f) == YY_PORTAL_BAD_SSID);
  /* Wi-Fi password: empty, 8 to 63 printable, or 64 hex digits. */
  CHECK(parse("ssid=a&pass=1234567", &f) == YY_PORTAL_BAD_PASS);
  CHECK(parse("ssid=a&pass=12345678", &f) == YY_PORTAL_OK);
  repeat(value, 'p', 63u);
  snprintf(body, sizeof body, "ssid=a&pass=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_OK && strlen(f.pass) == 63u);
  repeat(value, 'p', 64u);
  snprintf(body, sizeof body, "ssid=a&pass=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_BAD_PASS);
  repeat(value, 'a', 64u);
  snprintf(body, sizeof body, "ssid=a&pass=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_OK && strlen(f.pass) == 64u);
  repeat(value, 'a', 65u);
  snprintf(body, sizeof body, "ssid=a&pass=%s", value);
  CHECK(parse(body, &f) == YY_PORTAL_BAD_PASS);
  CHECK(parse("ssid=a&pass=1234567%C3%A9", &f) == YY_PORTAL_BAD_PASS);
  CHECK(parse("ssid=a&pass=1234567%09", &f) == YY_PORTAL_BAD_PASS);
  /* Worker host: a bare name, 96 characters at most. */
  CHECK(parse("ssid=a&host=https%3A%2F%2Fa.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a.b%2Fpath&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=localhost&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a..b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=.a.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a.b.&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=-a.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a-.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a.b-&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a.b%3A443&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  CHECK(parse("ssid=a&host=a+b.c&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_BAD_HOST);
  repeat(value, 'h', 60u);
  snprintf(body, sizeof body, "ssid=a&host=%s.%s&token=0123456789abcdef&generation=1", value, "abcdefghijklmnopqrstuvwxyzabcdefghi");
  CHECK(parse(body, &f) == YY_PORTAL_OK && strlen(f.host) == 96u);
  snprintf(body, sizeof body, "ssid=a&host=%s.%s&token=0123456789abcdef&generation=1", value, "abcdefghijklmnopqrstuvwxyzabcdefghij");
  CHECK(parse(body, &f) == YY_PORTAL_BAD_HOST);
  repeat(value, 'h', 64u);
  snprintf(body, sizeof body, "ssid=a&host=%s.b&token=0123456789abcdef&generation=1", value);
  CHECK(parse(body, &f) == YY_PORTAL_BAD_HOST);
  /* Kit token: 16 to 256 printable characters, no spaces. */
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcde&generation=1", &f) == YY_PORTAL_BAD_TOKEN);
  CHECK(parse("ssid=a&host=a.b&token=0123456789+abcdef&generation=1", &f) == YY_PORTAL_BAD_TOKEN);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef%0D%0AX-Evil%3A1&generation=1", &f) == YY_PORTAL_BAD_TOKEN);
  repeat(value, 't', 256u);
  snprintf(body, sizeof body, "ssid=a&host=a.b&token=%s&generation=1", value);
  CHECK(parse(body, &f) == YY_PORTAL_OK && strlen(f.token) == 256u);
  repeat(value, 't', 257u);
  snprintf(body, sizeof body, "ssid=a&host=a.b&token=%s&generation=1", value);
  CHECK(parse(body, &f) == YY_PORTAL_BAD_TOKEN);
  /* Generation: digits only, 1 to 2^32 - 1. */
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=0", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=4294967296", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=99999999999", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=-1", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=%2B1", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=1e3", &f) == YY_PORTAL_BAD_GENERATION);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef&generation=+1", &f) == YY_PORTAL_BAD_GENERATION);
  /* All three link fields, or none. */
  CHECK(parse("ssid=a&host=a.b", &f) == YY_PORTAL_PARTIAL_LINK);
  CHECK(parse("ssid=a&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_PARTIAL_LINK);
  CHECK(parse("ssid=a&host=a.b&token=0123456789abcdef", &f) == YY_PORTAL_PARTIAL_LINK);
}

static void test_setup_code(void) {
  yy_portal_form f;
  char body[3000];
  char part[400];
  /* One piece of text gives the same three values as the three fields. */
  CHECK(parse("ssid=home&pass=password1&code=yy1%3Amy-worker.example.workers.dev%3A7%3A0123456789abcdef", &f) ==
        YY_PORTAL_OK);
  CHECK(f.has_link && f.generation == 7u && strcmp(f.host, "my-worker.example.workers.dev") == 0 &&
        strcmp(f.token, "0123456789abcdef") == 0 && strcmp(f.ssid, "home") == 0);
  /* Unencoded colons are form-legal too, and the token keeps any colons of its own. */
  CHECK(parse("ssid=a&code=yy1:a.b:4294967295:0123456789:abcdef:", &f) == YY_PORTAL_OK);
  CHECK(f.has_link && f.generation == 4294967295u && strcmp(f.host, "a.b") == 0 &&
        strcmp(f.token, "0123456789:abcdef:") == 0);
  /* Pasted text often brings space or a line end with it. Inside the code they are still refused. */
  CHECK(parse("ssid=a&code=+%09yy1:a.b:1:0123456789abcdef%0D%0A+", &f) == YY_PORTAL_OK);
  CHECK(f.has_link && strcmp(f.token, "0123456789abcdef") == 0);
  CHECK(parse("ssid=a&code=yy1:a.b:1:01234567+89abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:+1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  /* An empty code is no code: Wi-Fi only, or the three fields. */
  CHECK(parse("ssid=a&code=", &f) == YY_PORTAL_OK && !f.has_link);
  CHECK(parse("ssid=a&code=&host=a.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_OK && f.has_link);
  /* A code beside any of the three fields is refused, whichever comes first. */
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcdef&host=a.b", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&token=0123456789abcdef&code=yy1:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&generation=1&code=yy1:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcdef&code=yy1:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_FORM);
  /* A box with nothing but padding in it is an empty box. */
  CHECK(parse("ssid=a&code=+", &f) == YY_PORTAL_OK && !f.has_link);
  CHECK(parse("ssid=a&code=+%0D%0A%C2%A0%EF%BB%BF&host=a.b&token=0123456789abcdef&generation=1", &f) == YY_PORTAL_OK &&
        f.has_link && strcmp(f.host, "a.b") == 0);
  /* The invisible marks a notes or chat app adds are dropped at the ends, in any order, and refused inside. */
  CHECK(parse("ssid=a&code=%EF%BB%BF%C2%A0yy1:a.b:1:0123456789abcdef%C2%A0%EF%BB%BF%0A", &f) == YY_PORTAL_OK);
  CHECK(f.has_link && strcmp(f.host, "a.b") == 0 && strcmp(f.token, "0123456789abcdef") == 0);
  CHECK(parse("ssid=a&code=yy1:a.b:1:01234567%C2%A089abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b%C2%A0:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  /* Half a mark, or another control character, is not padding. */
  CHECK(parse("ssid=a&code=%A0yy1:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcdef%C2", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcdef%EF%BB", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=%0Byy1:a.b:1:0123456789abcdef%0C", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=%C2%A0&host=a.b", &f) == YY_PORTAL_PARTIAL_LINK);
  /* Shape. */
  CHECK(parse("ssid=a&code=yy1:", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy2:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=YY1:a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=a.b:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1::1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b::0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  /* Each part is under its own field's rule. */
  CHECK(parse("ssid=a&code=yy1:nodot:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b/c:1:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:0:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:4294967296:0123456789abcdef", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcde", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcde%7F", &f) == YY_PORTAL_BAD_CODE);
  CHECK(parse("ssid=a&code=yy1:a.b:1:0123456789abcde%00", &f) == YY_PORTAL_BAD_CODE);
  /* The longest code passes; one character more in any part does not. */
  {
    char host[YY_PORTAL_HOST_MAX + 2u];
    size_t i;
    for (i = 0u; i < YY_PORTAL_HOST_MAX; i++) host[i] = (i % 32u == 15u) ? '.' : 'h';
    host[YY_PORTAL_HOST_MAX] = '\0';
    repeat(part, 't', YY_PORTAL_TOKEN_MAX);
    snprintf(body, sizeof body, "ssid=a&code=yy1:%s:4294967295:%s", host, part);
    CHECK(parse(body, &f) == YY_PORTAL_OK && f.has_link && strlen(f.host) == YY_PORTAL_HOST_MAX &&
          strlen(f.token) == YY_PORTAL_TOKEN_MAX);
    snprintf(body, sizeof body, "ssid=a&code=yy1:%s:4294967295:%st", host, part);
    CHECK(parse(body, &f) == YY_PORTAL_BAD_CODE);
    snprintf(body, sizeof body, "ssid=a&code=yy1:h%s:4294967295:%s", host, part);
    CHECK(parse(body, &f) == YY_PORTAL_BAD_CODE);
    /* Space around the longest code still fits the field. */
    snprintf(body, sizeof body, "ssid=a&code=++++yy1:%s:4294967295:%s++++", host, part);
    CHECK(parse(body, &f) == YY_PORTAL_OK);
    snprintf(body, sizeof body, "ssid=a&code=+++++yy1:%s:4294967295:%s++++", host, part);
    CHECK(parse(body, &f) == YY_PORTAL_BAD_CODE);
  }
}

static void test_the_form_itself(void) {
  yy_portal_form f;
  static char body[4096];
  /* A field twice, a field the form does not have, a pair with no '=', stray separators. */
  CHECK(parse("ssid=a&ssid=b", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ssid=a&admin=1", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ssid=a&SSID=b", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ssid", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ssid=a&", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("&ssid=a", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ssid=a&&pass=12345678", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("=a", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("ss%69d=a", &f) == YY_PORTAL_BAD_FORM);
  /* A refusal after a field was already decoded leaves nothing of it behind either. */
  CHECK(parse("generation=1234567890&unknown=x", &f) == YY_PORTAL_BAD_FORM);
  CHECK(parse("token=0123456789abcdef&token=x", &f) == YY_PORTAL_BAD_FORM);
  /* Broken percent escapes are the field's fault. */
  CHECK(parse("ssid=a%", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a%4", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a%zz", &f) == YY_PORTAL_BAD_SSID);
  CHECK(parse("ssid=a&pass=%", &f) == YY_PORTAL_BAD_PASS);
  /* A second '=' belongs to the value. */
  CHECK(parse("ssid=a=b", &f) == YY_PORTAL_OK && strcmp(f.ssid, "a=b") == 0);
  /* The whole body has a limit of its own, whatever is in it. */
  memset(body, 'x', sizeof body);
  memcpy(body, "ssid=", 5u);
  CHECK(yy_portal_parse_form(body, YY_PORTAL_BODY_MAX + 1u, &f) == YY_PORTAL_BAD_FORM);
  CHECK(all_zero(&f, sizeof f));
  /* Every field at its limit, with every byte percent-encoded, fits inside it. */
  {
    size_t n = 0u;
    size_t i;
    n += (size_t)snprintf(body + n, sizeof body - n, "ssid=");
    for (i = 0u; i < 32u; i++) n += (size_t)snprintf(body + n, sizeof body - n, "%%6E");
    n += (size_t)snprintf(body + n, sizeof body - n, "&pass=");
    for (i = 0u; i < 63u; i++) n += (size_t)snprintf(body + n, sizeof body - n, "%%70");
    n += (size_t)snprintf(body + n, sizeof body - n, "&host=");
    for (i = 0u; i < 96u; i++) n += (size_t)snprintf(body + n, sizeof body - n, i == 50u ? "%%2E" : "%%68");
    n += (size_t)snprintf(body + n, sizeof body - n, "&token=");
    for (i = 0u; i < 256u; i++) n += (size_t)snprintf(body + n, sizeof body - n, "%%74");
    n += (size_t)snprintf(body + n, sizeof body - n, "&generation=4294967295");
    CHECK(n <= YY_PORTAL_BODY_MAX);
    CHECK(yy_portal_parse_form(body, n, &f) == YY_PORTAL_OK);
    CHECK(strlen(f.ssid) == 32u && strlen(f.pass) == 63u && strlen(f.host) == 96u && strlen(f.token) == 256u);
  }
  CHECK(yy_portal_parse_form(NULL, 5u, &f) == YY_PORTAL_BAD_FORM);
  CHECK(yy_portal_parse_form("ssid=a", 6u, NULL) == YY_PORTAL_BAD_FORM);
  /* The page names a field and never has a value to show. */
  {
    int r;
    for (r = 0; r <= (int)YY_PORTAL_PARTIAL_LINK; r++) {
      const char *text = yy_portal_result_text((yy_portal_result)r);
      CHECK(text != NULL && strlen(text) > 0u && strchr(text, '%') == NULL && strchr(text, '<') == NULL);
    }
    CHECK(yy_portal_result_text((yy_portal_result)99) != NULL);
  }
}

static void test_random_bodies(void) {
  static const char pieces[][24] = {"ssid=", "pass=", "host=", "token=", "generation=", "code=", "yy1:", ":", "&", "=", "%", "%0", "%00",
                                    "%41", "+", "a", "abcdefgh", ".", "-", "0123456789abcdef", "4294967295", "\x80",
                                    "\x01", " "};
  yy_portal_form f;
  unsigned i;
  unsigned ok = 0u;
  for (i = 0u; i < 200000u; i++) {
    char body[400];
    size_t n = 0u;
    unsigned parts = 1u + rnd(14u);
    unsigned p;
    char *exact;
    yy_portal_result r;
    for (p = 0u; p < parts; p++) {
      const char *piece = pieces[rnd((uint32_t)(sizeof pieces / sizeof pieces[0]))];
      size_t len = strlen(piece);
      if (rnd(40u) == 0u) {
        body[n++] = (char)rnd(256u);
        continue;
      }
      memcpy(body + n, piece, len);
      n += len;
    }
    exact = (char *)malloc(n);
    if (exact == NULL) abort();
    memcpy(exact, body, n);
    r = yy_portal_parse_form(exact, n, &f);
    free(exact);
    if (r == YY_PORTAL_OK) {
      ok++;
      /* What was accepted keeps every rule, whatever the input looked like. Checked here by other code than the
         parser's own. */
      {
        size_t k;
        size_t pl = strlen(f.pass);
        bool hex = pl == 64u;
        for (k = 0u; k < strlen(f.ssid); k++) CHECK((unsigned char)f.ssid[k] >= 0x20u && f.ssid[k] != 0x7f);
        for (k = 0u; k < pl; k++) {
          CHECK((unsigned char)f.pass[k] >= 0x20u && (unsigned char)f.pass[k] <= 0x7eu);
          if (strchr("0123456789abcdefABCDEF", f.pass[k]) == NULL) hex = false;
        }
        CHECK(pl <= 63u || hex);
        for (k = 0u; k < strlen(f.host); k++) {
          CHECK(strchr("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-", f.host[k]) != NULL);
        }
        if (f.has_link) {
          size_t hl = strlen(f.host);
          CHECK(hl <= 96u && f.host[0] != '.' && f.host[0] != '-' && f.host[hl - 1u] != '.' && f.host[hl - 1u] != '-');
          CHECK(strstr(f.host, "..") == NULL && strstr(f.host, ".-") == NULL && strstr(f.host, "-.") == NULL);
          CHECK(strlen(f.token) <= 256u);
        }
        for (k = 0u; k < strlen(f.token); k++) {
          CHECK((unsigned char)f.token[k] > 0x20u && (unsigned char)f.token[k] <= 0x7eu);
        }
      }
      CHECK(strlen(f.ssid) >= 1u && strlen(f.ssid) <= 32u);
      CHECK(strlen(f.pass) == 0u || (strlen(f.pass) >= 8u && strlen(f.pass) <= 64u));
      CHECK(f.has_link == (f.host[0] != '\0'));
      CHECK(f.has_link == (f.token[0] != '\0') && f.has_link == (f.generation != 0u));
      CHECK(!f.has_link || (strlen(f.token) >= 16u && strchr(f.host, '.') != NULL));
    } else {
      CHECK(all_zero(&f, sizeof f));
    }
  }
  /* The mix is not so hostile that nothing gets through. */
  CHECK(ok > 100u);
}

static void test_hotspot_password(void) {
  uint8_t random[12];
  char pass[YY_PORTAL_AP_PASS_LEN + 1u];
  char other[YY_PORTAL_AP_PASS_LEN + 1u];
  unsigned counts[128];
  unsigned i;
  unsigned k;
  memset(counts, 0, sizeof counts);
  for (i = 0u; i < 20000u; i++) {
    for (k = 0u; k < 12u; k++) random[k] = (uint8_t)rnd(256u);
    CHECK(yy_portal_ap_password(random, sizeof random, pass, sizeof pass));
    CHECK(strlen(pass) == YY_PORTAL_AP_PASS_LEN && pass[4] == '-' && pass[9] == '-');
    CHECK(yy_portal_ap_password_ok(pass));
    for (k = 0u; k < YY_PORTAL_AP_PASS_LEN; k++) {
      char c = pass[k];
      CHECK(c != 'l' && c != 'o' && c != '0' && c != '1' && (unsigned char)c < 128u);
      counts[(unsigned char)c]++;
    }
  }
  /* All 32 characters turn up, about equally often: 240000 picks, 7500 each. */
  {
    unsigned used = 0u;
    for (k = 0u; k < 128u; k++) {
      if (k == (unsigned)'-' || counts[k] == 0u) continue;
      used++;
      CHECK(counts[k] > 6800u && counts[k] < 8200u);
    }
    CHECK(used == 32u);
  }
  /* Different random bytes, different passwords: every byte matters. */
  memset(random, 0, sizeof random);
  CHECK(yy_portal_ap_password(random, sizeof random, pass, sizeof pass));
  for (k = 0u; k < 12u; k++) {
    random[k] = 1u;
    CHECK(yy_portal_ap_password(random, sizeof random, other, sizeof other));
    CHECK(strcmp(pass, other) != 0);
    random[k] = 0u;
  }
  /* Too little randomness or too little room gives nothing. */
  CHECK(!yy_portal_ap_password(random, 11u, pass, sizeof pass) && pass[0] == '\0');
  CHECK(!yy_portal_ap_password(random, sizeof random, pass, YY_PORTAL_AP_PASS_LEN) && pass[0] == '\0');
  CHECK(!yy_portal_ap_password(NULL, 12u, pass, sizeof pass));
  CHECK(!yy_portal_ap_password(random, 12u, NULL, 0u));
  /* A stored password of any other shape is not used. */
  CHECK(!yy_portal_ap_password_ok(NULL) && !yy_portal_ap_password_ok(""));
  CHECK(!yy_portal_ap_password_ok("password") && !yy_portal_ap_password_ok("abcd-efgh-ijk"));
  CHECK(!yy_portal_ap_password_ok("abcd-efgh-ijkl") && !yy_portal_ap_password_ok("abcdeefghhijkm"));
  CHECK(yy_portal_ap_password_ok("abcd-efgh-ijkm"));
}

static size_t dns_query(uint8_t *out, const char *name, uint16_t qtype, uint16_t qclass) {
  size_t n = 12u;
  const char *p = name;
  memset(out, 0, 12u);
  out[0] = 0xabu;
  out[1] = 0xcdu;
  out[2] = 0x01u;
  out[5] = 1u;
  while (*p != '\0') {
    const char *dot = strchr(p, '.');
    size_t len = dot != NULL ? (size_t)(dot - p) : strlen(p);
    out[n++] = (uint8_t)len;
    memcpy(out + n, p, len);
    n += len;
    p += len;
    if (*p == '.') p++;
  }
  out[n++] = 0u;
  out[n++] = (uint8_t)(qtype >> 8);
  out[n++] = (uint8_t)qtype;
  out[n++] = (uint8_t)(qclass >> 8);
  out[n++] = (uint8_t)qclass;
  return n;
}

static void test_dns(void) {
  static const uint8_t ip[4] = {192u, 168u, 4u, 1u};
  uint8_t q[600];
  uint8_t a[600];
  size_t qn;
  size_t an;
  unsigned i;
  qn = dns_query(q, "captive.apple.com", 1u, 1u);
  an = yy_portal_dns_answer(q, qn, ip, a, sizeof a);
  CHECK(an == qn + 16u);
  CHECK(a[0] == 0xabu && a[1] == 0xcdu && (a[2] & 0x80u) != 0u && (a[3] & 0x0fu) == 0u);
  CHECK(a[5] == 1u && a[7] == 1u);
  CHECK(memcmp(a + 12u, q + 12u, qn - 12u) == 0);
  CHECK(a[qn] == 0xc0u && a[qn + 1u] == 0x0cu && a[qn + 3u] == 1u && a[qn + 11u] == 4u);
  CHECK(memcmp(a + qn + 12u, ip, 4u) == 0);
  /* Any other record type, and any other class, gets "no such record": no address is made up for it. */
  qn = dns_query(q, "example.com", 28u, 1u);
  an = yy_portal_dns_answer(q, qn, ip, a, sizeof a);
  CHECK(an == qn && a[7] == 0u);
  qn = dns_query(q, "example.com", 1u, 3u);
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == qn);
  /* Extra records after the question (EDNS) are ignored and not copied. */
  qn = dns_query(q, "example.com", 1u, 1u);
  memset(q + qn, 0x55, 11u);
  an = yy_portal_dns_answer(q, qn + 11u, ip, a, sizeof a);
  CHECK(an == qn + 16u);
  /* Not answered at all: a response, another opcode, a truncated one, no question, two questions. */
  qn = dns_query(q, "example.com", 1u, 1u);
  q[2] = 0x81u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[2] = 0x29u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[2] = 0x03u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[2] = 0x01u;
  q[5] = 0u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[5] = 2u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[5] = 1u;
  q[7] = 1u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[7] = 0u;
  /* A compression pointer, a label that runs past the end, a name with no end, a cut-off question. */
  q[12] = 0xc0u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  q[12] = 63u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  qn = dns_query(q, "example.com", 1u, 1u);
  for (i = 0u; i < qn; i++) CHECK(yy_portal_dns_answer(q, i, ip, a, sizeof a) == 0u);
  /* A name longer than DNS allows. */
  memset(q, 0, 12u);
  q[5] = 1u;
  qn = 12u;
  for (i = 0u; i < 5u; i++) {
    q[qn++] = 63u;
    memset(q + qn, 'a', 63u);
    qn += 63u;
  }
  q[qn++] = 0u;
  q[qn++] = 0u;
  q[qn++] = 1u;
  q[qn++] = 0u;
  q[qn++] = 1u;
  CHECK(yy_portal_dns_answer(q, qn, ip, a, sizeof a) == 0u);
  /* No room for the reply. */
  qn = dns_query(q, "example.com", 1u, 1u);
  CHECK(yy_portal_dns_answer(q, qn, ip, a, qn + 15u) == 0u);
  CHECK(yy_portal_dns_answer(q, qn, ip, a, qn + 16u) == qn + 16u);
  CHECK(yy_portal_dns_answer(NULL, qn, ip, a, sizeof a) == 0u);
  CHECK(yy_portal_dns_answer(q, qn, NULL, a, sizeof a) == 0u);
  CHECK(yy_portal_dns_answer(q, qn, ip, NULL, 0u) == 0u);
  /* Random packets, in blocks of their exact size: never a read or write out of bounds, never an oversized reply. */
  for (i = 0u; i < 300000u; i++) {
    size_t len = rnd(80u);
    size_t cap = rnd(120u);
    uint8_t *in = (uint8_t *)malloc(len > 0u ? len : 1u);
    uint8_t *out = (uint8_t *)malloc(cap > 0u ? cap : 1u);
    size_t k;
    size_t n;
    if (in == NULL || out == NULL) abort();
    for (k = 0u; k < len; k++) in[k] = (uint8_t)rnd(256u);
    /* Half of them start as something close to a real query. */
    if (len >= 12u && rnd(2u) == 0u) {
      in[2] = 0x01u;
      in[3] = 0u;
      in[4] = 0u;
      in[5] = 1u;
      memset(in + 6u, 0, 6u);
      for (k = 12u; k < len; k++) in[k] = (uint8_t)rnd(8u);
    }
    n = yy_portal_dns_answer(in, len, ip, out, cap);
    CHECK(n <= cap && n <= len + 16u);
    free(in);
    free(out);
  }
  /* Random well-formed questions are all answered, and an A question always with the kit's address. */
  for (i = 0u; i < 20000u; i++) {
    char name[80];
    size_t nn = 0u;
    unsigned labels = 1u + rnd(4u);
    unsigned l;
    uint16_t qtype = rnd(2u) == 0u ? 1u : (uint16_t)(2u + rnd(60u));
    for (l = 0u; l < labels; l++) {
      unsigned len = 1u + rnd(12u);
      unsigned k;
      if (l > 0u) name[nn++] = '.';
      for (k = 0u; k < len; k++) name[nn++] = (char)('a' + rnd(26u));
    }
    name[nn] = '\0';
    qn = dns_query(q, name, qtype, 1u);
    q[0] = (uint8_t)rnd(256u);
    q[1] = (uint8_t)rnd(256u);
    an = yy_portal_dns_answer(q, qn, ip, a, sizeof a);
    CHECK(an == qn + (qtype == 1u ? 16u : 0u));
    CHECK(a[0] == q[0] && a[1] == q[1] && (a[2] & 0x80u) != 0u && a[7] == (qtype == 1u ? 1u : 0u));
    CHECK(memcmp(a + 12u, q + 12u, qn - 12u) == 0);
    if (qtype == 1u) CHECK(memcmp(a + an - 4u, ip, 4u) == 0);
  }
}

static void test_headers(void) {
  const char *ip = "192.168.4.1";
  CHECK(yy_portal_is_kit("192.168.4.1", 11u, ip, false));
  CHECK(yy_portal_is_kit("192.168.4.1:80", 14u, ip, false));
  CHECK(!yy_portal_is_kit("192.168.4.10", 12u, ip, false));
  CHECK(!yy_portal_is_kit("192.168.4.1:8080", 16u, ip, false));
  CHECK(!yy_portal_is_kit("192.168.4.1.evil.example", 24u, ip, false));
  CHECK(!yy_portal_is_kit("captive.apple.com", 17u, ip, false));
  CHECK(!yy_portal_is_kit("", 0u, ip, false));
  CHECK(!yy_portal_is_kit("192.168.4.", 10u, ip, false));
  CHECK(yy_portal_is_kit("http://192.168.4.1", 18u, ip, true));
  CHECK(yy_portal_is_kit("http://192.168.4.1:80", 21u, ip, true));
  CHECK(!yy_portal_is_kit("https://192.168.4.1", 19u, ip, true));
  CHECK(!yy_portal_is_kit("http://evil.example", 19u, ip, true));
  CHECK(!yy_portal_is_kit("http://192.168.4.1.evil.example", 31u, ip, true));
  CHECK(!yy_portal_is_kit("192.168.4.1", 11u, ip, true));
  CHECK(!yy_portal_is_kit("null", 4u, ip, true));
  CHECK(!yy_portal_is_kit(NULL, 0u, ip, false) && !yy_portal_is_kit("x", 1u, NULL, false));
}

static size_t option(const char *name, char *out) {
  return yy_portal_ssid_option((const uint8_t *)name, strlen(name), out, YY_PORTAL_OPTION_MAX);
}

static void test_network_names(void) {
  char out[YY_PORTAL_OPTION_MAX];
  char name[40];
  unsigned i;
  unsigned kept = 0u;
  CHECK(option("Home Net", out) == strlen("<option value=\"Home Net\">"));
  CHECK(strcmp(out, "<option value=\"Home Net\">") == 0);
  /* Every character that means something to HTML is replaced. */
  CHECK(option("a&b<c>d\"e'f", out) > 0u);
  CHECK(strcmp(out, "<option value=\"a&amp;b&lt;c&gt;d&quot;e&#39;f\">") == 0);
  CHECK(option("\"><script>alert(1)</script>", out) > 0u);
  CHECK(strstr(out, "<script") == NULL && strstr(out, "\"><") == NULL);
  CHECK(strcmp(out, "<option value=\"&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;\">") == 0);
  /* UTF-8 passes as it is. */
  CHECK(option("caf\xc3\xa9 \xf0\x9f\x8f\xa0", out) > 0u);
  CHECK(strcmp(out, "<option value=\"caf\xc3\xa9 \xf0\x9f\x8f\xa0\">") == 0);
  /* Left out: empty (a hidden network), too long, control characters, bytes that are not UTF-8. */
  CHECK(option("", out) == 0u && out[0] == '\0');
  memset(name, 'n', 33u);
  name[33] = '\0';
  CHECK(option(name, out) == 0u && out[0] == '\0');
  CHECK(option("a\nb", out) == 0u && out[0] == '\0');
  CHECK(option("a\x7f", out) == 0u);
  CHECK(yy_portal_ssid_option((const uint8_t *)"a\0b", 3u, out, sizeof out) == 0u);
  CHECK(option("a\xff", out) == 0u);
  CHECK(option("a\xc3", out) == 0u);
  CHECK(option("\xc0\xaf", out) == 0u);
  CHECK(option("\xe0\x80\xaf", out) == 0u);
  CHECK(option("\xed\xa0\x80", out) == 0u);
  CHECK(option("\xf4\x90\x80\x80", out) == 0u);
  CHECK(option("\x80", out) == 0u);
  /* The longest name of the most expensive characters fits the stated size, and one byte less does not. */
  memset(name, '"', 32u);
  name[32] = '\0';
  CHECK(option(name, out) == YY_PORTAL_OPTION_MAX - 1u);
  CHECK(yy_portal_ssid_option((const uint8_t *)name, 32u, out, YY_PORTAL_OPTION_MAX - 1u) == 0u);
  CHECK(yy_portal_ssid_option(NULL, 3u, out, sizeof out) == 0u);
  CHECK(yy_portal_ssid_option((const uint8_t *)"a", 1u, NULL, 0u) == 0u);
  /*
   * Random names, in blocks of their exact size. Whatever comes out is the fixed wrapper around text with no
   * character left that could end the attribute or start a tag, and every '&' in it begins one of the five
   * entities.
   */
  for (i = 0u; i < 300000u; i++) {
    size_t len = rnd(36u);
    uint8_t *in = (uint8_t *)malloc(len > 0u ? len : 1u);
    char *o = (char *)malloc(YY_PORTAL_OPTION_MAX);
    size_t k;
    size_t n;
    unsigned mode = rnd(3u);
    if (in == NULL || o == NULL) abort();
    for (k = 0u; k < len; k++) {
      in[k] = mode == 0u ? (uint8_t)rnd(256u) : mode == 1u ? (uint8_t)(0x20u + rnd(0x5fu)) : (uint8_t)"<>&\"'ab"[rnd(7u)];
    }
    n = yy_portal_ssid_option(in, len, o, YY_PORTAL_OPTION_MAX);
    CHECK(n < YY_PORTAL_OPTION_MAX && strlen(o) == n);
    if (n > 0u) {
      const char *body = o + 15;
      size_t body_len = n - 17u;
      kept++;
      CHECK(memcmp(o, "<option value=\"", 15u) == 0 && memcmp(o + n - 2u, "\">", 2u) == 0);
      for (k = 0u; k < body_len; k++) {
        char c = body[k];
        CHECK(c != '<' && c != '>' && c != '"' && c != '\'' && (unsigned char)c >= 0x20u && c != 0x7f);
        if (c == '&') {
          CHECK(strncmp(body + k, "&amp;", 5u) == 0 || strncmp(body + k, "&lt;", 4u) == 0 ||
                strncmp(body + k, "&gt;", 4u) == 0 || strncmp(body + k, "&quot;", 6u) == 0 ||
                strncmp(body + k, "&#39;", 5u) == 0);
        }
      }
    }
    free(in);
    free(o);
  }
  CHECK(kept > 50000u);
}

static void test_wipe(void) {
  char secret[40];
  memset(secret, 'S', sizeof secret);
  yy_portal_wipe(secret + 4, 30u);
  CHECK(all_zero(secret + 4, 30u) && secret[3] == 'S' && secret[34] == 'S');
  yy_portal_wipe(NULL, 10u);
}

int main(void) {
  test_a_good_form();
  test_limits_on_every_field();
  test_setup_code();
  test_the_form_itself();
  test_random_bodies();
  test_hotspot_password();
  test_dns();
  test_headers();
  test_network_names();
  test_wipe();
  printf("portal_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
