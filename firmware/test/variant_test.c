/* Host test for the board-variant decision in src/variant.c. No I2C, no NVS, no board. */
#include "yy_variant.h"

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

/*
 * A scripted bus: sensor[i] / codec[i] is whether the i-th probe of 0x48 / 0x10 is acknowledged. A fourth probe of
 * either would be answered: the decision must never get that far. Records what the decision did, in order:
 * 's' a sensor probe, 'c' a codec probe, 'w' a wait.
 */
typedef struct bus {
  bool sensor[8];
  bool codec[8];
  unsigned sensor_probes;
  unsigned codec_probes;
  unsigned waits;
  uint32_t waited_ms;
  char trace[32];
  unsigned trace_len;
} bus;

static void note(bus *b, char c) {
  if (b->trace_len + 1u < sizeof b->trace) b->trace[b->trace_len++] = c;
}

static bool probe_sensor(void *ctx) {
  bus *b = (bus *)ctx;
  bool ack = b->sensor_probes < 8u && b->sensor[b->sensor_probes];
  b->sensor_probes++;
  note(b, 's');
  return ack;
}

static bool probe_codec(void *ctx) {
  bus *b = (bus *)ctx;
  bool ack = b->codec_probes < 8u && b->codec[b->codec_probes];
  b->codec_probes++;
  note(b, 'c');
  return ack;
}

static void wait_ms(void *ctx, uint32_t ms) {
  bus *b = (bus *)ctx;
  b->waits++;
  b->waited_ms += ms;
  note(b, 'w');
}

/* `sensor` and `codec` are three-bit answer patterns: bit i is the i-th probe's answer. */
static yy_variant_result detect(uint8_t override, bool bus_ok, unsigned sensor, unsigned codec, bus *out_bus) {
  bus b;
  yy_variant_io io;
  yy_variant_result r;
  unsigned i;
  memset(&b, 0, sizeof b);
  for (i = 0u; i < 3u; i++) {
    b.sensor[i] = (sensor >> i & 1u) != 0u;
    b.codec[i] = (codec >> i & 1u) != 0u;
  }
  b.sensor[3] = true;
  b.codec[3] = true;
  io.ctx = &b;
  io.probe_sensor = probe_sensor;
  io.probe_codec = probe_codec;
  io.wait_ms = wait_ms;
  memset(&r, 0xa5, sizeof r);
  yy_variant_detect(override, bus_ok, &io, &r);
  if (out_bus != NULL) *out_bus = b;
  return r;
}

static void test_probe(void) {
  bus b;
  yy_variant_result r;
  CHECK(YY_VARIANT_PROBE_TRIES == 3u && YY_VARIANT_PROBE_GAP_MS == 10u);
  /* Answered at once: one probe, no waiting, and the codec is not asked. */
  r = detect(0u, true, 7u, 7u, &b);
  CHECK(r.ack && r.probed && r.tries == 1u && strcmp(b.trace, "s") == 0 && !r.codec_probed);
  /* Any one answer of the three counts: a single glitch must not turn an rc22d into an rc15. */
  r = detect(0u, true, 2u, 7u, &b);
  CHECK(r.ack && r.tries == 2u && b.waited_ms == 10u && strcmp(b.trace, "sws") == 0);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_ACK);
  r = detect(0u, true, 4u, 7u, &b);
  CHECK(r.ack && r.tries == 3u && b.waited_ms == 20u && strcmp(b.trace, "swsws") == 0);
  CHECK(r.variant == YY_VARIANT_RC18PLUS);
  /* Sensor silent three times: then the codec, also up to three tries and never a fourth of either. */
  r = detect(0u, true, 0u, 1u, &b);
  CHECK(!r.ack && r.tries == 3u && r.codec_probed && r.codec_ack && r.codec_tries == 1u);
  CHECK(strcmp(b.trace, "swswsc") == 0);
  r = detect(0u, true, 0u, 4u, &b);
  CHECK(r.codec_ack && r.codec_tries == 3u && strcmp(b.trace, "swswscwcwc") == 0 && b.waited_ms == 40u);
  r = detect(0u, true, 0u, 0u, &b);
  CHECK(!r.codec_ack && r.codec_tries == 3u && b.codec_probes == 3u && b.sensor_probes == 3u);
  /* No bus: nothing is probed at all. */
  r = detect(0u, false, 7u, 7u, &b);
  CHECK(!r.probed && !r.ack && r.tries == 0u && b.trace_len == 0u && !r.codec_probed);
  /* With an override stored the sensor is still probed, so a disagreement can be reported; the codec is not. */
  r = detect(1u, true, 7u, 7u, &b);
  CHECK(r.probed && r.ack && strcmp(b.trace, "s") == 0);
  r = detect(1u, true, 0u, 7u, &b);
  CHECK(r.probed && !r.ack && b.sensor_probes == 3u && b.codec_probes == 0u);
  r = detect(2u, true, 0u, 7u, &b);
  CHECK(r.probed && !r.ack && b.sensor_probes == 3u && b.codec_probes == 0u);
}

