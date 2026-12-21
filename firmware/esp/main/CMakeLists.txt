set(core ../../src)
idf_component_register(
  SRCS
    app_main.c audio_io.c board.c power.c store.c net.c portal.c ws.c link_task.c console.c ota.c platform_esp.c boardvar.c led_io.c temp.c pinguard.c
    ${core}/protocol.c ${core}/kit.c ${core}/media.c ${core}/r7.c ${core}/line.c ${core}/pulse.c ${core}/audio.c ${core}/pump.c ${core}/supply.c ${core}/pins.c ${core}/portal.c ${core}/probe.c ${core}/aec.c ${core}/variant.c ${core}/thermal.c ${core}/leds.c ${core}/ota.c ${core}/wifi.c
  INCLUDE_DIRS . ../../include
  PRIV_INCLUDE_DIRS ${core}
  PRIV_REQUIRES esp_wifi esp_http_server lwip esp_netif esp_event nvs_flash tcp_transport esp-tls mbedtls console esp_driver_gpio esp_rom hal esp_system esp_driver_i2c esp_driver_i2s esp_driver_rmt esp_adc esp_timer speexdsp app_update esp_http_client bootloader_support esp_app_format
)
# A crash must end ring mode before it reboots: board.c wraps the panic handler, and the ROM's software reset for
# the paths that reach it without a panic (the brownout handler).
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler" "-Wl,--wrap=esp_rom_software_reset_system")
# The pin guard (pinguard.c, include/yy_pinguard.h): every GPIO driver configuration call and ROM pad or matrix call,
# from this firmware or any IDF component, is checked against the pin map's off-limits pins first.
set(yy_pin_guard_wraps
  gpio_config gpio_set_level gpio_get_level gpio_set_direction gpio_reset_pin gpio_pullup_en gpio_pullup_dis
  gpio_pulldown_en gpio_pulldown_dis gpio_set_pull_mode gpio_set_intr_type gpio_func_sel gpio_od_enable gpio_od_disable
  gpio_input_enable gpio_output_enable gpio_output_disable gpio_hold_en gpio_hold_dis gpio_set_drive_capability
  gpio_get_drive_capability gpio_iomux_in gpio_iomux_out gpio_intr_enable gpio_isr_handler_add gpio_wakeup_enable
  gpio_dump_io_configuration gpio_force_hold_all gpio_force_unhold_all gpio_deep_sleep_hold_en gpio_deep_sleep_hold_dis
  rtc_gpio_force_hold_en_all rtc_gpio_force_hold_dis_all rtc_gpio_get_level
  gpio_sleep_sel_en gpio_sleep_sel_dis gpio_sleep_set_direction gpio_sleep_set_pull_mode gpio_sleep_pupd_config_apply
  gpio_sleep_pupd_config_unapply
  rtc_gpio_init rtc_gpio_deinit rtc_gpio_set_level rtc_gpio_set_direction rtc_gpio_set_direction_in_sleep
  rtc_gpio_pullup_en rtc_gpio_pullup_dis rtc_gpio_pulldown_en rtc_gpio_pulldown_dis rtc_gpio_hold_en rtc_gpio_hold_dis
  rtc_gpio_isolate rtc_gpio_iomux_func_sel rtc_gpio_set_drive_capability
  esp_rom_gpio_pad_select_gpio esp_rom_gpio_pad_pullup_only esp_rom_gpio_pad_unhold esp_rom_gpio_pad_set_drv
  esp_rom_gpio_connect_in_signal esp_rom_gpio_connect_out_signal)
foreach(fn ${yy_pin_guard_wraps})
  target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=${fn}")
endforeach()
