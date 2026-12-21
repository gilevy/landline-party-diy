#!/usr/bin/env python3
"""Checks a kit firmware release before it is handed to owners (firmware/docs/OTA.md, "Signing").

    python3 firmware/tools/check_release.py firmware/esp/build yada_yada_kit-signed.bin

Fails unless the app and the bootloader were both built with updates, rollback and signed-update checking on and
nothing that writes an eFuse (no secure boot, no flash encryption, no anti-rollback counter, no NVS encryption), the flash layout puts
each piece where the one-time USB flash in OTA.md writes it, the partition table is the two-slot one (NVS where it
always was), and the signed file is exactly this build's app with one signature sector over it, carrying the
version in include/yy_version.h. It does not check whose key signed it: run
`espsecure.py verify_signature` for that. Standard library only.
"""

import hashlib
import json
import pathlib
import re
import struct
import sys
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent

REQUIRED = {
    "BOOTLOADER_APP_ROLLBACK_ENABLE": True,
    "SECURE_SIGNED_APPS_NO_SECURE_BOOT": True,
    "SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT": True,
    "SECURE_SIGNED_APPS_RSA_SCHEME": True,
    "SECURE_BOOT": False,
    "SECURE_FLASH_ENC_ENABLED": False,
    "PARTITION_TABLE_CUSTOM": True,
    "PARTITION_TABLE_OFFSET": 0x8000,
    "ESPTOOLPY_FLASHSIZE": "16MB",
    "IDF_TARGET": "esp32s3",
    # A monotonic security version burned into eFuses on every update: never.
    "BOOTLOADER_APP_ANTI_ROLLBACK": False,
    # Encrypted settings program an HMAC key eFuse the first time they are opened: never.
    "NVS_ENCRYPTION": False,
    # TCP windows for the Worker link (sdkconfig.defaults, 0.2.2): IDF's 5760-byte defaults chop calls when the round
    # trip grows. An old firmware/esp/sdkconfig keeps them, so a release must show the new ones.
    "LWIP_TCP_SND_BUF_DEFAULT": 34560,
    "LWIP_TCP_WND_DEFAULT": 23040,
    "LWIP_TCP_RECVMBOX_SIZE": 18,
}

# The bootloader is built with its own configuration: it does the rollback and must not lock the chip either.
BOOTLOADER_REQUIRED = {
    "BOOTLOADER_APP_ROLLBACK_ENABLE": True,
    "BOOTLOADER_APP_ANTI_ROLLBACK": False,
    "NVS_ENCRYPTION": False,
    "SECURE_BOOT": False,
    "SECURE_FLASH_ENC_ENABLED": False,
    "SECURE_SIGNED_APPS_NO_SECURE_BOOT": True,
    "PARTITION_TABLE_OFFSET": 0x8000,
    "IDF_TARGET": "esp32s3",
}

# What flasher_args.json must say: the addresses of the one-time USB flash in OTA.md.
FLASH_FILES = {
    "0x0": "bootloader/bootloader.bin",
    "0x8000": "partition_table/partition-table.bin",
    "0xf000": "ota_data_initial.bin",
    "0x20000": "yada_yada_kit.bin",
}

# label: (type, subtype, offset, size), as in esp/partitions.csv.
PARTITIONS = {
    "nvs": (1, 0x02, 0x9000, 0x6000),
    "otadata": (1, 0x00, 0xF000, 0x2000),
    "phy_init": (1, 0x01, 0x11000, 0x1000),
    "yy_keep": (1, 0x02, 0x12000, 0x3000),
    "ota_0": (0, 0x10, 0x20000, 0x400000),
    "ota_1": (0, 0x11, 0x420000, 0x400000),
}

SLOT = 0x400000
SECTOR = 4096


def fail(message):
    print("NOT READY:", message)
    sys.exit(1)


def check_config(build, relative, required, what):
    path = build / relative
    if not path.is_file():
        fail(f"{path} is missing: build first")
    config = json.loads(path.read_text())
    for key, want in required.items():
        got = config.get(key, False if isinstance(want, bool) else None)
        if got != want:
            fail(f"{what} CONFIG_{key} is {got!r}, needs {want!r}. Delete firmware/esp/sdkconfig and the build folder, then build again")


