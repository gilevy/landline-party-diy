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
import { captureBucket, crc32 as storedCrc32, deleteCapture, finishCapture, startCapture } from "../backend/src/capture";
import { crc32, crc32Update, zipStream, type ZipEntry } from "../backend/src/zip";
import worker from "../backend/src/index";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { unzipSync } from "fflate";
import { EXPORT_LIMITS } from "../shared/contracts/capture";
import { EXPORT_LIMITS as DASHBOARD_EXPORT_LIMITS } from "../../dashboard/shared/contracts/capture";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const DAY = 24 * 60 * 60 * 1000;
const RECORDED = "kit_desk_handset";
const SWITCHED_OFF = "kit_capture_off";
/** Synthetic caller words. They must never appear in a log line. */
const SPOKEN = "synthetic caller words about opening hours";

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

describe("zip writer", () => {
  it("computes the standard CRC-32, in one go and in pieces", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(crc32(bytes)).toBe(0xcbf43926);
    let running = 0xffffffff;
    for (const piece of [bytes.subarray(0, 2), bytes.subarray(2, 7), bytes.subarray(7)]) running = crc32Update(running, piece);
    expect((running ^ 0xffffffff) >>> 0).toBe(0xcbf43926);
    const big = pseudoRandom(100_003, 7);
    expect(crc32(big)).toBe(slowCrc32(big));
  });

  it("opens each entry only when the reader reaches it, and closes the open body when the reader stops", async () => {
    const opened: string[] = [];
    const cancelled: string[] = [];
    const entry = (name: string, size: number): ZipEntry => ({
      name,
      modified: new Date(Date.UTC(2026, 10, 17, 16, 12)),
      open: async () => {
        opened.push(name);
        let sent = 0;
        return {
          size,
          crc32: 1,
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= size) return controller.close();
              const chunk = new Uint8Array(Math.min(4096, size - sent)).fill(1);
              sent += chunk.byteLength;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled.push(name);
            },
          }),
        };
      },
    });
    const reader = zipStream([entry("a.wav", 50_000), entry("b.wav", 50_000), entry("c.wav", 50_000)]).getReader();
    await reader.read();
    await reader.read();
    expect(opened).toEqual(["a.wav"]);
    let total = 0;
    while (total < 60_000) total += (await reader.read()).value?.byteLength ?? 0;
    expect(opened).toEqual(["a.wav", "b.wav"]);
    await reader.cancel();
    expect(cancelled).toEqual(["b.wav"]);
    expect(opened).toEqual(["a.wav", "b.wav"]);
  });

  it("writes an archive whose entries and checksums read back when the CRC is known up front", async () => {
    const one = pseudoRandom(12_345, 1);
    const two = pseudoRandom(777, 2);
    const archive = await bytesOf(
      zipStream([
        { name: "Kitchen 1/audio.wav", modified: new Date(), open: async () => streamOf(one) },
        { name: "Küche 2/audio.wav", modified: new Date(), open: async () => ({ ...streamOf(two), crc32: crc32(two) }) },
        { name: "gone.wav", modified: new Date(), open: async () => null },
      ]),
    );
    const files = readZip(archive);
    expect([...files.keys()]).toEqual(["Kitchen 1/audio.wav", "Küche 2/audio.wav"]);
    expect(files.get("Kitchen 1/audio.wav")).toEqual(one);
    expect(files.get("Küche 2/audio.wav")).toEqual(two);
  });

  it("errors the stream rather than write a body whose length is not what was promised", async () => {
    const bytes = pseudoRandom(100, 3);
    await expect(
      bytesOf(zipStream([{ name: "short.wav", modified: new Date(), open: async () => ({ ...streamOf(bytes), size: 101 }) }])),
    ).rejects.toThrow();
    await expect(
      bytesOf(zipStream([{ name: "long.wav", modified: new Date(), open: async () => ({ ...streamOf(bytes), size: 99 }) }])),
    ).rejects.toThrow();
  });
});

