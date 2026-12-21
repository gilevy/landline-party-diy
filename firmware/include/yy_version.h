#ifndef YY_VERSION_H
#define YY_VERSION_H

/*
 * The firmware version this kit reports to the Worker in `kit_info`, shown on the dashboard's kit card.
 * MAJOR.MINOR.PATCH with an optional "-tag" of up to 16 letters, digits, dots, and hyphens; at most 32 characters
 * (the Worker's FIRMWARE_VERSION in shared/contracts/realtime.ts). Bump it for every build handed to a kit.
 * firmware/esp/CMakeLists.txt reads this line into PROJECT_VER, so the image's own app description carries the
 * same version; the Worker takes an uploaded build's version from there. Keep it on one line in this form.
 */
#ifndef YY_FIRMWARE_VERSION
#define YY_FIRMWARE_VERSION "0.2.4"
#endif

#define YY_FIRMWARE_VERSION_MAX 32u

#endif
