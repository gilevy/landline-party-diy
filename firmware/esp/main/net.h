#pragma once
#include <stdbool.h>
#include <stdint.h>
/*
 * Wi-Fi station, for a kit with Wi-Fi stored. Its attempts, and the F-8b fall-back that opens the setup hotspot
 * beside it when the stored network keeps refusing the kit, are decided by src/wifi.c (host-tested). With no Wi-Fi
 * stored the hotspot opens at boot instead (portal.c) and this is not started.
 */
void net_start(const char *ssid, const char *pass);
bool net_up(void);
/* Signal of the joined network in dBm, if there is one. */
bool net_rssi(int *dbm);
/* Times the station lost its network since start. */
unsigned net_drops(void);
/* How long the stored network has been refusing the kit ("not found", "authentication failed"), 0 if it is not. */
uint32_t net_failing_ms(void);