describe("who can download", () => {
  it("refuses every download route without a signed-in operator session, including a phone's own device token", async () => {
    await storeCall({ callId: cid("call_auth_0001") });
    const attempts: [string, RequestInit][] = [];
    for (const headers of [
      {} as Record<string, string>,
      { cookie: "__Host-yy_session=not-a-real-session" },
      { authorization: `Bearer ${deviceToken}` },
      { authorization: `Bearer ${deviceToken}`, "x-yy-kit": RECORDED },
    ]) {
      attempts.push([`/v0/kits/${RECORDED}/calls`, { headers }]);
      attempts.push([`/v0/calls/${cid("call_auth_0001")}/export`, { headers }]);
      attempts.push([
        "/v0/calls/export",
        {
          method: "POST",
          headers: { ...headers, origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
          body: JSON.stringify({ callIds: [cid("call_auth_0001")] }),
        },
      ]);
    }
    for (const [path, init] of attempts) {
      const response = await workerFetch(path, init);
      expect(response.status, `${path} ${JSON.stringify(init.headers)}`).toBe(401);
      expect(response.headers.get("content-type")).toContain("application/json");
    }
  });

  it("refuses the zip POST from another origin or without the CSRF header, even with a session", async () => {
    await storeCall({ callId: cid("call_csrf_0001") });
    for (const headers of [
      { cookie, origin: "https://evil.test", [CSRF_HEADER]: "1" } as Record<string, string>,
      { cookie, origin: ORIGIN },
      { cookie, [CSRF_HEADER]: "1" },
    ]) {
      const response = await workerFetch("/v0/calls/export", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ callIds: [cid("call_csrf_0001")] }),
      });
      expect(response.status).toBe(401);
    }
  });

  it("lets the signed-in operator download", async () => {
    await storeCall({ callId: cid("call_owner_0001") });
    expect((await authed(`/v0/calls/${cid("call_owner_0001")}/export`)).status).toBe(200);
    expect((await bulk([cid("call_owner_0001")])).status).toBe(200);
  });
});

