#include "console.h"

#include <errno.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "audio.h"
#include "yy_audio.h"
#include "boardvar.h"
#include "esp_console.h"
#include "esp_heap_caps.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"
#include "led_io.h"
#include "link_task.h"
#include "net.h"
#include "portal.h"
#include "power.h"
#include "store.h"
#include "temp.h"
#include "yy_portal.h"
#include "yy_probe.h"

static int cmd_wifi(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "forget") == 0) {
    /*
     * F-8: the Wi-Fi name and password only. The Worker host, credential and generation stay, so no new setup
     * code is needed. Then a restart, and with no Wi-Fi stored the hotspot opens (Wi-Fi-only page). Not while the
     * line is in use: the restart would end the call or the ring.
     */
    if (link_line_busy()) {
      printf("not done: the handset is up, a ring is on, or a call is bound. Hang up and try again.\n");
      return 1;
    }
    if (store_unreadable()) {
      printf("not done: this build cannot read the saved settings, so the Wi-Fi cannot be erased on its own.\n"
             "`forget` erases all of them (a new setup code is then needed).\n");
      return 1;
    }
    printf("Forgetting the Wi-Fi (the Worker link is kept) and restarting into the setup hotspot...\n");
    portal_forget_wifi_and_restart();
    printf("not sure it is done: the Wi-Fi may be only partly erased, and the hotspot (if open) was shut.\n"
           "Check `status`, then run `wifi forget` again.\n");
    return 1;
  }
  if (argc < 2 || argc > 3) {
    printf("usage: wifi <name> [password]   (quote a name that has spaces)\n"
           "       wifi forget              forget the Wi-Fi only, keep the Worker link, reopen the hotspot\n"
           "       (a network really called forget: wifi forget \"\" for an open one, or give its password)\n");
    return 1;
  }
  if (!store_set_wifi(argv[1], argc == 3 ? argv[2] : "")) {
    printf("not saved: name up to 32 characters, password up to 64\n");
    return 1;
  }
  /* An open setup hotspot has nothing left to do. */
  portal_wifi_stored();
  printf("Wi-Fi saved. Type restart to use it.\n");
  return 0;
}

static int cmd_worker(int argc, char **argv) {
  if (argc != 2 || !store_set_host(argv[1])) {
    printf("usage: worker <host>   e.g. my-worker.example.workers.dev (no https://, no path)\n");
    return 1;
  }
  printf("Worker host saved. Type restart to use it.\n");
  return 0;
}

static int cmd_credential(int argc, char **argv) {
  unsigned long generation = argc == 3 ? strtoul(argv[2], NULL, 10) : 0ul;
  if (argc != 3 || generation == 0ul || !store_set_credential(argv[1], (uint32_t)generation)) {
    printf("usage: credential <token> <credentialGeneration>   (both from this kit's credential file)\n");
    return 1;
  }
  /* The console shows what you type, like any terminal. This firmware never prints the token again after that. */
  printf("Kit credential saved. Type restart to use it.\n");
  return 0;
}


/* Tenths of a degree, sign handled apart so that -0.5 does not print as 0.5. */
static void print_mc(int32_t mc) {
  int32_t a = mc < 0 ? -mc : mc;
  printf("%s%d.%d C", mc < 0 ? "-" : "", (int)(a / 1000), (int)(a % 1000 / 100));
}

/* One line: the board temperature, and what the heat limits are doing. */
static void print_temp_line(void) {
  temp_status t;
  yy_heat_policy heat;
  temp_get(&t);
  temp_policy(&heat);
  if (heat.fault && heat.refuse_rings) {
    printf("WARNING       no temperature reading (sensor fault): no new rings, and the line powers down between "
           "calls, until the sensor answers\n");
  } else if (heat.fault) {
    printf("WARNING       board unknown, so no temperature reading: the line powers down between calls (rings "
           "still work). Fix: type board rc15 or board rc22d, then restart\n");
  }
  if (!t.polling) {
    if (!heat.fault) printf("temperature   no sensor on this board\n");
    return;
  }
  printf("temperature   ");
  if (t.have) {
    print_mc(t.last_mc);
  } else {
    printf("no reading (%u failed reads)", (unsigned)t.reads_failed);
  }
  if (t.no_ring) printf(", new rings refused");
  if (t.fallback) printf(", idle line powered down between looks");
  if (t.hot) printf(", HOT");
  printf("\n");
}

