#include "link_task.h"

#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "audio.h"
#include "board.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_task_wdt.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "led_io.h"
#include "net.h"
#include "ota.h"
#include "power.h"
#include "sdkconfig.h"
#include "temp.h"
#include "ws.h"
#include "yy_pump.h"
#include "yy_line.h"
#include "yy_r7.h"
#include "yy_supply.h"
#include "yy_thermal.h"

#define LINE_PERIOD_MS 5
/* The Worker's presence limit is 65 s, so two pings in a row can go missing before it hangs up. */
#define PING_EVERY_MS 20000
/* A connection must have stayed up this long before the reconnect delay goes back to its shortest. */
#define STABLE_LINK_MS 60000
#define SILENT_LIMIT_MS 70000
#define RING_TEST_MAX_S 6u
/* +5V readings: least time from one start to the next, and from one end to the next start. */
#define POWER_SAMPLE_GAP_US 20000
#define POWER_SAMPLE_REST_US 15000
/* A freshly installed image that has not reached the Worker by then goes back to the one before it. */
#define TRIAL_LIMIT_MS (10u * 60u * 1000u)
#define AUDIO_IN_PREFIX "{\"v\":0,\"type\":\"audio_in\",\"seq\":"

static const char *TAG = "yy_link";

static atomic_bool g_offhook;
static atomic_bool g_ringing;
static atomic_bool g_ring_wanted;
/* A Worker call is bound (yy_r7_bound), as the link task last saw it. */
static atomic_bool g_call_active;
static atomic_uint g_ring_test_ms;
static atomic_uint g_state;
static atomic_uint g_connects;
static atomic_uint g_connect_failures;
static atomic_uint g_ring_trips;
static atomic_uint g_ring_caps;
static atomic_uint g_audio_dropped;
static atomic_bool g_slic_on;
static atomic_uint g_power_blocks;
static atomic_bool g_supply_latched;
static atomic_bool g_supply_ring_ok;
static atomic_uint g_ring_min_mv;
static atomic_uint g_heat_blocks;
/* When the line task last ran, in ms since start. A trial image is not kept while it has stopped. */
static atomic_uint g_line_seen_ms;
/*
 * Looks at the line that found it in use (off-hook or ringing). The update step compares it between its own looks,
 * so a lift and hang-up that both fell inside one stall of the link task still count as "not idle".
 */
static atomic_uint g_line_busy_looks;
/* Network health for status: see link_status. The call's figures are reset when a call starts. */
static atomic_int g_rssi_now;
static atomic_int g_rssi_call_min;
static atomic_uint g_call_stalls;
static atomic_uint g_call_longest_stall_ms;
/* Names each ring request for the heat gate: offers counted by the link, ring tests by line_ring_test. */
static atomic_uint g_ring_gen;
static atomic_uint g_test_gen;

static store_settings g_settings;
static yy_kit g_kit;
static yy_r7_link g_link;
static ws_conn g_ws;
/* Everything between the socket and the codec that is not hardware lives in src/pump.c and is host-tested. */
static yy_pump g_pump;

bool line_offhook(void) { return atomic_load(&g_offhook); }

bool link_line_busy(void) {
  return atomic_load(&g_offhook) || atomic_load(&g_ringing) || atomic_load(&g_ring_wanted) ||
         atomic_load(&g_ring_test_ms) > 0u || atomic_load(&g_call_active);
}

ring_test_result line_ring_test(uint32_t seconds) {
  if (atomic_load(&g_offhook)) return RING_TEST_OFFHOOK;
  if (atomic_load(&g_supply_latched)) return RING_TEST_SUPPLY_FAILED;
  if (!atomic_load(&g_supply_ring_ok)) return RING_TEST_SUPPLY;
  /* The line task would refuse it anyway (the heat gate). Said here so the console can say why. */
  if (temp_no_ring()) return RING_TEST_HOT;
  if (seconds == 0u || seconds > RING_TEST_MAX_S) seconds = RING_TEST_MAX_S;
  atomic_fetch_add(&g_test_gen, 1u);
  atomic_store(&g_ring_test_ms, seconds * 1000u);
  return RING_TEST_STARTED;
}