describe("what can be downloaded", () => {
  it("gives nothing for a phone with recording off, even when calls of it are still stored", async () => {
    await storeCall({ callId: cid("call_off_000001"), kitId: SWITCHED_OFF });
    const list = (await (await authed(`/v0/kits/${SWITCHED_OFF}/calls`)).json()) as { recording: boolean; calls: unknown[] };
    expect(list).toMatchObject({ recording: false, calls: [] });
    expect((await authed(`/v0/calls/${cid("call_off_000001")}/export`)).status).toBe(404);
    expect((await bulk([cid("call_off_000001")])).status).toBe(404);
    // The same call becomes downloadable only if the user switches recording back on.
    await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 1 WHERE kit_id = ?").bind(SWITCHED_OFF).run();
    expect((await authed(`/v0/calls/${cid("call_off_000001")}/export`)).status).toBe(200);
  });

  it("gives nothing for an expired, deleted, unsaved or unknown call", async () => {
    await storeCall({ callId: cid("call_expired_01"), expiresAt: Date.now() - 1 });
    await storeCall({ callId: cid("call_unsaved_01"), status: "not_saved", audio: false });
    await storeCall({ callId: cid("call_deleted_01") });
    // Deleted by step 4's delete: objects and row both gone.
    expect(await deleteCapture(env, cid("call_deleted_01"))).toBe("deleted");
    // A row whose audio object is gone (deleted between the index and R2) is not downloadable either.
    await storeCall({ callId: cid("call_no_audio_1"), audio: false });
    const ids = [cid("call_expired_01"), cid("call_unsaved_01"), cid("call_deleted_01"), cid("call_no_audio_1"), cid("call_never_0001")];
    for (const id of ids) expect((await authed(`/v0/calls/${id}/export`)).status, id).toBe(404);
    expect((await authed("/v0/calls/..%2F..%2Fsecret/export")).status).toBe(404);
    const list = (await (await authed(`/v0/kits/${RECORDED}/calls`)).json()) as { calls: { callId: string }[] };
    expect(list.calls.map((call) => call.callId)).toEqual([cid("call_no_audio_1")]);
    const response = await bulk([cid("call_expired_01"), cid("call_never_0001")]);
    expect(response.status).toBe(404);
  });

  it("lists downloadable calls newest first with their expiry", async () => {
    const now = Date.now();
    await storeCall({ callId: cid("call_list_older"), startedAt: now - 2 * DAY });
    await storeCall({ callId: cid("call_list_newer"), startedAt: now - DAY });
    const response = await authed(`/v0/kits/${RECORDED}/calls`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { recording: boolean; calls: Record<string, unknown>[] };
    expect(body.recording).toBe(true);
    expect(body.calls.map((call) => call.callId)).toEqual([cid("call_list_newer"), cid("call_list_older")]);
    expect(Object.keys(body.calls[0] ?? {}).sort()).toEqual(["callId", "durationMs", "expiresAt", "startedAt"]);
    expect((await authed("/v0/kits/kit_not_there/calls")).status).toBe(404);
  });
});

describe("one call", () => {
  it("is a zip with one folder holding the WAV, and the transcript byte for byte when there is one", async () => {
    const startedAt = Date.UTC(2026, 10, 17, 16, 12, 30);
    const { audio, transcript } = await storeCall({ callId: cid("call_single_001"), startedAt, transcript: true });
    const response = await authed(`/v0/calls/${cid("call_single_001")}/export`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toContain('filename="2026-11-17 16-12 UTC Desk Handset.zip"');
    const files = readZip(await bytesOf(response.body));
    expect([...files.keys()]).toEqual(["2026-11-17 16-12 UTC Desk Handset/audio.wav", "2026-11-17 16-12 UTC Desk Handset/transcript.json"]);
    expect(files.get("2026-11-17 16-12 UTC Desk Handset/audio.wav")).toEqual(audio);
    expect(files.get("2026-11-17 16-12 UTC Desk Handset/transcript.json")).toEqual(transcript);
  });

  it("zips a μ-law call with its stored CRC and header, and still zips a PCM call unchanged", async () => {
    const startedAt = Date.now() - 120_000;
    const recorder = startCapture(env, RECORDED, startedAt);
    recorder!.addUplink(new Uint8Array(new Int16Array(1600).fill(1000).buffer), startedAt);
    await finishCapture(env, recorder!, startedAt + 1000);
    const row = await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture").first<{ call_id: string }>();
    const object = await bucket().get(`calls/${RECORDED}/${row!.call_id}/audio.wav`);
    const mulaw = new Uint8Array(await object!.arrayBuffer());
    expect(object!.customMetadata?.crc32).toBe(storedCrc32(mulaw).toString(16).padStart(8, "0"));
    const view = new DataView(mulaw.buffer, mulaw.byteOffset, mulaw.byteLength);
    expect(view.getUint16(20, true)).toBe(7);
    expect(view.getUint16(34, true)).toBe(8);
    expect(view.getUint16(36, true)).toBe(0);
    expect(new TextDecoder().decode(mulaw.subarray(38, 42))).toBe("fact");
    expect(view.getUint32(46, true)).toBe(mulaw.byteLength - 58);
    const pcm = await storeCall({ callId: cid("call_pcm_still1"), storeCrc: true, startedAt: startedAt - 60_000 });
    const list = (await (await authed(`/v0/kits/${RECORDED}/calls`)).json()) as { calls: { callId: string }[] };
    expect(list.calls.map((call) => call.callId).sort()).toEqual([row!.call_id, cid("call_pcm_still1")].sort());
    const files = readZip(await bytesOf((await bulk([row!.call_id, cid("call_pcm_still1")])).body));
    const wavs = [...files.values()].filter((bytes) => bytes.byteLength === mulaw.byteLength || bytes.byteLength === pcm.audio.byteLength);
    expect(wavs).toContainEqual(mulaw);
    expect(wavs).toContainEqual(pcm.audio);
  });

  it("puts the stored CRC in the zip header even when that CRC does not match the bytes", async () => {
    const id = cid("call_single_002");
    const { audio } = await storeCall({ callId: id, storeCrc: true });
    await bucket().put(`calls/${RECORDED}/${id}/audio.wav`, audio, { customMetadata: { crc32: "00000000" } });
    const bytes = await bytesOf((await authed(`/v0/calls/${id}/export`)).body);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true) & 0x0008).toBe(0);
    expect(view.getUint32(14, true)).toBe(0);
    const nameLength = view.getUint16(26, true);
    const data = bytes.subarray(30 + nameLength, 30 + nameLength + audio.byteLength);
    expect(data).toEqual(audio);
    expect(slowCrc32(data)).not.toBe(0);
  });
});