static void print_board_line(void) {
  const yy_variant_result *v = boardvar_get();
  const char *name = v->variant == YY_VARIANT_RC15       ? "v1.9-rc15"
                     : v->variant == YY_VARIANT_RC18PLUS ? "v1.9-rc18 or later (rc22d)"
                                                         : "unknown";
  printf("board         %s (%s)\n", name, yy_variant_source_name(v->source));
  if (v->warn) printf("board warning %s\n", yy_variant_warning(v));
}

static int cmd_status(int argc, char **argv) {
  static const char *const names[] = {"settings missing", "waiting for Wi-Fi", "connecting to the Worker",
                                      "socket open, waiting for the Worker", "ready"};
  static const char *const sources[] = {"not read", "default current (USB-A style)", "1.5 A", "3.0 A"};
  store_settings s;
  link_status st;
  power_status pw;
  (void)argc;
  (void)argv;
  store_load(&s);
  link_get_status(&st);
  power_get(&pw);
  print_board_line();
  printf("wifi          %s (%s)\n", store_has_wifi(&s) ? s.ssid : "not set", net_up() ? "up" : "down");
  if (net_failing_ms() > 0u) {
    /* No network name here: "refused", not "wifi", so console filters that drop "wifi" lines keep it. */
    portal_status ps;
    unsigned secs = (unsigned)(net_failing_ms() / 1000u);
    portal_get_status(&ps);
    if (ps.open) {
      printf("refused       for %u s (not found or wrong password); the setup hotspot is open\n", secs);
    } else if (ps.spent) {
      printf("refused       for %u s (not found or wrong password); the setup hotspot's time is used up for this "
             "power-up (power off and on, or wifi forget)\n", secs);
    } else if (ps.started) {
      printf("refused       for %u s (not found or wrong password); the setup hotspot opened and closed, and opens "
             "again after the Wi-Fi has been back\n", secs);
    } else {
      printf("refused       for %u s (not found or wrong password); the setup hotspot opens by itself at %d s\n", secs,
             CONFIG_YY_AUTO_PORTAL_S);
    }
  }
  printf("worker        %s\n", s.host[0] != '\0' ? s.host : "not set");
  printf("credential    %s\n", s.token[0] != '\0' ? "set" : "not set");
  printf("link          %s\n", names[st.state]);
  printf("handset       %s%s\n", st.offhook ? "off-hook" : "on-hook", st.ringing ? ", ringing" : "");
  printf("line power    %s\n", st.slic_on ? "on" : "off (idle, woken briefly to check the hook switch)");
  if (pw.adc_ok) {
    printf("usb supply    %s, +5V %d mV (a ring needs %u), ringing %s\n", sources[pw.source], pw.rail_mv,
           (unsigned)st.supply_hold_mv,
           st.supply_latched ? "stopped until restart: a ring pulled +5V too low" : st.supply_ring_ok ? "allowed" : "not allowed");
    if (st.ring_min_mv > 0u) printf("last ring     +5V fell to %u mV while ringing\n", (unsigned)st.ring_min_mv);
  } else {
    printf("usb supply    cannot be read: ringing is disabled\n");
  }
  printf("connects      %u ok, %u failed\n", (unsigned)st.connects, (unsigned)st.connect_failures);
  /* "signal", not "wifi": this line carries no network name, and console filters drop lines that start "wifi". */
  if (st.rssi_now != 0) {
    printf("signal        %d dBm now (%s)", st.rssi_now,
           st.rssi_now >= -60 ? "good" : st.rssi_now >= -70 ? "fair" : st.rssi_now >= -80 ? "weak" : "very weak");
  } else {
    printf("signal        not joined");
  }
  if (st.rssi_call_min != 0) printf(", weakest %d dBm in the latest call", st.rssi_call_min);
  printf(", network lost %u times since start\n", (unsigned)st.wifi_drops);
  printf("stalls        %u sends over %u ms in the latest call, longest %u ms\n", (unsigned)st.call_stalls,
         (unsigned)LINK_STALL_MS, (unsigned)st.call_longest_stall_ms);
  if (st.last_refusal[0] != '\0') printf("last refusal  the Worker said: %s\n", st.last_refusal);
  printf("rings         %u answered while ringing, %u stopped by the time cap, %u refused for supply\n",
         (unsigned)st.ring_trips, (unsigned)st.ring_caps, (unsigned)st.ring_power_blocks);
  if (st.ring_heat_blocks > 0u) {
    printf("heat          %u rings refused because the board read too warm\n", (unsigned)st.ring_heat_blocks);
  }
  print_temp_line();
  /* Internal RAM, where Wi-Fi, TCP and TLS buffers live: the lowest is what a call or an update download left. It
   * adds up each internal heap's own low mark, so it can read lower than any one moment was. TLS needs one 16 KB
   * block, hence the largest. */
  printf("memory        %u KB internal free now (largest block %u KB), lowest about %u KB since start\n",
         (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024u),
         (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL) / 1024u),
         (unsigned)(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL) / 1024u));
  if (st.guard_trips > 0u) printf("ring guard    took the line pins %u times: the line task stalled\n", (unsigned)st.guard_trips);
  printf("audio         %s, %u unmatched downlink bytes dropped\n", audio_available() ? "codec running" : "off",
         (unsigned)st.audio_bytes_dropped);
  /* The settings held the Wi-Fi password and the kit token. Do not leave them on this task's stack. */
  memset(&s, 0, sizeof s);
  return 0;
}