/* Every row of the table in yy_variant.h. */
static void test_the_table(void) {
  yy_variant_result r;
  /* rc15 | any | any: the owner said so. Three plain LEDs, no polling; a warning only if 0x48 answered. */
  r = detect(1u, true, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC15 && r.source == YY_VARIANT_BY_NVS && r.leds == YY_LEDS_RC15);
  CHECK(!r.thermal_poll && !r.warn && !r.override_disagrees);
  r = detect(1u, false, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC15 && r.source == YY_VARIANT_BY_NVS && r.leds == YY_LEDS_RC15 && !r.warn);
  r = detect(1u, true, 1u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC15 && r.leds == YY_LEDS_RC15 && !r.thermal_poll && r.warn && r.override_disagrees);
  CHECK(strstr(yy_variant_warning(&r), "obeyed") != NULL);
  /* rc18 | up | any: SK6812, polled; a warning if 0x48 was silent. */
  r = detect(2u, true, 1u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_NVS && r.leds == YY_LEDS_SK6812);
  CHECK(r.thermal_poll && !r.warn && !r.override_disagrees);
  r = detect(2u, true, 0u, 7u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.leds == YY_LEDS_SK6812 && r.thermal_poll && r.warn && r.override_disagrees);
  CHECK(strstr(yy_variant_warning(&r), "SENSOR FAULT") != NULL);
  /* rc18 | down: SK6812, not polled, warned. */
  r = detect(2u, false, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.leds == YY_LEDS_SK6812 && !r.thermal_poll && r.warn);
  CHECK(strstr(yy_variant_warning(&r), "did not start") != NULL);
  /* none | up | answered: rc18 or later, nothing to warn of. */
  r = detect(0u, true, 1u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_ACK && r.leds == YY_LEDS_SK6812);
  CHECK(r.thermal_poll && !r.warn && !r.override_disagrees && !r.override_invalid && r.bus_ok);
  CHECK(yy_variant_warning(&r)[0] == '\0');
  /* none | up | silent | codec answered: an rc15 with no console step. Plain LEDs, no polling, no warning. */
  r = detect(0u, true, 0u, 1u, NULL);
  CHECK(r.variant == YY_VARIANT_RC15 && r.source == YY_VARIANT_BY_CODEC && r.leds == YY_LEDS_RC15);
  CHECK(!r.thermal_poll && !r.warn && yy_variant_warning(&r)[0] == '\0');
  /* none | up | silent | codec silent: the bus is not trusted. Unknown, dark, warned. */
  r = detect(0u, true, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.source == YY_VARIANT_BY_SILENCE && r.leds == YY_LEDS_DARK);
  CHECK(!r.thermal_poll && r.warn && strstr(yy_variant_warning(&r), "BOARD UNKNOWN") != NULL);
  /* none | down: unknown, dark, warned. */
  r = detect(0u, false, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.source == YY_VARIANT_BY_NOTHING && r.leds == YY_LEDS_DARK);
  CHECK(!r.thermal_poll && r.warn && !r.bus_ok && strstr(yy_variant_warning(&r), "did not start") != NULL);
  /* Identity lost (3: settings unreadable or erased): an answer still makes it rc18 and latches it ... */
  r = detect(3u, true, 1u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_ACK && r.latch && !r.override_invalid && !r.warn);
  /* ... but silence never makes it an rc15, whatever the codec says. */
  r = detect(3u, true, 0u, 7u, NULL);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.source == YY_VARIANT_BY_LOST && r.leds == YY_LEDS_DARK && r.warn);
  CHECK(!r.codec_probed && strstr(yy_variant_warning(&r), "board rc15") != NULL);
  /* A stored value this firmware never writes is taken the same way, and reported. */
  r = detect(4u, true, 1u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_ACK && r.override_invalid && r.warn);
  CHECK(strstr(yy_variant_warning(&r), "ignored") != NULL);
  r = detect(255u, true, 0u, 1u, NULL);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.source == YY_VARIANT_BY_LOST && r.override_invalid && r.warn);
  r = detect(77u, false, 0u, 0u, NULL);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.leds == YY_LEDS_DARK && r.override_invalid && r.warn);
}

