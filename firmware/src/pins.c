#include "yy_pins.h"

#include <stddef.h>

void yy_pins_init(yy_pins *pins, int64_t now_us) {
  if (pins == NULL) return;
  pins->on = false;
  pins->rm = false;
  pins->fr = true;
  pins->fr_high_us = now_us;
  pins->on_us = now_us;
  pins->rm_rise_us = now_us;
  pins->rm_high_total_us = 0;
  pins->rm_fall_us = now_us;
}

static void set_rm(yy_pins *pins, int64_t now_us, bool rm) {
  if (rm && !pins->rm) pins->rm_rise_us = now_us;
  if (!rm && pins->rm) {
    pins->rm_high_total_us += now_us - pins->rm_rise_us;
    pins->rm_fall_us = now_us;
  }
  pins->rm = rm;
}

static void set_fr(yy_pins *pins, int64_t now_us, bool fr) {
  if (fr && !pins->fr) pins->fr_high_us = now_us;
  pins->fr = fr;
}

static void set_on(yy_pins *pins, int64_t now_us, bool on) {
  if (on && !pins->on) pins->on_us = now_us;
  pins->on = on;
}

void yy_pins_request(yy_pins *pins, int64_t now_us, bool slic_on, bool rm, bool fr) {
  if (pins == NULL) return;
  if (pins->rm && !rm) {
    /* Leaving ring mode. F/R leads, and RM follows only when F/R has really been high for the hold. */
    set_fr(pins, now_us, true);
    if (now_us - pins->fr_high_us < YY_PINS_HOLD_US) return;
    set_rm(pins, now_us, false);
    set_on(pins, now_us, slic_on);
    return;
  }
  if (rm) {
    if (!pins->rm) {
      /* Not before RM has rested 4.1 s, whatever the line logic counted. Held at rest meanwhile. */
      if (now_us - pins->rm_fall_us < YY_PINS_MIN_REST_US) {
        set_fr(pins, now_us, true);
        set_on(pins, now_us, slic_on);
        return;
      }
      /* Entering ring mode: only into a SLIC that is powered and has had its time to wake. */
      set_on(pins, now_us, true);
      if (now_us - pins->on_us < YY_PINS_WAKE_US) {
        set_fr(pins, now_us, true);
        return;
      }
      set_rm(pins, now_us, true);
    }
    set_fr(pins, now_us, fr);
    return;
  }
  /* At rest. */
  set_fr(pins, now_us, true);
  set_on(pins, now_us, slic_on);
}

bool yy_pins_stop(yy_pins *pins, int64_t now_us) {
  if (pins == NULL) return true;
  set_fr(pins, now_us, true);
  if (!pins->rm) return true;
  if (now_us - pins->fr_high_us < YY_PINS_HOLD_US) return false;
  set_rm(pins, now_us, false);
  pins->on = false;
  return true;
}

bool yy_pins_shk_valid(const yy_pins *pins, int64_t now_us, int64_t ignore_us) {
  if (pins == NULL) return false;
  return pins->on && now_us - pins->on_us >= ignore_us;
}

int64_t yy_pins_rm_high_us(const yy_pins *pins, int64_t now_us) {
  if (pins == NULL) return 0;
  return pins->rm_high_total_us + (pins->rm && now_us > pins->rm_rise_us ? now_us - pins->rm_rise_us : 0);
}

void yy_pins_order(const yy_pins *pins, yy_pin_write out[3]) {
  yy_pin_write power;
  yy_pin_write rm;
  yy_pin_write fr;
  if (pins == NULL || out == NULL) return;
  power.pin = YY_PIN_PD_ON;
  power.level = pins->on;
  rm.pin = YY_PIN_RM;
  rm.level = pins->rm;
  fr.pin = YY_PIN_FR;
  fr.level = pins->fr;
  if (pins->on) {
    out[0] = power;
    out[1] = pins->rm ? rm : fr;
    out[2] = pins->rm ? fr : rm;
  } else {
    out[0] = fr;
    out[1] = rm;
    out[2] = power;
  }
}
