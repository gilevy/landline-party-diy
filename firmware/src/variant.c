#include "yy_variant.h"

#include "yy_thermal.h"

#include <stddef.h>
#include <string.h>

/* Up to three address-only probes, 10 ms apart. Any one acknowledgement counts: a glitch must not hide a device. */
static bool probe(const yy_variant_io *io, bool (*fn)(void *ctx), uint8_t *tries) {
  unsigned i;
  for (i = 0u; i < YY_VARIANT_PROBE_TRIES; i++) {
    if (i > 0u && io->wait_ms != NULL) io->wait_ms(io->ctx, YY_VARIANT_PROBE_GAP_MS);
    (*tries)++;
    if (fn(io->ctx)) return true;
  }
  return false;
}

void yy_variant_detect(uint8_t stored_override, bool bus_ok, const yy_variant_io *io, yy_variant_result *out) {
  uint8_t override = stored_override;
  if (out == NULL) return;
  memset(out, 0, sizeof *out);
  /* Until something below says otherwise: nothing known, GPIO4 low, no polling, and a warning. */
  out->variant = YY_VARIANT_UNKNOWN;
  out->source = YY_VARIANT_BY_NOTHING;
  out->leds = YY_LEDS_DARK;
  out->thermal_poll = false;
  out->warn = true;
  if (override != YY_VARIANT_OVERRIDE_AUTO && override != YY_VARIANT_OVERRIDE_RC15 &&
      override != YY_VARIANT_OVERRIDE_RC18PLUS && override != YY_VARIANT_OVERRIDE_ACK_ONLY) {
    /* Not a value this firmware writes: the board's identity is not known. */
    out->override_invalid = true;
    override = YY_VARIANT_OVERRIDE_ACK_ONLY;
  }
  /* A bus with no probe to run on it is no bus as far as this decision goes. */
  out->bus_ok = bus_ok && io != NULL && io->probe_sensor != NULL;
  if (out->bus_ok) {
    /* Probed even when an override is stored, so a disagreement can be reported. It writes nothing. */
    out->probed = true;
    out->ack = probe(io, io->probe_sensor, &out->tries);
  }

  if (override == YY_VARIANT_OVERRIDE_RC15) {
    out->variant = YY_VARIANT_RC15;
    out->source = YY_VARIANT_BY_NVS;
    out->leds = YY_LEDS_RC15;
    out->override_disagrees = out->probed && out->ack;
    out->warn = out->override_disagrees;
  } else if (override == YY_VARIANT_OVERRIDE_RC18PLUS) {
    out->variant = YY_VARIANT_RC18PLUS;
    out->source = YY_VARIANT_BY_NVS;
    out->leds = YY_LEDS_SK6812;
    /* The sensor is polled if there is a bus to poll it on, answered or not: it may only have been slow to wake. */
    out->thermal_poll = out->bus_ok;
    out->override_disagrees = out->probed && !out->ack;
    out->warn = !out->bus_ok || out->override_disagrees;
  } else if (out->probed && out->ack) {
    out->variant = YY_VARIANT_RC18PLUS;
    out->source = YY_VARIANT_BY_ACK;
    out->leds = YY_LEDS_SK6812;
    out->thermal_poll = true;
    out->warn = false;
    /* First answer on a board with nothing (usable) stored: it remembers what it is, after a plausible reading. */
    out->latch = true;
  } else if (out->probed && override == YY_VARIANT_OVERRIDE_ACK_ONLY) {
    /* Identity lost and the sensor silent: not trusted to be an rc15. Dark, warned. */
    out->source = YY_VARIANT_BY_LOST;
  } else if (out->probed) {
    /*
     * Nothing at 0x48 and nobody has said which board this is. If the codec answers, the bus works and there is
     * no sensor on it: an rc15 (yy_variant.h says why that is safe on a later board with a dead sensor). If the
     * codec is silent too, the bus itself is not trusted, and GPIO4 stays low.
     */
    out->codec_probed = io->probe_codec != NULL;
    if (out->codec_probed) out->codec_ack = probe(io, io->probe_codec, &out->codec_tries);
    if (out->codec_ack) {
      out->variant = YY_VARIANT_RC15;
      out->source = YY_VARIANT_BY_CODEC;
      out->leds = YY_LEDS_RC15;
      out->warn = false;
    } else {
      out->source = YY_VARIANT_BY_SILENCE;
    }
  }
  /* An override that was ignored is always worth a line. */
  if (out->override_invalid) out->warn = true;
}

const char *yy_variant_name(yy_variant variant) {
  switch (variant) {
    case YY_VARIANT_RC15:
      return "RC15";
    case YY_VARIANT_RC18PLUS:
      return "RC18PLUS";
    default:
      return "UNKNOWN";
  }
}

