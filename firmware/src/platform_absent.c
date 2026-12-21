#include "yy_firmware.h"

const yy_audio_adapter *yy_platform_audio_adapter(void) { return NULL; }

const yy_ringer_adapter *yy_platform_ringer_adapter(void) { return NULL; }

const char *yy_esp_idf_target(void) { return "absent"; }
