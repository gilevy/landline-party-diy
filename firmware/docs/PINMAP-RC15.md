> Stored here on Nov 11, 2026 as the source the device build in `esp/` follows. The text below the line is the pin map as the maintainer supplied it, unchanged. Two of its statements have since been overtaken by the maintainer's direct instructions for this kit: the ESP-IDF project exists (it is still not cleared to flash), and "keep playback unimplemented" was lifted for call audio. How the firmware meets each rule, and where it had to interpret one, is in [BOARD-RC15.md](BOARD-RC15.md).

---

# Secrets-free pin map: LandlineParty DIY FXS PCB v1.9-rc15

For later Yada Yada DIY device work only. This is board context, not a go to start an ESP-IDF port, flash a kit, deploy a Worker, or publish a repo or URL.

Sources (Hardware, not hosted Landline Party firmware):
- `FIRMWARE-NOTE-v1.9-rc15.md` (written 2026-10-19, America/Los_Angeles; GPIO assignments unchanged from rc14, and from rc13 except the new GPIO3 input)
- v1.9-rc15 schematic sheets `01_MCU_ESP32`, `02_Codec_Audio`, `03_SLIC_Line`, `05_Connectors_IO`

Do not use the ESP32-A1S Audio Kit pinout. Do not copy hosted Landline Party firmware, sdkconfig, Wi-Fi, SIP, tokens, or other secrets. This map is for PCB v1.9-rc15 only, not v1.9-rc18 or v2.0.

MCU: ESP32-S3-WROOM-1-N16R8. SLIC: Silvertel AG1171 (U3, hand-soldered). Codec: Everest ES8388 (U2), 7-bit I2C address 0x10 (CE tied to GND). Phone keypad DTMF arrives on the FXS line through the SLIC; there is no keypad GPIO matrix.

## Product rules that affect the board

- The kit stores no call audio. The board has a microSD slot; leave capture, recording, transcripts, export, and NAND/SD storage off on the kit. Recording, when the owner switches it on for a phone, happens on the Worker.
- This phone can't call 911 or any emergency number. Do not provision 911 or any emergency dial target in this core.
- Typed TTS is not spoken to a kit at call time. Keep playback unimplemented until that path is actually live.
- API keys stay Worker secrets, never in firmware.

## SLIC (AG1171)

| Signal | GPIO | Direction | Notes |
| --- | --- | --- | --- |
| SHK | GPIO6 | input | HIGH = off-hook, LOW = on-hook. Series R112 10k; R38 1M pull-down holds on-hook if U3 is absent. Debounce 10 ms. Do not load it. |
| F/R (FR) | GPIO10 | output | HIGH = forward. R22 1k pull-up. Drive HIGH at boot. |
| RM | GPIO11 | output | HIGH = ring mode. R24 470 Ω pull-down. Drive LOW at boot and whenever not ringing. Ringing duty ≤ 33%. |
| PD_DRV | GPIO21 | output | Q1 BSS138 gate, R113 10k pull-up to +3V3. **Inverted:** LOW = SLIC runs (PD released); HIGH or hi-Z / input = SLIC off. |

Critical SLIC rules:
- At boot, leave GPIO21 an input or drive it HIGH (SLIC off). Drive RM LOW and FR HIGH first.
- To start the SLIC, drive GPIO21 LOW, then ignore SHK for ≥ 100 ms.
- Never enable GPIO21's internal pull-down.
- To stop ringing: FR HIGH, wait > 10 ms, then RM LOW. Drive RM LOW within 500 ms of ring-trip.
- Power the SLIC down (GPIO21 HIGH or input) when the line is idle. There is no call-duration cap.
- A +3V3 failure turns the SLIC supply off in hardware. Firmware does not need to handle that path.

## USB-C and +5V sense (ADC1, 12 dB attenuation)

| Signal | GPIO | Notes |
| --- | --- | --- |
| CC1_ADC | GPIO1 | CC1 via R45 10k. |
| CC2_ADC | GPIO2 | CC2 via R46 10k. |
| VBUS_SENSE | GPIO3 (module pad 15) | +5V after eFuse U9, through R119 100k / R120 68k (ratio 0.4048) and C138 100 nF. V(+5V) = V(pin) / 0.4048. At 5.0 V the pin is ~2.02 V; at the U9 clamp maximum 5.7 V it is ~2.31 V, which fits ADC1's 0–2.9 V calibrated 12 dB range. |