/* The Worker's latest refusal word, for `status`. Written by the link task, read by the console. */
static char g_refusal[33];
static portMUX_TYPE g_refusal_lock = portMUX_INITIALIZER_UNLOCKED;

/* Keeps only lower-case letters, digits and underscores, which is all a contract error word is made of. */
static void note_refusal(const char *token, char out[sizeof g_refusal]) {
  size_t n = 0u;
  while (n + 1u < sizeof g_refusal && token[n] != '\0') {
    char c = token[n];
    out[n] = ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') ? c : '?';
    n++;
  }
  out[n] = '\0';
  portENTER_CRITICAL(&g_refusal_lock);
  memcpy(g_refusal, out, sizeof g_refusal);
  portEXIT_CRITICAL(&g_refusal_lock);
}

void link_get_status(link_status *out) {
  portENTER_CRITICAL(&g_refusal_lock);
  memcpy(out->last_refusal, g_refusal, sizeof out->last_refusal);
  portEXIT_CRITICAL(&g_refusal_lock);
  out->state = (link_state)atomic_load(&g_state);
  out->offhook = atomic_load(&g_offhook);
  out->ringing = atomic_load(&g_ringing);
  out->slic_on = atomic_load(&g_slic_on);
  out->ring_power_blocks = atomic_load(&g_power_blocks);
  out->guard_trips = board_guard_trips();
  out->supply_latched = atomic_load(&g_supply_latched);
  out->supply_ring_ok = atomic_load(&g_supply_ring_ok);
  out->supply_hold_mv = CONFIG_YY_RAIL_HOLDS_MV;
  out->ring_min_mv = atomic_load(&g_ring_min_mv);
  out->connects = atomic_load(&g_connects);
  out->connect_failures = atomic_load(&g_connect_failures);
  out->ring_trips = atomic_load(&g_ring_trips);
  out->ring_caps = atomic_load(&g_ring_caps);
  out->ring_heat_blocks = atomic_load(&g_heat_blocks);
  out->audio_bytes_dropped = atomic_load(&g_audio_dropped);
  out->rssi_now = atomic_load(&g_rssi_now);
  out->rssi_call_min = atomic_load(&g_rssi_call_min);
  out->call_stalls = atomic_load(&g_call_stalls);
  out->call_longest_stall_ms = atomic_load(&g_call_longest_stall_ms);
  out->wifi_drops = net_drops();
}

/* ---- line task: hook switch in, ring pins out ---- */

_Static_assert(CONFIG_YY_HANGUP_MS > 95, "Hook debounce must exceed a dial break");
static yy_digit_queue g_digits;

