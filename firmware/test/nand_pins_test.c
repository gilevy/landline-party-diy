/*
 * Host check that the device sources never touch the SPI NAND pins of the rc22d (GPIO38, 40, 41, 42, 47; SD on
 * rc15) or the other pins the pin map keeps off limits (35-37 octal PSRAM, 45-46 straps, 48), with one exception:
 * GPIO39's internal pull-up is switched off, once, in board.c, and nothing else is done to it. Also: no SPI bus
 * is ever set up, and no eFuse is ever written. See docs/BOARD-RC22D.md.
 *
 * It reads the files named on the command line as text, with comments taken out, and looks for:
 *   - a GPIO_NUM_<n> token for a forbidden pin;
 *   - a forbidden pin number as an argument of any call whose name starts with "gpio" or "rtc_gpio", or in a
 *     "1ULL << n" or BIT(n) mask;
 *   - a Kconfig YY_PIN_* default, or an sdkconfig.defaults GPIO setting, that is a forbidden pin;
 *   - spi_bus_initialize, spi_bus_add_device or any esp_efuse_write / esp_efuse_burn call.
 * A text scan, not a compiler: it is a tripwire for the obvious ways to break the rule, and it checks itself on
 * built-in samples first so that it cannot pass by matching nothing.
 */
#include "yy_pinguard.h"

#include <ctype.h>
#include <stdbool.h>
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

static bool forbidden(long n) { return (n >= 35 && n <= 42) || (n >= 45 && n <= 48); }

/* Comments out, so the explanations may name the pins. String literals are kept: a pin in one is not a write. */
static void strip_comments(char *s, bool hash_comments) {
  char *r = s;
  char *w = s;
  while (*r != '\0') {
    if (!hash_comments && r[0] == '/' && r[1] == '*') {
      r += 2;
      while (*r != '\0' && !(r[0] == '*' && r[1] == '/')) {
        if (*r == '\n') *w++ = '\n';
        r++;
      }
      if (*r != '\0') r += 2;
      *w++ = ' ';
    } else if ((!hash_comments && r[0] == '/' && r[1] == '/') || (hash_comments && r[0] == '#')) {
      while (*r != '\0' && *r != '\n') r++;
    } else {
      *w++ = *r++;
    }
  }
  *w = '\0';
}

static bool ident_char(char c) { return isalnum((unsigned char)c) || c == '_'; }

/* A whole decimal literal at `p` (with an optional u/U/l/L suffix), and nothing more of an identifier after it. */
static bool literal_at(const char *p, long *out) {
  char *end;
  long n;
  while (*p == ' ' || *p == '\t' || *p == '(') p++;
  if (!isdigit((unsigned char)*p)) return false;
  /* Decimal or hex (0x26 is GPIO38 too). */
  n = strtol(p, &end, (p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) ? 16 : 10);
  while (*end == 'u' || *end == 'U' || *end == 'l' || *end == 'L') end++;
  while (*end == ' ' || *end == '\t' || *end == ')') end++;
  if (ident_char(*end) || *end == '.') return false;
  *out = n;
  return true;
}

typedef struct scan {
  unsigned violations;
  unsigned gpio39_pullup;
  char first[160];
} scan;

static void violation(scan *sc, const char *file, const char *what, const char *at) {
  sc->violations++;
  if (sc->first[0] == '\0') {
    int len = 0;
    while (at[len] != '\0' && at[len] != '\n' && len < 60) len++;
    snprintf(sc->first, sizeof sc->first, "%s: %s: %.*s", file, what, len, at);
  }
}

static const char *line_start(const char *text, const char *p) {
  while (p > text && p[-1] != '\n') p--;
  return p;
}