static int cmd_audio(int argc, char **argv) {
  static const char *const modes[] = {"idle",                 "call",               "test tone",
                                      "echo test: recording", "echo test: playing", "echo delay test"};
  audio_stats a;
  (void)argc;
  (void)argv;
  audio_get_stats(&a);
  if (!a.available) {
    printf("audio is off: the codec did not answer at boot, or the module has no PSRAM\n");
    return 1;
  }
  /* Levels and counters only. No audio content is ever printed or kept. */
  printf("mode          %s\n", (size_t)a.mode < sizeof modes / sizeof modes[0] ? modes[a.mode] : "unknown");
  printf("line in       peak %d of 32767 since last asked, gain %d dB\n", a.mic_peak, a.mic_gain_db);
  printf("caller sent   peak %d of 32767 since last asked, digital gain %d.%d dB, limiter turned down %u frames this call\n",
         a.sent_peak, a.agc_gain_d10 / 10, a.agc_gain_d10 % 10, (unsigned)a.limited_frames);
  if (a.agc_on) {
    printf("auto gain     on, target %d dBFS, start %d dB; adapted on %u frames, held for the agent %u frames this call\n",
           a.agc_target_dbfs, a.caller_gain_db, (unsigned)a.agc_speech_frames, (unsigned)a.agc_far_frames);
  } else {
    printf("auto gain     off, caller gain fixed at %d dB\n", a.caller_gain_db);
  }
  printf("line out      peak %d of 32767 since last asked, level %d dB\n", a.play_peak, a.volume_db);
  printf("play buffer   %u ms, %u underruns, %u gaps in mid-speech\n", (unsigned)a.play_buffered_ms, (unsigned)a.underruns,
         (unsigned)a.gaps);
  printf("capture       %u frames dropped because the link was behind\n", (unsigned)a.capture_overruns);
  if (a.aec_reduction_db > 0) {
    printf("echo cancel   on, about %d dB removed while the far end spoke (reference held back %u ms, second stage %s)\n",
           a.aec_reduction_db, a.aec_delay_frames * 20u, a.aec_suppress ? "on" : "off");
  } else {
    printf("echo cancel   on, nothing measured yet (reference held back %u ms)\n", a.aec_delay_frames * 20u);
  }
  if (a.gate_mode == 2) {
    printf("echo gate     talk-over, %u frames muted, opened %u times for %u frames\n", (unsigned)a.gated_frames,
           (unsigned)a.gate_opens, (unsigned)a.gate_passed_frames);
    printf("gate tuning   echo %u.%u%% of playback, voice must beat %u, mic after canceller peaked %d, %u frames of playback cut\n",
           (unsigned)(a.gate_echo_permille / 10u), (unsigned)(a.gate_echo_permille % 10u), (unsigned)a.gate_limit,
           a.clean_peak, (unsigned)a.cut_frames);
  } else {
    printf("echo gate     %s, %u frames muted\n", a.gate_mode == 1 ? "on" : "off", (unsigned)a.gated_frames);
  }
  if (a.gate_mode != 0) {
    printf("after agent   %u frames muted 60 to %u ms after the agent finished speaking, this call, loudest %d before muting\n",
           (unsigned)a.tail_frames, a.hang_ms, a.tail_peak);
  }
  if (a.room_strength > 0) {
    printf("room filter   strength %d, room level %u (acts over %u), %u frames turned down this call\n", a.room_strength,
           (unsigned)a.room_level, (unsigned)YY_ROOM_BUSY, (unsigned)a.room_ducked_frames);
  } else {
    printf("room filter   off\n");
  }
  printf("hook          %u frames sent as silence while the handset was going down or flashed, this call\n",
         (unsigned)a.hook_muted_frames);
  printf("processing    %u us at most per 20 ms frame\n", (unsigned)a.frame_max_us);
  print_temp_line();
  return 0;
}

