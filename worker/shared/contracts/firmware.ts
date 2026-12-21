import { isFirmwareVersion } from "./realtime";

/**
 * Firmware builds for OTA updates (Nov 28 2026, step 2). The owner uploads a build on the dashboard; the Worker
 * keeps it in R2 and the newest version is "latest" for every kit. An operator sends it to one kit at a time
 * (`firmware_offer`); the kit installs it only if its running image trusts the build's signature.
 */
export const FIRMWARE_LIMITS = {
  /** Upload cap. The OTA partition layout (a later step) must give each app slot at least this much. */
  maxBytes: 4 * 1024 * 1024,
  /** Smaller than any real ESP32 app image; refuses an empty or truncated upload. */
  minBytes: 1024,
  /** Builds kept. An upload past this is refused until one is deleted. */
  maxBuilds: 20,
} as const;

/**
 * The first kit firmware that understands `firmware_offer` (firmware/include/yy_ota.h). Older firmware counts the
 * message as malformed and ignores it, so the Worker does not send it there: such a kit needs one USB flash.
 */
export const FIRMWARE_OTA_SINCE = "0.2.0";

/** True when a kit reporting `reported` can be offered an update over the air. */
export function firmwareTakesUpdates(reported: string | null | undefined): boolean {
  if (typeof reported !== "string") return false;
  const order = compareFirmwareVersions(reported, FIRMWARE_OTA_SINCE);
  return order !== null && order >= 0;
}

/**
 * The first kit firmware that understands `audio_settings` (the background noise filter, firmware/include/yy_audio.h
 * yy_room). Older firmware counts the message as malformed, so it is never sent there, and the dashboard shows no
 * filter control for such a kit.
 */
export const ROOM_FILTER_SINCE = "0.2.3";

/** The strength a kit gets until the owner sets one (migration 0021: NULL). Matches YY_ROOM_DEFAULT_STRENGTH. */
export const ROOM_FILTER_DEFAULT = 50;

/** True when a kit reporting `reported` takes `audio_settings`. */
export function firmwareTakesRoomFilter(reported: string | null | undefined): boolean {
  if (typeof reported !== "string") return false;
  const order = compareFirmwareVersions(reported, ROOM_FILTER_SINCE);
  return order !== null && order >= 0;
}

/** A strength the owner may set: a whole number from 0 (off) to 100. */
export function isRoomFilter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** One build as the operator API reports it. `sha256` is lowercase hex of the uploaded bytes. */
export interface FirmwareBuildView {
  version: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string;
}

interface ParsedVersion {
  core: [string, string, string];
  tag: string[] | null;
}

const CORE = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/;
const TAG_ID = /^(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)$/;

/**
 * Strict form for ordering: what `kit_info` accepts, and also every dot-separated tag part non-empty and no
 * numeric part with a leading zero. A kit report that passes `kit_info` but not this cannot be ordered, so it is
 * treated as unknown (never "behind"). Uploads must pass it.
 */
function parseVersion(version: string): ParsedVersion | null {
  if (!isFirmwareVersion(version)) return null;
  const dash = version.indexOf("-");
  const core = CORE.exec(dash === -1 ? version : version.slice(0, dash));
  if (!core || [core[1], core[2], core[3]].some((part) => Number(part) > 65_535)) return null;
  const tag = dash === -1 ? null : version.slice(dash + 1).split(".");
  if (tag && tag.some((part) => !TAG_ID.test(part))) return null;
  return { core: [core[1] ?? "0", core[2] ?? "0", core[3] ?? "0"], tag };
}

export function isOrderableFirmwareVersion(version: unknown): version is string {
  return typeof version === "string" && parseVersion(version) !== null;
}

/** Two numeric strings without leading zeros, compared exactly (no float rounding for long ones). */
function compareDigits(x: string, y: string): number {
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Orders two firmware versions the way semantic versioning does: MAJOR, MINOR, PATCH as numbers; a version with a
 * tag ("1.2.0-rc.1") comes before the same version without one; tags compare part by part, numeric parts as exact
 * numbers and below words, words in ASCII order, and a shorter tag first when all its parts match.
 * Returns a negative number, zero, or a positive number, or null when either version cannot be ordered.
 */
export function compareFirmwareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    const diff = compareDigits(a.core[i] ?? "0", b.core[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (!a.tag || !b.tag) return a.tag ? -1 : b.tag ? 1 : 0;
  for (let i = 0; i < Math.max(a.tag.length, b.tag.length); i += 1) {
    const x = a.tag[i];
    const y = b.tag[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xNum = /^[0-9]+$/.test(x);
    const yNum = /^[0-9]+$/.test(y);
    if (xNum && yNum) {
      const diff = compareDigits(x, y);
      if (diff !== 0) return diff;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** The newest orderable version in `versions`, or null when there is none. */
export function latestFirmwareVersion(versions: readonly string[]): string | null {
  let best: string | null = null;
  for (const version of versions) {
    if (!isOrderableFirmwareVersion(version)) continue;
    if (best === null || (compareFirmwareVersions(version, best) ?? 0) > 0) best = version;
  }
  return best;
}

/** True when the kit reported a version and it is older than `latest`. An unreported or unorderable version is never "behind". */
export function firmwareBehind(reported: string | null, latest: string | null): boolean {
  if (reported === null || latest === null) return false;
  const order = compareFirmwareVersions(reported, latest);
  return order !== null && order < 0;
}