static void scan_c(scan *sc, const char *file, char *text) {
  const char *p;
  strip_comments(text, false);
  for (p = text; *p != '\0'; p++) {
    long n;
    if (p != text && ident_char(p[-1])) continue;
    if (strncmp(p, "GPIO_NUM_", 9) == 0 && literal_at(p + 9, &n) && forbidden(n)) {
      const char *line = line_start(text, p);
      /* The one allowed use: GPIO39's pull-up switched off, in board.c, with nothing else on that line. */
      bool allowed = n == 39 && strstr(file, "board.c") != NULL && p - line >= 16 &&
                     strncmp(p - 16, "gpio_pullup_dis(", 16) == 0;
      if (allowed) {
        sc->gpio39_pullup++;
      } else {
        violation(sc, file, "a forbidden GPIO_NUM", p);
      }
      continue;
    }
    if (strncmp(p, "spi_bus_initialize", 18) == 0 || strncmp(p, "spi_bus_add_device", 18) == 0) {
      violation(sc, file, "an SPI bus", p);
      continue;
    }
    /* Pad registers written directly would get past the link-time guard: none in this firmware. */
    if (strncmp(p, "REG_WRITE", 9) == 0 || strncmp(p, "REG_SET_BIT", 11) == 0 || strncmp(p, "PIN_FUNC_SELECT", 15) == 0 ||
        strncmp(p, "IO_MUX_GPIO", 11) == 0 || strncmp(p, "GPIO_PIN_MUX_REG", 16) == 0) {
      violation(sc, file, "a direct pad register write", p);
      continue;
    }
    if (strncmp(p, "esp_efuse_write", 15) == 0 || strncmp(p, "esp_efuse_burn", 14) == 0) {
      violation(sc, file, "an eFuse write", p);
      continue;
    }
    if (strncmp(p, "BIT(", 4) == 0 || strncmp(p, "BIT64(", 6) == 0) {
      if (literal_at(strchr(p, '(') + 1, &n) && forbidden(n)) violation(sc, file, "a forbidden pin mask", p);
      continue;
    }
    if (*p == '<' && p[1] == '<' && literal_at(p + 2, &n) && forbidden(n)) {
      /* "1ULL << 38" and the like. A shift of some other value by 35..48 would be caught too; none is in main. */
      violation(sc, file, "a forbidden pin mask", line_start(text, p));
      continue;
    }
    if (strncmp(p, "gpio", 4) == 0 || strncmp(p, "rtc_gpio", 8) == 0) {
      const char *q = p;
      int depth = 0;
      while (ident_char(*q)) q++;
      while (*q == ' ') q++;
      if (*q != '(') continue;
      /* Every argument of the call, at the top level of its parentheses. */
      for (; *q != '\0'; q++) {
        if (*q == '(') {
          depth++;
          if (depth == 1 && literal_at(q + 1, &n) && forbidden(n)) violation(sc, file, "a forbidden pin argument", p);
        } else if (*q == ')') {
          if (--depth == 0) break;
        } else if (*q == ',' && depth == 1 && literal_at(q + 1, &n) && forbidden(n)) {
          violation(sc, file, "a forbidden pin argument", p);
        }
      }
    }
  }
}

/* Kconfig: the default of every YY_PIN_* option. */
static void scan_kconfig(scan *sc, const char *file, char *text) {
  char *line = text;
  bool pin = false;
  strip_comments(text, true);
  while (line != NULL && *line != '\0') {
    char *next = strchr(line, '\n');
    char *t = line;
    long n;
    if (next != NULL) *next = '\0';
    while (*t == ' ' || *t == '\t') t++;
    if (strncmp(t, "config ", 7) == 0) pin = strncmp(t + 7, "YY_PIN_", 7) == 0;
    if (pin && strncmp(t, "default ", 8) == 0 && literal_at(t + 8, &n) && forbidden(n)) {
      violation(sc, file, "a forbidden pin default", t);
    }
    line = next != NULL ? next + 1 : NULL;
  }
}

/* sdkconfig.defaults: any setting with GPIO or PIN in its name and a forbidden number for its value. */
static void scan_sdkconfig(scan *sc, const char *file, char *text) {
  char *line = text;
  strip_comments(text, true);
  while (line != NULL && *line != '\0') {
    char *next = strchr(line, '\n');
    char *eq;
    long n;
    if (next != NULL) *next = '\0';
    eq = strchr(line, '=');
    if (eq != NULL && literal_at(eq + 1, &n) && forbidden(n)) {
      *eq = '\0';
      if (strstr(line, "GPIO") != NULL || strstr(line, "PIN") != NULL) violation(sc, file, "a forbidden pin setting", line);
      *eq = '=';
    }
    line = next != NULL ? next + 1 : NULL;
  }
}

