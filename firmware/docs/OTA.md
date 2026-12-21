# Firmware updates over the air (added November 28, 2026; built, never flashed)

How a kit takes a new firmware build from its owner's Worker, and what has to happen once by hand first. None of
this has run on a board yet. The bench test at the end comes before the dashboard's Update button ships.

## How it works

1. The maintainer builds and signs a release (below) and gives owners the signed `.bin`.
2. An owner uploads it on their dashboard's Firmware page. The Worker refuses a file that is not a whole ESP32-S3
   kit image, that has no signature sector over it (`firmware_unsigned`, `bad_signature`), or whose RSA signature
   does not verify against the maintainer's public key in the Worker's `FIRMWARE_SIGNING_KEY` (`untrusted_signature`). With no
   key set it refuses every upload and update (`signing_key_not_configured`).
3. An operator asks for one phone to update (`POST /v0/kits/:kitId/firmware/update`; the dashboard button comes
   later). The Worker reads the stored build again and checks it against the key once more (`build_not_trusted`),
   sends the phone `firmware_offer` with the version and size, and nothing else, and only once that is sent writes
   a download grant for that one kit, that version and its current credential, good for 24 hours.
4. The kit (`src/ota.c` decides, `esp/main/ota.c` does) takes the offer only if the version is newer than its own,
   fits the other app slot, and its own running image is signed. It waits until the line is idle: handset on-hook,
   not ringing, no call or ring in progress.
5. It downloads `https://<worker>/v0/device/firmware/<version>` with its own device credential, into the app slot
   it is not running from, erasing each flash sector just before writing it (so a lift or ring is never held up by
   a whole-slot erase). The Worker serves only the build in that kit's grant, with a plain Content-Length; a kit
   that asks before the grant is written is told 404 and asks again, up to three times, 3 s apart. If the handset
   is lifted or a ring arrives, the line task itself stops the download at once (no flash write starts after it
   sees that, whatever the link task is doing), the network reads stop within about 200 ms of the last byte (a peer
   that dribbles single bytes could stretch one read to about 100 s, which only delays reporting the stop), and the
   download starts again later, from the beginning. Only the TLS handshake (up to 10 s) cannot be cut short; it
   writes nothing and runs below the line task. Once the image is whole and checked, choosing it goes ahead even if
   the line is needed: that restarts nothing, and the restart waits for an idle line. Each attempt makes one
   request, to the same host, and follows no redirect: any answer but 200 (a 3xx included) fails the download
   there, so no other host ever gets a request, let alone the credential.
6. The kit checks the project name and version before writing anything. ESP-IDF then checks the whole image before
   it can be chosen to boot: the chip, the checksum and hash, and the RSA signature in signature block 0, whose
   public key must be the one in block 0 of the image the kit is running now. A build signed by anyone else is
   refused (`invalid_image`). Only block 0 counts; the Worker and `check_release.py` refuse a build with more.
7. The kit restarts into it once the line has been idle for 5 seconds, counted from the first look after the
   download finished, from at least 50 looks, and only while the line task keeps looking. A lift and hang-up that
   both happened while the link task was held up still start the count again.
8. The new image boots on trial. It is kept only once it has proved itself: the Worker admitted its connection
   (`kit_info_ok`, which the Worker sends only in answer to `kit_info` on an admitted connection; `socket_ready`
   and `pong` prove nothing), that connection has stayed up 60 seconds, the audio task is reading codec frames, and
   the line task is running. A connection not admitted within 30 seconds is dropped and made again. If the line or
   link task cannot even be created, the kit goes back at once. Going back writes otadata; if that fails three
   times, or the kit cannot tell whether the previous image would start, it restarts with this image still
   unconfirmed, and the bootloader, which never starts an unconfirmed image twice, goes back itself. The kit never
   confirms an image that has not proved itself. If no other slot holds an image that checks out, the bootloader
   tries every app slot whatever otadata says and starts this one again, now aborted rather than on trial; that is
   not reported as a rollback. A USB flash is the way out if it stays broken. If it crashes or resets before that,
   the bootloader goes back to the previous image. If it runs but has not proved itself after 10 minutes, it goes
   back by itself (only while the line is idle). Either way it then reports `rolled_back`. A kit that ran an image
   again this way after giving up on it, with `ota_0` corrupt, gets no trial and no rollback for its next update:
   that goes to `ota_0`, otadata then holds two entries with the same sequence number, and the bootloader picks the
   first, VALID one, so the new image is never marked pending. Check such a kit by hand after its update, or mend
   it by USB flash first (the mirror case, `ota_1` corrupt, trials normally).
