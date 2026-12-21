import { describe, expect, it } from "vitest";
import { HOST_UPDATE_REQUIREMENTS } from "../shared/contracts/host-requirements";
import { FIRMWARE_HOST_COMMIT, HOST_ASSESSED_COMMIT, HOST_CONTEXT_COMMIT, HOST_FLOOR_REVIEW_COMMIT, HOST_REPLAY_REVIEW_COMMIT } from "../shared/contracts/version";
import {
  DEVICE_AUDIO_FRAME_MAX_BYTES,
  DOWNLINK_FRAME_MAX_BYTES,
  parseDeviceMessage,
  pcmDurationMs,
} from "../shared/contracts/realtime";

/**
 * Vectors the host core at 737f448 parses, plus v0.1 rules that core does not parse yet.
 * This file does not compile or link that C tree.
 */
describe("builder host vectors", () => {
  it("records the pinned host commit and the frames that commit accepts", () => {
    expect(FIRMWARE_HOST_COMMIT).toBe("737f4483c3bc5b6b192ec211355830c984008778");
    expect(HOST_CONTEXT_COMMIT).toBe("b6e8143fb0be37439068df1e097be9a5259877b0");
    expect(HOST_FLOOR_REVIEW_COMMIT).toBe("0bbcdef3c69e76a3fa81cac19cc4553c9423e30f");
    expect(HOST_REPLAY_REVIEW_COMMIT).toBe("e7d005040b68657c26dd4e8e60ba81057c58dab0");
    expect(HOST_ASSESSED_COMMIT).toBe("40279bc7628fc5c24f27fb50461e56d757cfea53");
    const hangup = parseDeviceMessage({ v: 0, type: "hangup" });
    expect(hangup).toEqual({ ok: true, message: { v: 0, type: "hangup" } });
    const uplink = parseDeviceMessage({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 3200 });
    expect(uplink.ok).toBe(true);
    expect(DEVICE_AUDIO_FRAME_MAX_BYTES).toBe(3200);
    expect(DOWNLINK_FRAME_MAX_BYTES).toBe(4800);
    expect(pcmDurationMs(4800, 24000)).toBe(100);
    expect(pcmDurationMs(3200, 16000)).toBe(100);
    expect(pcmDurationMs(1, 16000)).toBeNull();
    expect(pcmDurationMs(4802, 24000)).toBeNull();
  });

  it("rejects an odd PCM length and a legacy 165-byte relay length as contract audio", () => {
    expect(parseDeviceMessage({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 1 }).ok).toBe(false);
    expect(parseDeviceMessage({ v: 0, type: "audio_in", seq: 0, format: "pcm_s16le_16000", byteLength: 165 }).ok).toBe(false);
  });

  it("lists the host parser changes required before v0.2 compatibility", () => {
    expect(HOST_UPDATE_REQUIREMENTS.map((item) => item.id)).toEqual([
      "hello_ok_exact_keys",
      "late_hello_after_prior_bind",
      "error_and_hangup_scope",
      "ack_kind_versus_seq",
      "uplink_two_descriptors",
      "generation_floor_unadmitted",
      "generation_restart",
      "flow_after_bind",
      "ring_clear",
      "ring_and_ring_cancel",
      "hello_replay",
      "stale_termination_after_relift",
      "ping_nonce_under_rate_limit",
      "uplink_admit_after_bind",
      "socket_ready",
    ]);
    for (const item of HOST_UPDATE_REQUIREMENTS) {
      expect(item.hostNow.length).toBeGreaterThan(20);
      expect(item.requiredBeforeCompatibility.length).toBeGreaterThan(20);
    }
  });
});
