#pragma once
/*
 * Two tasks. The line task samples the hook switch and drives the SLIC ring pins every 5 ms. The link task owns
 * the kit core, the revision 7 link and the device socket. Only the link task touches the core.
 */
#include <stdbool.h>
#include <stdint.h>

#include "store.h"

typedef enum { LINK_NO_SETTINGS = 0, LINK_NO_WIFI, LINK_CONNECTING, LINK_SOCKET_UP, LINK_READY } link_state;

typedef struct link_status {
  link_state state;
  bool offhook;
  bool ringing;
  bool slic_on;
  /* Rings refused or cut short because the USB supply could not be vouched for. */
  uint32_t ring_power_blocks;
  /* A ring sagged the supply under load. No ring is tried again until restart. */
  bool supply_latched;
  /* A ring could start now. */
  bool supply_ring_ok;
  uint32_t supply_hold_mv;
  /* Lowest +5V reading in ring mode during the latest ring. 0 = no ring yet. */
  uint32_t ring_min_mv;
  /* Times the ring guard took the pins because the line task stopped keeping time. */
  uint32_t guard_trips;
  uint32_t connects;
  uint32_t connect_failures;
  uint32_t ring_trips;
  uint32_t ring_caps;
  /* Ring requests refused because the board read too warm (rc18 and later). */
  uint32_t ring_heat_blocks;
  /* Downlink bytes that arrived with no matching descriptor, or with no audio path. Counted, not kept. */
  uint32_t audio_bytes_dropped;
  /* The Worker's latest refusal, as the contract's own word ("opt_in_required"). Empty if none since restart. */
  char last_refusal[33];
  /*
   * How the network held up. Wi-Fi signal now and the weakest seen during the latest call (0 = not read), and the
   * uplink sends that took more than STALL_MS during it, with the longest. A send that blocks that long means the
   * socket could not get audio out: the kit drops captured audio meanwhile, and the agent's audio arrives late.
   */
  int rssi_now;
  int rssi_call_min;
  uint32_t call_stalls;
  uint32_t call_longest_stall_ms;
  uint32_t wifi_drops;
} link_status;

/* false when the task could not be created. */
bool line_task_start(void);
bool link_task_start(const store_settings *settings);
bool line_offhook(void);
/* The handset is up, a ring is wanted, driven or tested, or a Worker call is bound. No hotspot opens then. */
bool link_line_busy(void);
typedef enum { RING_TEST_STARTED = 0, RING_TEST_OFFHOOK, RING_TEST_SUPPLY, RING_TEST_SUPPLY_FAILED, RING_TEST_HOT } ring_test_result;
/* Bring-up aid: ring the attached phone for up to 6 s with no server involved. */
ring_test_result line_ring_test(uint32_t seconds);
void link_get_status(link_status *out);
/* Sends slower than this count as a stall. */
#define LINK_STALL_MS 100u