static int cmd_tone(int argc, char **argv) {
  if (!audio_test_tone(argc > 1 ? (uint32_t)strtoul(argv[1], NULL, 10) : 3u)) {
    printf("not started: audio is off, or call audio or another test is running\n");
    return 1;
  }
  printf("playing a dial tone into the phone line (lift the handset to hear it)\n");
  return 0;
}

static int cmd_echotest(int argc, char **argv) {
  (void)argc;
  (void)argv;
  if (!audio_test_echo()) {
    printf("not started: audio is off, or call audio or another test is running\n");
    return 1;
  }
  printf("speak into the handset for 2 seconds; it is then played back once and discarded\n");
  return 0;
}

static int cmd_delaytest(int argc, char **argv) {
  yy_probe_result r;
  int waited;
  (void)argc;
  (void)argv;
  if (!audio_probe_start()) {
    printf("not started: audio is off, or call audio or another test is running\n");
    return 1;
  }
  printf("playing a short burst of noise into the line and listening for it coming back...\n");
  for (waited = 0; waited < 30 && !audio_probe_result(&r); waited++) vTaskDelay(pdMS_TO_TICKS(100));
  if (waited >= 30) {
    printf("no result: the test did not finish\n");
    return 1;
  }
  if (!r.found) {
    printf("no clear echo found (best match %u%%). Is the handset lifted? An idle line is powered down.\n", (unsigned)r.match_pct);
    return 1;
  }
  printf("echo delay    %u ms (%u samples) after playback\n", (unsigned)r.delay_ms, (unsigned)r.delay_samples);
  printf("echo level    %u.%u%% of playback, match %u%%\n", (unsigned)(r.level_permille / 10u), (unsigned)(r.level_permille % 10u),
         (unsigned)r.match_pct);
  printf("suggestion    aecdelay %u   (holds the played signal back %u ms so the canceller sees the two lined up)\n",
         (unsigned)r.suggested_delay_frames, (unsigned)(r.suggested_delay_frames * 20u));
  return 0;
}

static int cmd_aecdelay(int argc, char **argv) {
  if (argc != 2 || argv[1][0] < '0' || argv[1][0] > '9' || !audio_set_aec_delay((unsigned)strtoul(argv[1], NULL, 10))) {
    printf("usage: aecdelay <0..12>   20 ms frames to hold the played signal back by before the echo canceller (until restart)\n");
    return 1;
  }
  printf("echo canceller delay set. It learns the line again from the next call.\n");
  return 0;
}

static int cmd_aecsup(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "on") == 0) {
    audio_set_aec_suppress(true);
  } else if (argc == 2 && strcmp(argv[1], "off") == 0) {
    audio_set_aec_suppress(false);
  } else {
    printf("usage: aecsup <on|off>   the echo canceller's second stage, which turns down the echo the first leaves (until restart)\n");
    return 1;
  }
  return 0;
}

/* A whole number in base 10 and nothing else: "abc", "12dB" and "" are refused rather than read as 0. */
static bool parse_int(const char *text, int *out) {
  char *end = NULL;
  long v;
  if (text == NULL || *text == '\0') return false;
  errno = 0;
  v = strtol(text, &end, 10);
  if (errno != 0 || end == text || *end != '\0' || v < INT_MIN || v > INT_MAX) return false;
  *out = (int)v;
  return true;
}

