# ESP-IDF project for one Yada Yada DIY kit on the v1.9-rc15 board (ESP32-S3-WROOM-1-N16R8, ES8388, AG1171).
# Builds the portable core in ../src unchanged, plus the board, Wi-Fi and device-socket code in main/.
# Building this makes an image. It does not flash one: flashing needs the owner's explicit go.
cmake_minimum_required(VERSION 3.16)
set(EXTRA_COMPONENT_DIRS "")
# One source for the version: YY_FIRMWARE_VERSION in include/yy_version.h becomes the image's app description
# version (PROJECT_VER), which is what the Worker reads from an uploaded build, and the kit reports it in kit_info.
file(STRINGS "${CMAKE_CURRENT_LIST_DIR}/../include/yy_version.h" YY_VERSION_LINE REGEX "^#define YY_FIRMWARE_VERSION \"")
string(REGEX REPLACE "^#define YY_FIRMWARE_VERSION \"([^\"]+)\".*$" "\\1" PROJECT_VER "${YY_VERSION_LINE}")
if(NOT PROJECT_VER MATCHES "^[0-9]+\\.[0-9]+\\.[0-9]+")
  message(FATAL_ERROR "Could not read YY_FIRMWARE_VERSION from include/yy_version.h")
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(yada_yada_kit)