const char *yy_variant_source_name(yy_variant_source source) {
  switch (source) {
    case YY_VARIANT_BY_NVS:
      return "nvs";
    case YY_VARIANT_BY_ACK:
      return "tmp102 ack";
    case YY_VARIANT_BY_CODEC:
      return "no sensor, codec answered";
    case YY_VARIANT_BY_SILENCE:
      return "nothing answered";
    case YY_VARIANT_BY_LOST:
      return "board settings lost, no sensor answer";
    default:
      return "no i2c bus";
  }
}

const char *yy_led_mode_name(yy_led_mode mode) {
  switch (mode) {
    case YY_LEDS_RC15:
      return "three plain LEDs on GPIO4, GPIO5, GPIO12";
    case YY_LEDS_SK6812:
      return "three SK6812 on GPIO4";
    default:
      return "GPIO4 held low (LEDs dark)";
  }
}

const char *yy_variant_warning(const yy_variant_result *result) {
  if (result == NULL || !result->warn) return "";
  if (result->source == YY_VARIANT_BY_NVS && result->variant == YY_VARIANT_RC15 && result->override_disagrees) {
    return "the stored override says rc15 but a sensor answered at 0x48: the override is obeyed. If this is not "
           "an rc15, type: board auto";
  }
  if (result->source == YY_VARIANT_BY_NVS && result->variant == YY_VARIANT_RC18PLUS && !result->bus_ok) {
    return "this board is stored as rc18 or later but the I2C bus did not start: SENSOR FAULT. The line is kept cool "
           "(no new rings, idle line powered down)";
  }
  if (result->source == YY_VARIANT_BY_NVS && result->variant == YY_VARIANT_RC18PLUS && result->override_disagrees) {
    return "this board is stored as rc18 or later (its sensor answered before, or `board rc18`) but nothing answered "
           "at 0x48 now: SENSOR FAULT. The line is kept cool (no new rings, idle line powered down) until it answers";
  }
  if (result->source == YY_VARIANT_BY_LOST) {
    return "BOARD UNKNOWN: this kit's board type was lost and its temperature sensor did not answer. LEDs are off and, "
           "with no temperature reading, the line powers down between calls (rings still work). Fix: on the console "
           "type board rc15 (old test board) or board rc22d (event kit), then restart. An rc22d that still shows this: "
           "set it aside";
  }
  if (result->source == YY_VARIANT_BY_SILENCE) {
    return "BOARD UNKNOWN: nothing answered on the I2C bus (no sensor at 0x48, no codec at 0x10). LEDs are off, there "
           "is no sound and, with no temperature reading, the line powers down between calls (rings still work). Fix: "
           "on the console type board rc15 (old test board) or board rc22d (event kit), then restart";
  }
  if (result->source == YY_VARIANT_BY_NOTHING) {
    return "BOARD UNKNOWN: the I2C bus did not start. LEDs are off, there is no sound and, with no temperature "
           "reading, the line powers down between calls (rings still work). Fix: on the console type board rc15 (old "
           "test board) or board rc22d (event kit), then restart";
  }
  return "a stored board type that this firmware does not write was found and ignored";
}

bool yy_variant_uses_sk6812(const yy_variant_result *result) {
  return result != NULL && result->leds == YY_LEDS_SK6812;
}

bool yy_variant_parse_override(const char *word, uint8_t *out) {
  if (word == NULL || out == NULL) return false;
  if (strcmp(word, "rc15") == 0) {
    *out = (uint8_t)YY_VARIANT_OVERRIDE_RC15;
  } else if (strcmp(word, "rc18") == 0 || strcmp(word, "rc22d") == 0) {
    *out = (uint8_t)YY_VARIANT_OVERRIDE_RC18PLUS;
  } else if (strcmp(word, "auto") == 0) {
    *out = (uint8_t)YY_VARIANT_OVERRIDE_AUTO;
  } else {
    return false;
  }
  return true;
}

static uint64_t bit(unsigned pin) { return pin < 64u ? (uint64_t)1u << pin : 0u; }

uint64_t yy_variant_plain_led_mask(yy_led_mode mode, unsigned led1, unsigned led2, unsigned led3) {
  if (mode != YY_LEDS_RC15) return 0u;
  return bit(led1) | bit(led2) | bit(led3);
}

bool yy_variant_latch_now(bool latch_wanted, bool read_ok, uint8_t msb, uint8_t lsb) {
  return latch_wanted && read_ok && yy_tmp102_plausible(msb, lsb);
}
