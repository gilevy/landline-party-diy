#pragma once
/*
 * Owner-entered settings, kept in NVS on the kit and nowhere in this repository: Wi-Fi name and password, the
 * owner's Worker host, this kit's device credential, and the password of its setup hotspot. NVS is not encrypted in this build, so anyone holding the
 * board can read them from flash.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "yy_ota.h"

#define STORE_SSID_MAX 32
#define STORE_PASS_MAX 64
#define STORE_HOST_MAX 96
#define STORE_TOKEN_MAX 256

typedef struct store_settings {
  char ssid[STORE_SSID_MAX + 1];
  char pass[STORE_PASS_MAX + 1];
  char host[STORE_HOST_MAX + 1];
  char token[STORE_TOKEN_MAX + 1];
  uint32_t generation;
} store_settings;

/*
 * Opens NVS. If it will not open, nothing is ever erased automatically (yy_ota_nvs_decision): false means this image
 * is on trial and must go back to the previous one; otherwise the kit runs without settings until `forget`.
 */
bool store_init(bool on_trial, bool after_rollback);
/* The settings partition would not open. */
bool store_unreadable(void);
/* Missing values come back as empty strings and generation 0. */
void store_load(store_settings *out);
/* The same, and false if the settings could not be read at all (an empty store that was never written is true). */
bool store_load_checked(store_settings *out);
bool store_set_wifi(const char *ssid, const char *pass);
bool store_set_host(const char *host);
bool store_set_credential(const char *token, uint32_t generation);
/*
 * What the setup page saves, all or nothing. `host` NULL means Wi-Fi only (token and generation are then
 * ignored). The Wi-Fi name is written last: it is what marks the kit as set up, so a failure or a power cut
 * part-way leaves a kit that opens its setup hotspot again, not one with half its settings. On failure every
 * setting is put back as it was before the call (yy_setup_undo_choice); if that could not be read, a save with a
 * host erases what it wrote and a Wi-Fi-only save leaves the keys alone.
 */
bool store_set_setup(const char *ssid, const char *pass, const char *host, const char *token, uint32_t generation);
/* `forget`: erases the Wi-Fi, Worker host and kit credential (the whole partition when it would not open). The
 * setup hotspot's password is kept: it is on the kit's label. */
void store_erase(void);
/*
 * `wifi forget`: erases the Wi-Fi name and password only. The Worker host, the kit credential and its generation,
 * and the hotspot password all stay, so the kit stays linked and needs no new setup code. False if NVS could not be
 * written.
 */
bool store_erase_wifi(void);
/* The setup hotspot's password, made on the kit (see portal.h). */
bool store_get_ap_pass(char *out, size_t cap);
bool store_set_ap_pass(const char *pass);
static inline bool store_has_wifi(const store_settings *s) { return s->ssid[0] != '\0'; }
static inline bool store_has_link(const store_settings *s) {
  return s->host[0] != '\0' && s->token[0] != '\0' && s->generation > 0u;
}