/* The rules the table exists to keep, checked over every input there is. */
static void test_fail_closed_everywhere(void) {
  unsigned override;
  unsigned sensor;
  unsigned codec;
  unsigned bus_ok;
  for (override = 0u; override < 256u; override++) {
    for (bus_ok = 0u; bus_ok < 2u; bus_ok++) {
      for (sensor = 0u; sensor < 8u; sensor++) {
        for (codec = 0u; codec < 8u; codec++) {
          bus b;
          yy_variant_result r = detect((uint8_t)override, bus_ok != 0u, sensor, codec, &b);
          bool stored = override == 1u || override == 2u;
          /* 3, or anything this firmware never writes: identity lost. */
          bool lost = override >= 3u;
          bool answered = bus_ok != 0u && sensor != 0u;
          bool codec_answered = bus_ok != 0u && override == 0u && sensor == 0u && codec != 0u;
          /* Never more than three probes of either, and the codec only when the sensor was silent and nothing stored. */
          CHECK(b.sensor_probes <= 3u && r.tries == b.sensor_probes);
          CHECK(b.codec_probes <= 3u && r.codec_tries == b.codec_probes);
          if (b.codec_probes > 0u) CHECK(override == 0u && !answered && bus_ok != 0u);
          /* A board whose identity was lost is never driven as an rc15. */
          if (lost) CHECK(r.variant != YY_VARIANT_RC15 && b.codec_probes == 0u);
          CHECK(r.ack == answered);
          CHECK(r.codec_ack == codec_answered);
          /* GPIO4 as a plain LED: only when the owner stored "rc15", or nothing is stored, 0x48 is silent and the
             codec answered. */
          if (r.leds == YY_LEDS_RC15) CHECK(override == 1u || (!stored && !answered && codec_answered));
          if (override == 1u) CHECK(r.leds == YY_LEDS_RC15 && r.variant == YY_VARIANT_RC15);
          /* GPIO4 as SK6812 data: only when the sensor answered, or the owner stored "rc18". */
          if (r.leds == YY_LEDS_SK6812) CHECK(override == 2u || (answered && override != 1u));
          /* A dark board always says why. */
          if (r.leds == YY_LEDS_DARK) CHECK(r.warn && r.variant == YY_VARIANT_UNKNOWN);
          if (!stored && !answered && !codec_answered) CHECK(r.leds == YY_LEDS_DARK && r.warn);
          /* LED mode follows the variant one for one. */
          CHECK((r.variant == YY_VARIANT_RC15) == (r.leds == YY_LEDS_RC15));
          CHECK((r.variant == YY_VARIANT_RC18PLUS) == (r.leds == YY_LEDS_SK6812));
          CHECK((r.variant == YY_VARIANT_UNKNOWN) == (r.leds == YY_LEDS_DARK));
          /* The sensor is polled only on a board taken for rc18 or later, and always there when there is a bus. */
          if (r.thermal_poll) CHECK(r.variant == YY_VARIANT_RC18PLUS && bus_ok != 0u);
          if (r.variant == YY_VARIANT_RC18PLUS && bus_ok != 0u) CHECK(r.thermal_poll);
          if (override == 2u) CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_NVS);
          CHECK(r.override_invalid == (override > 3u));
          /* Only an answer latches, and only on a board with no usable override. */
          CHECK(r.latch == (!stored && answered));
          if (r.latch) CHECK(r.variant == YY_VARIANT_RC18PLUS && r.thermal_poll);
          CHECK((yy_variant_warning(&r)[0] != '\0') == r.warn);
          /* The only clean results. */
          if (!r.warn) {
            CHECK(override <= 3u);
            CHECK(((override == 0u || override == 3u) && (answered || codec_answered)) ||
                  (override == 1u && !answered) || (override == 2u && answered));
          }
        }
      }
    }
  }
}