static void scan_text(scan *sc, const char *file, char *text) {
  size_t len = strlen(file);
  if (len >= 9 && strcmp(file + len - 9, "projbuild") == 0) scan_kconfig(sc, file, text);
  else if (strstr(file, "sdkconfig") != NULL) scan_sdkconfig(sc, file, text);
  else scan_c(sc, file, text);
}

/* Scans a sample held in a string literal (copied, since the scan writes). */
static scan sample(const char *file, const char *text) {
  scan sc;
  char buf[512];
  memset(&sc, 0, sizeof sc);
  snprintf(buf, sizeof buf, "%s", text);
  scan_text(&sc, file, buf);
  return sc;
}

static void test_the_scanner(void) {
  /* Each of these must be caught. */
  CHECK(sample("x.c", "gpio_set_level(GPIO_NUM_38, 0);").violations == 1u);
  CHECK(sample("x.c", "gpio_reset_pin(GPIO_NUM_47);").violations == 1u);
  CHECK(sample("x.c", "gpio_set_direction(40, GPIO_MODE_OUTPUT);").violations == 1u);
  CHECK(sample("x.c", "gpio_ll_set_level(&GPIO, 41, 1);").violations == 1u);
  CHECK(sample("x.c", "rtc_gpio_init(42u);").violations == 1u);
  CHECK(sample("x.c", "cfg.pin_bit_mask = 1ULL << 38;").violations == 1u);
  CHECK(sample("x.c", "cfg.pin_bit_mask = BIT64(47);").violations == 1u);
  CHECK(sample("x.c", "spi_bus_initialize(SPI2_HOST, &bus, 0);").violations == 1u);
  CHECK(sample("x.c", "esp_efuse_write_field_bit(ESP_EFUSE_STRAP_JTAG_SEL);").violations == 1u);
  CHECK(sample("x.c", "gpio_set_pull_mode(GPIO_NUM_39, GPIO_PULLUP_ONLY);").violations == 1u);
  CHECK(sample("x.c", "gpio_set_level(0x26, 0);").violations == 1u);
  CHECK(sample("x.c", "REG_WRITE(IO_MUX_GPIO38_REG, 0);").violations >= 1u);
  CHECK(sample("x.c", "PIN_FUNC_SELECT(GPIO_PIN_MUX_REG[38], 2);").violations >= 1u);
  /* GPIO39's pull-up off is allowed in board.c only. */
  CHECK(sample("board.c", "gpio_pullup_dis(GPIO_NUM_39);").violations == 0u);
  CHECK(sample("board.c", "gpio_pullup_dis(GPIO_NUM_39);").gpio39_pullup == 1u);
  CHECK(sample("led_io.c", "gpio_pullup_dis(GPIO_NUM_39);").violations == 1u);
  CHECK(sample("board.c", "gpio_pullup_en(GPIO_NUM_39);").violations == 1u);
  CHECK(sample("Kconfig.projbuild", "config YY_PIN_X\n    int \"x\"\n    default 41\n").violations == 1u);
  CHECK(sample("sdkconfig.defaults", "CONFIG_SOME_GPIO=38\n").violations == 1u);
  /* And these must not be: comments, other pins, other numbers. */
  CHECK(sample("x.c", "/* never drive GPIO_NUM_38 */ // gpio_set_level(38, 0)\n").violations == 0u);
  CHECK(sample("x.c", "gpio_set_level(GPIO_NUM_4, 0); gpio_set_level(CONFIG_YY_PIN_LED_WIFI, 1);").violations == 0u);
  CHECK(sample("x.c", "vTaskDelay(40); x = y << 4; gpio_config(&cfg);").violations == 0u);
  CHECK(sample("x.c", "gpio_set_level(pin, 380);").violations == 0u);
  CHECK(sample("Kconfig.projbuild", "config YY_RING_HZ\n    default 40\nconfig YY_PIN_A\n    default 4\n").violations == 0u);
  CHECK(sample("sdkconfig.defaults", "CONFIG_ESP_TASK_WDT_TIMEOUT_S=40\n").violations == 0u);
}

