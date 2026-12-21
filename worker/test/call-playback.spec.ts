import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";
import migration6 from "../backend/migrations/0006_flow_publication.sql?raw";
import migration7 from "../backend/migrations/0007_r7_login_and_flow_storage.sql?raw";
import migration8 from "../backend/migrations/0008_group_settings.sql?raw";
import migration9 from "../backend/migrations/0009_capture_switch.sql?raw";
import migration11 from "../backend/migrations/0011_call_capture.sql?raw";
import { captureBucket, deleteCapture, finishCapture, mulawToLinear, startCapture } from "../backend/src/capture";
import { expandMulaw, parseRange, parseStoredWav, PLAYBACK_HEADER_BYTES, WAVEFORM_BARS, waveformLevels } from "../backend/src/call-playback";
import worker from "../backend/src/index";
import { CSRF_HEADER } from "../shared/contracts/auth";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const DAY = 24 * 60 * 60 * 1000;
const RECORDED = "kit_desk_handset";
const SWITCHED_OFF = "kit_capture_off";
/** Synthetic words. They must never appear in a log line. */
const SPOKEN = "synthetic caller words about opening hours";
const ANSWER = "synthetic agent words about friday";

let cookie = "";
let deviceToken = "";

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration11]) {
    await applySql(sql);
  }
  expect((await setupOperator()).status).toBe(201);
  const logged = await post("/v0/session", { username: "ada_operator", password: PASSWORD });
  expect(logged.status).toBe(200);
  cookie = (logged.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const minted = await post(`/v0/kits/${RECORDED}/device-credential`, {});
  expect(minted.status).toBe(201);
  deviceToken = ((await minted.json()) as { token: string }).token;
  await env.CONFIG_DB.prepare(
    "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in, audience) SELECT ?, 'Hall Phone', group_id, 0, 'kid' FROM kit WHERE kit_id = ?",
  )
    .bind(SWITCHED_OFF, RECORDED)
    .run();
});

beforeEach(async () => {
  await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 1, capture_notice_confirmed_at = ? WHERE kit_id = ?").bind(Date.now(), RECORDED).run();
  await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 0, capture_notice_confirmed_at = NULL WHERE kit_id = ?").bind(SWITCHED_OFF).run();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
  const listed = await bucket().list({ prefix: "calls/" });
  if (listed.objects.length > 0) await bucket().delete(listed.objects.map((object) => object.key));
});

describe("who can play", () => {
  it("refuses the audio and call routes without a signed-in operator session, including a phone's own device token", async () => {
    await storeCall({ callId: cid("call_auth_0001"), transcript: true });
    for (const headers of [
      {} as Record<string, string>,
      { cookie: "__Host-yy_session=not-a-real-session" },
      { authorization: `Bearer ${deviceToken}` },
      { authorization: `Bearer ${deviceToken}`, "x-yy-kit": RECORDED },
      { authorization: `Bearer ${deviceToken}`, range: "bytes=0-" },
    ]) {
      for (const path of [`/v0/calls/${cid("call_auth_0001")}/audio`, `/v0/calls/${cid("call_auth_0001")}`, `/v0/calls/${cid("call_auth_0001")}/waveform`]) {
        const response = await workerFetch(path, { headers });
        expect(response.status, `${path} ${JSON.stringify(headers)}`).toBe(401);
        expect(response.headers.get("content-type")).toContain("application/json");
      }
    }
  });

  it("lets the signed-in operator play and read the call", async () => {
    await storeCall({ callId: cid("call_owner_0001") });
    const audio = await authed(`/v0/calls/${cid("call_owner_0001")}/audio`);
    expect(audio.status).toBe(200);
    expect(audio.headers.get("content-type")).toBe("audio/wav");
    expect(audio.headers.get("cache-control")).toBe("no-store");
    expect(audio.headers.get("accept-ranges")).toBe("bytes");
    expect(audio.headers.get("x-content-type-options")).toBe("nosniff");
    await audio.arrayBuffer();
    expect((await authed(`/v0/calls/${cid("call_owner_0001")}`)).status).toBe(200);
    expect((await authed(`/v0/calls/${cid("call_owner_0001")}/waveform`)).status).toBe(200);
  });

  it("refuses a cross-site fetch and allows same-origin and none", async () => {
    await storeCall({ callId: cid("call_site_0001") });
    const path = `/v0/calls/${cid("call_site_0001")}/audio`;
    for (const site of ["cross-site", "same-site"]) {
      expect((await workerFetch(path, { headers: { cookie, "sec-fetch-site": site } })).status, site).toBe(403);
      expect((await workerFetch(`/v0/calls/${cid("call_site_0001")}`, { headers: { cookie, "sec-fetch-site": site } })).status, site).toBe(403);
    }
    for (const site of ["same-origin", "none"]) {
      const response = await workerFetch(path, { headers: { cookie, "sec-fetch-site": site } });
      expect(response.status, site).toBe(200);
      await response.arrayBuffer();
    }
  });
});