describe("selected calls", () => {
  it("zips the selected calls in the order sent, a folder each, and names skipped ones in skipped.txt", async () => {
    const at = Date.UTC(2026, 10, 17, 9, 5);
    const first = await storeCall({ callId: cid("call_bulk_00001"), startedAt: at, transcript: true });
    const second = await storeCall({ callId: cid("call_bulk_00002"), startedAt: at + 10_000 });
    await storeCall({ callId: cid("call_bulk_expired"), expiresAt: Date.now() - 1 });
    const ordered = await bulk([cid("call_bulk_00002"), cid("call_bulk_00001")]);
    expect(ordered.status).toBe(200);
    expect(ordered.headers.get("content-type")).toBe("application/zip");
    expect(ordered.headers.get("content-disposition")).toMatch(/filename="recordings-\d{4}-\d{2}-\d{2}\.zip"/);
    const files = readZip(await bytesOf(ordered.body));
    expect([...files.keys()]).toEqual([
      "2026-11-17 09-05 UTC Desk Handset/audio.wav",
      "2026-11-17 09-05 UTC Desk Handset (2)/audio.wav",
      "2026-11-17 09-05 UTC Desk Handset (2)/transcript.json",
    ]);
    expect(files.get("2026-11-17 09-05 UTC Desk Handset/audio.wav")).toEqual(second.audio);
    expect(files.get("2026-11-17 09-05 UTC Desk Handset (2)/audio.wav")).toEqual(first.audio);
    const skippedResponse = await bulk([cid("call_bulk_00002"), cid("call_bulk_expired")]);
    const skippedFiles = readZip(await bytesOf(skippedResponse.body));
    expect(new TextDecoder().decode(skippedFiles.get("skipped.txt"))).toContain(cid("call_bulk_expired"));
    expect((await bulk([cid("call_bulk_expired"), cid("call_bulk_unknown")])).status).toBe(404);
  });

  it("refuses more calls than the cap, and an empty or malformed selection", async () => {
    const cap = EXPORT_LIMITS.maxCallsPerZip;
    const ids = Array.from({ length: cap + 1 }, (_, n) => cid(`call_cap_${String(n).padStart(5, "0")}`));
    for (const id of ids) await storeCall({ callId: id, audioBytes: 2_000 });
    expect((await bulk(ids)).status).toBe(400);
    for (const body of [{ callIds: [] }, { callIds: cid("call_cap_00000") }, { callIds: ["../x"] }, {}, []]) {
      expect((await bulkBody(body)).status, JSON.stringify(body)).toBe(400);
    }
    // Exactly the cap is accepted, and every one of them is in the zip.
    const files = readZip(await bytesOf((await bulk(ids.slice(0, cap))).body));
    expect([...files.keys()].filter((name) => name.endsWith("/audio.wav"))).toHaveLength(cap);
    expect(files.has("skipped.txt")).toBe(false);
  });

  it("streams: no length up front, and the first bytes arrive before the later calls are read", async () => {
    const ids = [cid("call_stream_001"), cid("call_stream_002")];
    for (const id of ids) await storeCall({ callId: id, audioBytes: 600_000 });
    const response = await bulk(ids);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // The zip has started with the first call's local header, and the rest is still to come.
    expect(new DataView((first.value as Uint8Array).buffer, (first.value as Uint8Array).byteOffset).getUint32(0, true)).toBe(0x04034b50);
    expect(first.value?.byteLength ?? 0).toBeLessThan(600_000);
    await reader.cancel();
  });

  it("leaves out a call whose audio is deleted after the zip was asked for, and says so in skipped.txt", async () => {
    await storeCall({ callId: cid("call_race_00001") });
    await storeCall({ callId: cid("call_race_00002"), transcript: true });
    const response = await bulk([cid("call_race_00001"), cid("call_race_00002")]);
    expect(response.status).toBe(200);
    // Deleted after the rows were checked but before the zip reached the second call.
    await bucket().delete([`calls/${RECORDED}/${cid("call_race_00002")}/audio.wav`, `calls/${RECORDED}/${cid("call_race_00002")}/transcript.json`]);
    const files = readZip(await bytesOf(response.body));
    expect([...files.keys()].filter((name) => name.endsWith(".wav"))).toHaveLength(1);
    expect([...files.keys()].some((name) => name.endsWith("transcript.json"))).toBe(false);
    expect(new TextDecoder().decode(files.get("skipped.txt"))).toContain(cid("call_race_00002"));
  });
});

