import { groupNameKey, validateGroupName } from "./group";

/**
 * Adding a phone. `POST /v0/kits` makes a kit row with a
 * Worker-made id, a group and a flow. A group already holds at most GROUP_LIMITS.maxPhones phones; `maxKits` caps
 * the whole Worker, because the dashboard read makes one Durable Object call per kit.
 */
export const KIT_LIMITS = { maxKits: 64 } as const;

export type KitNameError = "invalid_kit_name" | "emergency_name_refused" | "kit_name_taken";

/**
 * A phone name follows the group-name rules: trimmed, single spaces, 1 to GROUP_LIMITS.nameMaxChars characters, no control or hidden
 * characters, never reading as an emergency service or number, and unique among `taken` ignoring case.
 */
export function validateKitName(
  raw: unknown,
  options: { taken?: readonly string[]; extraEmergencyNumbers?: readonly string[] } = {},
): { ok: true; name: string } | { ok: false; error: KitNameError } {
  const checked = validateGroupName(raw, options);
  if (checked.ok) return checked;
  if (checked.error === "invalid_group_name") return { ok: false, error: "invalid_kit_name" };
  if (checked.error === "group_name_taken") return { ok: false, error: "kit_name_taken" };
  return { ok: false, error: "emergency_name_refused" };
}

/** The comparison form of a phone name, the same as a group name's. */
export const kitNameKey = groupNameKey;
