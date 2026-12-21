import { describe, expect, it } from "vitest";
import { maskOtherParty } from "../backend/src/call-log";
import vectors from "../scripts/mask-party-vectors.json";

describe("maskOtherParty parity vectors", () => {
  it("matches the shared export vectors", () => {
    for (const vector of vectors) {
      expect(maskOtherParty(vector.input), vector.input).toBe(vector.expected);
    }
  });
});