static void line_task(void *arg) {
  yy_pulse pulse = {0};
  yy_line line;
  yy_line_config cfg;
  TickType_t wake = xTaskGetTickCount();
  int64_t last = esp_timer_get_time();
  int64_t sample_start_us = -POWER_SAMPLE_GAP_US;
  int64_t sampled_us = -POWER_SAMPLE_GAP_US;
  int64_t sample_gap_us = POWER_SAMPLE_GAP_US;
  yy_supply supply;
  yy_supply_reading reading;
  int64_t rm_high_seen = 0;
  yy_ring_gate heat_gate;
  yy_heat_policy heat;
  (void)arg;
  yy_line_default_config(&cfg);
  cfg.ring_hz = CONFIG_YY_RING_HZ;
  cfg.ring_on_ms = CONFIG_YY_RING_ON_MS;
  cfg.ring_off_ms = CONFIG_YY_RING_OFF_MS;
  cfg.ring_cap_ms = (uint32_t)CONFIG_YY_RING_CAP_S * 1000u;
  cfg.hangup_ms = CONFIG_YY_HANGUP_MS;
  cfg.idle_off_ms = CONFIG_YY_SLIC_IDLE_OFF_MS;
  yy_line_init(&line, &cfg);
  yy_supply_init(&supply, CONFIG_YY_RAIL_HOLDS_MV);
  yy_ring_gate_init(&heat_gate);
  /* Two independent checks on this task: the ring guard (150 ms) and the task watchdog, which resets the chip. */
  (void)esp_task_wdt_add(NULL);
  board_guard_start();
  for (;;) {
    int64_t now;
    uint32_t elapsed;
    uint32_t test_left;
    yy_line_event ev;
    bool want;
    bool allowed;
    board_line_claim claim;
    bool rm_pin;
    bool loaded;
    int64_t sample_now;
    bool shk;
    bool shk_valid;
    int64_t rm_high_us;
    uint32_t rm_high_ms;
    vTaskDelayUntil(&wake, pdMS_TO_TICKS(LINE_PERIOD_MS));
    atomic_store(&g_line_seen_ms, (unsigned)(esp_timer_get_time() / 1000));
    board_guard_kick();
    (void)esp_task_wdt_reset();
    now = esp_timer_get_time();
    elapsed = (uint32_t)((now - last) / 1000);
    if (elapsed == 0u) continue;
    last += (int64_t)elapsed * 1000;
    test_left = atomic_load(&g_ring_test_ms);
    if (test_left > 0u) {
      test_left = test_left > elapsed ? test_left - elapsed : 0u;
      atomic_store(&g_ring_test_ms, test_left);
    }
    /*
     * What the RM pin really did since the last pass. It can differ from what the line logic asked for: a drop
     * held over until F/R had been forward long enough, or a stop made by the guard while this task was stalled.
     * Burst length, rest owed and the supply check all follow the pin.
     */
    board_ring_pin(&rm_pin, &rm_high_us);
    rm_high_ms = (uint32_t)((rm_high_us - rm_high_seen) / 1000);
    /* Never more than the interval; what does not fit is carried to the next pass, not lost. */
    if (rm_high_ms > elapsed) rm_high_ms = elapsed;
    rm_high_seen += (int64_t)rm_high_ms * 1000;
    yy_line_account(&line, elapsed, rm_high_ms, rm_pin);
    /*
     * +5V. Readings start at least 20 ms apart (the pin map's limit), and at least 15 ms after the last one
     * ended, so a pass that was held up and the overdue one behind it cannot take two back to back. Each gap is
     * then lengthened by zero, one or two passes at random: a fixed spacing falls into step with the ring
     * waveform (F/R reverses every 25 ms at 20 Hz), and every sample of a ring would then see the same point of
     * it. The RM pin is read on both sides of the reading: only a sample taken with RM high throughout counts as
     * one under ring load. (RM can fall in between, by the guard; it cannot rise, since only this task raises it,
     * at the end of a pass.)
     */
    loaded = false;
    sample_now = esp_timer_get_time();
    if (sample_now - sample_start_us >= sample_gap_us && sample_now - sampled_us >= POWER_SAMPLE_REST_US) {
      bool rm_before;
      bool rm_after;
      int64_t unused;
      sample_start_us = sample_now;
      board_ring_pin(&rm_before, &unused);
      power_sample();
      board_ring_pin(&rm_after, &unused);
      sampled_us = esp_timer_get_time();
      sample_gap_us = POWER_SAMPLE_GAP_US + (int64_t)(esp_random() % 3u) * LINE_PERIOD_MS * 1000;
      loaded = rm_before && rm_after;
    }
    /*
     * A ring needs a supply that can carry it, and the only real test is the ring itself. src/supply.c decides:
     * a strong source or a held rail with RM low, and every sample taken with RM high judged alone, two low ones
     * in a row being a sag. A request that fails is over, and a sag under load stops all ringing until restart.
     * A sample carried over from an earlier pass is not judged under load again.
     */
    want = atomic_load(&g_ring_wanted) || test_left > 0u;
    /*
     * Too warm for a new ring, or no temperature reading (rc18 and later, src/thermal.c, 60 C by default): the line
     * is not let start ringing, judged on the line's own state, so a ring it is already driving goes on and
     * back-to-back requests cannot slip one past: each offer or ring test has its own generation, and a new one ends
     * the ring the line was driving before it is judged. On an rc15 there is no sensor, and heat.refuse_rings is
     * false; on an unknown board too.
     */
    temp_policy(&heat);
    want = yy_ring_gate_step(&heat_gate, want, atomic_load(&g_ring_gen) + atomic_load(&g_test_gen), heat.refuse_rings,
                             line.ringing);
    atomic_store(&g_heat_blocks, heat_gate.refused);
    power_reading(&reading);
    reading.loaded = loaded;
    allowed = yy_supply_step(&supply, want, rm_pin, &reading);
    atomic_store(&g_power_blocks, supply.blocks);
    atomic_store(&g_supply_latched, supply.latched);
    atomic_store(&g_ring_min_mv, supply.ring_min_mv);
    atomic_store(&g_supply_ring_ok,
                 reading.ok && !supply.latched && (reading.strong_source || reading.avg_mv >= supply.hold_mv));
    claim = board_line_claim_pins();
    if (claim == BOARD_LINE_NOT_OURS) {
      /*
       * The guard is finishing a stop, or a restart has begun. The line logic waits; its pins are not its own.
       * The time still counts towards the ring request's cap.
       */
      yy_line_wait(&line, elapsed);
      continue;
    }
    if (claim == BOARD_LINE_REGAINED) {
      /*
       * This task stalled long enough for the guard to take the pins, and it may have ended a ring and powered the
       * SLIC down. The pins are this task's again from this call on. The line logic forgets what it was driving
       * and starts again from "powered down"; its outputs are applied below in this same pass.
       */
      yy_line_force_rest(&line);
    }
    /* No burst starts, or starts again after the pin module refused it, except on a valid on-hook sample. */
    /*
     * The heat fall-back (55 C by default, off again at 50 C, or no reading): while it is on, an idle line is powered
     * down between looks at the hook switch, as the pin map asks, whatever the build's idle setting. A call is never
     * touched.
     */
    yy_line_set_idle_fallback(&line, heat.keep_idle_off ? (uint16_t)CONFIG_YY_THERMAL_IDLE_OFF_MS : 0u);
    shk = board_shk_high(&shk_valid);
    ev = yy_line_advance_valid(&line, elapsed, shk, shk_valid, want && allowed);
    board_apply_line(line.slic_on, line.rm, line.fr);
    atomic_store(&g_slic_on, line.slic_on);
    atomic_store(&g_offhook, line.offhook);
    char digit = yy_pulse_sample(&pulse, line.offhook, shk, shk_valid, elapsed);
    if (digit && atomic_load(&g_call_active)) (void)yy_digit_push(&g_digits, digit);
    audio_set_loop_open(yy_line_loop_open(&line));
    atomic_store(&g_ringing, line.ringing);
    if (line.offhook || line.ringing) {
      atomic_fetch_add(&g_line_busy_looks, 1u);
      /* Here, not only in the link task (which may be busy reconnecting): no flash write starts after this. */
      ota_line_busy();
    }
    atomic_store(&g_ring_trips, line.ring_trips);
    atomic_store(&g_ring_caps, line.ring_caps);
    {
      /* What the RM pin really did: a rise the pin module held back does not light the ring colour. */
      bool rm_now;
      int64_t unused_us;
      board_ring_pin(&rm_now, &unused_us);
      leds_line(line.offhook, rm_now);
    }
    leds_thermal_fault(heat.too_warm);
    leds_sensor_fault(heat.fault);
    /* The link task reads the hook position itself (g_offhook above), so no event can be lost on the way. */
    if (ev == YY_LINE_OFFHOOK) atomic_store(&g_ring_test_ms, 0u);
  }
}