9. Settings (NVS) are never erased automatically. If they will not open on a trial boot, the kit goes back to the
   previous image, which could read them. Otherwise it runs without them and leaves them as they are. The setup
   hotspot still opens with the password on the kit's label, which lives in a small partition of its own
   (`yy_keep`) that no recovery touches (every start that can read the settings copies it there, and counts it moved
   only when it reads back the same); Wi-Fi runs without the settings partition. The page says the saved settings
   could not be read, and asks for every field, the Worker address and setup code included, since saving erases
   the old ones and stores the new. Typing `forget` on the serial console erases them too. (Before 0.2.0 a full or unreadable partition was erased at boot.)

The kit reports each step to the Worker as `firmware_status` (`waiting`, `downloading`, `restarting`, `failed`,
`refused`, `rolled_back`), and its new version in `kit_info` after the restart.

## What is not locked

Nothing is burned into the chip. There is no secure boot, no flash encryption, no anti-rollback counter and no
settings (NVS) encryption, and no eFuse is written. The build stops if any of them is turned on. The
signature check is a setting of the firmware itself (`CONFIG_SECURE_SIGNED_APPS_NO_SECURE_BOOT` and
`CONFIG_SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT` in `esp/sdkconfig.defaults`). Anyone with the board can still flash
any build over USB, as today.

One consequence: a kit trusts whatever key signed the image it is running. An owner who flashes their own build
over USB, signed with their own key, gets updates signed with that key only, and none of the maintainer's until they flash one
of his builds over USB again. An unsigned build accepts no update at all.

## Once per kit: the USB flash to two app slots

Kits built before this have one app slot (`factory` at 0x10000). Updates need two (`esp/partitions.csv`): `ota_0`
at 0x20000 and `ota_1` at 0x420000, 4 MiB each. NVS stays where it was (0x9000, 24 KiB), so Wi-Fi, the Worker
address and the kit credential survive the move. A new 12 KiB partition, `yy_keep` at 0x12000, holds the setup
hotspot password only; the first boot of 0.2.0 copies it there from NVS. The bootloader changes too (rollback support).

Flash all four pieces in one go, from a signed build (see the next section) and **without** erasing flash first:

```
python -m esptool --chip esp32s3 -b 460800 --before default_reset --after hard_reset write_flash \
  --flash_mode dio --flash_size keep --flash_freq 80m \
  0x0 build/bootloader/bootloader.bin \
  0x8000 build/partition_table/partition-table.bin \
  0xf000 build/ota_data_initial.bin \
  0x20000 yada_yada_kit-signed.bin
```

`idf.py flash` writes the same addresses but the unsigned app; use the line above with the signed one. Do not run
`idf.py erase-flash`: that also erases the kit's settings. Firmware from before 0.2.0 does not understand
`firmware_offer`; the Worker does not send it there and says `firmware_too_old`.

## Signing (maintainer, on their own computer)

The private key never leaves the maintainer's computer and never goes in this repository or on a Worker.