describe("what can be played", () => {
  it("has nothing to play for a phone with recording off, even when calls of it are still stored", async () => {
    await storeCall({ callId: cid("call_off_000001"), kitId: SWITCHED_OFF, transcript: true });
    expect((await authed(`/v0/calls/${cid("call_off_000001")}/audio`)).status).toBe(404);
    expect((await authed(`/v0/calls/${cid("call_off_000001")}`)).status).toBe(404);
    expect((await authed(`/v0/calls/${cid("call_off_000001")}/waveform`)).status).toBe(404);
    // It plays again only if the owner switches recording back on.
    await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 1 WHERE kit_id = ?").bind(SWITCHED_OFF).run();
    const back = await authed(`/v0/calls/${cid("call_off_000001")}/audio`);
    expect(back.status).toBe(200);
    await back.arrayBuffer();
  });

  it("gives 404 for an expired, deleted, unsaved, still-recording, audio-less or unknown call", async () => {
    await storeCall({ callId: cid("call_expired_01"), expiresAt: Date.now() - 1 });
    await storeCall({ callId: cid("call_unsaved_01"), status: "not_saved", audio: false });
    await storeCall({ callId: cid("call_live_00001"), status: "recording" });
    await storeCall({ callId: cid("call_deleted_01"), transcript: true });
    expect(await deleteCapture(env, cid("call_deleted_01"))).toBe("deleted");
    await storeCall({ callId: cid("call_no_audio_1"), audio: false, transcript: true });
    const ids = ["call_expired_01", "call_unsaved_01", "call_live_00001", "call_deleted_01", "call_no_audio_1", "call_never_0001"].map(cid);
    for (const id of ids) {
      expect((await authed(`/v0/calls/${id}/audio`)).status, id).toBe(404);
      expect((await authed(`/v0/calls/${id}`)).status, id).toBe(404);
      expect((await authed(`/v0/calls/${id}/waveform`)).status, id).toBe(404);
    }
    expect((await authed("/v0/calls/..%2F..%2Fsecret/audio")).status).toBe(404);
    expect((await authed("/v0/calls/not_a_call_id/audio")).status).toBe(404);
  });

  it("gives 404 when the stored object is not a WAVE it can play", async () => {
    await storeCall({ callId: cid("call_garbage_01") });
    await bucket().put(`calls/${RECORDED}/${cid("call_garbage_01")}/audio.wav`, new TextEncoder().encode("not a wave file at all, just bytes"));
    expect((await authed(`/v0/calls/${cid("call_garbage_01")}/audio`)).status).toBe(404);
  });
});

