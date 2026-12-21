#include "yy_portal.h"

#include <string.h>

void yy_portal_wipe(void *mem, size_t len) {
  volatile unsigned char *p = (volatile unsigned char *)mem;
  if (mem == NULL) return;
  while (len-- > 0u) *p++ = 0u;
}

/* ---- the setup form ---- */

typedef enum field_id { F_SSID = 0, F_PASS, F_HOST, F_TOKEN, F_GENERATION, F_CODE, F_COUNT } field_id;

static const char *const k_names[F_COUNT] = {"ssid", "pass", "host", "token", "generation", "code"};
/* The longest decoded value each field may have. Generation: ten digits. Code: room for the space around a paste. */
#define CODE_FIELD_MAX (YY_PORTAL_CODE_MAX + 8u)
static const size_t k_max[F_COUNT] = {YY_PORTAL_SSID_MAX, YY_PORTAL_PASS_MAX, YY_PORTAL_HOST_MAX, YY_PORTAL_TOKEN_MAX,
                                      10u, CODE_FIELD_MAX};
static const yy_portal_result k_bad[F_COUNT] = {YY_PORTAL_BAD_SSID, YY_PORTAL_BAD_PASS, YY_PORTAL_BAD_HOST,
                                                YY_PORTAL_BAD_TOKEN, YY_PORTAL_BAD_GENERATION, YY_PORTAL_BAD_CODE};

static int hex_value(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

/*
 * Decodes one form value into `out` (room for `max` bytes and a terminator). Returns the decoded length, or
 * (size_t)-1 if it is malformed, holds a zero byte, or is longer than `max`.
 */
static size_t decode_value(const char *in, size_t len, char *out, size_t max) {
  size_t i = 0u;
  size_t n = 0u;
  while (i < len) {
    char c = in[i];
    if (c == '%') {
      int hi;
      int lo;
      if (len - i < 3u) return (size_t)-1;
      hi = hex_value(in[i + 1u]);
      lo = hex_value(in[i + 2u]);
      if (hi < 0 || lo < 0) return (size_t)-1;
      c = (char)(unsigned char)(hi * 16 + lo);
      i += 3u;
    } else {
      if (c == '+') c = ' ';
      i++;
    }
    /* A zero byte would cut the value short for everything that reads it afterwards. */
    if (c == '\0') return (size_t)-1;
    if (n >= max) return (size_t)-1;
    out[n++] = c;
  }
  out[n] = '\0';
  return n;
}

static bool printable(const char *s, size_t n, bool spaces) {
  size_t i;
  for (i = 0u; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c > 0x7eu || c < 0x20u) return false;
    if (c == 0x20u && !spaces) return false;
  }
  return true;
}

static bool ssid_ok(const char *s, size_t n) {
  size_t i;
  if (n == 0u || n > YY_PORTAL_SSID_MAX) return false;
  /* Network names may be UTF-8, so high bytes pass. Control characters do not. */
  for (i = 0u; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c < 0x20u || c == 0x7fu) return false;
  }
  return true;
}

static bool pass_ok(const char *s, size_t n) {
  size_t i;
  if (n == 0u) return true;
  if (n == 64u) {
    for (i = 0u; i < n; i++) {
      if (hex_value(s[i]) < 0) return false;
    }
    return true;
  }
  return n >= 8u && n <= 63u && printable(s, n, true);
}

static bool host_ok(const char *s, size_t n) {
  size_t i;
  size_t label = 0u;
  bool dot = false;
  if (n == 0u || n > YY_PORTAL_HOST_MAX) return false;
  for (i = 0u; i < n; i++) {
    char c = s[i];
    if (c == '.') {
      /* No empty label, and none that ends with a hyphen. */
      if (label == 0u || s[i - 1u] == '-') return false;
      label = 0u;
      dot = true;
      continue;
    }
    if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-')) return false;
    if (c == '-' && label == 0u) return false;
    if (++label > 63u) return false;
  }
  return dot && label > 0u && s[n - 1u] != '-';
}

static bool token_ok(const char *s, size_t n) {
  return n >= YY_PORTAL_TOKEN_MIN && n <= YY_PORTAL_TOKEN_MAX && printable(s, n, false);
}