Once, make the key (ESP-IDF's environment must be active, `. $IDF_PATH/export.sh`):

```
espsecure.py generate_signing_key --version 2 --scheme rsa3072 yada-firmware-signing.pem
```

Keep `yada-firmware-signing.pem` somewhere safe and backed up. Losing it means every kit needs a USB flash to take
updates from a new key.

Then give owners the public half, for their Worker's `FIRMWARE_SIGNING_KEY` (see `worker/docs/SETUP.md`). It is
not a secret:

```
espsecure.py extract_public_key --version 2 --keyfile yada-firmware-signing.pem yada-firmware-signing.pub.pem
```

For each release, always from a fresh configuration. An old `firmware/esp/sdkconfig` keeps whatever it had before
`sdkconfig.defaults` changed, and could build an image with no signature check or no rollback:

1. Bump `YY_FIRMWARE_VERSION` in `include/yy_version.h`.
2. Start clean: `rm -rf firmware/esp/build firmware/esp/sdkconfig`
3. Build: `idf.py -C firmware/esp build` (the build itself is not signed). It stops with an `#error` if
   rollback, signed-update checking or the two-slot table is off, or if secure boot or flash encryption is on.
4. Sign: `espsecure.py sign_data --version 2 --keyfile yada-firmware-signing.pem --output yada_yada_kit-signed.bin firmware/esp/build/yada_yada_kit.bin`
5. Check the key: `espsecure.py verify_signature --version 2 --keyfile yada-firmware-signing.pem yada_yada_kit-signed.bin`
6. Check the rest: `python3 firmware/tools/check_release.py firmware/esp/build yada_yada_kit-signed.bin` must say
   `READY`: the app's and the bootloader's settings (rollback and signed updates on; no secure boot, flash
   encryption or anti-rollback, which would write eFuses), the flash layout and partition table, the version, that
   the signed file is exactly this build's app, and one signature block over it that fits a slot.
7. Give owners `yada_yada_kit-signed.bin`. That is the file they upload and the file used for the USB flash above.

## Bench test before the Update button (one rc15, one rc22d)

Not done yet. Each step on both boards, with the serial console open:

- [ ] USB flash as above over a kit that has Wi-Fi and a credential set: it comes back connected with the same
      settings, boot log says `updates on`.
- [ ] Upload a signed build with a higher version, request the update: `waiting`, `downloading`, `restarting`; the
      kit comes back with the new version on the dashboard, and the log says `kept`.
- [ ] Lift the handset during a download: it stops (`waiting`, `line_busy`) and finishes after hang-up.
- [ ] Ring the phone during a download: the ring works, the download resumes later.
- [ ] A build signed with a different key: `failed`, `invalid_image`; the kit keeps running the old version.
- [ ] A build whose new version cannot reach the Worker (wrong host baked in, or Wi-Fi off for 10 minutes): it goes
      back to the previous version and reports `rolled_back`.
- [ ] Pull power during a download: the kit boots the old version (the boot choice only changes once the whole
      image has been checked), and the next offer downloads from the beginning.
- [ ] Pull power after `restarting` but before the kit restarts (the new image is already chosen): it boots the
      new version, on trial.
- [ ] Pull power, or press reset, during that trial boot, before `kept`: the next boot goes back to the old version
      and reports `rolled_back`.
- [ ] A refused hello on the new image (for example a credential replaced while it restarted): no `kit_info_ok`,
      it is not kept, and goes back after 10 minutes.
- [ ] Unplug the codec ribbon (or anything that stops audio) on a trial boot: not kept, goes back after 10 minutes.
- [ ] A redirect on the download URL (point the kit at a host that answers 302): `failed`, `download_failed`, and
      the redirect target gets no request at all. Not testable off the board.
- [ ] A kit whose settings partition is full: it boots without settings and opens the setup hotspot, whose page says
      the settings could not be read; saving the form stores the new ones. `forget` on the console also works.
- [ ] Flash only a build of the merged commit for this test.
- [ ] After the USB flash, the setup hotspot still takes the password on the kit's label (it was copied to
      `yy_keep`), also after `forget`.
- [ ] Lift the handset while a download is checking the image (just before `restarting`): no restart, `waiting`
      with `line_busy`, and the next try downloads again.
- [ ] Watch `status` during a download: guard trips or audio drops while the flash is written, and whether the two
      TLS connections at once leave enough memory.