describe("download review", () => {
  it("keeps the two export-limit copies equal", () => {
    expect(EXPORT_LIMITS).toEqual(DASHBOARD_EXPORT_LIMITS);
    expect(EXPORT_LIMITS.maxCallsPerZip).toBe(2);
  });

  it("reads back with a real unzip, and the headers are nosniff, no-store, and same-origin", async () => {
    await storeCall({ callId: cid("call_unzip_0001"), transcript: true, storeCrc: true });
    const response = await authed(`/v0/calls/${cid("call_unzip_0001")}/export`);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const bytes = await bytesOf(response.body);
    const unzipped = unzipSync(bytes);
    const files = readZip(bytes);
    expect(Object.keys(unzipped).sort()).toEqual([...files.keys()].sort());
    for (const [name, data] of files) expect(unzipped[name]).toEqual(data);
    const bulkResponse = await bulk([cid("call_unzip_0001")]);
    expect(bulkResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(bulkResponse.headers.get("cache-control")).toBe("no-store");
    expect(unzipSync(await bytesOf(bulkResponse.body))["skipped.txt"]).toBeUndefined();
  });

  it("refuses a cross-site fetch and allows same-origin and none", async () => {
    await storeCall({ callId: cid("call_fetch_0001"), storeCrc: true });
    const path = `/v0/calls/${cid("call_fetch_0001")}/export`;
    const cross = await workerFetch(path, { headers: { cookie, "sec-fetch-site": "cross-site" } });
    expect(cross.status).toBe(403);
    expect(await cross.json()).toMatchObject({ error: "forbidden" });
    expect((await workerFetch(path, { headers: { cookie, "sec-fetch-site": "same-origin" } })).status).toBe(200);
    expect((await workerFetch(path, { headers: { cookie, "sec-fetch-site": "none" } })).status).toBe(200);
  });

  it("leaves a call that is still recording out of the list and the zip", async () => {
    const id = cid("call_live_00001");
    await storeCall({ callId: id, storeCrc: true });
    await env.CONFIG_DB.prepare("UPDATE call_capture SET status = 'recording' WHERE call_id = ?").bind(id).run();
    const list = (await (await authed(`/v0/kits/${RECORDED}/calls`)).json()) as { calls: { callId: string }[] };
    expect(list.calls.map((call) => call.callId)).not.toContain(id);
    expect((await authed(`/v0/calls/${id}/export`)).status).toBe(404);
    expect((await bulk([id])).status).toBe(404);
  });

  it("sanitizes folder names and percent-encodes filename*", async () => {
    const id = cid("call_name_00001");
    try {
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind("../Night: Phone...", RECORDED).run();
    await storeCall({ callId: id, startedAt: Date.UTC(2026, 10, 17, 16, 12), storeCrc: true });
    const response = await authed(`/v0/calls/${id}/export`);
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).not.toContain("filename*=UTF-8''../");
    const files = readZip(await bytesOf(response.body));
    expect([...files.keys()][0]).toBe("2026-11-17 16-12 UTC Night Phone/audio.wav");
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind("Cafe (A)", RECORDED).run();
    const paren = cid("call_name_00002");
    await storeCall({ callId: paren, startedAt: Date.UTC(2026, 10, 17, 16, 13), storeCrc: true });
    const parenHeader = (await authed(`/v0/calls/${paren}/export`)).headers.get("content-disposition") ?? "";
    expect(parenHeader).toContain("%28");
    expect(parenHeader).toContain("%29");
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind("😀".repeat(70), RECORDED).run();
    const emoji = cid("call_name_00003");
    await storeCall({ callId: emoji, startedAt: Date.UTC(2026, 10, 17, 16, 14), storeCrc: true });
    const emojiFiles = readZip(await bytesOf((await authed(`/v0/calls/${emoji}/export`)).body));
    const folder = [...emojiFiles.keys()][0]?.split("/")[0] ?? "";
    expect([...folder].filter((ch) => ch === "😀")).toHaveLength(64);
    expect(folder).not.toContain("\uFFFD");
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind("Room\u0080\u202aPhone\u2066", RECORDED).run();
    const bidi = cid("call_name_00004");
    await storeCall({ callId: bidi, startedAt: Date.UTC(2026, 10, 17, 16, 15), storeCrc: true });
    const bidiFiles = readZip(await bytesOf((await authed(`/v0/calls/${bidi}/export`)).body));
    expect([...bidiFiles.keys()][0]).toBe("2026-11-17 16-15 UTC Room Phone/audio.wav");
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind(`${"A".repeat(62)}. B`, RECORDED).run();
    const dotted = cid("call_name_00006");
    await storeCall({ callId: dotted, startedAt: Date.UTC(2026, 10, 17, 16, 17), storeCrc: true });
    const dottedFiles = readZip(await bytesOf((await authed(`/v0/calls/${dotted}/export`)).body));
    const dottedFolder = [...dottedFiles.keys()][0]?.split("/")[0] ?? "";
    expect(dottedFolder.endsWith(".")).toBe(false);
    expect(dottedFolder.endsWith(" ")).toBe(false);
    expect(dottedFolder).toBe("2026-11-17 16-17 UTC " + "A".repeat(62));
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind(`Room\u200e\u200f\u061cPhone`, RECORDED).run();
    const marks = cid("call_name_00007");
    await storeCall({ callId: marks, startedAt: Date.UTC(2026, 10, 17, 16, 18), storeCrc: true });
    const markFiles = readZip(await bytesOf((await authed(`/v0/calls/${marks}/export`)).body));
    expect([...markFiles.keys()][0]).toBe("2026-11-17 16-18 UTC Room Phone/audio.wav");
    await env.CONFIG_DB.prepare("UPDATE kit SET display_name = ? WHERE kit_id = ?").bind(`${"A".repeat(63)} B`, RECORDED).run();
    const clipped = cid("call_name_00005");
    await storeCall({ callId: clipped, startedAt: Date.UTC(2026, 10, 17, 16, 16), storeCrc: true });
    const clippedFiles = readZip(await bytesOf((await authed(`/v0/calls/${clipped}/export`)).body));
    const clippedFolder = [...clippedFiles.keys()][0]?.split("/")[0] ?? "";
    expect(clippedFolder.endsWith(" ")).toBe(false);
    expect(clippedFolder.endsWith(".")).toBe(false);
    expect(clippedFolder.endsWith("A".repeat(63))).toBe(true);
    } finally {
      await env.CONFIG_DB.prepare("UPDATE kit SET display_name = 'Desk Handset' WHERE kit_id = ?").bind(RECORDED).run();
    }
  });

  it("does not open later calls before the first chunk is taken", async () => {
    const ids = [cid("call_lazy_0001"), cid("call_lazy_0002")];
    for (const id of ids) await storeCall({ callId: id, storeCrc: true });
    const opened: string[] = [];
    const real = bucket();
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const previous = holder.CALL_CAPTURE;
    holder.CALL_CAPTURE = {
      get: async (key: string) => {
        opened.push(key);
        return real.get(key);
      },
      put: real.put.bind(real),
      head: real.head.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    try {
      const response = await bulk(ids);
      const reader = response.body!.getReader();
      await reader.read();
      expect(opened.some((key) => key.includes(ids[1]!))).toBe(false);
      expect(opened.some((key) => key.includes(ids[0]!))).toBe(true);
      await reader.cancel();
    } finally {
      holder.CALL_CAPTURE = previous;
    }
  });

  it("cancels the fetched audio when the client stops before the first entry", async () => {
    const id = cid("call_cancel_001");
    await storeCall({ callId: id, storeCrc: true });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const previous = holder.CALL_CAPTURE;
    const real = previous;
    let cancelled = false;
    holder.CALL_CAPTURE = {
      get: async (key: string) => {
        const object = await real.get(key);
        if (!object || !key.endsWith("/audio.wav")) return object;
        const getReader = object.body.getReader.bind(object.body);
        object.body.getReader = ((options?: { mode: "byob" }) => {
          if (options?.mode === "byob") return getReader({ mode: "byob" });
          const reader = getReader();
          const cancel = reader.cancel.bind(reader);
          reader.cancel = (reason?: unknown) => {
            cancelled = true;
            return cancel(reason);
          };
          return reader;
        }) as typeof object.body.getReader;
        return object;
      },
      put: real.put.bind(real),
      head: real.head.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
    } as unknown as R2Bucket;
    try {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`${ORIGIN}/v0/calls/${id}/export`, { headers: { cookie } }), env, ctx);
      expect(response.status).toBe(200);
      await response.body!.cancel();
      expect(cancelled).toBe(true);
      await waitOnExecutionContext(ctx);
    } finally {
      holder.CALL_CAPTURE = previous;
    }
  });

  it("cancels the native audio body when the download is not logged", async () => {
    const id = cid("call_cancel_002");
    await storeCall({ callId: id, storeCrc: true });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket; CONFIG_DB: D1Database };
    const realBucket = holder.CALL_CAPTURE;
    const realDb = holder.CONFIG_DB;
    holder.CALL_CAPTURE = {
      get: async (key: string) => {
        const object = await realBucket.get(key);
        if (!object || !key.endsWith("/audio.wav")) return object;
        object.body.getReader = (() => {
          throw new Error("no reader");
        }) as typeof object.body.getReader;
        object.body.cancel = () => Promise.reject(new Error("cancel failed"));
        return object;
      },
      put: realBucket.put.bind(realBucket),
      head: realBucket.head.bind(realBucket),
      list: realBucket.list.bind(realBucket),
      delete: realBucket.delete.bind(realBucket),
    } as unknown as R2Bucket;
    holder.CONFIG_DB = {
      prepare(sql: string) {
        const statement = realDb.prepare(sql);
        if (!sql.includes("operational_record")) return statement;
        return {
          bind: () => ({
            run: () => Promise.reject(new Error("audit down")),
            all: () => Promise.reject(new Error("audit down")),
            first: () => Promise.reject(new Error("audit down")),
          }),
        };
      },
    } as unknown as D1Database;
    try {
      const response = await authed(`/v0/calls/${id}/export`);
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(await response.text()).not.toContain("cancel failed");
    } finally {
      holder.CALL_CAPTURE = realBucket;
      holder.CONFIG_DB = realDb;
    }
  });

  it("answers 503 when a capture column is missing", async () => {
    const holder = env as unknown as { CONFIG_DB: D1Database };
    const real = holder.CONFIG_DB;
    holder.CONFIG_DB = {
      prepare(sql: string) {
        const statement = real.prepare(sql);
        if (!sql.includes("capture_")) return statement;
        return {
          bind: () => ({
            first: () => Promise.reject(new Error("D1_ERROR: no such column: capture_opt_in: SQLITE_ERROR")),
            all: () => Promise.reject(new Error("D1_ERROR: no such column: capture_opt_in: SQLITE_ERROR")),
            run: () => Promise.reject(new Error("D1_ERROR: no such column: capture_opt_in: SQLITE_ERROR")),
          }),
        };
      },
    } as unknown as D1Database;
    try {
      const response = await authed(`/v0/kits/${RECORDED}/calls`);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "capture_unavailable" });
    } finally {
      holder.CONFIG_DB = real;
    }
  });

  it("errors the zip when a stored-CRC body fails mid-stream, and the header keeps the stored CRC", async () => {
    const id = cid("call_break_0001");
    await storeCall({ callId: id, storeCrc: true });
    const holder = env as unknown as { CALL_CAPTURE: R2Bucket };
    const previous = holder.CALL_CAPTURE;
    holder.CALL_CAPTURE = {
      get: async () => ({
        size: 8,
        customMetadata: { crc32: "deadbeef" },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("synthetic r2 failure"));
          },
        }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
      }),
      put: async () => {
        throw new Error("unused");
      },
      head: async () => null,
      list: async () => ({ objects: [], truncated: false }),
      delete: async () => undefined,
    } as unknown as R2Bucket;
    try {
      const response = await authed(`/v0/calls/${id}/export`);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      const header = first.value ?? new Uint8Array();
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      expect(view.getUint32(0, true)).toBe(0x04034b50);
      expect(view.getUint32(14, true)).toBe(0xdeadbeef);
      await expect(reader.read()).rejects.toThrow();
    } finally {
      holder.CALL_CAPTURE = previous;
    }
  });

  it("sets truncated when the list stops at its maximum", async () => {
    const started = Date.now();
    for (let n = 0; n < 501; n++) {
      await env.CONFIG_DB.prepare(
        "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, status, expires_at) VALUES (?, ?, ?, ?, 'saved', ?)",
      )
        .bind(cid(`c${n}`), RECORDED, started - n, started - n + 1, started + 30 * DAY)
        .run();
    }
    const list = (await (await authed(`/v0/kits/${RECORDED}/calls`)).json()) as { truncated?: boolean; calls: unknown[] };
    expect(list.calls).toHaveLength(500);
    expect(list.truncated).toBe(true);
  });
});