static int cmd_micgain(int argc, char **argv) {
  int db = 0;
  if (argc != 2 || !parse_int(argv[1], &db) || !audio_set_mic_gain_db(db)) {
    printf("usage: micgain <0|3|6|...|24>   line input gain in dB (until restart)\n");
    return 1;
  }
  return 0;
}

static int cmd_callergain(int argc, char **argv) {
  int db = 0;
  if (argc != 2 || !parse_int(argv[1], &db) || !audio_set_caller_gain_db(db)) {
    printf("usage: callergain <0..24>   digital gain on the caller's voice before it is sent, in dB (until restart);\n"
           "                            with auto gain on, where each call starts; in a call it also glides the gain\n"
           "                            there, and auto gain adapts on from it (agc off holds it fixed)\n");
    return 1;
  }
  return 0;
}

static int cmd_agc(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "on") == 0) {
    audio_set_agc(true);
  } else if (argc == 2 && strcmp(argv[1], "off") == 0) {
    audio_set_agc(false);
  } else {
    printf("usage: agc <on|off>   automatic gain on the caller's voice; off, callergain is fixed (until restart)\n");
    return 1;
  }
  return 0;
}

static int cmd_room(int argc, char **argv) {
  int strength = 0;
  if (argc != 2 || !parse_int(argv[1], &strength) || !audio_set_room_filter(strength)) {
    printf("usage: room <0..100>   background noise filter, 0 off (until restart, or until the dashboard setting changes)\n");
    return 1;
  }
  return 0;
}

static int cmd_volume(int argc, char **argv) {
  int db = 0;
  if (argc != 2 || !parse_int(argv[1], &db) || !audio_set_volume_db(db)) {
    printf("usage: volume <-60..0>   playback level in dB (until restart)\n");
    return 1;
  }
  return 0;
}

static int cmd_gate(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "talk") == 0) {
    audio_set_gate_mode(2);
  } else if (argc == 2 && strcmp(argv[1], "on") == 0) {
    audio_set_gate_mode(1);
  } else if (argc == 2 && strcmp(argv[1], "off") == 0) {
    audio_set_gate_mode(0);
  } else {
    printf("usage: gate <talk|on|off>   (until restart)\n"
           "  talk  mute the microphone while the far end speaks, but open for a voice louder than the echo\n"
           "  on    mute it while the far end speaks, whoever else is talking\n"
           "  off   never mute it\n");
    return 1;
  }
  return 0;
}

static int cmd_ringtest(int argc, char **argv) {
  uint32_t seconds = argc > 1 ? (uint32_t)strtoul(argv[1], NULL, 10) : 2u;
  switch (line_ring_test(seconds)) {
    case RING_TEST_STARTED:
      printf("ringing the phone on this kit (stops when answered, 6 s at most). status then shows how low +5V fell.\n");
      return 0;
    case RING_TEST_OFFHOOK:
      printf("not ringing: the handset is off-hook\n");
      return 1;
    case RING_TEST_HOT:
      printf("not ringing: the board reads too warm, or has no temperature reading (see board)\n");
      return 1;
    case RING_TEST_SUPPLY_FAILED:
      printf("not ringing: an earlier ring pulled +5V too low. Use a stronger supply or cable, then restart.\n");
      return 1;
    default:
      printf("not ringing: the USB supply does not qualify (see status)\n");
      return 1;
  }
}


