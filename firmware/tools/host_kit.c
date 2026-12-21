/*
 * Host kit bridge. The portable kit core plus the contract v0.2 revision 7 link, driven over stdin and stdout so a
 * host program can stand in for the device socket and the hook switch. tools/kit_link.mjs is that program.
 *
 * This is a host build for local testing against a Worker on the same machine. It is not a device image, it opens
 * no socket, it plays and records no audio, and it holds no credential: the transport owns the bearer token.
 *
 * stdin, one line each:
 *   U                 transport opened            D   transport closed
 *   O <intent_id>     hook switch off-hook        H   hook switch on-hook
 *   C                 local cancel                P <nonce>   ping
 *   S <json>          one server text datagram
 *   T <ms>            elapsed milliseconds since the last tick
 * stdout, one line each:
 *   TX <json>         send this device text datagram
 *   EV <name> <code>  result of the last input line (yy_result number)
 *   ST <state>        kit state after every input line
 */
#include "yy_r7.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static yy_kit g_kit;
static yy_r7_link g_link;
static int g_ringer_calls;

static bool host_ringer_actuate(void *ctx, const char *ring_id) {
  (void)ctx;
  (void)ring_id;
  /* A host stand-in for the ringer: it only records that the core asked for a ring. Nothing sounds. */
  g_ringer_calls++;
  return true;
}

static const yy_ringer_adapter k_host_ringer = {"host_kit_ringer_stand_in", true, NULL, host_ringer_actuate, NULL};

static void drain(void) {
  yy_r7_frame frame;
  int guard = 0;
  while (guard++ < 32 && yy_r7_poll(&g_link, &frame) == YY_OK) printf("TX %s\n", frame.json);
}

static void state(void) {
  printf("ST ready=%d occupied=%d bound=%d flow=%d ringing=%d ring_id=%s socket_epoch=%u generation=%u agent_ready=%d last_error=%s ring_reason=%s\n",
         yy_r7_ready(&g_link) ? 1 : 0, yy_occupied(&g_kit) ? 1 : 0, yy_r7_bound(&g_link) ? 1 : 0,
         yy_flow_pinned(&g_kit) ? 1 : 0, yy_local_ringing(&g_kit) ? 1 : 0,
         g_kit.ring_outstanding ? g_kit.ring_id : "-", (unsigned)g_link.socket_epoch, (unsigned)g_link.wire_generation,
         g_kit.server_reported_agent_ready ? 1 : 0, g_link.last_error[0] != '\0' ? g_link.last_error : "-",
         g_link.last_ring_reason[0] != '\0' ? g_link.last_ring_reason : "-");
}

int main(int argc, char **argv) {
  /* One byte over the contract cap plus the two-byte line prefix, so an oversized datagram is seen and refused. */
  static char line[YY_JSON_MAX + 8u];
  yy_kit_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.credential_generation = argc > 1 ? (uint32_t)strtoul(argv[1], NULL, 10) : 1u;
  yy_kit_init(&g_kit, &cfg);
  (void)yy_bind_ringer_adapter(&g_kit, &k_host_ringer);
  yy_r7_init(&g_link, &g_kit);
  {
    /*
     * Off by default: the host kit often runs with a real phone's credential, and reporting would overwrite that
     * phone's version on the dashboard. Set YY_HOST_FIRMWARE_VERSION (for example 0.1.0) to test kit_info.
     */
    const char *version = getenv("YY_HOST_FIRMWARE_VERSION");
    if (version != NULL && version[0] != '\0' && yy_r7_set_firmware_version(&g_link, version) != YY_OK) {
      fprintf(stderr, "YY_HOST_FIRMWARE_VERSION is not MAJOR.MINOR.PATCH[-tag]; not reporting a version\n");
    }
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  state();
  while (fgets(line, (int)sizeof line, stdin) != NULL) {
    size_t len = strlen(line);
    const char *arg;
    yy_result result = YY_ERR_INVALID;
    const char *name = "unknown";
    if (len > 0u && line[len - 1u] != '\n' && !feof(stdin)) {
      /* Longer than any contract datagram. Drop the whole line so its tail is never read as a command. */
      int c;
      while ((c = getchar()) != EOF && c != '\n') {
      }
      printf("EV oversize %d\n", (int)YY_ERR_TOO_LARGE);
      continue;
    }
    while (len > 0u && (line[len - 1u] == '\n' || line[len - 1u] == '\r')) line[--len] = '\0';
    if (len == 0u) continue;
    arg = len > 2u ? line + 2 : "";
    switch (line[0]) {
      case 'U':
        name = "connected";
        result = yy_r7_connected(&g_link);
        break;
      case 'D':
        name = "disconnected";
        result = yy_r7_disconnected(&g_link);
        break;
      case 'O':
        name = "offhook";
        result = yy_r7_offhook(&g_link, arg);
        break;
      case 'H':
        name = "onhook";
        result = yy_r7_onhook(&g_link);
        break;
      case 'C':
        name = "cancel";
        result = yy_r7_cancel(&g_link);
        break;
      case 'P':
        name = "ping";
        result = yy_r7_ping(&g_link, arg);
        break;
      case 'T':
        name = "tick";
        result = yy_r7_tick(&g_link, (uint32_t)strtoul(arg, NULL, 10));
        break;
      case 'S':
        name = "server";
        result = yy_r7_ingest(&g_link, arg, strlen(arg));
        break;
      default:
        break;
    }
    printf("EV %s %d\n", name, (int)result);
    drain();
    state();
  }
  return 0;
}