bool line_task_start(void) {
  return xTaskCreate(line_task, "yy_line", 3072, NULL, 12, NULL) == pdPASS;
}

/* ---- link task: core, revision 7 link, device socket ---- */

static int64_t g_next_try;
static int64_t g_link_since;
static uint32_t g_backoff_ms = 2000u;
static bool g_reported_offhook;

/*
 * Every loss of the connection waits before the next attempt, including one the server accepted and then closed
 * (a revoked credential, a revision mismatch). The wait doubles up to 30 s and only returns to 2 s after a
 * connection has stayed up for a minute, so a server that keeps closing is not hammered with TLS handshakes.
 */
static char g_rx[YY_DOWNLINK_FRAME_MAX + 8u];

static void drop_link(const char *why) {
  int64_t now = esp_timer_get_time();
  /* A message cut off by the disconnect may be part of an audio frame. */
  memset(g_rx, 0, sizeof g_rx);
  if (g_ws.open || g_ws.ws != NULL) ESP_LOGW(TAG, "link down: %s", why);
  if (g_ws.open && now - g_link_since > (int64_t)STABLE_LINK_MS * 1000) g_backoff_ms = 2000u;
  ws_close(&g_ws);
  (void)yy_r7_disconnected(&g_link);
  g_next_try = now + (int64_t)g_backoff_ms * 1000;
  if (g_backoff_ms < 30000u) g_backoff_ms *= 2u;
}