static bool generation_ok(const char *s, size_t n, uint32_t *out) {
  uint64_t value = 0u;
  size_t i;
  if (n == 0u || n > 10u) return false;
  for (i = 0u; i < n; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
    value = value * 10u + (uint64_t)(s[i] - '0');
  }
  if (value == 0u || value > 0xffffffffu) return false;
  *out = (uint32_t)value;
  return true;
}

/*
 * What a paste brings along at either end of a code: space, tab, line ends, and the two invisible UTF-8 marks that
 * notes and chat apps add (a no-break space, C2 A0, and a byte-order mark, EF BB BF). Returns how many bytes of it
 * end at `n` (`at_end`) or start at 0, or 0 for none.
 */
static size_t padding(const char *s, size_t n, bool at_end) {
  const unsigned char *u = (const unsigned char *)s;
  if (n == 0u) return 0u;
  if (at_end) {
    if (u[n - 1u] == ' ' || u[n - 1u] == '\t' || u[n - 1u] == '\r' || u[n - 1u] == '\n') return 1u;
    if (n >= 2u && u[n - 2u] == 0xc2u && u[n - 1u] == 0xa0u) return 2u;
    if (n >= 3u && u[n - 3u] == 0xefu && u[n - 2u] == 0xbbu && u[n - 1u] == 0xbfu) return 3u;
    return 0u;
  }
  if (u[0] == ' ' || u[0] == '\t' || u[0] == '\r' || u[0] == '\n') return 1u;
  if (n >= 2u && u[0] == 0xc2u && u[1] == 0xa0u) return 2u;
  if (n >= 3u && u[0] == 0xefu && u[1] == 0xbbu && u[2] == 0xbfu) return 3u;
  return 0u;
}

/* The code with its padding dropped from both ends: `*code` moves to its first byte and its length is returned. */
static size_t trim_code(const char **code, size_t n) {
  size_t k;
  while ((k = padding(*code, n, true)) > 0u) n -= k;
  while ((k = padding(*code, n, false)) > 0u) {
    *code += k;
    n -= k;
  }
  return n;
}

/*
 * Splits a setup code into the form's host, token and generation. `code` is the trimmed field, `n` its length.
 * Returns false, with nothing the caller may keep, if it is not a setup code whose three parts each pass.
 */
static bool split_code(const char *code, size_t n, yy_portal_form *out) {
  const size_t prefix = sizeof YY_PORTAL_CODE_PREFIX - 1u;
  size_t host_end;
  size_t gen_end;
  size_t token_len;
  if (n > YY_PORTAL_CODE_MAX || n <= prefix || memcmp(code, YY_PORTAL_CODE_PREFIX, prefix) != 0) return false;
  host_end = prefix;
  while (host_end < n && code[host_end] != ':') host_end++;
  if (host_end == n) return false;
  gen_end = host_end + 1u;
  while (gen_end < n && code[gen_end] != ':') gen_end++;
  if (gen_end == n) return false;
  token_len = n - gen_end - 1u;
  if (!host_ok(code + prefix, host_end - prefix)) return false;
  if (!generation_ok(code + host_end + 1u, gen_end - host_end - 1u, &out->generation)) return false;
  if (!token_ok(code + gen_end + 1u, token_len)) return false;
  memcpy(out->host, code + prefix, host_end - prefix);
  out->host[host_end - prefix] = '\0';
  memcpy(out->token, code + gen_end + 1u, token_len);
  out->token[token_len] = '\0';
  return true;
}