def check_flash_layout(build):
    path = build / "flasher_args.json"
    if not path.is_file():
        fail(f"{path} is missing")
    args = json.loads(path.read_text())
    files = {offset.lower(): name for offset, name in args.get("flash_files", {}).items()}
    if files != FLASH_FILES:
        fail(f"flash layout is {files}, needs {FLASH_FILES}")
    for offset, name in FLASH_FILES.items():
        if not (build / name).is_file():
            fail(f"{build / name} is missing")
    if args.get("extra_esptool_args", {}).get("chip") != "esp32s3":
        fail("flash layout is not for the ESP32-S3")
    for piece in ("bootloader", "app", "partition-table", "otadata"):
        if str(args.get(piece, {}).get("encrypted", "false")).lower() != "false":
            fail(f"{piece} is set to be flashed encrypted")


def check_partitions(build):
    path = build / "partition_table" / "partition-table.bin"
    if not path.is_file():
        fail(f"{path} is missing")
    data = path.read_bytes()
    found = {}
    for at in range(0, len(data), 32):
        entry = data[at : at + 32]
        if len(entry) < 32 or entry[:2] != b"\xaa\x50":
            break
        kind, subtype, offset, size = struct.unpack_from("<BBII", entry, 2)
        label = entry[12:28].split(b"\x00")[0].decode("ascii", "replace")
        found[label] = (kind, subtype, offset, size)
    if found != PARTITIONS:
        fail(f"partition table is {found}, needs {PARTITIONS}")


def image_end(image):
    if len(image) < 24 or image[0] != 0xE9:
        fail("not an ESP app image")
    if struct.unpack_from("<H", image, 12)[0] != 9:
        fail("not built for the ESP32-S3")
    offset = 24
    first = None
    for _ in range(image[1]):
        _, length = struct.unpack_from("<II", image, offset)
        if first is None:
            first = offset + 8
        offset += 8 + length
        if offset > len(image):
            fail("image is cut short")
    checksum_at = offset + (15 - offset % 16)
    end = checksum_at + 1 + (32 if image[23] == 1 else 0)
    if image[23] == 1 and hashlib.sha256(image[: checksum_at + 1]).digest() != image[checksum_at + 1 : end]:
        fail("image hash does not match")
    return first, end


def check_image(build, signed_path):
    image = pathlib.Path(signed_path).read_bytes()
    first, end = image_end(image)
    if struct.unpack_from("<I", image, first)[0] != 0xABCD5432:
        fail("no app description")
    version = image[first + 16 : first + 48].split(b"\x00")[0].decode()
    project = image[first + 48 : first + 80].split(b"\x00")[0].decode()
    header = (ROOT / "include" / "yy_version.h").read_text()
    want = re.search(r'#define YY_FIRMWARE_VERSION "([^"]+)"', header).group(1)
    if project != "yada_yada_kit":
        fail(f"project is {project!r}")
    if version != want:
        fail(f"image says {version}, include/yy_version.h says {want}")
    sig_at = -(-end // SECTOR) * SECTOR
    if len(image) != sig_at + SECTOR:
        fail("not signed (no single signature sector after the image): run espsecure.py sign_data --version 2")
    block = image[sig_at : sig_at + 1216]
    if block[0] != 0xE7 or block[1] != 0x02:
        fail("signature block is not an RSA (version 2) block")
    if struct.unpack_from("<I", block, 1196)[0] != zlib.crc32(block[:1196]) & 0xFFFFFFFF:
        fail("signature block CRC is wrong")
    if block[4:36] != hashlib.sha256(image[:sig_at]).digest():
        fail("signature does not cover this image")
    # Exactly the app this build made, padded with 0xFF to the sector as espsecure.py does: not an older build's.
    built = (build / "yada_yada_kit.bin").read_bytes()
    if len(built) > sig_at or image[: len(built)] != built or image[len(built) : sig_at] != b"\xff" * (sig_at - len(built)):
        fail("the signed file is not this build's yada_yada_kit.bin: sign the file this build made")
    # Signature blocks 1 and 2 must be unused: the kit and the Worker trust block 0 only.
    for extra in (1, 2):
        at = sig_at + extra * 1216
        if image[at] == 0xE7:
            fail(f"signature block {extra} is in use: sign with one key only")
    if len(image) > SLOT:
        fail(f"{len(image)} bytes does not fit a {SLOT}-byte slot")
    return version, len(image)


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    build = pathlib.Path(sys.argv[1])
    check_config(build, pathlib.Path("config") / "sdkconfig.json", REQUIRED, "app")
    check_config(build, pathlib.Path("bootloader") / "config" / "sdkconfig.json", BOOTLOADER_REQUIRED, "bootloader")
    check_flash_layout(build)
    check_partitions(build)
    version, size = check_image(build, sys.argv[2])
    print(
        f"READY: version {version}, {size} bytes, signed (block 0), this build's app, rollback and signed-update checks on "
        "in app and bootloader, no eFuse writes, two-slot table and flash layout"
    )


if __name__ == "__main__":
    main()