/*
 * The core follows the handset by comparing what it was last told with where the hook switch is now. Nothing is
 * queued, so nothing can be dropped while this task is busy with the network: however long it was away, the core
 * ends up agreeing with the phone. A lift and hang-up that both happened while it was away are simply not a call.
 */
static void hook_events(void) {
  bool offhook = line_offhook();
  yy_result r;
  if (offhook == g_reported_offhook) return;
  g_reported_offhook = offhook;
  if (offhook) {
    char intent[40];
    snprintf(intent, sizeof intent, "intent_%08x%08x", (unsigned)esp_random(), (unsigned)esp_random());
    r = yy_r7_offhook(&g_link, intent);
    ESP_LOGI(TAG, "off-hook (core result %d)", (int)r);
  } else {
    r = yy_r7_onhook(&g_link);
    ESP_LOGI(TAG, "on-hook (core result %d)", (int)r);
  }
}

/* ---- the pump's view of this platform: the device socket and the audio task's buffers ---- */

static void note_send_time(int64_t started_us);
static bool io_send_text(void *ctx, const char *json, size_t len) {
  int64_t started = esp_timer_get_time();
  bool ok;
  (void)ctx;
  ok = ws_send_text(&g_ws, json, len);
  note_send_time(started);
  return ok;
}
/* A send that blocks is the socket backing up: the network is not taking the call's audio. Timed, never logged. */
static void note_send_time(int64_t started_us) {
  uint32_t ms = (uint32_t)((esp_timer_get_time() - started_us) / 1000);
  if (ms <= LINK_STALL_MS || !audio_call_live()) return;
  atomic_fetch_add(&g_call_stalls, 1u);
  if (ms > atomic_load(&g_call_longest_stall_ms)) atomic_store(&g_call_longest_stall_ms, ms);
}
static bool io_send_binary(void *ctx, const void *data, size_t len) {
  int64_t started = esp_timer_get_time();
  bool ok;
  (void)ctx;
  ok = ws_send_binary(&g_ws, data, len);
  note_send_time(started);
  return ok;
}
static void io_call_start(void *ctx) {
  (void)ctx;
  atomic_store(&g_call_stalls, 0u);
  atomic_store(&g_call_longest_stall_ms, 0u);
  atomic_store(&g_rssi_call_min, 0);
  audio_call_start();
}
static void io_call_end(void *ctx) {
  (void)ctx;
  audio_call_end();
}
static bool io_call_live(void *ctx) {
  (void)ctx;
  return audio_call_live();
}
static uint32_t io_play_space(void *ctx) {
  (void)ctx;
  return audio_play_space();
}
static bool io_play_push(void *ctx, const int16_t *samples, uint32_t count) {
  (void)ctx;
  return audio_play_push(samples, count);
}
static uint32_t io_capture_used(void *ctx) {
  (void)ctx;
  return audio_capture_used();
}
static uint32_t io_capture_pop(void *ctx, int16_t *samples, uint32_t count) {
  (void)ctx;
  return audio_capture_pop(samples, count);
}