static yy_portal_result parse(const char *body, size_t len, bool wifi_only, yy_portal_form *out, char generation[11],
                              char code[CODE_FIELD_MAX + 1u]) {
  /* Decoded values, each in a buffer of its field's size. `generation` and `code` are the caller's, wiped on every exit. */
  char *const dest[F_COUNT] = {out->ssid, out->pass, out->host, out->token, generation, code};
  size_t got[F_COUNT] = {0u, 0u, 0u, 0u, 0u, 0u};
  bool seen[F_COUNT] = {false, false, false, false, false, false};
  size_t at = 0u;
  yy_portal_result result = YY_PORTAL_OK;
  bool some;
  bool all;
  const char *code_at = code;
  size_t code_len;

  generation[0] = '\0';
  code[0] = '\0';
  if (len > YY_PORTAL_BODY_MAX) return YY_PORTAL_BAD_FORM;
  while (at < len) {
    size_t end = at;
    size_t eq;
    size_t f;
    size_t n;
    while (end < len && body[end] != '&') end++;
    eq = at;
    while (eq < end && body[eq] != '=') eq++;
    /* Every pair is name=value with a name this form has, once. */
    if (eq == end) return YY_PORTAL_BAD_FORM;
    for (f = 0u; f < F_COUNT; f++) {
      if (strlen(k_names[f]) == eq - at && memcmp(body + at, k_names[f], eq - at) == 0) break;
    }
    if (f == F_COUNT || seen[f]) return YY_PORTAL_BAD_FORM;
    /* A kit that is already linked takes the Wi-Fi fields only. Any link field at all, even an empty one, is not
       from its own page, and the whole form is refused before the value is even read. */
    if (wifi_only && f != F_SSID && f != F_PASS) return YY_PORTAL_LINK_REFUSED;
    seen[f] = true;
    n = decode_value(body + eq + 1u, end - eq - 1u, dest[f], k_max[f]);
    if (n == (size_t)-1) {
      result = k_bad[f];
      break;
    }
    got[f] = n;
    at = end < len ? end + 1u : end;
    /* A trailing '&' is not a field. */
    if (end < len && at == len) return YY_PORTAL_BAD_FORM;
  }
  if (result == YY_PORTAL_OK && !ssid_ok(out->ssid, got[F_SSID])) result = YY_PORTAL_BAD_SSID;
  if (result == YY_PORTAL_OK && !pass_ok(out->pass, got[F_PASS])) result = YY_PORTAL_BAD_PASS;
  some = got[F_HOST] > 0u || got[F_TOKEN] > 0u || got[F_GENERATION] > 0u;
  all = got[F_HOST] > 0u && got[F_TOKEN] > 0u && got[F_GENERATION] > 0u;
  /* A box holding nothing but padding is an empty box, so the three fields may still be used with it. */
  code_len = trim_code(&code_at, got[F_CODE]);
  if (result == YY_PORTAL_OK && code_len > 0u) {
    /* One way or the other: a code beside any of the three fields is refused, not merged. */
    if (some || !split_code(code_at, code_len, out)) {
      result = YY_PORTAL_BAD_CODE;
    } else {
      all = true;
    }
  } else if (result == YY_PORTAL_OK && some) {
    if (got[F_HOST] > 0u && !host_ok(out->host, got[F_HOST])) {
      result = YY_PORTAL_BAD_HOST;
    } else if (got[F_TOKEN] > 0u && !token_ok(out->token, got[F_TOKEN])) {
      result = YY_PORTAL_BAD_TOKEN;
    } else if (got[F_GENERATION] > 0u && !generation_ok(generation, got[F_GENERATION], &out->generation)) {
      result = YY_PORTAL_BAD_GENERATION;
    } else if (!all) {
      result = YY_PORTAL_PARTIAL_LINK;
    }
  }
  if (result == YY_PORTAL_OK) out->has_link = all;
  return result;
}

yy_portal_result yy_portal_parse_form(const char *body, size_t len, yy_portal_form *out) {
  return yy_portal_parse_form_mode(body, len, false, out);
}

yy_portal_result yy_portal_parse_form_mode(const char *body, size_t len, bool wifi_only, yy_portal_form *out) {
  yy_portal_result result;
  char generation[11];
  char code[CODE_FIELD_MAX + 1u];
  if (out == NULL) return YY_PORTAL_BAD_FORM;
  yy_portal_wipe(out, sizeof *out);
  if (body == NULL) return YY_PORTAL_BAD_FORM;
  result = parse(body, len, wifi_only, out, generation, code);
  yy_portal_wipe(generation, sizeof generation);
  yy_portal_wipe(code, sizeof code);
  if (result != YY_PORTAL_OK) yy_portal_wipe(out, sizeof *out);
  return result;
}