static int cmd_board(int argc, char **argv) {
  const yy_variant_result *v = boardvar_get();
  uint8_t stored;
  uint8_t value;
  leds_status ls;
  temp_status t;
  if (argc == 2) {
    if (!yy_variant_parse_override(argv[1], &value) || !boardvar_store_override(value)) {
      printf("usage: board <rc15|rc22d|auto>   (rc22d, or rc18, means rc18 or later)\n");
      return 1;
    }
    printf("board %s stored. Type restart to use it.\n", argv[1]);
    return 0;
  }
  if (argc != 1) {
    printf("usage: board [rc15|rc22d|auto]\n");
    return 1;
  }
  stored = boardvar_stored_override();
  print_board_line();
  printf("override      %s (takes effect at the next start)\n",
         stored == YY_VARIANT_OVERRIDE_RC15       ? "rc15"
         : stored == YY_VARIANT_OVERRIDE_RC18PLUS ? "rc18"
         : stored == YY_VARIANT_OVERRIDE_AUTO     ? "none (decided by probing)"
         : stored == YY_VARIANT_OVERRIDE_ACK_ONLY ? "lost or unreadable (rc18 only if the sensor answers)"
                                                  : "invalid, ignored");
  printf("probes        0x48 %s after %u tries", v->probed ? (v->ack ? "answered" : "silent") : "not probed",
         (unsigned)v->tries);
  if (v->codec_probed) printf(", codec 0x10 %s after %u tries", v->codec_ack ? "answered" : "silent", (unsigned)v->codec_tries);
  printf("\n");
  leds_get_status(&ls);
  printf("leds          %s", yy_led_mode_name(ls.mode));
  if (ls.mode == YY_LEDS_SK6812) {
    printf(", order %s, bits %u/%u/%u/%u ns%s, %u frames, %u failed, %u skipped for +5V%s", ls.order,
           (unsigned)ls.t0h_ns, (unsigned)ls.t0l_ns, (unsigned)ls.t1h_ns, (unsigned)ls.t1l_ns,
           ls.timing_ok ? "" : " (build values refused)", (unsigned)ls.frames, (unsigned)ls.errors,
           (unsigned)ls.skipped, ls.test != 0 ? ", ledtest on" : "");
  }
  printf("\n");
  print_temp_line();
  temp_get(&t);
  if (t.polling) {
    printf("heat levels   idle fall-back %d C, no new rings %d C, hot %d C, each clears %d C lower\n",
           (int)(t.fallback_mc / 1000), (int)(t.no_ring_mc / 1000), (int)(t.hot_mc / 1000), (int)(t.hysteresis_mc / 1000));
    if (t.ever) {
      printf("readings      %u ok, %u failed, raw 0x%04x, since start ", (unsigned)t.reads_ok, (unsigned)t.reads_failed,
             (unsigned)t.last_raw);
      print_mc(t.min_mc);
      printf(" to ");
      print_mc(t.max_mc);
      printf(", fall-back entered %u times\n", (unsigned)t.fallback_entries);
    }
  }
  return 0;
}

static int cmd_ledtest(int argc, char **argv) {
  char which = 0;
  if (argc == 2 && strcmp(argv[1], "off") == 0) {
    which = 'o';
  } else if (argc == 2 && strcmp(argv[1], "done") == 0) {
    which = 0;
  } else if (argc == 2 && strlen(argv[1]) == 1 && strchr("rgbw", argv[1][0]) != NULL) {
    which = argv[1][0];
  } else {
    printf("usage: ledtest <r|g|b|w|off|done>   all three LEDs one colour, to check the colour order; done = back to normal\n");
    return 1;
  }
  if (!leds_test(which)) {
    printf("not on this board: ledtest is for the SK6812 LEDs of rc18 and later (see board)\n");
    return 1;
  }
  if (which == 0) printf("LEDs back to showing the kit's state\n");
  else if (which == 'o') printf("all three LEDs off\n");
  else {
    leds_status ls;
    leds_get_status(&ls);
    printf("all three LEDs %s. If they show another colour, the build's colour order (%s) is wrong: see docs/BOARD-RC22D.md\n",
           which == 'r' ? "red" : which == 'g' ? "green" : which == 'b' ? "blue" : "white", ls.order);
  }
  return 0;
}

static int cmd_forget(int argc, char **argv) {
  (void)argc;
  (void)argv;
  store_erase();
  printf("Wi-Fi, Worker host and kit credential erased. Type restart.\n");
  return 0;
}

static int cmd_portal(int argc, char **argv) {
  char name[33];
  char pass[32];
  portal_status st;
  (void)argc;
  (void)argv;
  portal_get_status(&st);
  if (!portal_label(name, sizeof name, pass, sizeof pass)) {
    printf("setup hotspot %s\nno password yet: it is made the first time the hotspot opens (power up with no Wi-Fi stored)\n", name);
    return 1;
  }
  /* The only place the password is ever shown. Write it on the kit's label. */
  printf("setup hotspot %s\npassword      %s\n", name, pass);
  yy_portal_wipe(pass, sizeof pass);
  if (st.open) {
    printf("state         open, %u s left, %u forms refused, %s page%s\n", (unsigned)st.seconds_left, (unsigned)st.refused,
           st.wifi_only ? "Wi-Fi-only" : "full setup", st.fallback ? ", opened by the F-8b fall-back" : "");
  } else if (st.spent) {
    printf("state         closed for this power-up. Take the power away and put it back (or wifi forget) to open it again\n");
  } else if (st.started) {
    printf("state         closed; it opens again by itself if the stored Wi-Fi refuses the kit for %d s\n",
           CONFIG_YY_AUTO_PORTAL_S);
  } else {
    printf("state         not opened: it opens at boot when no Wi-Fi is stored (wifi forget), or by itself when the\n"
           "              stored Wi-Fi refuses the kit for %d s (F-8b)\n", CONFIG_YY_AUTO_PORTAL_S);
  }
  return 0;
}