static const yy_pump_io k_pump_io = {NULL,          io_send_text,  io_send_binary, io_call_start,   io_call_end,
                                     io_call_live,  io_play_space, io_play_push,   io_capture_used, io_capture_pop};

/*
 * A new image on trial (just installed) is kept only once it has shown that it works: the Worker admitted its
 * connection (its kit_info_ok, not socket_ready or a pong) and that connection has lasted YY_OTA_TRIAL_PROOF_MS,
 * the audio task is reading codec frames, and the line task is running. A reset before then boots the previous
 * image. A connection not admitted within TRIAL_ADMIT_MS is dropped and made again. If it has not managed all that
 * within TRIAL_LIMIT_MS, it goes back by itself, but only while the line is idle.
 */
#define TRIAL_ADMIT_MS 30000u
static int64_t g_admitted_since;
static uint32_t g_audio_frames_seen;
static int64_t g_audio_moved_at;
static void trial_step(void) {
  int64_t now = esp_timer_get_time();
  bool line_ok;
  bool audio_ok;
  uint32_t admitted_ms;
  uint32_t frames;
  if (!ota_on_trial()) return;
  /* Audio counts only while its task is really reading codec frames (one every 20 ms). */
  frames = audio_frames_read();
  if (frames != g_audio_frames_seen) {
    g_audio_frames_seen = frames;
    g_audio_moved_at = now;
  }
  audio_ok = g_pump.audio && g_audio_moved_at != 0 && now - g_audio_moved_at < 1000 * 1000;
  if (g_ws.open && !yy_r7_admitted(&g_link) && now - g_link_since > (int64_t)TRIAL_ADMIT_MS * 1000) {
    /* A hello the Worker held back (its rate limit) is never admitted on that socket: start a new one. */
    drop_link("not admitted");
  }
  if (!g_ws.open || !yy_r7_admitted(&g_link)) {
    g_admitted_since = 0;
  } else if (g_admitted_since == 0) {
    g_admitted_since = now;
  }
  admitted_ms = g_admitted_since == 0 ? 0u : (uint32_t)((now - g_admitted_since) / 1000);
  line_ok = (uint32_t)(now / 1000) - atomic_load(&g_line_seen_ms) < 1000u;
  if (yy_ota_trial_proved(admitted_ms, audio_ok, line_ok)) {
    ota_keep();
    return;
  }
  if (!line_offhook() && !atomic_load(&g_ringing) && now > (int64_t)TRIAL_LIMIT_MS * 1000) ota_give_up();
}

/*
 * Updates over the air (src/ota.c decides, main/ota.c does). A download runs only while the line is idle and
 * stops if the phone is lifted or a ring comes in; the restart into a new image waits for an idle line too.
 */
static uint32_t g_busy_looks_seen;
/* The audio_settings strength last handed to the audio side (-1: none yet). Link task only. */
static int g_room_applied = -1;