/* The link-time guard's table (include/yy_pinguard.h), pin by pin. */
static void test_the_guard_table(void) {
  uint32_t gpio;
  for (gpio = 0u; gpio < 256u; gpio++) {
    bool off = (gpio >= 35u && gpio <= 38u) || (gpio >= 40u && gpio <= 42u) || (gpio >= 45u && gpio <= 48u);
    CHECK(yy_pin_forbidden(gpio) == off);
    CHECK(yy_pin_allowed(gpio, YY_PIN_OP_OTHER) == (!off && gpio != 39u));
    CHECK(yy_pin_allowed(gpio, YY_PIN_OP_PULLUP_DIS) == !off);
  }
  /* Every pin this firmware does use is allowed. */
  {
    static const uint32_t used[] = {1u, 2u, 3u, 4u, 5u, 6u, 7u, 8u, 9u, 10u, 11u, 12u, 15u, 16u, 17u, 18u, 19u, 20u, 21u};
    unsigned i;
    for (i = 0u; i < sizeof used / sizeof used[0]; i++) CHECK(yy_pin_allowed(used[i], YY_PIN_OP_OTHER));
  }
  /* "No pin" and the matrix's constant inputs are not pads. */
  CHECK(yy_pin_allowed(0xffffffffu, YY_PIN_OP_OTHER) && yy_pin_allowed(0x38u, YY_PIN_OP_OTHER) &&
        yy_pin_allowed(0x3cu, YY_PIN_OP_OTHER));
  CHECK(yy_pin_mask_allowed((1ull << 4) | (1ull << 21) | (1ull << 6)));
  CHECK(!yy_pin_mask_allowed(1ull << 39));
  CHECK(!yy_pin_mask_allowed((1ull << 4) | (1ull << 38)));
  CHECK(!yy_pin_mask_allowed(1ull << 47));
  CHECK(yy_pin_mask_allowed(0u));
}

static char *read_file(const char *path) {
  FILE *f = fopen(path, "rb");
  char *buf;
  long len;
  if (f == NULL) return NULL;
  if (fseek(f, 0, SEEK_END) != 0 || (len = ftell(f)) < 0 || fseek(f, 0, SEEK_SET) != 0) {
    fclose(f);
    return NULL;
  }
  buf = malloc((size_t)len + 1u);
  if (buf != NULL && fread(buf, 1, (size_t)len, f) != (size_t)len) {
    free(buf);
    buf = NULL;
  }
  if (buf != NULL) buf[len] = '\0';
  fclose(f);
  return buf;
}

int main(int argc, char **argv) {
  scan sc;
  int i;
  unsigned board_files = 0u;
  test_the_scanner();
  test_the_guard_table();
  memset(&sc, 0, sizeof sc);
  CHECK(argc > 1);
  for (i = 1; i < argc; i++) {
    char *text = read_file(argv[i]);
    CHECK(text != NULL);
    if (text == NULL) continue;
    if (strstr(argv[i], "board.c") != NULL) board_files++;
    scan_text(&sc, argv[i], text);
    free(text);
  }
  if (sc.violations > 0u) printf("FAIL %u NAND/forbidden pin uses, first: %s\n", sc.violations, sc.first);
  CHECK(sc.violations == 0u);
  /* The pull-up on GPIO39 is switched off exactly once, and board.c was among the files read. */
  CHECK(board_files == 1u);
  CHECK(sc.gpio39_pullup == 1u);
  printf("nand_pins_test: %d checks, %d failed (%d files)\n", g_checks, g_failed, argc - 1);
  return g_failed == 0 ? 0 : 1;
}
