import { retryRingCandidate, type KitMachineState } from "./presence";

/**
 * Group Ring policy (decided November 9, 2026).
 * One idle kit is rung. There is no automatic retry and no fall-through to another kit. A ring that is not answered
 * before RING_TIMEOUT_MS ends as no-answer. Runtime: `api.ts` ringOneIdleKit, `device-link.ts` offerDeviceRing /
 * runAlarm / expireRing / cancelRingElsewhere. Since November 15, 2026 this describes `POST /v0/kits/:kitId/ring` only;
 * a group ring (`ringGroupRoute`) rings every phone that is not in use.
 *
 * This phone can't call 911 or any emergency number. No server message and no flow step can carry an emergency
 * target.
 */
export const ONE_IDLE_KIT_RING = "one_idle_kit" as const;
export const RING_TIMEOUT_MS = 30_000;

export interface RingCandidate {
  kitId: string;
  idle: boolean;
}

export function chooseRingTarget(candidates: readonly RingCandidate[]): { ok: true; kitId: string; retry: false } | { ok: false; error: "no_answer"; retry: false; kitId: null } {
  const idle = candidates.find((candidate) => candidate.idle);
  if (!idle) return { ok: false, error: "no_answer", retry: false, kitId: null };
  return { ok: true, kitId: idle.kitId, retry: false };
}

export function endUnansweredRing(state: KitMachineState): { outcome: "no_answer"; retry: false; nextKitId: null; state: KitMachineState } {
  return retryRingCandidate(state);
}

/*
 * Group settings. Ringing a group rings every
 * phone in it that is not in use; the first pick-up answers and the rest stop. The group routes in
 * `api.ts` use these; which kits are in use is decided by each kit's own object, not by `chooseRingTargets`.
 */

/** Stored ring policies. The first is the default for a new group. A group has no picker for this. */
export const RING_POLICIES = ["all_idle_kits", ONE_IDLE_KIT_RING] as const;
export type RingPolicy = (typeof RING_POLICIES)[number];
export const DEFAULT_RING_POLICY: RingPolicy = "all_idle_kits";

export function isRingPolicy(value: unknown): value is RingPolicy {
  return typeof value === "string" && (RING_POLICIES as readonly string[]).includes(value);
}

/** Ring time per group, in whole seconds. The kit stops a ring by itself at 35 s, so 30 is the most a group may ask. */
export const RING_SECONDS = { min: 10, max: 30, default: RING_TIMEOUT_MS / 1000 } as const;

export function ringSecondsValid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= RING_SECONDS.min && value <= RING_SECONDS.max;
}

/**
 * Which kits a group ring is offered to. `all_idle_kits` is every idle candidate, in the order given;
 * `one_idle_kit`, and any stored policy this build does not know, is the first idle candidate. Never a retry.
 */
export function chooseRingTargets(
  policy: string,
  candidates: readonly RingCandidate[],
): { ok: true; kitIds: string[]; retry: false } | { ok: false; error: "no_answer"; retry: false; kitIds: [] } {
  const idle = candidates.filter((candidate) => candidate.idle).map((candidate) => candidate.kitId);
  if (idle.length === 0) return { ok: false, error: "no_answer", retry: false, kitIds: [] };
  return { ok: true, kitIds: policy === "all_idle_kits" ? idle : idle.slice(0, 1), retry: false };
}

/** `maxPhones`: a group ring names every other phone of the group on each phone it rings, so a group has a size limit. */
export const GROUP_LIMITS = { nameMaxChars: 40, maxGroups: 12, maxPhones: 64 } as const;

/** Numbers a group may not be named after. Kept in step with EMERGENCY_NUMBERS in `shared/schema/flow.ts` by a test. */
export const GROUP_NAME_EMERGENCY_NUMBERS = ["911", "112", "999", "000", "110", "119", "933", "100", "101", "102", "108", "190", "911911"] as const;
const EMERGENCY_NAME_WORDS = ["emergency", "emergencies", "police", "ambulance", "sos", "pstn", "paramedic", "paramedics"];
const EMERGENCY_NAME_PHRASES = ["fire dept", "fire department", "fire brigade", "fire service"];