describe("formats", () => {
  it("plays an older PCM call as the same PCM WAV", async () => {
    const { audio } = await storeCall({ callId: cid("call_pcm_000001"), audioBytes: 6_400 });
    const response = await authed(`/v0/calls/${cid("call_pcm_000001")}/audio`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(audio.byteLength));
    expect(await bytes(response)).toEqual(audio);
  });

  it("plays a μ-law call as 16-bit PCM, each sample expanded from the stored byte", async () => {
    const { callId, stored } = await recordMulawCall();
    const view = new DataView(stored.buffer, stored.byteOffset, stored.byteLength);
    expect(view.getUint16(20, true)).toBe(7);
    const dataBytes = stored.byteLength - 58;
    const response = await authed(`/v0/calls/${callId}/audio`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    const body = await bytes(response);
    expect(body.byteLength).toBe(PLAYBACK_HEADER_BYTES + dataBytes * 2);
    expect(response.headers.get("content-length")).toBe(String(body.byteLength));
    const out = new DataView(body.buffer, body.byteOffset, body.byteLength);
    expect(new TextDecoder().decode(body.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(body.subarray(8, 16))).toBe("WAVEfmt ");
    expect(out.getUint32(4, true)).toBe(body.byteLength - 8);
    expect(out.getUint16(20, true)).toBe(1); // PCM
    expect(out.getUint16(22, true)).toBe(1); // mono
    expect(out.getUint32(24, true)).toBe(16_000);
    expect(out.getUint32(28, true)).toBe(32_000);
    expect(out.getUint16(32, true)).toBe(2);
    expect(out.getUint16(34, true)).toBe(16);
    expect(new TextDecoder().decode(body.subarray(36, 40))).toBe("data");
    expect(out.getUint32(40, true)).toBe(dataBytes * 2);
    for (let i = 0; i < dataBytes; i += 1) {
      expect(out.getInt16(PLAYBACK_HEADER_BYTES + i * 2, true)).toBe(mulawToLinear(stored[58 + i]!));
    }
    // The call's tone is there, at about the level it was spoken.
    let peak = 0;
    for (let i = 0; i < dataBytes; i += 1) peak = Math.max(peak, Math.abs(out.getInt16(PLAYBACK_HEADER_BYTES + i * 2, true)));
    expect(peak).toBeGreaterThan(4000);
    expect(peak).toBeLessThan(12000);
  });

  it("reads the format from the header by name, so a file with an extra chunk before data still plays", async () => {
    const pcm = pseudoRandom(400, 3);
    const file = concat(riff([chunk("fmt ", fmt(1, 16, 2)), chunk("LIST", new TextEncoder().encode("INFOxyz")), chunk("data", pcm)]));
    const parsed = parseStoredWav(file, file.byteLength);
    expect(parsed).toMatchObject({ encoding: "pcm16", dataOffset: file.byteLength - 400, dataBytes: 400 });
    await storeCall({ callId: cid("call_extra_0001") });
    await bucket().put(`calls/${RECORDED}/${cid("call_extra_0001")}/audio.wav`, file);
    const body = await bytes(await authed(`/v0/calls/${cid("call_extra_0001")}/audio`));
    expect(body.byteLength).toBe(44 + 400);
    expect(body.subarray(44)).toEqual(pcm);
    // A stored data size larger than the object is cut to what is there, in whole frames.
    expect(parseStoredWav(file.subarray(0, file.byteLength - 3), file.byteLength - 3)?.dataBytes).toBe(396);
    expect(parseStoredWav(concat(riff([chunk("fmt ", fmt(3, 32, 4)), chunk("data", pcm)])), 1000)).toBeNull();
  });

  it("expands every μ-law code to the G.711 sample", () => {
    const codes = Uint8Array.from({ length: 256 }, (_, n) => n);
    const out = new DataView(expandMulaw(codes).buffer);
    for (let n = 0; n < 256; n += 1) expect(out.getInt16(n * 2, true)).toBe(mulawToLinear(n));
  });
});

describe("ranges", () => {
  it("parses one byte range and leaves other forms to a full answer", () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    for (const ignored of ["bytes=0-1,5-6", "items=0-1", "bytes=5-1", "bytes=-", "bytes=a-b"]) expect(parseRange(ignored, 100), ignored).toBeNull();
  });

  it("answers 206 with exact bounds for a μ-law call, at any odd or even offset, across the header and the samples", async () => {
    const { callId } = await recordMulawCall();
    const whole = await bytes(await authed(`/v0/calls/${callId}/audio`));
    const total = whole.byteLength;
    const cases: [string, number, number][] = [
      ["bytes=0-43", 0, 43],
      ["bytes=0-0", 0, 0],
      ["bytes=40-47", 40, 47],
      ["bytes=44-44", 44, 44],
      ["bytes=45-45", 45, 45],
      ["bytes=45-1000", 45, 1000],
      ["bytes=1001-2002", 1001, 2002],
      [`bytes=${total - 3}-`, total - 3, total - 1],
      ["bytes=-7", total - 7, total - 1],
      [`bytes=100-${total + 999}`, 100, total - 1],
      ["bytes=0-", 0, total - 1],
    ];
    for (const [range, start, end] of cases) {
      const response = await workerFetch(`/v0/calls/${callId}/audio`, { headers: { cookie, range } });
      expect(response.status, range).toBe(206);
      expect(response.headers.get("content-range"), range).toBe(`bytes ${start}-${end}/${total}`);
      expect(response.headers.get("content-length"), range).toBe(String(end - start + 1));
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await bytes(response), range).toEqual(whole.subarray(start, end + 1));
    }
  });

  it("answers 206 with exact bounds for a PCM call", async () => {
    const { audio } = await storeCall({ callId: cid("call_pcm_range1"), audioBytes: 5_000 });
    for (const [start, end] of [
      [0, 99],
      [43, 44],
      [777, 3001],
      [audio.byteLength - 1, audio.byteLength - 1],
    ] as const) {
      const response = await workerFetch(`/v0/calls/${cid("call_pcm_range1")}/audio`, { headers: { cookie, range: `bytes=${start}-${end}` } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/${audio.byteLength}`);
      expect(await bytes(response)).toEqual(audio.subarray(start, end + 1));
    }
  });

  it("answers 416 with the total past the end, and the whole file for a range form it does not serve", async () => {
    const { audio } = await storeCall({ callId: cid("call_416_000001") });
    const past = await workerFetch(`/v0/calls/${cid("call_416_000001")}/audio`, { headers: { cookie, range: `bytes=${audio.byteLength}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${audio.byteLength}`);
    expect(past.headers.get("cache-control")).toBe("no-store");
    const several = await workerFetch(`/v0/calls/${cid("call_416_000001")}/audio`, { headers: { cookie, range: "bytes=0-1,5-6" } });
    expect(several.status).toBe(200);
    expect(await bytes(several)).toEqual(audio);
  });
});

describe("one call's transcript", () => {
  it("answers the times and speaker-labeled turns, each with when its text arrived", async () => {
    const startedAt = Date.now() - 120_000;
    await storeCall({ callId: cid("call_text_00001"), startedAt, transcript: true });
    const response = await authed(`/v0/calls/${cid("call_text_00001")}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      callId: cid("call_text_00001"),
      kitId: RECORDED,
      startedAt,
      durationMs: 30_000,
      expiresAt: startedAt + 30 * DAY,
      transcript: {
        truncated: false,
        // A stored transcript with no `source` is the live one.
        source: "live",
        turns: [
          { speaker: "caller", text: SPOKEN, startMs: 0 },
          { speaker: "agent", text: ANSWER, startMs: 1200 },
        ],
      },
    });
  });

  it("says when the transcript was made after the call, and treats any other source as live", async () => {
    await storeCall({ callId: cid("call_post_0001") });
    const key = `calls/${RECORDED}/${cid("call_post_0001")}/transcript.json`;
    const turns = [{ speaker: "caller", text: SPOKEN, startMs: 900 }];
    await bucket().put(key, JSON.stringify({ v: 1, source: "post_call", turns }));
    const after = (await (await authed(`/v0/calls/${cid("call_post_0001")}`)).json()) as { transcript: Record<string, unknown> };
    expect(after.transcript).toEqual({ turns, truncated: false, source: "post_call" });
    await bucket().put(key, JSON.stringify({ v: 1, source: "something_else", turns }));
    const other = (await (await authed(`/v0/calls/${cid("call_post_0001")}`)).json()) as { transcript: Record<string, unknown> };
    expect(other.transcript.source).toBe("live");
  });

  it("answers transcript null when the call has none, or the stored one is not version 1", async () => {
    await storeCall({ callId: cid("call_no_text_01") });
    expect(((await (await authed(`/v0/calls/${cid("call_no_text_01")}`)).json()) as { transcript: unknown }).transcript).toBeNull();
    await storeCall({ callId: cid("call_bad_text_1") });
    await bucket().put(`calls/${RECORDED}/${cid("call_bad_text_1")}/transcript.json`, '{"v":2,"turns":[]}');
    expect(((await (await authed(`/v0/calls/${cid("call_bad_text_1")}`)).json()) as { transcript: unknown }).transcript).toBeNull();
  });
});

describe("waveform", () => {
  it("answers 100 loudness levels from 0 to 100 for a μ-law call, loudest at 100", async () => {
    const { callId } = await recordMulawCall();
    const response = await authed(`/v0/calls/${callId}/waveform`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { callId: string; bars: number[] };
    expect(body.callId).toBe(callId);
    expect(body.bars).toHaveLength(WAVEFORM_BARS);
    expect(body.bars.every((bar) => Number.isInteger(bar) && bar >= 0 && bar <= 100)).toBe(true);
    expect(Math.max(...body.bars)).toBe(100);
  });

  it("follows the loudness of a PCM call, across chunks split mid-sample, and is all zeros for silence", async () => {
    // First half quiet, second half loud.
    const samples = new Int16Array(2_000);
    for (let i = 0; i < samples.length; i += 1) samples[i] = (i % 2 ? -1 : 1) * (i < 1_000 ? 1_000 : 10_000);
    const data = new Uint8Array(samples.buffer);
    const stored = { encoding: "pcm16" as const, channels: 1, rateHz: 16_000, dataOffset: 44, dataBytes: data.byteLength };
    const pieces = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < data.byteLength; at += 333) controller.enqueue(data.slice(at, at + 333));
        controller.close();
      },
    });
    const bars = await waveformLevels(stored, pieces, 4);
    expect(bars).toEqual([10, 10, 100, 100]);
    const silent = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(400));
        controller.close();
      },
    });
    expect(await waveformLevels({ ...stored, dataBytes: 400 }, silent, 4)).toEqual([0, 0, 0, 0]);
    await storeCall({ callId: cid("call_wave_pcm01"), audioBytes: 4_000 });
    const body = (await (await authed(`/v0/calls/${cid("call_wave_pcm01")}/waveform`)).json()) as { bars: number[] };
    expect(body.bars).toHaveLength(WAVEFORM_BARS);
  });
});