const char *yy_portal_result_text(yy_portal_result result) {
  switch (result) {
    case YY_PORTAL_OK:
      return "saved";
    case YY_PORTAL_BAD_SSID:
      return "the Wi-Fi name";
    case YY_PORTAL_BAD_PASS:
      return "the Wi-Fi password";
    case YY_PORTAL_BAD_HOST:
      return "the Worker host";
    case YY_PORTAL_BAD_TOKEN:
      return "the kit token";
    case YY_PORTAL_BAD_GENERATION:
      return "the credential generation";
    case YY_PORTAL_BAD_CODE:
      return "the setup code (paste it whole, and leave the three boxes under it empty)";
    case YY_PORTAL_PARTIAL_LINK:
      return "the Worker host, kit token and credential generation (give all three or none)";
    case YY_PORTAL_LINK_REFUSED:
      return "the form (this kit is already linked to its Worker: only the Wi-Fi can be changed here)";
    case YY_PORTAL_BAD_FORM:
    default:
      return "the form";
  }
}

/* ---- the hotspot password ---- */

/* Thirty-two characters, so five bits of a random byte pick one with no bias. No l, o, 0 or 1. */
static const char k_alphabet[] = "abcdefghijkmnpqrstuvwxyz23456789";

bool yy_portal_ap_password(const uint8_t *random, size_t random_len, char *out, size_t cap) {
  size_t i;
  size_t n = 0u;
  if (out == NULL || cap == 0u) return false;
  out[0] = '\0';
  if (random == NULL || random_len < 12u || cap < YY_PORTAL_AP_PASS_LEN + 1u) return false;
  for (i = 0u; i < 12u; i++) {
    if (i > 0u && i % 4u == 0u) out[n++] = '-';
    out[n++] = k_alphabet[random[i] & 31u];
  }
  out[n] = '\0';
  return true;
}

bool yy_portal_ap_password_ok(const char *pass) {
  size_t i;
  if (pass == NULL || strlen(pass) != YY_PORTAL_AP_PASS_LEN) return false;
  for (i = 0u; i < YY_PORTAL_AP_PASS_LEN; i++) {
    if (i % 5u == 4u) {
      if (pass[i] != '-') return false;
    } else if (strchr(k_alphabet, pass[i]) == NULL) {
      return false;
    }
  }
  return true;
}

/* ---- DNS ---- */

size_t yy_portal_dns_answer(const uint8_t *query, size_t len, const uint8_t ip[4], uint8_t *out, size_t cap) {
  size_t at = 12u;
  size_t name_len = 0u;
  size_t question_len;
  uint16_t qtype;
  uint16_t qclass;
  size_t n;
  bool answer;
  if (query == NULL || ip == NULL || out == NULL || len < 12u) return 0u;
  /* A standard query (QR 0, opcode 0), not truncated, with exactly one question and nothing else. */
  if ((query[2] & 0xfau) != 0u) return 0u;
  if (query[4] != 0u || query[5] != 1u) return 0u;
  if (query[6] != 0u || query[7] != 0u || query[8] != 0u || query[9] != 0u) return 0u;
  /* The name: plain labels, no compression pointers, 255 bytes at most, ending inside the packet. */
  for (;;) {
    uint8_t label;
    if (at >= len) return 0u;
    label = query[at];
    if (label == 0u) {
      at++;
      name_len++;
      break;
    }
    if (label > 63u) return 0u;
    if (len - at < (size_t)label + 1u) return 0u;
    at += (size_t)label + 1u;
    name_len += (size_t)label + 1u;
    if (name_len > 254u) return 0u;
  }
  if (len - at < 4u) return 0u;
  qtype = (uint16_t)((uint16_t)query[at] << 8 | query[at + 1u]);
  qclass = (uint16_t)((uint16_t)query[at + 2u] << 8 | query[at + 3u]);
  at += 4u;
  question_len = at - 12u;
  /* Additional records (EDNS) after the question are ignored and not copied. */
  answer = qtype == 1u && qclass == 1u;
  n = 12u + question_len + (answer ? 16u : 0u);
  if (cap < n) return 0u;
  out[0] = query[0];
  out[1] = query[1];
  /* A response, authoritative, recursion desired copied from the query, recursion available, no error. */
  out[2] = (uint8_t)(0x84u | (query[2] & 0x01u));
  out[3] = 0x80u;
  out[4] = 0u;
  out[5] = 1u;
  out[6] = 0u;
  out[7] = answer ? 1u : 0u;
  out[8] = 0u;
  out[9] = 0u;
  out[10] = 0u;
  out[11] = 0u;
  memcpy(out + 12u, query + 12u, question_len);
  if (answer) {
    uint8_t *a = out + 12u + question_len;
    /* The name is a pointer to the question. Type A, class IN, a short life, four bytes of address. */
    a[0] = 0xc0u;
    a[1] = 0x0cu;
    a[2] = 0u;
    a[3] = 1u;
    a[4] = 0u;
    a[5] = 1u;
    a[6] = 0u;
    a[7] = 0u;
    a[8] = 0u;
    a[9] = 10u;
    a[10] = 0u;
    a[11] = 4u;
    memcpy(a + 12u, ip, 4u);
  }
  return n;
}