- Explicitly disable internal pull-up and pull-down on GPIO1, GPIO2, and GPIO3. Do not rely on reset defaults.
- Never burn the `STRAP_JTAG_SEL` eFuse. With the divider, GPIO3 sits near 2.0 V at reset, between VIL and VIH, so a burnt eFuse would make the JTAG-source strap undefined.
- Before ringing, read the USB-C CC level. Powered thresholds at the pin (USB Type-C vRd): Default 0.20–0.66 V, 1.5 A 0.66–1.23 V, 3.0 A ≥ 1.23 V. 1.5 A or 3.0 A: ringing allowed. Default (this includes every USB-A charger with an A-to-C cable): fall back to a VBUS-under-load check on GPIO3, and allow ringing only if +5V holds. There is no “trusted 5 V” override.
- Do not sample GPIO3 faster than about 50 Hz per burst, or average a few samples (source impedance ~40.5 kΩ, C138 τ ≈ 4 ms).

## Audio (ES8388)

ESP32 is the I2S master and drives the clocks. 47 Ω series on each I2S line (R50–R54).

| Signal | GPIO | Codec pin | Direction |
| --- | --- | --- | --- |
| I2C SDA | GPIO8 | 27 CDATA | open-drain, idle high at 3.3 V |
| I2C SCL | GPIO9 | 28 CCLK | open-drain, idle high at 3.3 V |
| I2S DIN | GPIO7 | 8 ASDOUT | input, codec → ESP (record) |
| I2S BCLK | GPIO15 | 5 SCLK | output |
| I2S MCLK | GPIO16 | 1 MCLK | output |
| I2S LRCK | GPIO17 | 7 LRCK | output |
| I2S DOUT | GPIO18 | 6 DSDIN | output, ESP → codec (playback) |

- I2C 7-bit address 0x10.
- DAC output must be mono: send the same signal to both LOUT1 and ROUT1 (they are summed through 2.2 kΩ). A stereo or one-sided signal fights between the two outputs.
- ADC input is differential pair 2: LIN2(+) minus RIN2(−). LINSEL/RINSEL = 11, DS = LIN2/RIN2. LIN1 and RIN1 are unused.
- Turn on the ES8388 ADC high-pass filter. Keep firmware AEC on; the hardware hybrid trim does not replace it.
- Use an 8 kHz telephony rate. MCLK is an ESP GPIO, not a crystal; a typical ES8388 setup is MCLK = 256 × LRCK (2.048 MHz at 8 kHz). Confirm against the codec datasheet when you implement this.
- No PA-enable or headphone-detect pin on this board.

## LEDs, buttons, and headers

LEDs are red, active-high (GPIO → 330 Ω → LED → GND).

| Signal | GPIO | Notes |
| --- | --- | --- |
| LED1 WIFI | GPIO4 | Active high. |
| LED2 LINE | GPIO5 | Active high. |
| LED3 SIP | GPIO12 | Active high. Silk may say SIP; this is a status LED, not a reason to put SIP credentials in firmware. |
| BOOT | GPIO0 | SW1 to GND, pull-up. Hold during reset for ROM download. Do not use as MCLK. |
| RESET / EN | EN | SW2 to GND. |
| IO13 | GPIO13 | **Not a setup button on rc15.** SW3 and its pull-up were removed. Bare pad TP33 only. Do not treat GPIO13 as SETUP. |
| BUZZ | GPIO14 | DNP header J4. Leave alone unless a buzzer is actually fitted. |
| UART0 TX | GPIO43 | DNP header J3, 3.3 V. |
| UART0 RX | GPIO44 | DNP header J3, 3.3 V. |

## USB and microSD

| Signal | GPIO | Notes |
| --- | --- | --- |
| USB D− | GPIO19 | Native USB Serial/JTAG. Console and programmer. |
| USB D+ | GPIO20 | Same. |
| SD CLK | GPIO39 | J5, 4-bit SDMMC. 33 Ω series on CLK. |
| SD CMD | GPIO40 | |
| SD D0 | GPIO38 | |
| SD D1 | GPIO47 | |
| SD D2 | GPIO42 | |
| SD D3 | GPIO41 | |
| SD CD | GPIO48 | Low = card present, with pull-up. |

GPIO39–GPIO42 are also the pad-JTAG pins (MTCK/MTDO/MTDI/MTMS). Keep pad JTAG disabled. Leave the SD slot unused for now; do not store kid audio or transcripts there.

## Do not use

| GPIO | Why |
| --- | --- |
| GPIO35, GPIO36, GPIO37 | Octal PSRAM bus on the N16R8. Leave unconnected in firmware. |
| GPIO45, GPIO46 | Straps, NC on this board. |
| Audio Kit pins (e.g. SHK 22, RM 18, F/R 19, I2C 33/32, I2S 0/27/25/26/35) | Wrong MCU and wrong board. GPIO19/20 are USB D−/D+ on the S3. GPIO0 is the BOOT strap. |

PSRAM ECC is required on this module (`CONFIG_SPIRAM_ECC_ENABLE`, boot log “ECC is enabled”). That is a build constraint, not a reason to paste an sdkconfig into git.

Older rc8–rc10a notes that said “drive GPIO21 HIGH to run the SLIC” are withdrawn. The v1 PINMAP that left GPIO3 as a spare strap and said PD is not driven is also withdrawn for this board.
