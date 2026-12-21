import { describe, expect, it } from "vitest";
import {
  DEFAULT_RING_POLICY,
  GROUP_LIMITS,
  GROUP_NAME_EMERGENCY_NUMBERS,
  RING_POLICIES,
  RING_SECONDS,
  RING_TIMEOUT_MS,
  chooseRingTargets,
  emergencyLikeGroupName,
  groupNameKey,
  isRingPolicy,
  ringSecondsValid,
  validateGroupName,
} from "../shared/contracts/group";
import { EMERGENCY_NUMBERS, EMERGENCY_WORDS } from "../shared/schema/flow";

describe("group ring rules", () => {
  const candidates = [
    { kitId: "kit_a", idle: false },
    { kitId: "kit_b", idle: true },
    { kitId: "kit_c", idle: true },
  ];

  it("rings every idle kit under all_idle_kits and skips the kit in use", () => {
    expect(chooseRingTargets("all_idle_kits", candidates)).toEqual({ ok: true, kitIds: ["kit_b", "kit_c"], retry: false });
  });

  it("rings the first idle kit under one_idle_kit, and under a policy this build does not know", () => {
    expect(chooseRingTargets("one_idle_kit", candidates)).toEqual({ ok: true, kitIds: ["kit_b"], retry: false });
    expect(chooseRingTargets("idle_kits_in_order", candidates)).toEqual({ ok: true, kitIds: ["kit_b"], retry: false });
  });

  it("rings nothing and never retries when no kit is idle", () => {
    const none = { ok: false, error: "no_answer", retry: false, kitIds: [] };
    expect(chooseRingTargets("all_idle_kits", [{ kitId: "kit_a", idle: false }])).toEqual(none);
    expect(chooseRingTargets("one_idle_kit", [])).toEqual(none);
  });

  it("defaults a new group to the whole-group rule", () => {
    expect(DEFAULT_RING_POLICY).toBe("all_idle_kits");
    expect(RING_POLICIES[0]).toBe(DEFAULT_RING_POLICY);
    expect(isRingPolicy("one_idle_kit")).toBe(true);
    expect(isRingPolicy("idle_kits_in_order")).toBe(false);
    expect(isRingPolicy(null)).toBe(false);
  });

  it("keeps ring time between 10 and 30 whole seconds, under the kit's own 35 s stop", () => {
    expect(RING_SECONDS).toEqual({ min: 10, max: 30, default: RING_TIMEOUT_MS / 1000 });
    for (const ok of [10, 15, 20, 30]) expect(ringSecondsValid(ok)).toBe(true);
    for (const bad of [9, 31, 35, 12.5, "30", null, Number.NaN]) expect(ringSecondsValid(bad)).toBe(false);
  });
});