describe("logs", () => {
  it("logs nothing about a call: one content-free capture_read when a play starts, and no audio, text or call id", async () => {
    const { callId } = await recordMulawCall();
    await storeCall({ callId: cid("call_logs_00001"), transcript: true });
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    await bytes(await authed(`/v0/calls/${callId}/audio`));
    // Later ranges of the same play are not logged again.
    await bytes(await workerFetch(`/v0/calls/${callId}/audio`, { headers: { cookie, range: "bytes=1000-2000" } }));
    await bytes(await workerFetch(`/v0/calls/${cid("call_logs_00001")}/audio`, { headers: { cookie, range: "bytes=0-" } }));
    await (await authed(`/v0/calls/${cid("call_logs_00001")}`)).text();
    await (await authed(`/v0/calls/${cid("call_logs_missing")}/audio`)).text();
    await (await authed(`/v0/calls/${cid("call_logs_00001")}/waveform`)).text();
    expect(lines.length).toBe(3);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.event).toBe("capture_read");
      expect(Object.keys(parsed).every((key) => ["event", "at", "kitId"].includes(key))).toBe(true);
      for (const secret of [callId, cid("call_logs_00001"), cid("call_logs_missing"), SPOKEN, ANSWER, "RIFF", cookie]) {
        expect(line).not.toContain(secret);
      }
    }
  });
});

