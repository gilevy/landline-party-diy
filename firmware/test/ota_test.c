/* Host test for the update decisions in src/ota.c: which offers a kit takes, when it downloads and restarts. */
#include "yy_ota.h"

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

#define SLOT 0x400000u

static int order(const char *a, const char *b) {
  int out = 99;
  if (yy_ota_compare(a, b, &out) != YY_OK) return 99;
  return out < 0 ? -1 : out > 0 ? 1 : 0;
}

static bool status_is(yy_ota *ota, const char *want) {
  char json[YY_OTA_STATUS_BYTES];
  if (!yy_ota_take_status(ota, json, sizeof json)) return want == NULL;
  if (want == NULL || strcmp(json, want) != 0) {
    printf("  status was %s\n", json);
    return false;
  }
  return true;
}

static void test_order(void) {
  /* Same ordering as compareFirmwareVersions in the Worker's shared/contracts/firmware.ts. */
  CHECK(order("0.1.0", "0.2.0") == -1);
  CHECK(order("0.10.0", "0.9.0") == 1);
  CHECK(order("1.0.0", "1.0.0") == 0);
  CHECK(order("1.0.0-rc.1", "1.0.0") == -1);
  CHECK(order("1.0.0", "1.0.0-rc.1") == 1);
  CHECK(order("1.0.0-rc.2", "1.0.0-rc.10") == -1);
  CHECK(order("1.0.0-1", "1.0.0-alpha") == -1);
  CHECK(order("1.0.0-alpha", "1.0.0-alpha.1") == -1);
  CHECK(order("1.0.0-alpha.beta", "1.0.0-beta") == -1);
  CHECK(order("1.0.0-rc-1", "1.0.0-rc-2") == -1);
  CHECK(order("65535.65535.65535", "65535.65535.65534") == 1);
  CHECK(order("2.0.0", "10.0.0") == -1);
  /* Not orderable: what kit_info would take but the Worker cannot order. */
  CHECK(order("1.0.0-a..b", "1.0.0") == 99);
  CHECK(order("1.0.0-01", "1.0.0") == 99);
  CHECK(order("1.0", "1.0.0") == 99);
  CHECK(order("1.0.0", NULL) == 99);
}

static void test_offers(void) {
  yy_ota ota;
  /* An image that cannot install updates refuses every offer and says so. */
  yy_ota_init(&ota, "0.2.0", 0u);
  CHECK(yy_ota_offer(&ota, "0.3.0", 1000u) == YY_ERR_UNSUPPORTED_CAPABILITY);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"refused\",\"reason\":\"unsupported\"}"));
  CHECK(ota.state == YY_OTA_IDLE);

  yy_ota_init(&ota, "0.2.0", SLOT);
  CHECK(yy_ota_offer(&ota, "0.2.0", 1000u) == YY_ERR_STALE);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.2.0\",\"state\":\"refused\",\"reason\":\"not_newer\"}"));
  CHECK(yy_ota_offer(&ota, "0.1.9", 1000u) == YY_ERR_STALE);
  CHECK(yy_ota_offer(&ota, "0.3.0-01", 1000u) == YY_ERR_STALE);
  CHECK(yy_ota_offer(&ota, "0.3.0", SLOT + 1u) == YY_ERR_TOO_LARGE);
  /* Latest only: three refusals, one status. */
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"refused\",\"reason\":\"too_large\"}"));
  CHECK(status_is(&ota, NULL));
  CHECK(yy_ota_offer(&ota, "0.3.0", 0u) == YY_ERR_TOO_LARGE);
  CHECK(yy_ota_offer(&ota, "bad", 10u) == YY_ERR_INVALID);
  CHECK(yy_ota_offer(&ota, NULL, 10u) == YY_ERR_INVALID);
  (void)status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"refused\",\"reason\":\"too_large\"}");

  CHECK(yy_ota_offer(&ota, "0.3.0", SLOT) == YY_OK);
  CHECK(ota.state == YY_OTA_WAITING);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"waiting\",\"reason\":null}"));
  /* The same offer again changes nothing; another one is refused until this one ends. */
  CHECK(yy_ota_offer(&ota, "0.3.0", SLOT) == YY_OK);
  CHECK(status_is(&ota, NULL));
  CHECK(yy_ota_offer(&ota, "0.4.0", 1000u) == YY_ERR_BUSY);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.4.0\",\"state\":\"refused\",\"reason\":\"busy\"}"));
  CHECK(strcmp(ota.version, "0.3.0") == 0);

  /* An invalid running version (never the case for a real build) refuses as unsupported. */
  yy_ota_init(&ota, "1.0.0-01", SLOT);
  CHECK(yy_ota_offer(&ota, "2.0.0", 1000u) == YY_ERR_UNSUPPORTED_CAPABILITY);
}