/** Emergency numbers refused wherever they stand in the name, even run into letters ("Call 911", "Call911", "Den 000"). */
const ANYWHERE_EMERGENCY_NUMBERS = ["911", "112", "999", "000", "911911"];

/** The commonest emergency numbers are also refused when written in pieces: "9 1 1", "9-1-1", "9-11", "9.11". */
const SPLIT_EMERGENCY_NUMBERS = ["911", "112", "999"];

/**
 * Words that turn the number after them into a number to call: "Dial 110", "Call 101". Only these two: "Phone 101"
 * and "Ring 100" read as a phone or a ring setting, not as dialing.
 */
const CALL_WORDS = ["call", "dial"];

/** Digit value of a decimal digit in any script. Unicode lays each script's digits out as ten in a row from zero. */
function digitValue(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  let zero = code;
  while (code - zero < 9 && /\p{Nd}/u.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return code - zero;
}

/**
 * The form of a name the emergency check reads: compatibility forms folded (full-width "９１１" becomes "911"),
 * accents and invisible format characters dropped ("pol\u200bice" becomes "police"), digits of any script turned
 * into 0-9, lower case. Used for checking only, never stored.
 */
function groupNameCheckForm(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .replace(/\p{Nd}/gu, (digit) => String(digitValue(digit)))
    // Letters and digits run together are read as separate words: "Police911" is "police 911".
    .replace(/(\p{L})(?=\p{N})|(\p{N})(?=\p{L})/gu, "$1$2 ")
    .toLowerCase();
}

/**
 * True when a group name reads as an emergency service: a whole word such as "police", a phrase such as "fire
 * department", or an emergency number. Letters and digits written together are read apart ("Police911", "SOS999").
 * 911, 112, 999, 000, 911911 and the owner's extra numbers are refused wherever they stand, and spelled out one digit
 * at a time ("room 9 1 1"). 911, 112 and 999 joined by a hyphen, dot or slash ("9-11") are refused as the whole name
 * or after "call" or "dial"; elsewhere that reads as a range ("Floors 9-11", "Rooms 1-12"). The other built-in
 * numbers are also room numbers, so they are refused only as the whole name ("101", "#110") or after "call" or
 * "dial" ("Dial 110"); "Room 101", "Phone 101", "Rooms 1-10" and "Desk 9 11" stay ordinary names. A group can never reach emergency services, so a name that
 * suggests it can is refused.
 */
export function emergencyLikeGroupName(name: string, extraNumbers: readonly string[] = []): boolean {
  const tokens: { word: string; tight: boolean }[] = [];
  for (const match of groupNameCheckForm(name).matchAll(/([^\p{L}\p{N}]*)([\p{L}\p{N}]+)/gu)) {
    tokens.push({ word: match[2]!, tight: tokens.length > 0 && /^[-./]$/.test(match[1]!) });
  }
  const words = tokens.map((token) => token.word);
  if (words.some((word) => EMERGENCY_NAME_WORDS.includes(word))) return true;
  const spaced = words.join(" ");
  if (EMERGENCY_NAME_PHRASES.some((phrase) => ` ${spaced} `.includes(` ${phrase} `))) return true;

  const numeric = (word: string) => /^\d+$/.test(word);
  const anywhere = new Set<string>([...ANYWHERE_EMERGENCY_NUMBERS, ...extraNumbers]);
  const builtIn = GROUP_NAME_EMERGENCY_NUMBERS as readonly string[];
  for (let index = 0; index < tokens.length; index += 1) {
    const word = words[index]!;
    if (!numeric(word)) continue;
    if (anywhere.has(word)) return true;
    if (index > 0 && CALL_WORDS.includes(words[index - 1]!) && builtIn.includes(word)) return true;
  }

  // Numbers written in pieces. Single digits join across any separator ("9 1 1"); longer pieces join only across a
  // hyphen, dot or slash ("9-11"), so "Desk 9 11" stays two numbers.
  const runs: { joined: string; allSingle: boolean; start: number; end: number }[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const word = words[index]!;
    if (!numeric(word)) continue;
    const last = runs[runs.length - 1];
    const joins =
      last !== undefined &&
      last.end === index - 1 &&
      ((last.allSingle && word.length === 1) || tokens[index]!.tight);
    if (joins) {
      last.joined += word;
      last.allSingle &&= word.length === 1;
      last.end = index;
    } else runs.push({ joined: word, allSingle: word.length === 1, start: index, end: index });
  }
  for (const run of runs) {
    if (run.start === run.end) continue;
    const afterCallWord = run.start > 0 && CALL_WORDS.includes(words[run.start - 1]!);
    const wholeName = run.start === 0 && run.end === tokens.length - 1;
    // Single digits one by one ("room 9 1 1") spell a number out. Longer pieces joined by a hyphen ("Floors 9-11",
    // "Rooms 1-12") are usually a range, so they count only as the whole name ("9-11") or after "call" or "dial".
    if (run.allSingle && anywhere.has(run.joined)) return true;
    if ((wholeName || afterCallWord) && SPLIT_EMERGENCY_NUMBERS.includes(run.joined)) return true;
    if (afterCallWord && builtIn.includes(run.joined)) return true;
  }
  return runs.length === 1 && runs[0]!.start === 0 && runs[0]!.end === tokens.length - 1 && builtIn.includes(runs[0]!.joined);
}

/** C0 and C1 controls, DEL, and the two Unicode line separators. */
function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/**
 * Characters that draw nothing or reorder what is drawn: zero-width space, word joiner, soft hyphen, byte-order
 * mark, and the direction marks, embeddings, overrides and isolates. A name with one can look identical to another
 * name, so it is refused. The zero-width joiner and non-joiner stay allowed: some scripts and emoji need them.
 */
function hasHiddenCharacter(text: string): boolean {
  return /[\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/u.test(text);
}

/**
 * The form two group names are compared in for uniqueness: compatibility forms folded, invisible format characters
 * dropped, spacing collapsed, lower case. Full-width "\uff2b\uff49\uff54\uff43\uff48\uff45\uff4e" and "Kit" + zero-width joiner + "chen" both
 * match "Kitchen", so two groups can never look the same.
 */
/**
 * Characters that draw nothing, dropped before two names are compared: format characters (zero-width joiner and
 * the like), variation selectors (U+FE0F), the combining grapheme joiner, Mongolian free variation selectors, and
 * the blank "filler" letters U+115F, U+1160, U+3164, U+FFA0 and the blank Braille pattern U+2800.
 */
const INVISIBLE_IN_KEY = /[\p{Cf}\u034f\u115f\u1160\u180b-\u180d\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}]/gu;

export function groupNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(INVISIBLE_IN_KEY, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export type GroupNameError = "invalid_group_name" | "group_name_taken" | "emergency_name_refused";

/**
 * The stored form of a group name, or why it is refused. Trimmed, inner whitespace collapsed, 1 to 40 characters,
 * no control or hidden characters, unique among `taken` compared by `groupNameKey` (pass the other groups' names, not this group's own).
 */
export function validateGroupName(
  raw: unknown,
  options: { taken?: readonly string[]; extraEmergencyNumbers?: readonly string[] } = {},
): { ok: true; name: string } | { ok: false; error: GroupNameError } {
  if (typeof raw !== "string" || hasControlCharacter(raw.trim()) || hasHiddenCharacter(raw)) return { ok: false, error: "invalid_group_name" };
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length === 0 || [...name].length > GROUP_LIMITS.nameMaxChars) return { ok: false, error: "invalid_group_name" };
  if (emergencyLikeGroupName(name, options.extraEmergencyNumbers)) return { ok: false, error: "emergency_name_refused" };
  const key = groupNameKey(name);
  if ((options.taken ?? []).some((other) => groupNameKey(other) === key)) return { ok: false, error: "group_name_taken" };
  return { ok: true, name };
}