describe("logs", () => {
  it("logs nothing about a call: one content-free capture_read event per download, and no audio, text or call id", async () => {
    await storeCall({ callId: cid("call_logs_00001"), transcript: true });
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    await bytesOf((await authed(`/v0/calls/${cid("call_logs_00001")}/export`)).body);
    await bytesOf((await bulk([cid("call_logs_00001"), cid("call_logs_missing")])).body);
    await (await authed(`/v0/kits/${RECORDED}/calls`)).text();
    expect(lines.length).toBe(2);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.event).toBe("capture_read");
      expect(Object.keys(parsed).every((key) => ["event", "at", "kitId"].includes(key))).toBe(true);
      expect(line).not.toContain(cid("call_logs_00001"));
      expect(line).not.toContain(cid("call_logs_missing"));
      expect(line).not.toContain(SPOKEN);
      expect(line).not.toContain("RIFF");
    }
    const audits = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record WHERE event_name = 'capture_read'").all();
    expect(audits.results.length).toBeGreaterThanOrEqual(2);
  });
});

// Helpers.

/** The capture bucket the suite binds. Both wrangler configs bind CALL_CAPTURE. */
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

async function storeCall(options: {
  callId: string;
  kitId?: string;
  startedAt?: number;
  expiresAt?: number;
  status?: "saved" | "not_saved";
  audio?: boolean;
  audioBytes?: number;
  transcript?: boolean;
  storeCrc?: boolean;
}): Promise<{ audio: Uint8Array; transcript: Uint8Array }> {
  const kitId = options.kitId ?? RECORDED;
  const startedAt = options.startedAt ?? Date.now() - 60_000;
  const audio = wav(options.audioBytes ?? 3_200, options.callId.length);
  const transcript = new TextEncoder().encode(JSON.stringify({ synthetic: true, words: SPOKEN }));
  await env.CONFIG_DB.prepare(
    `INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, duration_ms, status, audio_bytes, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      options.callId,
      kitId,
      startedAt,
      startedAt + 30_000,
      30_000,
      options.status ?? "saved",
      audio.byteLength,
      // Fixed start dates in the past must not make a call already expired, whatever today is.
      options.expiresAt ?? Math.max(startedAt, Date.now()) + 30 * DAY,
    )
    .run();
  if (options.audio !== false) {
    await bucket().put(`calls/${kitId}/${options.callId}/audio.wav`, audio, {
      ...(options.storeCrc ? { customMetadata: { crc32: storedCrc32(audio).toString(16).padStart(8, "0") } } : {}),
    });
  }
  if (options.transcript) await bucket().put(`calls/${kitId}/${options.callId}/transcript.json`, transcript);
  return { audio, transcript };
}

/** A synthetic mono 16 kHz s16le WAV of noise: header plus `pcmBytes` of samples. */
function wav(pcmBytes: number, seed: number): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcmBytes, true);
  out.set(pseudoRandom(pcmBytes, seed), 44);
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

function slowCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function streamOf(bytes: Uint8Array): { body: ReadableStream<Uint8Array>; size: number; crc32: number } {
  return {
    size: bytes.byteLength,
    crc32: crc32(bytes),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.byteLength; i += 1000) controller.enqueue(bytes.slice(i, i + 1000));
        controller.close();
      },
    }),
  };
}

async function bytesOf(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  if (!body) throw new Error("no body");
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * Reads a stored-only zip the way an unzip tool does: from the central directory. Checks every entry's local header,
 * size and CRC-32 (against a bit-by-bit CRC, not the writer's own), and returns name to bytes in archive order.
 */
function readZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.byteLength - 22;
  expect(view.getUint32(eocd, true)).toBe(0x06054b50);
  const count = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  let at = view.getUint32(eocd + 16, true);
  expect(at + centralSize).toBe(eocd);
  const files = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const flags = view.getUint16(at + 8, true);
    expect(view.getUint16(at + 10, true)).toBe(0);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(flags & 0x0800).toBe(0x0800);
    expect(flags & 0x0008).toBe(0);
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    const localNameLength = view.getUint16(local + 26, true);
    const localExtra = view.getUint16(local + 28, true);
    const localName = new TextDecoder().decode(bytes.subarray(local + 30, local + 30 + localNameLength));
    expect(localName).toBe(name);
    const start = local + 30 + localNameLength + localExtra;
    const data = bytes.slice(start, start + size);
    expect(slowCrc32(data), name).toBe(crc);
    expect(view.getUint32(local + 14, true)).toBe(crc);
    expect(view.getUint32(local + 18, true)).toBe(size);
    files.set(name, data);
    at += 46 + nameLength + extra + comment;
  }
  return files;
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

function bulk(callIds: string[]): Promise<Response> {
  return bulkBody({ callIds });
}

function bulkBody(body: unknown): Promise<Response> {
  return post("/v0/calls/export", body);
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