/* `count` idle steps of `ms` each; the last answer. */
static yy_ota_action idle_steps(yy_ota *ota, uint32_t count, uint32_t ms) {
  yy_ota_action last = YY_OTA_DO_NOTHING;
  uint32_t i;
  for (i = 0u; i < count; i++) last = yy_ota_step(ota, true, ms);
  return last;
}

static void test_only_while_idle(void) {
  yy_ota ota;
  yy_ota_init(&ota, "0.2.0", SLOT);
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_offer(&ota, "0.3.0", 2000000u) == YY_OK);
  (void)status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"waiting\",\"reason\":null}");
  /* Phone in use: nothing starts. */
  CHECK(yy_ota_step(&ota, false, 5u) == YY_OTA_DO_NOTHING);
  CHECK(ota.state == YY_OTA_WAITING);
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_START);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"downloading\",\"reason\":null}"));
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_NOTHING);
  /* Lifted during the download: abandon, then wait again. */
  CHECK(yy_ota_step(&ota, false, 5u) == YY_OTA_DO_ABORT);
  CHECK(yy_ota_step(&ota, false, 5u) == YY_OTA_DO_ABORT);
  yy_ota_download_done(&ota, YY_OTA_ABANDONED);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"waiting\",\"reason\":\"line_busy\"}"));
  CHECK(yy_ota_step(&ota, false, 5u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_START);
  yy_ota_download_done(&ota, YY_OTA_INSTALLED);
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"restarting\",\"reason\":null}"));
  CHECK(ota.state == YY_OTA_RESTARTING);
  /* One long step (the link task held up for 6 s) is not 5 s of looking at an idle line. */
  CHECK(yy_ota_step(&ota, true, 6000u) == YY_OTA_DO_NOTHING);
  CHECK(idle_steps(&ota, 48u, 20u) == YY_OTA_DO_NOTHING);
  /* A lift starts the count again. */
  CHECK(yy_ota_step(&ota, false, 5u) == YY_OTA_DO_NOTHING);
  CHECK(idle_steps(&ota, 249u, 20u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, true, 20u) == YY_OTA_DO_RESTART);
  /* Long steps still need 50 looks. */
  ota.idle_ms = 0u;
  CHECK(idle_steps(&ota, 49u, 3000u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, true, 3000u) == YY_OTA_DO_RESTART);
  /* No second offer while one is installed and waiting to restart. */
  CHECK(yy_ota_offer(&ota, "0.4.0", 1000u) == YY_ERR_BUSY);
  /* A download_done that does not belong to a download changes nothing. */
  yy_ota_download_done(&ota, YY_OTA_FAILED_IMAGE);
  CHECK(ota.state == YY_OTA_RESTARTING);
}

static void test_failures_and_rollback(void) {
  yy_ota ota;
  static const struct {
    yy_ota_outcome outcome;
    const char *reason;
  } cases[] = {{YY_OTA_FAILED_DOWNLOAD, "download_failed"}, {YY_OTA_FAILED_IMAGE, "invalid_image"}, {YY_OTA_FAILED_VERSION, "wrong_version"}};
  size_t i;
  for (i = 0u; i < sizeof cases / sizeof cases[0]; i++) {
    char want[YY_OTA_STATUS_BYTES];
    yy_ota_init(&ota, "0.2.0", SLOT);
    CHECK(yy_ota_offer(&ota, "0.3.0", 1000u) == YY_OK);
    CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_START);
    yy_ota_download_done(&ota, cases[i].outcome);
    snprintf(want, sizeof want, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"failed\",\"reason\":\"%s\"}", cases[i].reason);
    CHECK(status_is(&ota, want));
    CHECK(ota.state == YY_OTA_FAILED);
    CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_NOTHING);
    /* After a failure the Worker may offer again. */
    CHECK(yy_ota_offer(&ota, "0.3.0", 1000u) == YY_OK);
  }
  yy_ota_init(&ota, "0.2.0", SLOT);
  yy_ota_rolled_back(&ota, "0.3.0");
  CHECK(status_is(&ota, "{\"v\":0,\"type\":\"firmware_status\",\"version\":\"0.3.0\",\"state\":\"rolled_back\",\"reason\":null}"));
  yy_ota_rolled_back(&ota, "\"x");
  CHECK(status_is(&ota, NULL));
  {
    /* The longest status fits the frame. */
    char json[YY_OTA_STATUS_BYTES];
    yy_ota_init(&ota, "0.0.0", SLOT);
    CHECK(yy_ota_offer(&ota, "65535.65535.65535-abcdefghijklmn", 1000u) == YY_OK);
    CHECK(yy_ota_offer(&ota, "65535.65535.65534-abcdefghijklmn", 1000u) == YY_ERR_BUSY);
    CHECK(yy_ota_take_status(&ota, json, sizeof json));
    CHECK(strlen(json) < 140u);
  }
}