describe("group names", () => {
  it("stores a trimmed name with single spaces", () => {
    expect(validateGroupName("  Kitchen   phones ")).toEqual({ ok: true, name: "Kitchen phones" });
    expect(validateGroupName("Señor's room")).toEqual({ ok: true, name: "Señor's room" });
  });

  it("refuses an empty, overlong, non-text, or control-character name", () => {
    const invalid = { ok: false, error: "invalid_group_name" };
    expect(validateGroupName("   ")).toEqual(invalid);
    expect(validateGroupName("x".repeat(GROUP_LIMITS.nameMaxChars + 1))).toEqual(invalid);
    expect(validateGroupName("x".repeat(GROUP_LIMITS.nameMaxChars)).ok).toBe(true);
    expect(validateGroupName(42)).toEqual(invalid);
    expect(validateGroupName(`Kit${String.fromCharCode(7)}chen`)).toEqual(invalid);
    expect(validateGroupName(`Kit${String.fromCharCode(0x2028)}chen`)).toEqual(invalid);
    expect(validateGroupName("Kit\nchen")).toEqual(invalid);
  });

  it("refuses a name another group has, ignoring case and spacing", () => {
    expect(validateGroupName("front  room", { taken: ["Front Room", "Upstairs"] })).toEqual({ ok: false, error: "group_name_taken" });
    expect(validateGroupName("Front Room 2", { taken: ["Front Room"] }).ok).toBe(true);
  });

  it("refuses a name that reads as an emergency service", () => {
    for (const name of ["911", "Call 911", "9-1-1", "9 1 1 phones", "Emergency", "emergency line", "POLICE", "Fire Department", "fire dept.", "SOS", "999 room"]) {
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
    expect(validateGroupName("Line 555", { extraEmergencyNumbers: ["555"] })).toEqual({ ok: false, error: "emergency_name_refused" });
    expect(validateGroupName("Line 555").ok).toBe(true);
  });

  it("leaves ordinary names that only contain those letters or digits alone", () => {
    for (const name of ["Sosa's room", "Room 1120", "Fireplace", "Kitchen 2", "Policy desk", "Room 12"]) {
      expect(emergencyLikeGroupName(name), name).toBe(false);
    }
  });

  it("allows a room number that is also an emergency number somewhere, unless it is the whole name", () => {
    for (const name of ["Room 101", "Rooms 1-10", "Room 100", "Floor 1 room 10", "Suite 190", "1 0 1 hallway", "Desk 9 11"]) {
      expect(validateGroupName(name), name).toEqual({ ok: true, name });
    }
    for (const name of ["101", "1-0-1", "#110", "Room 911", "Room 112", "room 9 1 1", "911911"]) {
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
  });

  it("reads letters and digits written together apart, and joins numbers split by a hyphen, dot or slash", () => {
    const refused = { ok: false, error: "emergency_name_refused" };
    for (const name of ["Police911", "Call911", "SOS999", "9-11", "9.11", "1/12", "Room911", "911Room"]) {
      expect(validateGroupName(name), name).toEqual(refused);
    }
  });

  it("refuses 000 and 911911 anywhere, and any emergency number right after a word like call or dial", () => {
    const refused = { ok: false, error: "emergency_name_refused" };
    for (const name of ["Call 000", "Den 000", "Call 911911", "Dial 110", "Call 101", "dial 1-1-0", "Dial 119", "Call 9-11"]) {
      expect(validateGroupName(name), name).toEqual(refused);
    }
    for (const name of ["Room 110", "Room 1-10", "Dial room 110", "Rooms 1-12", "Floors 9-11", "Phone 101", "Ring 100", "Text 110"]) {
      expect(validateGroupName(name), name).toEqual({ ok: true, name });
    }
    // Letters run into digits are read apart, so "000a" is "000 a".
    expect(validateGroupName("Room 000a")).toEqual({ ok: false, error: "emergency_name_refused" });
  });

  it("treats names that only look the same as taken", () => {
    const taken = { ok: false, error: "group_name_taken" };
    expect(validateGroupName(`Kit${String.fromCodePoint(0x200d)}chen`, { taken: ["Kitchen"] })).toEqual(taken);
    expect(validateGroupName("\uff2b\uff49\uff54\uff43\uff48\uff45\uff4e", { taken: ["Kitchen"] })).toEqual(taken);
    expect(validateGroupName("Kitchen", { taken: ["\uff4b\uff49\uff54\uff43\uff48\uff45\uff4e"] })).toEqual(taken);
    for (const blank of [0xfe0f, 0x3164, 0x115f, 0xffa0, 0x2800]) {
      expect(validateGroupName(`Kitchen${String.fromCodePoint(blank)}`, { taken: ["Kitchen"] }), blank.toString(16)).toEqual(taken);
    }
    expect(validateGroupName("Kitchen 2", { taken: ["Kitchen"] }).ok).toBe(true);
    expect(groupNameKey(" Caf\u0065\u0301  Room ")).toBe(groupNameKey("Café room"));
  });

  it("reads through invisible characters, accents, full-width forms and other scripts' digits", () => {
    const zwj = String.fromCodePoint(0x200d);
    const refused = { ok: false, error: "emergency_name_refused" };
    for (const name of [`Pol${zwj}ice`, "\uff19\uff11\uff11", "\uff30\uff4f\uff4c\uff49\uff43\uff45", "P\u00f3lice", "\u0669\u0661\u0661", "Call \u096f\u0967\u0967", "9\u20e3 1 1"]) {
      expect(validateGroupName(name), name).toEqual(refused);
    }
    expect(validateGroupName("Se\u00f1or's room \u0663").ok).toBe(true);
  });

  it("refuses characters that draw nothing or reorder the name", () => {
    const invalid = { ok: false, error: "invalid_group_name" };
    for (const code of [0x200b, 0x2060, 0xfeff, 0x00ad, 0x200e, 0x200f, 0x202e, 0x2066, 0x2069]) {
      expect(validateGroupName(`Pol${String.fromCodePoint(code)}ice`), code.toString(16)).toEqual(invalid);
    }
    // The joiners some scripts and emoji need stay allowed in an ordinary name.
    expect(validateGroupName(`Kit${String.fromCodePoint(0x200d)}chen`).ok).toBe(true);
  });

  it("refuses every emergency word the flow schema refuses", () => {
    for (const word of EMERGENCY_WORDS) {
      const name = word.replace(/_/g, " ");
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
  });

  it("uses the same emergency numbers as the flow schema", () => {
    expect([...GROUP_NAME_EMERGENCY_NUMBERS]).toEqual([...EMERGENCY_NUMBERS]);
  });
});
