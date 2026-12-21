# v1.9-rc22d in the kit firmware

The Dec 3 event kits are v1.9-rc22d boards. The rc15 stays the test kit. One firmware image runs on both and decides at boot which board it is on.

**First board, Nov 20, 2026 (supervised, with a KS08 SLIC):** detection, the TMP102 reading, and the SK6812 colour order and timing were checked on a board; see "First power-up" below. Everything else on this page has still not been measured on an rc22d. It comes from the maintainer's pin map (`PINMAP-rc22d-rc15.md`, built from draft PR #65 and Hardware's rc22d note) and from the code. The first rc22d power-up will be supervised. Where this page and `PINMAP-RC15.md` touch the same rc15 facts, `PINMAP-RC15.md` wins; that file is not edited for rc22d.

## What is the same as rc15

Every pin the SLIC, codec, supply check and console use: SHK 6, F/R 10, RM 11, PD_DRV 21, I2C 8/9, I2S 7/15/16/17/18, CC1/CC2/VBUS sense 1/2/3, USB 19/20. The ring, hook, supply and audio code does not know which board it is on.

The SLIC stays powered while idle (`CONFIG_YY_SLIC_IDLE_OFF_MS` 0, the maintainer's decision). On an rc22d the temperature sensor adds a fall-back, below.

## What is different

| GPIO | rc15 | rc22d | Firmware |
| --- | --- | --- | --- |
| 4 | LED1, plain red LED | Data line of three chained SK6812 LEDs, through a level shifter, R121 10k to ground | Held low from `board_init` until the board is known. Plain LED on an rc15. SK6812 frames (RMT) on rc18 and later. Held low on an unknown board. |
| 5 | LED2, plain LED | Not connected | Configured only on an rc15. |
| 12 | LED3, plain LED | Not connected | Configured only on an rc15. |
| 38, 40, 41, 42, 47 | Unused SD slot | SPI NAND (HOLD#, SI, WP#, SO, CS#) | Never configured, read or driven by this firmware; the pin guard stops the chip if any code tries. HOLD# (38) is never driven low. IDF's light-sleep GPIO workaround is off (see Pin guard). |
| 39 | Unused SD CLK | NAND SCLK, 4.7k to ground | Internal pull-up switched off as the first GPIO action in `board_init`. Stays an input; never driven. |
| I2C 0x48 | Nothing | TMP102 temperature sensor | Probed at boot (address only). Read every 5 s on rc18 and later. |

The pin-map rules still hold on both boards: no internal pull-down on GPIO21, no eFuse writes (`STRAP_JTAG_SEL` above all), no pad JTAG, SD and NAND unused, PSRAM ECC kept. `test/nand_pins_test.c` scans `esp/main` for any use of the NAND, PSRAM or strap pins, an SPI bus, or an eFuse write, and fails the host tests if it finds one.

## How the firmware tells the boards apart

No revision has an ID strap, resistor or eFuse. The only difference firmware can see is the TMP102 at 0x48, fitted from rc18 on. rc18 to rc22d look the same to the firmware, so the code calls them all `RC18PLUS`.

At boot, after the codec has its clocks:

1. A stored override wins: `board rc15` or `board rc22d` (`board rc18` is the same) on the console, kept in NVS (namespace `yy_board`, key `variant`). `board auto` removes it. It takes effect at the next start. `forget` does not touch it.
2. Otherwise, up to three address-only probes of 0x48, 10 ms apart. Any answer means this start runs as rc18 or later. **After the sensor's first plausible temperature reading, the board stores that for itself**, as if `board rc18` had been typed ("after a reading", Nov 23). A bare answer stores nothing: if the read fails or makes no sense (a bus reading back all ones, say), nothing is stored and the no-reading fail-safe applies. So a stray acknowledgement on an rc15 can't turn it into an rc18 for good. Once stored, the board is rc18 or later whatever the probe says, so a sensor that later goes quiet is a fault (see "No reading" below), never an rc15. `board rc15` and `board auto` replace or clear it. If the board's settings can't be read, hold a value this firmware never writes, or were erased by `store.c` (a corrupt or full partition, which then stores "type lost"), the board's identity counts as lost. An answer at 0x48 runs it as rc18 or later again, and a plausible reading stores that. Silence makes it unknown (LEDs dark, idle line powered down between calls, rings still allowed), never an rc15: an rc15 in that state needs `board rc15` once. A latch whose write fails is tried again with the next plausible reading.
3. If 0x48 is silent and nothing is stored (a board that has never answered), up to three address-only probes of the codec at 0x10. If the codec answers, the bus works and has no sensor on it: an rc15.
4. If nothing answers, or the bus did not start, the board is unknown: LEDs dark, no temperature, a warning at boot and on `status`. An unknown board has no temperature reading, so its idle line is powered down between calls, but it still rings (an rc22d in its enclosure warmed no further over three ring bursts, 32.1 to 30.8 °C; the warmth comes from the SLIC powered at idle and from calls). The 4.1 s rest and the 35 s cap still apply. The warning says what to type: `board rc15` or `board rc22d`.

No probe writes a data byte to any device.

| Override | Bus | 0x48 | 0x10 | Board | LEDs | Sensor read | Warning |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rc15 | any | any | — | rc15 | plain on 4, 5, 12 | no | if 0x48 answered |
| rc18 | up | any | — | rc18+ | SK6812 on 4 | yes | if 0x48 was silent: sensor fault |
| rc18 | down | — | — | rc18+ | SK6812 on 4 | no (sensor fault) | yes |
| none | up | answers | — | rc18+, and stores rc18 | SK6812 on 4 | yes | no |
| none | up | silent | answers | rc15 | plain on 4, 5, 12 | no | no |
| none | up | silent | silent | unknown | 4 held low | no | yes |
| none | down | — | — | unknown | 4 held low | no | yes |

### Why an rc15 needs no console step

PR #65 held LED1 dark on any board where 0x48 was silent and nothing was stored, and warned until someone typed `board rc15`. Every rc15 would boot that way. This firmware takes "codec answers, sensor doesn't" as an rc15 instead, so an rc15 works with its normal LEDs and no console step.

The only other board that gives those answers is an rc18-or-later whose TMP102 has never answered: dead or not soldered from the start. (A board whose sensor answered once has stored rc18 and is never taken for an rc15 again.) On that board the wrong guess costs:

- **Heat limits: the fail-safe.** Taken for an rc15, it runs with no temperature limits at all. Taken for rc18 or later, it would keep the line cool (no new rings, idle line powered down). The provisioning check below exists to catch this board before an event.
- **GPIO5 and GPIO12: nothing.** They are not connected on rc22d.
- **GPIO4: plain on/off levels on the SK6812 data line**, changing when Wi-Fi comes and goes, into R121's 10k to ground. An SK6812 frame is 24 pulses under a microsecond and a half each per pixel. A level that holds for seconds is not one, so the LEDs are expected to stay dark. That has not been checked on a board. Nothing is driven that the line isn't built for.

`status` and `board` show `v1.9-rc15 (no sensor, codec answered)`, so a support person can spot an rc22d that got this wrong and type `board rc18`.

### Provisioning check for every event kit

Before a kit goes out, run `status` on it. It must say `v1.9-rc18 or later (rc22d) (tmp102 ack)`, or `(nvs)` once it has stored that for itself (after its first good reading), with a temperature between about 15 and 40 °C and no WARNING line. Anything else, including `v1.9-rc15` on an rc22d, a sensor fault, or no temperature: **set the kit aside**.

## LEDs on rc18 and later

The three SK6812 keep the rc15 meanings: pixel 0 is LED1 (Wi-Fi up), pixel 1 is LED2 (handset up, or a ring burst), pixel 2 is LED3 (Worker link ready).

- Colours (a proposal): dim green for "on", amber on LED2 during a ring burst, LED2 blinking red (half a second on, half off) while the board is too warm to start a ring, and LED2 blinking amber slowly (one second on, one off) while there is no temperature reading.
- No channel is ever sent brighter than 48 of 255. The cap is applied when the frame is encoded, so nothing upstream can exceed it.
- RMT at 25 ns ticks. The line idles low. The whole frame is resent at least once a second, because the LED rail's over-voltage switch can cut the LEDs and they come back dark.
- A frame goes out only on a fresh, successful single +5V reading (under 250 ms old, not the average) below 5.25 V; the LED rail may be cut near 5.27 V. A reading at or over 5.25 V starts a skip, which ends, with an immediate frame, after three passes in a row with fresh readings below 5.25 V (a pass with no fresh reading starts that count again). (A lower resume level would leave a supply that sits at 5.22 V, like the first board's, dark for good after one noisy sample.) With no fresh reading, nothing is sent. Hardware's note said 5.2 V, but the first rc22d read 5224 mV on an ordinary 1.5 A USB supply and its LEDs never lit, so the maintainer raised it on Nov 20, 2026.
- Colour order GRB and bit times 300/950/800/450 ns: **verified on the first rc22d** (`ledtest` red, green and blue all showed correctly). Check again if a batch uses a different LED part.

### Checking the colour order on the first board

```
ledtest r
ledtest g
ledtest b
ledtest w
ledtest done
```

Each turns all three LEDs one colour. If `ledtest r` shows green, the order is RGB: set `YY_LED_ORDER_RGB` in menuconfig and rebuild. `board` shows the order, the bit times, and the frame counts.

## Temperature on rc18 and later

The TMP102 sits on ground copper next to the SLIC. Its reading is not the air temperature or the SLIC's, and every level is provisional until a board has been soaked with a thermocouple beside it.

The firmware sets the pointer register to 0 and reads two bytes every 5 s. It never writes the sensor's configuration. A raw value of exactly 0x0000 (0.0 °C) counts as a failed read, not a reading: it is the part's power-up value and also what a bus with SDA held low returns, which would otherwise look like a cool board and switch the fail-safe off. It never latches the board type either.

| Reading | What changes | Clears at |
| --- | --- | --- |
| 55 °C or more | The idle SLIC is powered down for 500 ms between looks at the hook switch, as the pin map asks. A call is never powered down. | 50 °C or less |
| 60 °C or more | No new ring starts. A ring already going is not cut, and a call is not touched. | 55 °C or less |
| 70 °C or more | Logged loudly. Nothing else. | 65 °C or less |

- "No new ring" is judged on the line's own state: a ring the line is already driving goes on, and nothing else starts. Every ring offer and ring test has its own generation, and a new one ends the ring the line was driving before it is judged, so a withdraw and a new offer inside one 5 ms pass or the 15 ms stop hold can't slip a ring past a hot board. A request held back rings if the board cools while it still stands.
- "No new ring" clears only on two readings in a row at or below 55 °C, so one glitched low reading can't lift it.
- **No reading is a fault**. On a board taken for rc18 or later, from boot until the first good reading, after three failed reads in a row, or if the poll could not start at all, the kit acts as if warm: the idle line is powered down between looks (as at 55 °C) and no new ring starts (as at 60 °C). A call or a ring in progress is never cut. LED2 blinks amber slowly, and `status` shows a WARNING line. When good readings return, the levels and their hysteresis decide again from the first one.
- Levels are build settings (`YY_THERMAL_*`).
- `status`, `audio` and `board` show the temperature. `board` adds the raw register, the levels, and the range since start.
- `ringtest` says so when the board is too warm to ring.

## First power-up (Nov 20, 2026)

On the first rc22d, which had a KS08 in place of the AG1171 (a drop-in, already working on rc15):

- **Boot:** ECC enabled. Board `RC18PLUS (tmp102 ack)` on the first probe, no warnings. Only GPIO 10, 11, 21, 6 and 4 were configured at boot.
- **Temperature:** the TMP102 read 22.5 to 24 °C.
- **Line and audio:** codec running; line on-hook and powered.
- **LEDs:**
  - At first all frames were skipped, because +5V read 5224 mV against the old 5.2 V level. With 5.25 V, frames go out.
  - `ledtest r`, `g` and `b` showed the right colours.
- **Ring:** `ringtest 3` rang the phone (heard by the maintainer). +5V fell from 5226 to 5123 mV while ringing, and the board stayed at 24 °C. No guard trips or supply refusals. LED frames kept going out during the ring, none skipped.
- **Setup:** linked as a new phone through the setup hotspot (`portal` for the label, then the page). It joined Wi-Fi and the Worker link reached `ready` on the first connect.
- **Still to do on an rc22d:** a call, and the heat limits under load.

## Ring rest

RM rests at least 4.1 s after every burst, and for 4.1 s after boot (Hardware's limit; it was 4.0 s). The line logic's gap and the `YY_RING_OFF_MS` build setting both have a 4.1 s floor. The pin module (`src/pins.c`) also refuses to raise RM until it has been low 4.1 s on its own clock since its last fall, or since boot, so the rule holds whatever the line logic counted, and a restart cannot shorten it.

## Pin guard

Besides the text scan in `test/nand_pins_test.c`, the device image wraps the GPIO driver's configuration functions and the ROM's pad and matrix functions at link time (`esp/main/pinguard.c`, table in `include/yy_pinguard.h`). Wrapped: the GPIO driver's configuration, level, direction, pull, interrupt type, function, open-drain, input/output enable, hold, drive and IO MUX calls, its pad sleep-state calls, the RTC IO driver, and the ROM's pad and matrix calls. Any call from this firmware or from an IDF component that would touch GPIO35–38, 40–42 or 45–48, or do anything to GPIO39 but switch its pull-up off, stops the chip instead. The panic handler ends ring mode first. The checks are inlined into IRAM wrappers.

Also wrapped: interrupt enable and ISR add, wake-up enable, `rtc_gpio_get_level`, `gpio_dump_io_configuration`, and the functions that hold or release every pad at once (always refused). IDF's light-sleep GPIO workaround (`CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND`) would write every pad's sleep-state settings during start-up, the NAND pins included. This firmware never light-sleeps, so `sdkconfig.defaults` turns it off and `pinguard.c` refuses to build with it on. An older local sdkconfig needs its line `CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND=y` replaced with `# CONFIG_ESP_SLEEP_GPIO_RESET_WORKAROUND is not set`; the build error says so. Not covered: direct register writes and the HAL's inline `gpio_ll_` functions (`board.c` uses those for the SLIC pins only). The text scan looks for both.

## Not done here

- No SPI NAND probe and no SPI bus. Hardware's note describes a JEDEC probe to separate NAND boards from microSD ones. This firmware doesn't need it and never touches those pins.
- None of PR #65's other changes (the 7-7-7 handset code, mutation tests, docs rewrites). Its Wi-Fi re-entry (`wifi forget`, the F-8b hotspot fall-back and the Wi-Fi-only page) is ported: see BOARD-RC15.md "Moving a kit to a new Wi-Fi".
- Reporting the sensor state to the Worker and dashboard. That is a later PR.
- Flashing needs the maintainer's go for each build. The changes after `6552495` (the latch, the fail-safe, the 4.1 s rest, the pin guard, the fresh-reading LED rule) have not run on a board yet.