static void test_trial_and_settings(void) {
  /* Kept only with an admitted connection that has lasted, working audio, and a running line task. */
  CHECK(!yy_ota_trial_proved(0u, true, true));
  CHECK(!yy_ota_trial_proved(YY_OTA_TRIAL_PROOF_MS - 1u, true, true));
  CHECK(yy_ota_trial_proved(YY_OTA_TRIAL_PROOF_MS, true, true));
  CHECK(!yy_ota_trial_proved(YY_OTA_TRIAL_PROOF_MS, false, true));
  CHECK(!yy_ota_trial_proved(YY_OTA_TRIAL_PROOF_MS, true, false));
  /* Settings that will not open are never erased on a trial boot, after a rollback, or when a newer build wrote them. */
  CHECK(yy_ota_nvs_decision(YY_NVS_NO_FREE_PAGES, true, false) == YY_NVS_ROLL_BACK);
  CHECK(yy_ota_nvs_decision(YY_NVS_NEWER_FORMAT, true, false) == YY_NVS_ROLL_BACK);
  CHECK(yy_ota_nvs_decision(YY_NVS_NO_FREE_PAGES, true, true) == YY_NVS_ROLL_BACK);
  CHECK(yy_ota_nvs_decision(YY_NVS_NEWER_FORMAT, false, false) == YY_NVS_KEEP);
  CHECK(yy_ota_nvs_decision(YY_NVS_NO_FREE_PAGES, false, true) == YY_NVS_KEEP);
  CHECK(yy_ota_nvs_decision(YY_NVS_NEWER_FORMAT, false, true) == YY_NVS_KEEP);
  /* Not even a kit that never took an update: a full partition with provisioned settings is kept too. */
  CHECK(yy_ota_nvs_decision(YY_NVS_NO_FREE_PAGES, false, false) == YY_NVS_KEEP);
}

static void test_restart_counts_from_download_end(void) {
  yy_ota ota;
  yy_ota_init(&ota, "0.2.0", SLOT);
  CHECK(yy_ota_offer(&ota, "0.3.0", 1000u) == YY_OK);
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_START);
  CHECK(idle_steps(&ota, 100u, 100u) == YY_OTA_DO_NOTHING);
  yy_ota_download_done(&ota, YY_OTA_INSTALLED);
  /* The step that sees the finished download brings time from before it: none of it counts. */
  CHECK(yy_ota_step(&ota, true, 100u) == YY_OTA_DO_NOTHING);
  CHECK(ota.idle_ms == 0u);
  CHECK(idle_steps(&ota, 49u, 100u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, true, 100u) == YY_OTA_DO_RESTART);
  /* A busy look in between (the platform reports one from any look the line task made) starts it again. */
  yy_ota_init(&ota, "0.2.0", SLOT);
  CHECK(yy_ota_offer(&ota, "0.3.0", 1000u) == YY_OK);
  CHECK(yy_ota_step(&ota, true, 5u) == YY_OTA_DO_START);
  yy_ota_download_done(&ota, YY_OTA_INSTALLED);
  CHECK(idle_steps(&ota, 50u, 100u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, false, 100u) == YY_OTA_DO_NOTHING);
  CHECK(idle_steps(&ota, 49u, 100u) == YY_OTA_DO_NOTHING);
  CHECK(yy_ota_step(&ota, true, 100u) == YY_OTA_DO_RESTART);
}

int main(void) {
  test_trial_and_settings();
  test_restart_counts_from_download_end();
  test_order();
  test_offers();
  test_only_while_idle();
  test_failures_and_rollback();
  printf("OTA_TESTS checks=%d failed=%d\n", g_checks, g_failed);
  return g_failed == 0 ? 0 : 1;
}