/* ---- request headers ---- */

bool yy_portal_is_kit(const char *value, size_t len, const char *ip, bool origin) {
  static const char scheme[] = "http://";
  size_t ip_len;
  if (value == NULL || ip == NULL) return false;
  ip_len = strlen(ip);
  if (origin) {
    if (len < sizeof scheme - 1u || memcmp(value, scheme, sizeof scheme - 1u) != 0) return false;
    value += sizeof scheme - 1u;
    len -= sizeof scheme - 1u;
  }
  if (len < ip_len || memcmp(value, ip, ip_len) != 0) return false;
  value += ip_len;
  len -= ip_len;
  return len == 0u || (len == 3u && memcmp(value, ":80", 3u) == 0);
}

/* ---- nearby network names ---- */

/* Length of the UTF-8 sequence starting at s[0], or 0 if it is not a well-formed one within `len` bytes. */
static size_t utf8_sequence(const uint8_t *s, size_t len) {
  uint8_t c = s[0];
  size_t need;
  size_t i;
  uint32_t value;
  uint32_t least;
  if (c < 0x80u) return 1u;
  if (c >= 0xc2u && c <= 0xdfu) {
    need = 2u;
    value = c & 0x1fu;
    least = 0x80u;
  } else if (c >= 0xe0u && c <= 0xefu) {
    need = 3u;
    value = c & 0x0fu;
    least = 0x800u;
  } else if (c >= 0xf0u && c <= 0xf4u) {
    need = 4u;
    value = c & 0x07u;
    least = 0x10000u;
  } else {
    return 0u;
  }
  if (len < need) return 0u;
  for (i = 1u; i < need; i++) {
    if ((s[i] & 0xc0u) != 0x80u) return 0u;
    value = (value << 6) | (s[i] & 0x3fu);
  }
  /* No overlong forms, no surrogates, nothing past the end of Unicode. */
  if (value < least || value > 0x10ffffu || (value >= 0xd800u && value <= 0xdfffu)) return 0u;
  return need;
}

size_t yy_portal_ssid_option(const uint8_t *ssid, size_t len, char *out, size_t cap) {
  static const char open[] = "<option value=\"";
  static const char close[] = "\">";
  size_t n = 0u;
  size_t i = 0u;
  if (out == NULL || cap == 0u) return 0u;
  out[0] = '\0';
  if (ssid == NULL || len == 0u || len > YY_PORTAL_SSID_MAX || cap < YY_PORTAL_OPTION_MAX) return 0u;
  memcpy(out, open, sizeof open - 1u);
  n = sizeof open - 1u;
  while (i < len) {
    uint8_t c = ssid[i];
    const char *entity = NULL;
    size_t seq;
    if (c < 0x20u || c == 0x7fu) {
      out[0] = '\0';
      return 0u;
    }
    seq = utf8_sequence(ssid + i, len - i);
    if (seq == 0u) {
      out[0] = '\0';
      return 0u;
    }
    if (c == '&') entity = "&amp;";
    if (c == '<') entity = "&lt;";
    if (c == '>') entity = "&gt;";
    if (c == '"') entity = "&quot;";
    if (c == '\'') entity = "&#39;";
    if (entity != NULL) {
      size_t e = strlen(entity);
      memcpy(out + n, entity, e);
      n += e;
    } else {
      memcpy(out + n, ssid + i, seq);
      n += seq;
    }
    i += seq;
  }
  memcpy(out + n, close, sizeof close - 1u);
  n += sizeof close - 1u;
  out[n] = '\0';
  return n;
}