static void update_step(uint32_t elapsed) {
  yy_ota_outcome outcome;
  uint32_t busy_looks = atomic_load(&g_line_busy_looks);
  uint32_t now_ms = (uint32_t)(esp_timer_get_time() / 1000);
  /*
   * In use if it is now, or was at any look since the last step. Before a restart, also if the line task has not
   * looked for 200 ms: then nothing is known about the line, and the restart waits. A download is not stopped for
   * that alone, since writing flash can hold the line task up that long; it would start again from zero every time.
   */
  bool in_use = line_offhook() || busy_looks != g_busy_looks_seen ||
                (g_link.ota.state == YY_OTA_RESTARTING && now_ms - atomic_load(&g_line_seen_ms) > 200u);
  g_busy_looks_seen = busy_looks;
  if (ota_finished(&outcome)) yy_ota_download_done(&g_link.ota, outcome);
  switch (yy_r7_ota_step(&g_link, in_use, atomic_load(&g_ringing), elapsed)) {
    case YY_OTA_DO_START:
      if (!ota_start(g_settings.host, g_settings.token, g_link.ota.version, g_link.ota.size)) {
        yy_ota_download_done(&g_link.ota, YY_OTA_FAILED_DOWNLOAD);
      }
      break;
    case YY_OTA_DO_ABORT:
      ota_abort();
      break;
    case YY_OTA_DO_RESTART:
      ESP_LOGI(TAG, "restarting into firmware %s", g_link.ota.version);
      /* The "restarting" status went out when the download finished; this closes the socket cleanly first. */
      if (g_ws.open) drop_link("restarting for an update");
      esp_restart();
      break;
    default:
      break;
  }
  trial_step();
  /*
   * The background noise filter strength from the Worker's audio_settings, when it changes. The Worker sends the
   * same value again on every connection, which leaves a value set from the console in place; a new value from the
   * dashboard replaces it.
   */
  if (g_link.room_filter >= 0 && g_link.room_filter != g_room_applied) {
    g_room_applied = g_link.room_filter;
    (void)audio_set_room_filter(g_room_applied);
  }
}