/* A fake NVS across boots: what the platform stores when `latch` is set, and what `board ...` / an erase do. */
/* A boot, then the sensor's first read (`ok`, `msb`, `lsb`): the latch is stored only if that read allows it. */
static yy_variant_result boot_read(uint8_t *nvs, bool bus_ok, unsigned sensor, unsigned codec, bool ok, uint8_t msb,
                                   uint8_t lsb) {
  yy_variant_result r = detect(*nvs, bus_ok, sensor, codec, NULL);
  if (yy_variant_latch_now(r.latch, ok, msb, lsb)) *nvs = (uint8_t)YY_VARIANT_OVERRIDE_RC18PLUS;
  return r;
}

/* The same with a plausible first reading (22.5 C, raw 0x1680). */
static yy_variant_result boot(uint8_t *nvs, bool bus_ok, unsigned sensor, unsigned codec) {
  return boot_read(nvs, bus_ok, sensor, codec, true, 0x16u, 0x80u);
}

/* the latch is stored after a reading, not on a bare acknowledgement. */
static void test_latch_after_a_reading(void) {
  uint8_t nvs = 0u;
  yy_variant_result r;
  int i;
  /* The rule alone. */
  CHECK(yy_variant_latch_now(true, true, 0x16u, 0x80u));
  CHECK(!yy_variant_latch_now(false, true, 0x16u, 0x80u));
  CHECK(!yy_variant_latch_now(true, false, 0x16u, 0x80u));
  /* All ones (a bus that reads back 0xff) and the low four bits set are not plausible. */
  CHECK(!yy_variant_latch_now(true, true, 0xffu, 0xffu));
  CHECK(!yy_variant_latch_now(true, true, 0x16u, 0x81u));
  /* Nor is 0x0000: the power-up value, or SDA held low (an "ack" and all-zero data). */
  CHECK(!yy_variant_latch_now(true, true, 0x00u, 0x00u));
  r = boot_read(&nvs, true, 1u, 1u, true, 0x00u, 0x00u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && nvs == 0u);
  /* An ack and a failed read: this boot runs as rc18, nothing is stored. */
  r = boot_read(&nvs, true, 1u, 1u, false, 0u, 0u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.latch && nvs == 0u);
  /* An ack and an implausible read: the same. */
  r = boot_read(&nvs, true, 1u, 1u, true, 0xffu, 0xffu);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.latch && nvs == 0u);
  /* A plausible read: stored. */
  r = boot_read(&nvs, true, 1u, 1u, true, 0x18u, 0x20u);
  CHECK(nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
  /* A spurious ack on an rc15 (its first probe answered, nothing readable behind it) never latches: next boot the
     ack is gone and the codec rule makes it an rc15 again, its LEDs plain. */
  nvs = 0u;
  for (i = 0; i < 10; i++) {
    r = boot_read(&nvs, true, 1u, 1u, (i % 2) == 0, 0xffu, 0xffu);
    CHECK(r.variant == YY_VARIANT_RC18PLUS && nvs == 0u);
    r = boot_read(&nvs, true, 0u, 1u, false, 0u, 0u);
    CHECK(r.variant == YY_VARIANT_RC15 && r.leds == YY_LEDS_RC15 && nvs == 0u);
  }
  /* On a board whose type was lost, too: an ack runs it as rc18, and only a plausible read stores it. */
  nvs = YY_VARIANT_OVERRIDE_ACK_ONLY;
  r = boot_read(&nvs, true, 1u, 0u, false, 0u, 0u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && nvs == YY_VARIANT_OVERRIDE_ACK_ONLY);
  r = boot_read(&nvs, true, 1u, 0u, true, 0x16u, 0x80u);
  CHECK(nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
}

static void test_latch(void) {
  uint8_t nvs = 0u;
  yy_variant_result r;
  /* An rc22d's first boot: the sensor answers, reads plausibly, and the board stores rc18 for itself. */
  r = boot(&nvs, true, 1u, 1u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_ACK && r.latch && !r.warn);
  CHECK(nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
  /* Next boot it answers again: stored, nothing new to store, nothing to warn of. */
  r = boot(&nvs, true, 1u, 1u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.source == YY_VARIANT_BY_NVS && !r.latch && !r.warn);
  /* The sensor goes quiet with the codec still answering: a fault on an rc22d, never an rc15. */
  r = boot(&nvs, true, 0u, 7u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.leds == YY_LEDS_SK6812 && r.thermal_poll && r.warn && !r.latch);
  CHECK(!r.codec_probed && strstr(yy_variant_warning(&r), "SENSOR FAULT") != NULL);
  CHECK(nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
  /* The bus does not come up: still rc18, still a fault. */
  r = boot(&nvs, false, 0u, 0u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.warn && !r.thermal_poll);
  /* An NVS erase (store.c's corrupt-partition recovery) leaves "identity lost" (3); the next answer latches again. */
  nvs = YY_VARIANT_OVERRIDE_ACK_ONLY;
  r = boot(&nvs, true, 2u, 0u);
  CHECK(r.variant == YY_VARIANT_RC18PLUS && r.latch && nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
  /* After an erase with the sensor silent: dark and kept cool, not an rc15, for as many boots as it lasts. */
  nvs = YY_VARIANT_OVERRIDE_ACK_ONLY;
  {
    int i;
    for (i = 0; i < 5; i++) {
      r = boot(&nvs, true, 0u, 7u);
      CHECK(r.variant == YY_VARIANT_UNKNOWN && r.leds == YY_LEDS_DARK && nvs == YY_VARIANT_OVERRIDE_ACK_ONLY);
    }
  }
  /* `board auto` clears it too, `board rc15` replaces it, and neither is undone by an answer. */
  nvs = YY_VARIANT_OVERRIDE_RC15;
  r = boot(&nvs, true, 1u, 1u);
  CHECK(r.variant == YY_VARIANT_RC15 && !r.latch && nvs == YY_VARIANT_OVERRIDE_RC15 && r.warn);
  /* An rc15 never latches, however many boots. */
  nvs = 0u;
  {
    int i;
    for (i = 0; i < 20; i++) {
      r = boot(&nvs, true, 0u, 1u);
      CHECK(r.variant == YY_VARIANT_RC15 && !r.latch && nvs == 0u);
    }
  }
  /* A stored value this firmware never writes is replaced by the latch when the sensor answers. */
  nvs = 9u;
  r = boot(&nvs, true, 1u, 0u);
  CHECK(r.latch && nvs == YY_VARIANT_OVERRIDE_RC18PLUS);
}

static void test_led_pins(void) {
  const uint64_t three = (1ull << 4) | (1ull << 5) | (1ull << 12);
  CHECK(yy_variant_plain_led_mask(YY_LEDS_RC15, 4u, 5u, 12u) == three);
  /* On rc18 and later GPIO5 and GPIO12 are never configured, and GPIO4 belongs to the SK6812 driver. */
  CHECK(yy_variant_plain_led_mask(YY_LEDS_SK6812, 4u, 5u, 12u) == 0u);
  CHECK(yy_variant_plain_led_mask(YY_LEDS_DARK, 4u, 5u, 12u) == 0u);
  CHECK(yy_variant_plain_led_mask((yy_led_mode)9, 4u, 5u, 12u) == 0u);
  CHECK(yy_variant_plain_led_mask(YY_LEDS_RC15, 4u, 64u, 200u) == (1ull << 4));
}

static void test_words(void) {
  yy_variant_result r;
  uint8_t v = 9u;
  CHECK(strcmp(yy_variant_name(YY_VARIANT_RC15), "RC15") == 0);
  CHECK(strcmp(yy_variant_name(YY_VARIANT_RC18PLUS), "RC18PLUS") == 0);
  CHECK(strcmp(yy_variant_name(YY_VARIANT_UNKNOWN), "UNKNOWN") == 0);
  CHECK(strcmp(yy_variant_name((yy_variant)7), "UNKNOWN") == 0);
  CHECK(strcmp(yy_variant_source_name(YY_VARIANT_BY_NVS), "nvs") == 0);
  CHECK(strcmp(yy_variant_source_name(YY_VARIANT_BY_ACK), "tmp102 ack") == 0);
  CHECK(strcmp(yy_variant_source_name(YY_VARIANT_BY_CODEC), "no sensor, codec answered") == 0);
  CHECK(strcmp(yy_variant_source_name(YY_VARIANT_BY_SILENCE), "nothing answered") == 0);
  CHECK(strcmp(yy_variant_source_name(YY_VARIANT_BY_NOTHING), "no i2c bus") == 0);
  CHECK(strstr(yy_variant_source_name(YY_VARIANT_BY_LOST), "lost") != NULL);
  CHECK(strstr(yy_led_mode_name(YY_LEDS_SK6812), "SK6812") != NULL);
  CHECK(strstr(yy_led_mode_name(YY_LEDS_DARK), "held low") != NULL);
  CHECK(strstr(yy_led_mode_name(YY_LEDS_RC15), "GPIO4, GPIO5, GPIO12") != NULL);
  CHECK(yy_variant_parse_override("rc15", &v) && v == 1u);
  CHECK(yy_variant_parse_override("rc18", &v) && v == 2u);
  v = 9u;
  CHECK(yy_variant_parse_override("rc22d", &v) && v == 2u);
  CHECK(yy_variant_parse_override("auto", &v) && v == 0u);
  v = 9u;
  CHECK(!yy_variant_parse_override("rc22", &v) && v == 9u);
  CHECK(!yy_variant_parse_override("", &v) && !yy_variant_parse_override("RC15", &v));
  CHECK(!yy_variant_parse_override(NULL, &v) && !yy_variant_parse_override("rc15", NULL));
  /* Nothing to probe with is the same as no bus, whatever the caller claims. */
  memset(&r, 0xa5, sizeof r);
  yy_variant_detect(0u, true, NULL, &r);
  CHECK(r.variant == YY_VARIANT_UNKNOWN && r.leds == YY_LEDS_DARK && !r.bus_ok && !r.probed && r.warn);
  {
    yy_variant_io io = {NULL, NULL, NULL, NULL};
    memset(&r, 0xa5, sizeof r);
    yy_variant_detect(2u, true, &io, &r);
    CHECK(r.variant == YY_VARIANT_RC18PLUS && r.leds == YY_LEDS_SK6812 && !r.thermal_poll && r.warn);
  }
  {
    /* No codec probe: a silent sensor then leaves the board unknown, never an rc15. */
    bus b;
    yy_variant_io io;
    memset(&b, 0, sizeof b);
    io.ctx = &b;
    io.probe_sensor = probe_sensor;
    io.probe_codec = NULL;
    io.wait_ms = NULL;
    yy_variant_detect(0u, true, &io, &r);
    /* A platform with no way to wait still probes three times. */
    CHECK(b.sensor_probes == 3u && !r.codec_probed && r.variant == YY_VARIANT_UNKNOWN && r.leds == YY_LEDS_DARK);
  }
  yy_variant_detect(0u, true, NULL, NULL);
  CHECK(yy_variant_warning(NULL)[0] == '\0');
  CHECK(!yy_variant_uses_sk6812(NULL));
}

int main(void) {
  test_probe();
  test_the_table();
  test_fail_closed_everywhere();
  test_latch();
  test_latch_after_a_reading();
  test_led_pins();
  test_words();
  printf("variant_test: %d checks, %d failed\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
