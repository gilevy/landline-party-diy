import { describe, expect, it } from "vitest";
import {
  agentHeard,
  callerFrame,
  LONG_TURN_MS,
  newCallerTurnGuard,
  pcmPeak,
  QUIET_PEAK,
  QUIET_RESET_MS,
  REPLY_TAIL_MS,
  SILENCE_MAX_MS,
  type CallerFrameAction,
  type CallerTurnGuard,
} from "../backend/src/provider/caller-turn-guard";

/** One 20 ms kit frame (320 samples, 640 bytes) at a steady peak. */
function frame(peak: number): Uint8Array {
  const bytes = new Uint8Array(640);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 320; i += 1) view.setInt16(i * 2, i % 2 === 0 ? peak : -peak, true);
  return bytes;
}

const LOUD = frame(4_000);
const QUIET = frame(200);

/** Feeds `ms` of 20 ms frames; returns each action with the audio time at its start. */
function feed(guard: CallerTurnGuard, pcm: Uint8Array, ms: number, agentAudible = false) {
  const out: { at: number; action: CallerFrameAction }[] = [];
  for (let n = 0; n < ms / 20; n += 1) {
    const at = guard.t;
    out.push({ at, action: callerFrame(guard, pcm, agentAudible) });
  }
  return out;
}

describe("caller turn guard", () => {
  it("reads 16-bit little-endian peaks, including the most negative sample", () => {
    expect(pcmPeak(frame(1234))).toBe(1234);
    expect(pcmPeak(new Uint8Array([0x00, 0x80]))).toBe(32768);
    expect(pcmPeak(new Uint8Array([0x01]))).toBe(0);
    expect(QUIET_PEAK).toBeGreaterThan(900);
  });

  it("ends a turn that background sound keeps open, and sends silence until a reply or the ceiling", () => {
    const guard = newCallerTurnGuard();
    const actions = feed(guard, LOUD, LONG_TURN_MS + SILENCE_MAX_MS + 1_000);
    const close = actions.filter((item) => item.action === "close");
    expect(close).toHaveLength(1);
    expect(close[0]!.at + 20).toBe(LONG_TURN_MS);
    const silenced = actions.filter((item) => item.action !== "pass");
    expect(silenced.length * 20).toBe(SILENCE_MAX_MS);
    expect(SILENCE_MAX_MS).toBeGreaterThan(1_000);
    expect(actions.at(-1)!.action).toBe("pass");
  });

  it("closes again only after another full stretch, if the agent still does not answer", () => {
    const guard = newCallerTurnGuard();
    const actions = feed(guard, LOUD, 2 * LONG_TURN_MS + SILENCE_MAX_MS + 100);
    const closes = actions.filter((item) => item.action === "close").map((item) => item.at + 20);
    expect(closes).toEqual([LONG_TURN_MS, 2 * LONG_TURN_MS + SILENCE_MAX_MS - 20]);
  });

  it("never acts while the agent is audible, and counts from when it stops", () => {
    const guard = newCallerTurnGuard();
    expect(feed(guard, LOUD, 20_000, true).every((item) => item.action === "pass")).toBe(true);
    const after = feed(guard, LOUD, LONG_TURN_MS + 40);
    expect(after.find((item) => item.action === "close")!.at + 20).toBe(20_000 + LONG_TURN_MS);
  });

  it("keeps the silence while the reply starts arriving, then stops shortly after", () => {
    const guard = newCallerTurnGuard();
    feed(guard, LOUD, LONG_TURN_MS);
    // The reply's audio arrives 1.5 s into the silence and is now queued for the kit.
    expect(feed(guard, LOUD, 1_500).every((item) => item.action === "silence")).toBe(true);
    agentHeard(guard);
    const tail = feed(guard, LOUD, REPLY_TAIL_MS + 100, true);
    expect(tail.filter((item) => item.action === "silence").length * 20).toBe(REPLY_TAIL_MS);
    expect(tail.at(-1)!.action).toBe("pass");
  });

  it("does not shorten the ceiling when the agent's audio arrives with no silence running", () => {
    const guard = newCallerTurnGuard();
    feed(guard, LOUD, 1_000);
    agentHeard(guard);
    expect(guard.silenceUntil).toBe(0);
  });

  it("in a quiet room, lets a caller who was silent while thinking start speaking without being blanked", () => {
    const guard = newCallerTurnGuard();
    feed(guard, LOUD, 1_000, true);
    expect(feed(guard, QUIET, LONG_TURN_MS + 2_000).every((item) => item.action === "pass")).toBe(true);
    expect(feed(guard, LOUD, LONG_TURN_MS - 100).every((item) => item.action === "pass")).toBe(true);
  });

  it("restarts the count after a quiet break", () => {
    const guard = newCallerTurnGuard();
    feed(guard, LOUD, 6_000);
    feed(guard, QUIET, QUIET_RESET_MS + 20);
    expect(feed(guard, LOUD, LONG_TURN_MS - 200).every((item) => item.action === "pass")).toBe(true);
  });

  it("does not restart the count on a short dip between words", () => {
    const guard = newCallerTurnGuard();
    feed(guard, LOUD, 5_000);
    feed(guard, QUIET, 300);
    const rest = feed(guard, LOUD, LONG_TURN_MS);
    expect(rest.find((item) => item.action === "close")!.at + 20).toBe(LONG_TURN_MS);
  });

  it("counts audio time from frame lengths, not arrival", () => {
    const guard = newCallerTurnGuard();
    // A 40 ms frame advances the count twice as far as a 20 ms one.
    callerFrame(guard, new Uint8Array(1280).fill(0x40), false);
    expect(guard.t).toBe(40);
  });
});