static int cmd_restart(int argc, char **argv) {
  (void)argc;
  (void)argv;
  esp_restart();
  return 0;
}

void console_start(void) {
  static const esp_console_cmd_t cmds[] = {
      {.command = "status", .help = "Show Wi-Fi, Worker link and handset state", .func = cmd_status},
      {.command = "wifi", .help = "wifi <name> [password] | wifi forget (Wi-Fi only; keeps the Worker link)", .func = cmd_wifi},
      {.command = "worker", .help = "worker <host of your Worker>", .func = cmd_worker},
      {.command = "credential", .help = "credential <token> <credentialGeneration>", .func = cmd_credential},
      {.command = "audio", .help = "Show audio levels and counters", .func = cmd_audio},
      {.command = "tone", .help = "tone [seconds]  play a dial tone into the line", .func = cmd_tone},
      {.command = "echotest", .help = "Record 2 s from the handset and play it back once", .func = cmd_echotest},
      {.command = "delaytest", .help = "Measure how late the line's echo comes back (handset lifted)", .func = cmd_delaytest},
      {.command = "aecsup", .help = "aecsup <on|off>  the echo canceller's second stage", .func = cmd_aecsup},
      {.command = "aecdelay", .help = "aecdelay <0..12>  frames to delay the echo canceller's reference", .func = cmd_aecdelay},
      {.command = "micgain", .help = "micgain <dB>", .func = cmd_micgain},
      {.command = "callergain", .help = "callergain <dB>  digital gain on the caller's voice (the start, with agc on)", .func = cmd_callergain},
      {.command = "agc", .help = "agc <on|off>  automatic gain on the caller's voice", .func = cmd_agc},
      {.command = "volume", .help = "volume <dB>", .func = cmd_volume},
      {.command = "gate", .help = "gate <talk|on|off>  echo gate", .func = cmd_gate},
      {.command = "room", .help = "room <0..100>  background noise filter strength, 0 off", .func = cmd_room},
      {.command = "board", .help = "board [rc15|rc22d|auto]  show the board variant and temperature, or store an override", .func = cmd_board},
      {.command = "ledtest", .help = "ledtest <r|g|b|w|off|done>  rc18 and later: check the SK6812 colour order", .func = cmd_ledtest},
      {.command = "ringtest", .help = "ringtest [seconds]  ring the attached phone locally", .func = cmd_ringtest},
      {.command = "forget", .help = "Erase the Wi-Fi and the Worker link (a new setup code is then needed)", .func = cmd_forget},
      {.command = "portal", .help = "Show the setup hotspot's name, password and state", .func = cmd_portal},
      {.command = "restart", .help = "Restart the kit", .func = cmd_restart},
  };
  esp_console_repl_t *repl = NULL;
  esp_console_repl_config_t repl_config = ESP_CONSOLE_REPL_CONFIG_DEFAULT();
  esp_console_dev_usb_serial_jtag_config_t dev = ESP_CONSOLE_DEV_USB_SERIAL_JTAG_CONFIG_DEFAULT();
  repl_config.prompt = "kit>";
  /* One line of history at most. A typed credential can still be recalled until the next command is entered. */
  repl_config.max_history_len = 1;
  repl_config.max_cmdline_length = 512;
  if (esp_console_new_repl_usb_serial_jtag(&dev, &repl_config, &repl) != ESP_OK) return;
  esp_console_register_help_command();
  for (unsigned i = 0; i < sizeof cmds / sizeof cmds[0]; i++) esp_console_cmd_register(&cmds[i]);
  esp_console_start_repl(repl);
}