static void link_task(void *arg) {
  /* Big enough for one downlink audio frame; control datagrams are far smaller. */
  int64_t last_tick = esp_timer_get_time();
  int64_t last_rx = 0;
  int64_t last_ping = 0;
  int64_t last_rssi = 0;
  uint32_t pings = 0u;
  yy_kit_config cfg;
  (void)arg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = g_settings.generation;
  yy_kit_init(&g_kit, &cfg);
  (void)yy_bind_ringer_adapter(&g_kit, yy_platform_ringer_adapter());
  yy_r7_init(&g_link, &g_kit);
  g_link.digits = &g_digits;
  (void)yy_r7_set_firmware_version(&g_link, YY_FIRMWARE_VERSION);
  yy_ota_init(&g_link.ota, YY_FIRMWARE_VERSION, ota_capacity());
  {
    char rolled_back[YY_FIRMWARE_VERSION_MAX + 1u];
    if (ota_rolled_back(rolled_back, sizeof rolled_back)) yy_ota_rolled_back(&g_link.ota, rolled_back);
  }
  yy_pump_init(&g_pump, &g_link, &k_pump_io,
               audio_available() && yy_bind_audio_adapter(&g_kit, yy_platform_audio_adapter()) == YY_OK &&
                   yy_bind_media(&g_kit, audio_media_region(), YY_POOL_PSRAM) == YY_OK);
  if (!g_pump.audio) ESP_LOGW(TAG, "no audio path: calls will connect but stay silent");

  for (;;) {
    int64_t now = esp_timer_get_time();
    uint32_t elapsed = (uint32_t)((now - last_tick) / 1000);
    bool can_link = store_has_link(&g_settings) && net_up();

    if (!can_link) {
      if (g_ws.open) drop_link("Wi-Fi lost");
      atomic_store(&g_state, store_has_link(&g_settings) ? LINK_NO_WIFI : LINK_NO_SETTINGS);
      vTaskDelay(pdMS_TO_TICKS(50));
    } else if (!g_ws.open) {
      atomic_store(&g_state, LINK_CONNECTING);
      if (now >= g_next_try) {
        if (ws_open(&g_ws, g_settings.host, g_settings.token, 10000)) {
          atomic_fetch_add(&g_connects, 1u);
          last_rx = last_ping = g_link_since = esp_timer_get_time();
          (void)yy_r7_connected(&g_link);
          ESP_LOGI(TAG, "device socket open");
        } else {
          atomic_fetch_add(&g_connect_failures, 1u);
          g_next_try = esp_timer_get_time() + (int64_t)g_backoff_ms * 1000;
          if (g_backoff_ms < 30000u) g_backoff_ms *= 2u;
        }
      } else {
        vTaskDelay(pdMS_TO_TICKS(50));
      }
    } else {
      size_t len = 0;
      ws_result got = ws_read(&g_ws, g_rx, sizeof g_rx, &len, 20);
      if (got == WS_CLOSED) {
        drop_link("closed by the server or the network");
      } else if (got != WS_NOTHING) {
        last_rx = esp_timer_get_time();
        if (got == WS_TEXT) {
          yy_result r = yy_r7_ingest(&g_link, g_rx, len);
          /*
           * Result code only. Datagram contents are never logged. A repeat or a late arrival is the link working
           * as designed (either side may send again when unsure), so it is not a warning.
           */
          if (r == YY_IGNORED_DUPLICATE || r == YY_IGNORED_LATE) {
            ESP_LOGI(TAG, "server datagram already seen, ignored (core result %d)", (int)r);
          } else if (r == YY_ERR_SERVER_REFUSED || r == YY_ERR_UNAUTHORIZED || r == YY_ERR_BUSY) {
            /*
             * The Worker said no, and why: one word from the contract's short list (not_found, opt_in_required,
             * not_configured, ...). It is the one part of a datagram that is shown, cut down to that alphabet.
             */
            char reason[sizeof g_refusal];
            note_refusal(g_link.last_error, reason);
            ESP_LOGW(TAG, "the Worker refused: %s (core result %d)", reason, (int)r);
          } else if (r != YY_OK) {
            ESP_LOGW(TAG, "server datagram not applied (core result %d)", (int)r);
          }
        } else if (got == WS_BINARY) {
          yy_pump_on_binary(&g_pump, g_rx, len);
          /* The frame is in the core's slot now. It is not left behind in the receive buffer as well. */
          memset(g_rx, 0, len);
        } else {
          ESP_LOGW(TAG, "oversized server datagram dropped");
        }
      }
    }

    /* The signal, once a second. During a call the weakest reading is kept as well. */
    if (now - last_rssi >= 1000000) {
      int dbm = 0;
      last_rssi = now;
      if (net_rssi(&dbm)) {
        int low = atomic_load(&g_rssi_call_min);
        atomic_store(&g_rssi_now, dbm);
        if (audio_call_live() && (low == 0 || dbm < low)) atomic_store(&g_rssi_call_min, dbm);
      } else {
        atomic_store(&g_rssi_now, 0);
      }
    }

    hook_events();
    if (elapsed > 0u) {
      last_tick += (int64_t)elapsed * 1000;
      (void)yy_r7_tick(&g_link, elapsed);
    }
    update_step(elapsed);

    yy_pump_step(&g_pump, g_ws.open);
    atomic_store(&g_audio_dropped, g_pump.dropped_bytes);

    if (g_ws.open) {
      now = esp_timer_get_time();
      if (yy_r7_ready(&g_link) && now - last_ping > (int64_t)PING_EVERY_MS * 1000) {
        char nonce[16];
        snprintf(nonce, sizeof nonce, "k%08x", (unsigned)++pings);
        (void)yy_r7_ping(&g_link, nonce);
        last_ping = now;
      }
      if (!yy_pump_flush(&g_pump)) {
        drop_link("send failed");
      } else if (now - last_rx > (int64_t)SILENT_LIMIT_MS * 1000) {
        drop_link("server silent");
      } else {
        atomic_store(&g_state, yy_r7_ready(&g_link) ? LINK_READY : LINK_SOCKET_UP);
      }
    }

    /* The line task rings only while the core says this kit is ringing for an outstanding offer. */
    /* The generation first, so the line task never sees a new offer's request under the old one's name. */
    atomic_store(&g_ring_gen, g_link.diag.rings_offered);
    atomic_store(&g_ring_wanted, yy_r7_ring_outstanding(&g_link) && yy_local_ringing(&g_kit));
    atomic_store(&g_call_active, yy_r7_bound(&g_link));
    leds_wifi(net_up());
    leds_link(g_ws.open && yy_r7_ready(&g_link));
  }
}

bool link_task_start(const store_settings *settings) {
  g_settings = *settings;
  /* The TLS handshake and certificate check run on this task's stack. It also decides whether a new image is kept. */
  return xTaskCreate(link_task, "yy_link", 12288, NULL, 5, NULL) == pdPASS;
}