// Helpers.

function bucket(): R2Bucket {
  const found = captureBucket(env);
  if (!found) throw new Error("CALL_CAPTURE is not bound in the test Worker");
  return found;
}

/** A call id in the capture writer's shape (`call_` and 32 hex digits), made readable from a label. */
function cid(label: string): string {
  const hex = [...label.replace(/^call_/, "")].map((ch) => ch.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  if (hex.length > 32) throw new Error(`label too long: ${label}`);
  return `call_${hex.padEnd(32, "0")}`;
}

/** Records a short call through the real recorder, so the stored file is the μ-law WAV the Worker writes today. */
async function recordMulawCall(): Promise<{ callId: string; stored: Uint8Array }> {
  const startedAt = Date.now() - 120_000;
  const recorder = startCapture(env, RECORDED, startedAt);
  const samples = new Int16Array(3_200);
  for (let i = 0; i < samples.length; i += 1) samples[i] = i === 0 ? 1000 : Math.round(8000 * Math.sin(i / 7));
  recorder!.addUplink(new Uint8Array(samples.buffer), startedAt);
  await finishCapture(env, recorder!, startedAt + 1000);
  const row = await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture WHERE status = 'saved' ORDER BY started_at DESC").first<{ call_id: string }>();
  const object = await bucket().get(`calls/${RECORDED}/${row!.call_id}/audio.wav`);
  return { callId: row!.call_id, stored: new Uint8Array(await object!.arrayBuffer()) };
}

async function storeCall(options: {
  callId: string;
  kitId?: string;
  startedAt?: number;
  expiresAt?: number;
  status?: "saved" | "not_saved" | "recording";
  audio?: boolean;
  audioBytes?: number;
  transcript?: boolean;
}): Promise<{ audio: Uint8Array }> {
  const kitId = options.kitId ?? RECORDED;
  const startedAt = options.startedAt ?? Date.now() - 60_000;
  const audio = wav(options.audioBytes ?? 3_200, options.callId.length);
  await env.CONFIG_DB.prepare(
    `INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, duration_ms, status, audio_bytes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(options.callId, kitId, startedAt, startedAt + 30_000, 30_000, options.status ?? "saved", audio.byteLength, options.expiresAt ?? startedAt + 30 * DAY)
    .run();
  if (options.audio !== false) await bucket().put(`calls/${kitId}/${options.callId}/audio.wav`, audio);
  if (options.transcript) {
    await bucket().put(
      `calls/${kitId}/${options.callId}/transcript.json`,
      JSON.stringify({
        v: 1,
        turns: [
          { speaker: "caller", text: SPOKEN, startMs: 0 },
          { speaker: "agent", text: ANSWER, startMs: 1200 },
        ],
      }),
    );
  }
  return { audio };
}

/** A synthetic mono 16 kHz s16le WAV of noise: header plus `pcmBytes` of samples. */
function wav(pcmBytes: number, seed: number): Uint8Array {
  return concat(riff([chunk("fmt ", fmt(1, 16, 2)), chunk("data", pseudoRandom(pcmBytes, seed))]));
}

function fmt(tag: number, bits: number, blockAlign: number): Uint8Array {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint16(0, tag, true);
  view.setUint16(2, 1, true);
  view.setUint32(4, 16_000, true);
  view.setUint32(8, 16_000 * blockAlign, true);
  view.setUint16(12, blockAlign, true);
  view.setUint16(14, bits, true);
  return out;
}

function chunk(id: string, body: Uint8Array): Uint8Array[] {
  const head = new Uint8Array(8);
  const view = new DataView(head.buffer);
  for (let i = 0; i < 4; i += 1) head[i] = id.charCodeAt(i);
  view.setUint32(4, body.byteLength, true);
  return body.byteLength % 2 ? [head, body, new Uint8Array(1)] : [head, body];
}

function riff(chunks: Uint8Array[][]): Uint8Array[] {
  const parts = chunks.flat();
  const size = 4 + parts.reduce((sum, part) => sum + part.byteLength, 0);
  const head = new Uint8Array(12);
  const view = new DataView(head.buffer);
  for (const [i, ch] of [..."RIFF"].entries()) head[i] = ch.charCodeAt(0);
  view.setUint32(4, size, true);
  for (const [i, ch] of [..."WAVE"].entries()) head[8 + i] = ch.charCodeAt(0);
  return [head, ...parts];
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function pseudoRandom(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed * 2654435761 + 1;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

async function bytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx).then(async (response) => {
    await waitOnExecutionContext(ctx);
    return response;
  });
}

function authed(path: string): Promise<Response> {
  return workerFetch(path, { headers: { cookie } });
}

function post(path: string, body: unknown): Promise<Response> {
  return workerFetch(path, {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", cookie, "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify(body),
  });
}

function setupOperator(): Promise<Response> {
  return workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
}

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const statement of text.split(";")) {
    const trimmed = statement.trim();
    if (trimmed) await env.CONFIG_DB.prepare(trimmed).run();
  }
}
