# Host build for the portable Yada Yada DIY firmware core.
# This is not an ESP-IDF project. It does not flash, OTA, or open a socket.

BUILD := build
CC := gcc
CFLAGS := -std=c11 -Wall -Wextra -Werror -Wpedantic -Wshadow -Wundef \
	-Wstrict-prototypes -Wconversion \
	-Iinclude -Isrc -O1 -g -fno-omit-frame-pointer \
	-fsanitize=address,undefined
LDFLAGS := -fsanitize=address,undefined

CORE_SRCS := src/protocol.c src/kit.c src/media.c src/platform_absent.c src/r7.c src/line.c src/pulse.c src/audio.c src/pump.c src/supply.c src/pins.c src/portal.c src/probe.c src/variant.c src/thermal.c src/leds.c src/ota.c src/wifi.c
CORE_OBJS := $(CORE_SRCS:src/%.c=$(BUILD)/%.o)

.PHONY: all test tools clean esp-idf

all: $(BUILD)/libyy_core.a

test: $(BUILD)/pulse_test $(BUILD)/host_test $(BUILD)/r7_test $(BUILD)/r7_audit_test $(BUILD)/pump_test $(BUILD)/supply_test $(BUILD)/pins_test $(BUILD)/line_test $(BUILD)/audio_test $(BUILD)/aec_test $(BUILD)/portal_test $(BUILD)/probe_test $(BUILD)/variant_test $(BUILD)/thermal_test $(BUILD)/leds_test $(BUILD)/ota_test $(BUILD)/nand_pins_test $(BUILD)/wifi_test $(BUILD)/libyy_core.a
	$(BUILD)/pulse_test
	$(BUILD)/host_test
	$(BUILD)/r7_test
	$(BUILD)/r7_audit_test
	$(BUILD)/pump_test
	$(BUILD)/supply_test
	$(BUILD)/pins_test
	$(BUILD)/line_test
	$(BUILD)/audio_test
	$(BUILD)/aec_test
	$(BUILD)/portal_test
	$(BUILD)/probe_test
	$(BUILD)/variant_test
	$(BUILD)/thermal_test
	$(BUILD)/leds_test
	$(BUILD)/ota_test
	$(BUILD)/nand_pins_test $(NAND_SCAN)
	$(BUILD)/wifi_test
	@if nm -u $(CORE_OBJS) | grep -E '[^A-Za-z_](malloc|calloc|realloc|free)$$'; then \
		echo "core references the heap"; exit 1; \
	fi
	@if strings $(BUILD)/libyy_core.a | grep -E 'wss://|generativelanguage|googleapis|AIza'; then \
		echo "firmware binary contains a provider endpoint or key material"; exit 1; \
	fi

$(BUILD)/libyy_core.a: $(CORE_OBJS)
	ar rcs $@ $(CORE_OBJS)

$(BUILD)/host_test: test/host_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/host_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/r7_test: test/r7_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/r7_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/r7_audit_test: test/r7_audit_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/r7_audit_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/pump_test: test/pump_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/pump_test.c $(BUILD)/libyy_core.a $(LDFLAGS) -lm

$(BUILD)/pins_test: test/pins_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/pins_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/ota_test: test/ota_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/ota_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/supply_test: test/supply_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/supply_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/portal_test: test/portal_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/portal_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/wifi_test: test/wifi_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/wifi_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/probe_test: test/probe_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/probe_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/variant_test: test/variant_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/variant_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/thermal_test: test/thermal_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/thermal_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/leds_test: test/leds_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/leds_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

NAND_SCAN := $(wildcard esp/main/*.c esp/main/*.h src/*.c src/*.h include/*.h) $(shell find esp/components -type f) \
	esp/main/Kconfig.projbuild esp/sdkconfig.defaults

# Reads the device sources (esp/main) as text: the SPI NAND pins are never named there, bar GPIO39's pull-up.
$(BUILD)/nand_pins_test: test/nand_pins_test.c include/yy_pinguard.h
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -o $@ test/nand_pins_test.c $(LDFLAGS)

$(BUILD)/line_test: test/line_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/line_test.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/audio_test: test/audio_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/audio_test.c $(BUILD)/libyy_core.a $(LDFLAGS) -lm

# Echo canceller: src/aec.c over the vendored SpeexDSP subset. Third-party code is built without this tree's
# warning set or sanitizers, and is not part of libyy_core (it allocates).
SPEEX := third_party/speexdsp
SPEEX_SRCS := $(SPEEX)/libspeexdsp/mdf.c $(SPEEX)/libspeexdsp/fftwrap.c $(SPEEX)/libspeexdsp/kiss_fft.c $(SPEEX)/libspeexdsp/kiss_fftr.c \
	$(SPEEX)/libspeexdsp/preprocess.c $(SPEEX)/libspeexdsp/filterbank.c
SPEEX_OBJS := $(SPEEX_SRCS:$(SPEEX)/libspeexdsp/%.c=$(BUILD)/speex_%.o)

$(BUILD)/speex_%.o: $(SPEEX)/libspeexdsp/%.c
	@mkdir -p $(BUILD)
	$(CC) -std=gnu11 -O2 -w -DHAVE_CONFIG_H -I$(SPEEX)/libspeexdsp -I$(SPEEX)/include -c -o $@ $<

$(BUILD)/aec_test: test/aec_test.c src/aec.c include/yy_aec.h $(SPEEX_OBJS)
	$(CC) $(CFLAGS) -isystem $(SPEEX)/include -o $@ test/aec_test.c src/aec.c $(SPEEX_OBJS) $(LDFLAGS) -lm

# Host kit bridge: the core plus the revision 7 link behind stdin/stdout lines. tools/kit_link.mjs moves the bytes
# to a local Worker's device socket. It is a host program, not a device image, and it opens no socket itself.
tools: $(BUILD)/host_kit

$(BUILD)/host_kit: tools/host_kit.c include/yy_r7.h include/yy_ota.h include/yy_version.h $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ tools/host_kit.c $(BUILD)/libyy_core.a $(LDFLAGS)

$(BUILD)/%.o: src/%.c include/yy_pulse.h include/yy_firmware.h include/yy_limits.h include/yy_r7.h include/yy_version.h include/yy_line.h include/yy_audio.h include/yy_pump.h include/yy_supply.h include/yy_pins.h include/yy_portal.h include/yy_probe.h include/yy_variant.h include/yy_thermal.h include/yy_leds.h include/yy_ota.h src/internal.h
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) -c -o $@ $<

clean:
	rm -rf $(BUILD)

esp-idf:
	@echo "This Makefile builds no device image, and the audio platform adapter is still absent." >&2
	@echo "The v1.9-rc15 device project is esp/ (see docs/BOARD-RC15.md). It is built with idf.py," >&2
	@echo "has never been flashed, and is not cleared to flash." >&2
	@exit 2

$(BUILD)/pulse_test: test/pulse_test.c $(BUILD)/libyy_core.a
	$(CC) $(CFLAGS) -o $@ test/pulse_test.c $(BUILD)/libyy_core.a $(LDFLAGS)
