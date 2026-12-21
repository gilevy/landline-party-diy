// Node tests for the recording export. Fake ids only. Phone numbers in the mask vectors are fictional. No transcript text.
// Imported by node-tests.mjs so `npm run test:scripts` runs it. The filename is not a Vitest pattern.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { childTimeoutMs, crashCleanup, crashSteps, handleUncaught, installSignalHandlers, killLiveChildren, main, onUncaughtException, removePartialFiles, reportFailure, signalStopInstalled, spawnCaptured } from "./export-recordings.mjs";
import {
  EMERGENCY_NUMBERS,
  EMERGENCY_WORDS,
  ExportError,
  PRIVACY_REMINDER,
  RCLONE_TIMEOUT_MS,
  REPO_ROOT,
  WRANGLER_PATH,
  WRANGLER_TIMEOUT_MS,
  assertCallsDir,
  assertDatabaseId,
  assertDownloadArgs,
  assertLocalOutput,
  assertNoSymlinksUnder,
  assertRemote,
  assertSelectOnly,
  assertSupportedPlatform,
  ensurePrivateDir,
  materializeCommand,
  writeFileNoFollow,
  buildGapQuery,
  buildManifestQuery,
  childEnv,
  isInsideRepo,
  maskParty,
  parseCheckReport,
  reconcileGap,
  startedInRange,
  formatGapSummary,
  formatGapLine,
  gapCsv,
  gapEntries,
  includeList,
  listAudioFiles,
  manifestCsv,
  normalizeCaptureRows,
  parseArgs,
  parseBound,
  parseD1Results,
  readCaptureConfig,
  resolveOptions,
  runExport,
  runQuery,
  scrub,
  usage,
  verifyExport,
} from "./export-recordings-lib.mjs";
import { scrub as scrubAtMain } from "./export-recordings-scrub-at-main.mjs";
import { scrub as scrubAt18 } from "./export-recordings-scrub-at-18d26e1.mjs";

const KIT = "kit_fixture_alpha";
const CALL_A = `call_${"a".repeat(32)}`;
const CALL_B = `call_${"b".repeat(32)}`;
const CALL_C = `call_${"c".repeat(32)}`;
const CALL_D = `call_${"d".repeat(32)}`;
const NOW = 1_700_000_000_000;
const MARKER = "fixture-bytes";
const SECRET = "fixture-secret-value";
const FULL_DIGITS = "000000009999";
const DAY = Date.parse("2026-11-01T00:00:00.000Z");

const MANIFEST_SQL =
  "SELECT call_id, kit_id, started_at, ended_at, audio_bytes, status, expires_at FROM call_capture WHERE started_at >= 1000 AND started_at < 2000 AND kit_id = 'kit_fixture_alpha' ORDER BY started_at, call_id LIMIT 20001";
const GAP_SQL =
  "SELECT l.call_id AS call_id, l.kit_id AS kit_id, l.started_at AS started_at, l.ended_at AS ended_at, l.direction AS direction, l.kind AS kind, l.outcome AS outcome, l.other_party AS other_party, c.status AS capture_status, c.expires_at AS capture_expires_at FROM call_log l LEFT JOIN call_capture c ON c.call_id = l.call_id AND c.kit_id = l.kit_id WHERE l.outcome = 'answered' AND l.started_at >= 1000 AND l.started_at < 2000 AND l.kit_id = 'kit_fixture_alpha' ORDER BY l.started_at, l.call_id LIMIT 20001";

function d1(results, meta = {}) {
  return JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false, ...meta } }]);
}

function captureRow(extra) {
  return {
    call_id: CALL_A,
    kit_id: KIT,
    started_at: 10,
    ended_at: 20,
    audio_bytes: 64,
    status: "saved",
    expires_at: NOW + 1000,
    ...extra,
  };
}

function assertDead(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    assert.equal(error.code, "ESRCH");
    return;
  }
  if (process.platform === "linux") {
    let stat = "";
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return;
    }
    assert.match(stat, /\) Z /, stat);
    return;
  }
  assert.fail(`pid ${pid} is still running`);
}

function thrown(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail("expected a throw");
}

function refuses(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof ExportError);
    assert.equal(error.code, code);
    assert.equal(error.message.includes("DROP"), false);
    assert.equal(error.message.includes(SECRET), false);
    assert.equal(error.message.includes(FULL_DIGITS), false);
    return true;
  });
}

describe("SELECT-only guard", () => {
  it("keeps the two hard-coded queries and rejects anything else", () => {
    assert.equal(buildManifestQuery({}), "SELECT call_id, kit_id, started_at, ended_at, audio_bytes, status, expires_at FROM call_capture ORDER BY started_at, call_id LIMIT 20001");
    assert.equal(buildManifestQuery({ since: 1000, until: 2000, kit: KIT }), MANIFEST_SQL);
    assert.equal(buildGapQuery({ since: 1000, until: 2000, kit: KIT }), GAP_SQL);
    assert.equal(assertSelectOnly(MANIFEST_SQL), MANIFEST_SQL);
    assert.equal(assertSelectOnly(GAP_SQL), GAP_SQL);
    assert.equal(MANIFEST_SQL.includes(";"), false);
    assert.equal(GAP_SQL.includes(";"), false);
    assert.equal(assertSelectOnly("SELECT 'a;b' FROM call_capture"), "SELECT 'a;b' FROM call_capture");
    assert.equal(assertSelectOnly("SELECT 1 FROM call_capture WHERE status = 'drop'"), "SELECT 1 FROM call_capture WHERE status = 'drop'");
    for (const sql of [
      "",
      "INSERT INTO call_capture (call_id) VALUES ('x')",
      "UPDATE call_capture SET status = 'saved'",
      "DELETE FROM call_log",
      "SELECT 1; DROP TABLE call_capture",
      "SELECT 1 FROM call_capture; SELECT 1 FROM call_log",
      "SELECT 1 /* DROP TABLE call_capture */",
      "SELECT 1 -- DROP TABLE call_capture",
      "WITH c AS (SELECT 1) SELECT * FROM c",
      "SELECT 1 UNION SELECT 2",
      "DROP TABLE call_capture",
    ]) {
      refuses(() => assertSelectOnly(sql), "sql_refused");
    }
    refuses(() => assertSelectOnly("SELECT 1 FROM call_capture WHERE status = drop"), "sql_refused");
    refuses(() => buildManifestQuery({ kit: "kit_fixture_alpha; DROP TABLE call_log" }), "bad_args");
    refuses(() => buildManifestQuery({ since: "1; DROP TABLE call_log" }), "bad_time");
    const quoted = buildManifestQuery({ kit: "kit_drop" });
    assert.match(quoted, /kit_id = 'kit_drop'/);
    assert.equal(assertSelectOnly(quoted), quoted);
  });

  it("refuses operator SQL and credential flags", () => {
    refuses(() => parseArgs(["--command", "DROP TABLE call_log"]), "bad_args");
    refuses(() => parseArgs(["--sql", "SELECT * FROM call_log"]), "bad_args");
    refuses(() => parseArgs(["--local"]), "bad_args");
    refuses(() => parseArgs(["--file", "export.sql"]), "bad_args");
    refuses(() => parseArgs(["--secret-access-key", SECRET]), "bad_args");
    refuses(() => parseArgs(["--token", SECRET]), "bad_args");
    refuses(() => parseArgs(["--upload"]), "bad_args");
    refuses(() => parseArgs(["--out", "/tmp/yy-export", "--remote", "r2calls:bucket", "--mystery"]), "bad_args");
    const parsed = parseArgs([
      "--out",
      "/tmp/yy-export",
      "--remote",
      "r2calls:yada-diy-test-calls",
      "--kit",
      KIT,
      "--since",
      "2026-11-01",
      "--until",
      "2026-11-01T00:00:00Z",
      "--dry-run",
    ]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.kit, KIT);
    assert.equal(parsed.since, DAY);
    assert.equal(parsed.until, Date.parse("2026-11-01T00:00:00Z"));
    assert.equal(parseBound("1700000000000"), 1_700_000_000_000);
    refuses(() => parseBound("1700000000"), "bad_time");
    refuses(() => parseBound("2026-11-01T00:00:00"), "bad_time");
    refuses(() => parseBound("2026-11-31"), "bad_time");
    refuses(() => parseBound("2026-02-30"), "bad_time");
    refuses(() => parseBound("2026-02-29"), "bad_time");
    refuses(() => parseBound("2026-11-01T00:00:00z"), "bad_time");
    refuses(() => parseBound("2026-11-01t00:00:00Z"), "bad_time");
    refuses(() => parseBound("November 1, 2026"), "bad_time");
    refuses(() => parseBound("2026-11-01T00:00:00+00:00"), "bad_time");
    assert.equal(parseBound("2024-02-29"), Date.parse("2024-02-29T00:00:00.000Z"));
    assert.equal(parseBound("2026-11-01"), DAY);
    refuses(() => parseArgs(["--since", "1700000000000", "--since", "1700000000001"]), "bad_args");
    refuses(() => parseArgs(["--dry-run", "--dry-run"]), "bad_args");
    refuses(() => parseArgs(["-c", "a", "--config", "b"]), "bad_args");
  });
});

describe("manifest parsing and include list", () => {
  it("reads a wrangler JSON result and drops fields the manifest does not publish", () => {
    const stdout = `remote log line\n${d1([
      { ...captureRow(), transcript: MARKER, other_party: FULL_DIGITS },
      captureRow({ call_id: CALL_B, started_at: 30, ended_at: null, audio_bytes: null, status: "not_saved" }),
    ])}\ntrailing`;
    const calls = normalizeCaptureRows(parseD1Results(stdout));
    assert.deepEqual(
      calls.map((call) => call.call_id),
      [CALL_A, CALL_B],
    );
    assert.equal(JSON.stringify(calls).includes(MARKER), false);
    assert.equal(JSON.stringify(calls).includes(FULL_DIGITS), false);
    assert.equal(JSON.stringify(calls).includes("other_party"), false);
    const csv = manifestCsv(calls);
    assert.equal(csv.split("\n")[0], "call_id,kit_id,started_at,ended_at,audio_bytes,status,expires_at");
    assert.match(csv, new RegExp(`^${CALL_B},${KIT},30,,,not_saved,`, "m"));
    assert.deepEqual(includeList(calls), [`calls/${KIT}/${CALL_A}/audio.wav`, `calls/${KIT}/${CALL_A}/transcript.json`]);
    refuses(() => normalizeCaptureRows([captureRow(), captureRow()]), "bad_row");
    refuses(() => normalizeCaptureRows([captureRow({ call_id: "call_not_real" })]), "bad_row");
  });

  it("refuses a D1 result that wrote rows or was not one SELECT", () => {
    refuses(() => parseD1Results(d1([], { rows_written: 1 })), "d1_refused");
    refuses(() => parseD1Results(d1([], { rows_written: "2" })), "d1_refused");
    refuses(() => parseD1Results(d1([], { changed_db: true })), "d1_refused");
    refuses(() => parseD1Results(JSON.stringify([{ success: false, results: [] }])), "d1_refused");
    refuses(
      () => parseD1Results(JSON.stringify([{ success: true, results: [] }, { success: true, results: [] }])),
      "d1_refused",
    );
    assert.deepEqual(parseD1Results(d1([])), []);
  });

  it("orders saved keys and skips every other status", () => {
    const calls = normalizeCaptureRows([
      captureRow({ call_id: CALL_B, started_at: 5, status: "recording", audio_bytes: null }),
      captureRow({ call_id: CALL_C, started_at: 15, status: "not_saved", audio_bytes: null }),
      captureRow({ started_at: 25 }),
    ]);
    assert.deepEqual(includeList(calls), [`calls/${KIT}/${CALL_A}/audio.wav`, `calls/${KIT}/${CALL_A}/transcript.json`]);
  });
});

describe("size and count verification", () => {
  const saved = [captureRow(), captureRow({ call_id: CALL_B, started_at: 30, audio_bytes: 32, expires_at: NOW - 1 })];

  it("passes when every saved audio.wav is present at the manifest size", () => {
    const files = [
      { path: `calls/${KIT}/${CALL_A}/audio.wav`, bytes: 64 },
      { path: `calls/${KIT}/${CALL_B}/audio.wav`, bytes: 32 },
    ];
    const report = verifyExport(saved, files, NOW);
    assert.equal(report.ok, true);
    assert.equal(report.saved, 2);
    assert.equal(report.audio_files, 2);
  });

  it("lists a missing file, a size mismatch, and an extra file", () => {
    const missing = verifyExport(saved, [{ path: `calls/${KIT}/${CALL_A}/audio.wav`, bytes: 64 }], NOW);
    assert.equal(missing.ok, false);
    assert.equal(missing.saved, 2);
    assert.equal(missing.audio_files, 1);
    assert.equal(missing.missing[0].call_id, CALL_B);
    assert.equal(missing.missing[0].reason, "expired");

    const mismatched = verifyExport([captureRow()], [{ path: `calls/${KIT}/${CALL_A}/audio.wav`, bytes: 63 }], NOW);
    assert.equal(mismatched.ok, false);
    assert.deepEqual(mismatched.mismatched, [
      {
        call_id: CALL_A,
        kit_id: KIT,
        key: `calls/${KIT}/${CALL_A}/audio.wav`,
        expected_bytes: 64,
        actual_bytes: 63,
      },
    ]);

    const futureMissing = verifyExport([captureRow()], [], NOW);
    assert.equal(futureMissing.missing[0].reason, "missing");

    const extra = verifyExport(
      [captureRow()],
      [
        { path: `calls/${KIT}/${CALL_A}/audio.wav`, bytes: 64 },
        { path: `calls/${KIT}/${CALL_C}/audio.wav`, bytes: 1 },
      ],
      NOW,
    );
    assert.equal(extra.ok, false);
    assert.deepEqual(extra.unexpected, [`calls/${KIT}/${CALL_C}/audio.wav`]);
    assert.equal(JSON.stringify(extra).includes(MARKER), false);
  });

  it("counts regular audio.wav files and does not read a sidecar", () => {
    const root = mkdtempSync(join(tmpdir(), "yy-export-walk-"));
    try {
      const dir = join(root, "calls", KIT, CALL_A);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "audio.wav"), Buffer.alloc(64));
      writeFileSync(join(dir, "transcript.json"), MARKER);
      const linked = join(root, "calls", KIT, CALL_B);
      mkdirSync(linked, { recursive: true });
      symlinkSync(join(dir, "audio.wav"), join(linked, "audio.wav"));
      const files = listAudioFiles(root);
      assert.deepEqual(files, [{ path: `calls/${KIT}/${CALL_A}/audio.wav`, bytes: 64 }]);
      assert.equal(JSON.stringify(files).includes(MARKER), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("gap report", () => {
  it("classifies missing, not_saved, recording, and expired, and keeps only the last 4 digits", () => {
    const entries = gapEntries(
      [
        {
          call_id: CALL_A,
          kit_id: KIT,
          started_at: 40,
          ended_at: 50,
          direction: "out",
          kind: "phone",
          outcome: "answered",
          other_party: "Should Not List",
          capture_status: "saved",
          capture_expires_at: NOW + 1000,
        },
        {
          call_id: CALL_B,
          kit_id: KIT,
          started_at: 10,
          ended_at: 20,
          direction: "in",
          kind: "phone",
          outcome: "answered",
          other_party: FULL_DIGITS,
          capture_status: null,
          capture_expires_at: null,
        },
        {
          call_id: CALL_C,
          kit_id: KIT,
          started_at: 20,
          ended_at: 30,
          direction: "in",
          kind: "ai",
          outcome: "answered",
          other_party: "Fixture Contact",
          capture_status: "not_saved",
          capture_expires_at: NOW + 1000,
        },
        {
          call_id: CALL_D,
          kit_id: KIT,
          started_at: 30,
          ended_at: 35,
          direction: "out",
          kind: "in_network",
          outcome: "answered",
          other_party: "=Fixture\nName",
          capture_status: "recording",
          capture_expires_at: NOW + 1000,
        },
        {
          call_id: `call_${"e".repeat(32)}`,
          kit_id: KIT,
          started_at: 50,
          ended_at: 60,
          direction: "in",
          kind: "phone",
          outcome: "answered",
          other_party: "Room 00000",
          capture_status: "saved",
          capture_expires_at: NOW,
        },
      ],
      NOW,
    );
    assert.deepEqual(
      entries.map((entry) => entry.capture_status),
      ["missing", "not_saved", "recording", "saved_past_expiry"],
    );
    const published = `${JSON.stringify(entries)}\n${gapCsv(entries)}\n${entries.map(formatGapLine).join("\n")}`;
    assert.equal(published.includes(FULL_DIGITS), false);
    assert.equal(published.includes("00000"), false);
    assert.match(published, /9999/);
    assert.match(published, /Fixture Contact/);
    assert.equal(published.includes("Should Not List"), false);
    assert.match(gapCsv(entries), /'=FixtureName/);
    assert.equal(published.includes("\nName"), false);
    assert.equal(published.includes("Room"), false);
    assert.equal(entries.find((entry) => entry.capture_status === "saved_past_expiry").other_party, "0000");
    refuses(
      () =>
        gapEntries(
          [
            {
              call_id: CALL_A,
              kit_id: KIT,
              started_at: 1,
              ended_at: 2,
              direction: "in",
              kind: "phone",
              outcome: "missed",
              other_party: null,
              capture_status: null,
              capture_expires_at: null,
            },
          ],
          NOW,
        ),
      "bad_row",
    );
  });
});

describe("export run", () => {
  const root = mkdtempSync(join(tmpdir(), "yy-export-run-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("reads the test wrangler config and refuses an output path inside the checkout", () => {
    const capture = readCaptureConfig(new URL("../wrangler.test.jsonc", import.meta.url));
    assert.equal(capture.databaseName, "yada-diy-test-config");
    assert.equal(capture.bucketName, "yada-diy-test-calls");
    assert.equal(capture.databaseId, "REPLACE_WITH_TEST_D1_DATABASE_ID");
    refuses(() => assertLocalOutput(join(REPO_ROOT, "worker", "tmp-export")), "bad_args");
    const link = join(root, "into-repo");
    symlinkSync(REPO_ROOT, link);
    refuses(() => assertLocalOutput(join(link, "exported")), "bad_args");
    assert.equal(assertRemote("r2calls:yada-diy-test-calls/"), "r2calls:yada-diy-test-calls");
    refuses(() => assertRemote("/tmp/local"), "bad_args");
    refuses(() => assertRemote("r2calls:bucket?X=1"), "bad_args");
    refuses(() => assertDownloadArgs(["copy", root, "r2calls:yada-diy-test-calls"], "r2calls:yada-diy-test-calls", root), "upload_refused");
    const resolved = resolveOptions(
      parseArgs(["--out", root, "--remote", "r2calls:yada-diy-test-calls", "--since", "2026-11-01", "--dry-run", "--force"]),
      { now: NOW },
    );
    assert.equal(resolved.databaseName, "yada-diy-test-config");
    assert.equal(resolved.dryRun, true);
  });

  it("prints the queries and rclone commands without creating the directory or spawning", async () => {
    const out = join(root, "dry-run-absent");
    const result = await runExport(
      {
        dryRun: true,
        configPath: "/fixture/wrangler.test.jsonc",
        out,
        remote: "r2calls:yada-diy-test-calls",
        since: DAY,
        until: DAY + 86_400_000 - 1,
        kit: KIT,
        databaseName: "yada-diy-test-config",
        bucketName: "yada-diy-test-calls",
        includeFile: join(out, "include.txt"),
        wranglerPath: "/fixture/wrangler.js",
        now: NOW,
      },
      {
        spawn: async () => {
          throw new Error("spawned");
        },
      },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(statSync(root).isDirectory(), true);
    assert.throws(() => statSync(out));
    assert.match(result.text, /SELECT call_id, kit_id, started_at, ended_at, audio_bytes, status, expires_at/);
    assert.match(result.text, /LEFT JOIN call_capture/);
    assert.match(result.text, /outcome = 'answered'/);
    assert.match(result.text, /encrypted disk/);
    const copyLine = result.text.split("\n").find((line) => line.includes(" rclone copy ") || line.startsWith("rclone copy "));
    assert.ok(copyLine);
    const remoteAt = copyLine.indexOf("r2calls:yada-diy-test-calls");
    const destAt = copyLine.indexOf(out);
    assert.ok(remoteAt > 0 && destAt > remoteAt);
    assert.equal(result.text.includes("rclone sync"), false);
    assert.match(result.text, /started_at >= since AND started_at < until/);
    assert.equal(result.text.includes("--yes"), false);
    assert.equal(result.text.includes("--database-id selects a database by id"), false);
    const noted = await runExport(
      {
        dryRun: true,
        configPath: "/fixture/wrangler.test.jsonc",
        out,
        remote: "r2calls:yada-diy-test-calls",
        since: DAY,
        until: DAY + 86_400_000 - 1,
        kit: KIT,
        databaseName: "yada-diy-test-config",
        databaseArg: "11111111-1111-4111-8111-111111111111",
        bucketName: "yada-diy-test-calls",
        includeFile: join(out, "include.txt"),
        now: NOW,
      },
      { spawn: async () => { throw new Error("spawned"); } },
    );
    assert.match(noted.text, /--database-id selects a database by id and requires --allow-config/);
    assert.match(usage(), /--database-id <uuid> +D1 id; requires --allow-config/);
    assert.equal(result.text.includes("--partial-suffix"), false);
    refuses(() => assertRemote("r2calls:other-bucket", "yada-diy-test-calls"), "bad_args");
    refuses(() => assertRemote("r2calls:", "yada-diy-test-calls"), "bad_args");
    assert.equal(result.text.includes("rclone move"), false);
    assert.match(result.text, /--remote/);
    assert.equal(result.text.includes("--local"), false);
    assert.equal(result.text.includes(SECRET), false);
    assert.equal(scrub(`secret_access_key=${SECRET}`).includes(SECRET), false);
    assert.equal(scrub(`AWS_SECRET_ACCESS_KEY=${SECRET}`).includes(SECRET), false);
  });

  it("writes the manifest, copies saved objects, and masks the gap report", async () => {
    const out = join(root, "saved");
    const calls = [];
    const io = ioFor(out, calls, {
      manifest: [
        { ...captureRow(), transcript: MARKER, other_party: FULL_DIGITS },
        captureRow({ call_id: CALL_B, started_at: 30, audio_bytes: null, status: "not_saved" }),
      ],
      gap: [
        {
          call_id: CALL_A,
          kit_id: KIT,
          started_at: 10,
          ended_at: 20,
          direction: "out",
          kind: "phone",
          outcome: "answered",
          other_party: "Fixture Contact",
          capture_status: "saved",
          capture_expires_at: NOW + 1000,
        },
        {
          call_id: CALL_B,
          kit_id: KIT,
          started_at: 30,
          ended_at: 40,
          direction: "in",
          kind: "phone",
          outcome: "answered",
          other_party: FULL_DIGITS,
          capture_status: "not_saved",
          capture_expires_at: NOW + 1000,
        },
      ],
      bytes: 64,
      checkCode: 0,
    });
    const result = await runExport(runOptions(out), io);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(calls.map(commandName), ["d1", "d1", "copy", "check"]);
    assert.equal(calls[2].args[1], "r2calls:yada-diy-test-calls");
    assert.equal(calls[2].args[2], out);
    assert.equal(calls[2].args.includes("--size-only"), true);
    assert.equal(calls[3].args[0], "check");
    assert.equal(calls[3].args.includes("--one-way"), true);
    assert.equal(calls[3].args.includes("--combined"), true);
    const include = readFileSync(join(out, "include.txt"), "utf8");
    assert.equal(include, `calls/${KIT}/${CALL_A}/audio.wav\ncalls/${KIT}/${CALL_A}/transcript.json\n`);
    assert.equal(include.includes("*"), false);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.calls.length, 2);
    assert.equal(JSON.stringify(manifest).includes(MARKER), false);
    assert.equal(JSON.stringify(manifest).includes(FULL_DIGITS), false);
    const gap = readFileSync(join(out, "gap-report.json"), "utf8");
    assert.match(gap, /9999/);
    assert.match(gap, /not_saved/);
    assert.equal(gap.includes(FULL_DIGITS), false);
    assert.equal(gap.includes(CALL_A), false);
    const verify = JSON.parse(readFileSync(join(out, "verify-report.json"), "utf8"));
    assert.equal(verify.ok, true);
    assert.equal(verify.saved, 1);
    assert.equal(verify.audio_files, 1);
    const published = `${result.text}\n${gap}\n${readFileSync(join(out, "manifest.csv"), "utf8")}`;
    assert.equal(published.includes(MARKER), false);
    assert.equal(published.includes(SECRET), false);
    assert.match(result.text, /encrypted disk/);
  });

  it("exits non-zero on a size mismatch, a failed check, a write, and skips rclone when nothing was saved", async () => {
    const mismatchOut = join(root, "mismatch");
    const mismatch = await runExport(
      runOptions(mismatchOut),
      ioFor(mismatchOut, [], { manifest: [captureRow()], gap: [], bytes: 63, checkCode: 0 }),
    );
    assert.equal(mismatch.exitCode, 1);
    assert.match(mismatch.text, new RegExp(`mismatched ${CALL_A}`));
    assert.equal(mismatch.text.includes(MARKER), false);

    const checkOut = join(root, "check");
    const checked = await runExport(
      runOptions(checkOut),
      ioFor(checkOut, [], { manifest: [captureRow()], gap: [], bytes: 64, checkCode: 1 }),
    );
    assert.equal(checked.exitCode, 1);
    const checkReport = JSON.parse(readFileSync(join(checkOut, "verify-report.json"), "utf8"));
    assert.equal(checkReport.rclone_check, 1);
    assert.equal(checkReport.ok, false);

    const wrote = [];
    await assert.rejects(
      () =>
        runExport(
          runOptions(join(root, "wrote")),
          ioFor(join(root, "wrote"), wrote, { manifest: [captureRow()], gap: [], bytes: 64, checkCode: 0, rowsWritten: 1 }),
        ),
      (error) => error instanceof ExportError && error.code === "d1_refused",
    );
    assert.deepEqual(wrote.map(commandName), ["d1"]);

    const emptyOut = join(root, "empty");
    const emptyCalls = [];
    const empty = await runExport(
      runOptions(emptyOut),
      ioFor(emptyOut, emptyCalls, {
        manifest: [captureRow({ status: "not_saved", audio_bytes: null })],
        gap: [],
        bytes: 0,
        checkCode: 0,
      }),
    );
    assert.equal(empty.exitCode, 0);
    assert.deepEqual(emptyCalls.map(commandName), ["d1", "d1"]);
    assert.match(empty.text, /rclone was not run/);
  });
});

function runOptions(out) {
  return {
    dryRun: false,
    configPath: "/fixture/wrangler.test.jsonc",
    out,
    remote: "r2calls:yada-diy-test-calls",
    since: null,
    until: null,
    kit: null,
    databaseName: "yada-diy-test-config",
    bucketName: "yada-diy-test-calls",
    includeFile: join(out, "include.txt"),
    wranglerPath: "/fixture/wrangler.js",
    allowGlobalWrangler: true,
    now: NOW,
  };
}

function commandName(spec) {
  return spec.command === "rclone" ? spec.args[0] : "d1";
}

function ioFor(out, calls, spec) {
  return {
    mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
    writeFile: (file, text) => writeFileSync(file, text, { mode: 0o600 }),
    spawn: async (command) => {
      calls.push(command);
      const sql = command.args.includes("--command") ? command.args[command.args.indexOf("--command") + 1] : "";
      if (sql) assertSelectOnly(sql);
      if (command.command === "wrangler" && sql.startsWith("SELECT call_id, kit_id")) {
        return { code: 0, stdout: d1(spec.manifest, { rows_written: spec.rowsWritten ?? 0 }), stderr: "" };
      }
      if (command.command === "wrangler" && sql.includes("FROM call_log")) {
        return { code: 0, stdout: d1(spec.gap), stderr: "" };
      }
      if (command.command === "rclone" && command.args[0] === "copy") {
        assert.equal(command.args[1].includes(":"), true);
        assert.equal(command.args[2], out);
        const dir = join(out, "calls", KIT, CALL_A);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "audio.wav"), Buffer.alloc(spec.bytes));
        writeFileSync(join(dir, "transcript.json"), MARKER);
        return { code: spec.copyCode ?? 0, stdout: "", stderr: "" };
      }
      if (command.command === "rclone" && command.args[0] === "check") {
        return { code: spec.checkCode, stdout: "", stderr: `secret_access_key=${SECRET}` };
      }
      throw new Error("unexpected command");
    },
  };
}

describe("review guards", () => {
  const root = mkdtempSync(join(tmpdir(), "yy-export-review-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("partitions adjacent started_at windows on the shared bound", () => {
    assert.equal(startedInRange(1000, 1000, 2000), true);
    assert.equal(startedInRange(1999, 1000, 2000), true);
    assert.equal(startedInRange(2000, 1000, 2000), false);
    assert.equal(startedInRange(2000, 2000, 3000), true);
    assert.equal(startedInRange(2999, 2000, 3000), true);
    const first = buildManifestQuery({ since: 1000, until: 2000 });
    const second = buildManifestQuery({ since: 2000, until: 3000 });
    const gap = buildGapQuery({ since: 1000, until: 2000 });
    assert.match(first, /started_at >= 1000 AND started_at < 2000/);
    assert.match(second, /started_at >= 2000 AND started_at < 3000/);
    assert.match(gap, /l\.started_at >= 1000 AND l\.started_at < 2000/);
    assert.match(gap, /c\.call_id = l\.call_id AND c\.kit_id = l\.kit_id/);
    assert.match(first, /LIMIT 20001/);
    assert.match(gap, /LIMIT 20001/);
    for (const started of [1000, 1999, 2000, 2999]) {
      const hits = [startedInRange(started, 1000, 2000), startedInRange(started, 2000, 3000)].filter(Boolean);
      assert.equal(hits.length, 1);
    }
  });

  it("keeps a verified past-expiry recording out of the without-recording count", () => {
    const row = {
      call_id: CALL_A,
      kit_id: KIT,
      started_at: 10,
      ended_at: 20,
      direction: "in",
      kind: "phone",
      outcome: "answered",
      other_party: "Fixture Contact",
      capture_status: "saved",
      capture_expires_at: NOW,
    };
    const entries = gapEntries([row], NOW);
    const savedIds = new Set([CALL_A]);
    assert.equal(entries[0].capture_status, "saved_past_expiry");
    assert.equal(reconcileGap(entries, { missing: [], mismatched: [] }, { savedIds, transferOk: true })[0].capture_status, "saved_past_expiry");
    assert.equal(reconcileGap(entries, { missing: [{ call_id: CALL_A }], mismatched: [] }, { savedIds, transferOk: true })[0].capture_status, "expired");
    assert.equal(reconcileGap(entries, { missing: [], mismatched: [] }, { savedIds: new Set(), transferOk: true })[0].capture_status, "unverified");
    assert.match(formatGapSummary(reconcileGap(entries, { missing: [], mismatched: [] }, { savedIds, transferOk: true })), /saved_past_expiry 1/);
  });

  it("redacts bearer tokens, long secrets, AWS4 fields, and credential names", () => {
    const call = `call_${"a".repeat(32)}`;
    const hex = "b".repeat(32);
    const base64 = `${"A".repeat(29)}1-_`;
    const samples = [
      `Bearer ${SECRET}`,
      `X-Amz-Credential=AKIAIOSFODNN7EXAMPLE/20261119/auto/s3/aws4_request`,
      `X-Amz-Signature=${"c".repeat(64)}`,
      `{"secretAccessKey":"${SECRET}"}`,
      `--s3-secret-access-key ${SECRET}`,
      `CLOUDFLARE_API_KEY=${SECRET}`,
      `CLOUDFLARE_API_TOKEN=${SECRET}`,
      `password=${SECRET}`,
      `Authorization: Basic dXNlcjpwYXNz`,
      `Cookie: session=${SECRET}`,
      hex,
      base64,
    ];
    for (const sample of samples) {
      const cleaned = scrub(sample);
      assert.equal(cleaned.includes(SECRET), false, sample);
      assert.equal(cleaned.includes("AKIAIOSFODNN7EXAMPLE"), false);
      assert.equal(cleaned.includes("c".repeat(64)), false);
    }
    const kept = scrub(`${call} ${PRIVACY_REMINDER}`);
    assert.ok(kept.includes(call));
    assert.match(kept, /Revoke the read-only R2/);
    assert.equal(scrub(hex).includes(hex), false);
    assert.equal(scrub(base64).includes(base64), false);
    assert.equal(scrub("tokenizer monkey donkey keyboard: yes").includes("yes"), false);
    assert.match(scrub("NOTICE: Local file system at /Users/someone/Documents/Exports/recordings:"), /\/Users\/someone\/Documents\/Exports\/recordings:/);
    const pathed = scrub(`calls/kit_fixture_alpha/${call}`);
    assert.match(pathed, /calls\/kit_fixture_alpha\//);
    assert.ok(pathed.includes(call));
    assert.equal(scrub("b".repeat(40)).includes("b".repeat(40)), false);
  });

  it("masks the way the worker does, including format characters, other digits, and emergencies", () => {
    assert.equal(maskParty("Fixture\u202eName"), "FixtureName");
    assert.equal(maskParty("\u0661\u0662\u0663\u0664\u0665"), "2345");
    assert.equal(maskParty("\u0669\u0661\u0661"), null);
    assert.equal(maskParty("911"), null);
    assert.equal(maskParty("police"), null);
    assert.equal(maskParty("Fixture Contact"), "Fixture Contact");
    assert.equal(maskParty(FULL_DIGITS), "9999");
    const vectors = JSON.parse(readFileSync(new URL("./mask-party-vectors.json", import.meta.url), "utf8"));
    for (const vector of vectors) assert.equal(maskParty(vector.input), vector.expected, vector.input);
  });

  it("reads the last JSON value and ignores a wrangler banner", () => {
    const noisy = `Executing on remote database fixture:\n{"noise":true}\n${d1([captureRow()])}\nupdate available 1.2.3\n`;
    const rows = parseD1Results(noisy);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].call_id, CALL_A);
    assert.deepEqual(parseCheckReport("= keep\n* calls/a/audio.wav\n- calls/b/audio.wav\n+ gone\n"), [
      "calls/a/audio.wav",
      "calls/b/audio.wav",
    ]);
  });

  it("refuses another config, another bucket, a dangling link, a linked calls dir, and a used directory", () => {
    const other = join(root, "other.jsonc");
    writeFileSync(other, readFileSync(new URL("../wrangler.test.jsonc", import.meta.url), "utf8").replaceAll("yada-diy-test-calls", "other-bucket"));
    const fresh = join(root, "fresh-out");
    refuses(
      () => resolveOptions(parseArgs(["--out", fresh, "--remote", "r2calls:yada-diy-test-calls", "-c", other])),
      "bad_config",
    );
    refuses(
      () => resolveOptions(parseArgs(["--out", fresh, "--remote", "r2calls:yada-diy-test-calls", "-c", other, "--allow-config"])),
      "bad_args",
    );
    const dbId = "11111111-1111-4111-8111-111111111111";
    refuses(
      () => resolveOptions(parseArgs(["--out", fresh, "--remote", "r2calls:yada-diy-test-calls", "--database-id", dbId])),
      "bad_config",
    );
    const allowed = resolveOptions(
      parseArgs(["--out", fresh, "--remote", "r2calls:other-bucket", "-c", other, "--allow-config", "--database-id", dbId]),
    );
    assert.equal(allowed.bucketName, "other-bucket");
    const dangling = join(root, "dangling");
    symlinkSync(join(root, "missing-target"), dangling);
    refuses(() => assertLocalOutput(dangling), "bad_args");
    const linked = join(root, "linked-calls");
    mkdirSync(linked);
    symlinkSync(root, join(linked, "calls"));
    refuses(() => assertCallsDir(linked), "bad_args");
    const filled = join(root, "filled");
    mkdirSync(filled);
    writeFileSync(join(filled, "note.txt"), "x");
    refuses(() => resolveOptions(parseArgs(["--out", filled, "--remote", "r2calls:yada-diy-test-calls"])), "bad_args");
    assert.equal(
      resolveOptions(parseArgs(["--out", filled, "--remote", "r2calls:yada-diy-test-calls", "--force", "--allow-config", "--database-id", "11111111-1111-4111-8111-111111111111"])).force,
      true,
    );
    assert.equal(isInsideRepo("/TMP/Repo/out", "/tmp/repo", "darwin"), true);
    assert.equal(isInsideRepo("/TMP/Repo/out", "/tmp/repo", "win32"), true);
    assert.equal(isInsideRepo("/TMP/Repo/out", "/tmp/repo", "linux"), false);
  });

  it("passes only the allowlisted environment", () => {
    const wranglerEnv = childEnv(
      { PATH: "/usr/bin", HOME: "/tmp/yy-home", UNRELATED_SECRET: SECRET, CLOUDFLARE_API_TOKEN: "cf-token", RCLONE_VERBOSE: "1", HTTPS_PROXY: "http://proxy.example" },
      { role: "wrangler" },
    );
    assert.equal(wranglerEnv.UNRELATED_SECRET, undefined);
    assert.equal(wranglerEnv.RCLONE_VERBOSE, undefined);
    assert.equal(wranglerEnv.CLOUDFLARE_API_TOKEN, "cf-token");
    assert.equal(wranglerEnv.HTTPS_PROXY, "http://proxy.example");
    assert.equal(wranglerEnv.HOME, "/tmp/yy-home");
    const rcloneEnv = childEnv(
      {
        PATH: "/usr/bin",
        HOME: "/tmp/yy-home",
        RCLONE_CONFIG: "/tmp/rclone.conf",
        RCLONE_CONFIG_R2CALLS_SECRET_ACCESS_KEY: SECRET,
        RCLONE_VERBOSE: "1",
        CLOUDFLARE_API_TOKEN: "cf-token",
        AWS_ACCESS_KEY_ID: "akia-fixture",
      },
      { role: "rclone" },
    );
    assert.equal(rcloneEnv.RCLONE_CONFIG, "/tmp/rclone.conf");
    assert.equal(rcloneEnv.RCLONE_CONFIG_R2CALLS_SECRET_ACCESS_KEY, SECRET);
    assert.equal(rcloneEnv.RCLONE_VERBOSE, undefined);
    assert.equal(rcloneEnv.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(rcloneEnv.AWS_ACCESS_KEY_ID, "akia-fixture");
    assert.equal(rcloneEnv.RCLONE_LOG_LEVEL, "NOTICE");
  });

  it("exits 0 on an empty manifest and re-downloads a hash mismatch", async () => {
    const emptyOut = join(root, "empty-manifest");
    const emptyCalls = [];
    const empty = await runExport(runOptions(emptyOut), ioFor(emptyOut, emptyCalls, { manifest: [], gap: [], bytes: 0, checkCode: 0 }));
    assert.equal(empty.exitCode, 0);
    assert.match(empty.text, /manifest 0 calls, 0 saved\. Nothing to download\./);
    assert.match(empty.text, /rclone was not run/);
    assert.deepEqual(emptyCalls.map(commandName), ["d1", "d1"]);

    const redoOut = join(root, "redo");
    const redoCalls = [];
    let checks = 0;
    const io = ioFor(redoOut, redoCalls, { manifest: [captureRow()], gap: [], bytes: 64, checkCode: 0 });
    const original = io.spawn;
    io.spawn = async (command) => {
      if (command.command === "rclone" && command.args[0] === "check") {
        checks += 1;
        if (checks === 1) {
          redoCalls.push(command);
          return { code: 1, stdout: `* /etc/passwd\n* calls/${KIT}/${CALL_A}/audio.wav\n`, stderr: "" };
        }
      }
      return original(command);
    };
    const redone = await runExport(runOptions(redoOut), io);
    assert.equal(redone.exitCode, 0);
    assert.match(redone.text, /recovered files/);
    const redownload = readFileSync(join(redoOut, "redownload.txt"), "utf8");
    assert.match(redownload, new RegExp(`calls/${KIT}/${CALL_A}/audio\\.wav`));
    assert.equal(redownload.includes("/etc/passwd"), false);
    assert.equal(JSON.parse(readFileSync(join(redoOut, "verify-report.json"), "utf8")).recovered, true);
    assert.equal(redoCalls.filter((spec) => spec.args[0] === "copy" && spec.args.includes("--ignore-times")).length, 1);
    assert.equal(checks, 2);
  });

  it("runs main and spawnCaptured against stub wrangler and rclone, and times out a stuck child", async () => {
    const bin = join(root, "bin");
    const out = join(root, "e2e-out");
    mkdirSync(bin);
    const call = CALL_A;
    writeFileSync(
      join(bin, "wrangler"),
      `#!/usr/bin/env node
import { argv } from "node:process";
const args = argv.slice(2);
if (process.env.UNRELATED_SECRET) process.exit(3);
const sql = args[args.indexOf("--command") + 1] ?? "";
const body = (results) => JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false } }]);
if (sql.includes("call_log")) process.stdout.write(body([]));
else process.stdout.write(body([{ call_id: ${JSON.stringify(call)}, kit_id: ${JSON.stringify(KIT)}, started_at: 10, ended_at: 20, audio_bytes: 64, status: "saved", expires_at: 9000000000000 }]));
`,
    );
    writeFileSync(
      join(bin, "rclone"),
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (process.env.UNRELATED_SECRET) process.exit(3);
if (args[0] === "copy") {
  const dir = join(args[2], "calls", ${JSON.stringify(KIT)}, ${JSON.stringify(call)});
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "audio.wav"), Buffer.alloc(64));
  process.exit(0);
}
if (args[0] === "check") {
  process.stdout.write("= calls/${KIT}/${call}/audio.wav\\n");
  process.exit(0);
}
process.exit(1);
`,
    );
    chmodSync(join(bin, "wrangler"), 0o755);
    chmodSync(join(bin, "rclone"), 0o755);
    const savedPath = process.env.PATH;
    process.env.UNRELATED_SECRET = SECRET;
    process.env.PATH = [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":");
    const stdout = [];
    const stderr = [];
    const writeOut = process.stdout.write;
    const writeErr = process.stderr.write;
    process.stdout.write = (chunk, ...rest) => {
      stdout.push(String(chunk));
      return writeOut.call(process.stdout, chunk, ...rest);
    };
    process.stderr.write = (chunk, ...rest) => {
      stderr.push(String(chunk));
      return writeErr.call(process.stderr, chunk, ...rest);
    };
    let code = 1;
    try {
      code = await main([
        "--out",
        out,
        "--remote",
        "r2calls:yada-diy-test-calls",
        "--allow-global-wrangler",
        "--allow-config",
        "--database-id",
        "11111111-1111-4111-8111-111111111111",
      ]);
    } finally {
      process.stdout.write = writeOut;
      process.stderr.write = writeErr;
      process.env.PATH = savedPath;
      delete process.env.UNRELATED_SECRET;
    }
    assert.equal(code, 0, stderr.join(""));
    assert.equal((statSync(out).mode & 0o077) === 0, true);
    assert.equal((statSync(join(out, "manifest.json")).mode & 0o077) === 0, true);
    assert.equal((statSync(join(out, "calls", KIT, call, "audio.wav")).mode & 0o077) === 0, true);
    assert.equal(statSync(join(out, "calls", KIT, call, "audio.wav")).size, 64);
    assert.match(stdout.join(""), /manifest 1 calls, 1 saved/);
    const timed = await spawnCaptured({ command: "sleep", args: ["30"] }, { timeoutMs: 200, env: childEnv({ PATH: "/usr/bin:/bin" }, { role: "rclone" }) });
    assert.equal(timed.code, 124);
    assert.match(timed.stderr, /timed out/);
    const pidFile = join(root, "sleep.pid");
    const grouped = await spawnCaptured(
      { command: "sh", args: ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], role: "rclone" },
      { timeoutMs: 400, env: childEnv({ PATH: "/usr/bin:/bin" }, { role: "rclone" }) },
    );
    assert.equal(grouped.code, 124);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const sleepPid = Number(readFileSync(pidFile, "utf8"));
    assertDead(grouped.pid);
    assertDead(sleepPid);
  });

  it("covers the remaining guards", async () => {
    refuses(() => assertSelectOnly("SELECT 1 -- hello"), "sql_refused");
    refuses(() => assertSelectOnly("SELECT '\u00e9'"), "sql_refused");
    refuses(() => assertSelectOnly("SELECT 1\nFROM call_capture"), "sql_refused");
    refuses(() => parseBound("0075-01-01"), "bad_time");
    const yearDay = thrown(() => parseBound("1999-12-31"));
    assert.equal(yearDay.code, "bad_time");
    assert.match(yearDay.message, /2000/);
    assert.doesNotMatch(yearDay.message, /calendar day/);
    assert.equal(WRANGLER_TIMEOUT_MS, 120_000);
    assert.throws(() => assertSupportedPlatform("win32"));
    refuses(() => assertLocalOutput(join(REPO_ROOT, "worker", "outside-default")), "bad_args");
    refuses(() => assertDownloadArgs(["copy", "r2calls:bucket", "/tmp/out", "sync"], "r2calls:bucket", "/tmp/out"), "upload_refused");
    const atNow = verifyExport([captureRow({ expires_at: NOW })], [], NOW);
    assert.equal(atNow.missing[0].reason, "expired");
    assert.equal(verifyExport([captureRow({ expires_at: NOW + 1 })], [], NOW).missing[0].reason, "missing");
    refuses(() => parseD1Results(d1(Array.from({ length: 20001 }, () => ({ n: 1 })))), "d1_refused");
    assert.equal(maskParty("1911"), null);
    const pretty = parseD1Results('update available 9\n[\n  {"success": true, "results": [{"other_party": "Update available"}], "meta": {"rows_written": 0}}\n]\n');
    assert.equal(pretty[0].other_party, "Update available");
    const loose = ensurePrivateDir(join(root, "loose"));
    void loose;
    chmodSync(join(root, "loose"), 0o755);
    ensurePrivateDir(join(root, "loose"));
    assert.equal((statSync(join(root, "loose")).mode & 0o077) === 0, true);
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "keep");
    const link = join(root, "manifest-link.json");
    symlinkSync(victim, link);
    refuses(() => writeFileNoFollow(link, "nope"), "bad_args");
    assert.equal(readFileSync(victim, "utf8"), "keep");
    const launched = materializeCommand({ command: "wrangler", args: ["d1"] }, { allowGlobal: false, wranglerPath: WRANGLER_PATH });
    assert.equal(launched.command, process.execPath);
    assert.equal(launched.args[0], WRANGLER_PATH);
    refuses(() => materializeCommand({ command: "wrangler", args: ["d1"] }, { allowGlobal: false, wranglerPath: join(root, "missing-wrangler") }), "wrangler_missing");
    assert.equal(materializeCommand({ command: "wrangler", args: ["d1"] }, { allowGlobal: true }).command, "wrangler");
    const token64 = "g".repeat(64 * 1024);
    const tokenStarted = Date.now();
    assert.equal(scrub(token64), token64);
    assert.ok(Date.now() - tokenStarted < 100);
    const started = Date.now();
    scrub("a".repeat(1_000_000));
    assert.ok(Date.now() - started < 200);
    const early = thrown(() => parseBound("0000000000000"));
    assert.equal(early.code, "bad_time");
    assert.match(early.message, /2000/);
    assert.doesNotMatch(early.message, /13-digit/);
    assert.equal(parseBound("1700000000000"), 1_700_000_000_000);
    const mystery = thrown(() => parseArgs(["--out", "/tmp/yy-export", "--remote", "r2calls:bucket", "--mystery"]));
    assert.equal(mystery.code, "bad_args");
    assert.match(mystery.message, /unknown flag --mystery/);
    const lines = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      lines.push(String(chunk));
      return true;
    };
    try {
      const otherConfig = join(root, "other-wrangler.jsonc");
      writeFileSync(otherConfig, "{}\n");
      const refused = await main(["--out", "/tmp/yy-export-review", "--remote", "r2calls:bucket", "-c", otherConfig]);
      assert.equal(refused, 2);
      assert.match(lines.join(""), /pass --allow-config to use another wrangler file or --database-id/);
      lines.length = 0;
      const flagged = await main(["--out", "/tmp/yy-export-review", "--remote", "r2calls:bucket", "--sessionhunter2"]);
      assert.equal(flagged, 2);
      assert.match(lines.join(""), /unknown flag/);
      assert.equal(lines.join("").includes("hunter2"), false);
    } finally {
      process.stderr.write = realWrite;
    }
    assert.match(reportFailure(new ExportError("bad_config", "pass --allow-config to use another wrangler file or --database-id", 2), "x"), /--database-id/);
    assert.equal(reportFailure(new Error("upstream said password=hunter2xyz"), "x").includes("hunter2xyz"), false);
    assert.doesNotMatch(mystery.message, /needs a value/);
    refuses(
      () =>
        resolveOptions(
          parseArgs([
            "--out",
            join(root, "equal-window"),
            "--remote",
            "r2calls:yada-diy-test-calls",
            "--since",
            "2026-11-01",
            "--until",
            "2026-11-01",
            "--dry-run",
          ]),
        ),
      "bad_time",
    );
    const failedOut = join(root, "copy-failed");
    const failed = await runExport(runOptions(failedOut), ioFor(failedOut, [], { manifest: [captureRow()], gap: [], bytes: 64, checkCode: 0, copyCode: 1 }));
    assert.equal(failed.exitCode, 1);
  });

  it("redacts each credential rule on its own", () => {
    assert.equal(scrub("Authorization: Basic dXNlcjpwYXNz").includes("dXNlcjpwYXNz"), false);
    assert.equal(scrub("Authorization: Token abc.def").includes("abc.def"), false);
    assert.equal(scrub("Authorization: AnyScheme super-secret").includes("super-secret"), false);
    assert.equal(scrub("Cookie: a=1; b=2").includes("a=1"), false);
    assert.equal(scrub("Cookie: a=1; b=2").includes("b=2"), false);
    assert.equal(scrub("Set-Cookie: one=1, Set-Cookie: two=2").includes("two=2"), false);
    assert.equal(scrub("AKIAIOSFODNN7EXAMPLE").includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(scrub("Credential=notasecret").includes("notasecret"), false);
    assert.equal(scrub("D1 error: token=abcdef1234567890").includes("abcdef1234567890"), false);
    assert.equal(scrub("sessionToken=abcdef1234567890").includes("abcdef1234567890"), false);
    assert.equal(scrub("apiToken=abcdef1234567890").includes("abcdef1234567890"), false);
    assert.equal(scrub("clientSecret=abcdef1234567890").includes("abcdef1234567890"), false);
    assert.equal(scrub("apiKey=abcdef1234567890").includes("abcdef1234567890"), false);
    for (const sample of [
      "apikey=abcdef1234567890",
      "APIKEY=abcdef1234567890",
      "accesskey=abcdef1234567890",
      "secretkey=abcdef1234567890",
      "authtoken=abcdef1234567890",
      "sessiontoken=abcdef1234567890",
      "apitoken=abcdef1234567890",
      "token2=abcdef1234567890",
      "key1=abcdef1234567890",
      "tokens=abcdef1234567890",
      "passwords=abcdef1234567890",
      "keys=abcdef1234567890",
      "token.value=abcdef1234567890",
      "password:\thunter2",
      "token\t=abcdef1234567890",
      '"Authorization": "Basic dXNlcjpwYXNz"',
      '{"cookie":"a=1; sid=zzz"}',
    ]) {
      assert.equal(scrub(sample).includes("abcdef1234567890"), false, sample);
      assert.equal(scrub(sample).includes("hunter2"), false, sample);
      assert.equal(scrub(sample).includes("dXNlcjpwYXNz"), false, sample);
      assert.equal(scrub(sample).includes("sid=zzz"), false, sample);
    }
    assert.equal(scrub("NoSuchKey: The specified key does not exist").includes("does not exist"), false);
    const folder = "yada-test-export-recordings-2026-11-19";
    assert.match(scrub(`Local file system at /Users/someone/Documents/${folder}:`), new RegExp(folder));
    assert.equal(scrub("got /wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY12 back").includes("wJalrXUtnFEMI"), false);
    assert.equal(scrub("/AbCdEfGhIjKlMnOpQrSt/UvWxYzAbCdEfGhIjKlMn").includes("AbCdEfGh"), false);
    assert.equal(scrub("ab/wJalrXUtnFEMI/k7/bPxRfiCYEXAMPLEKEY12").includes("wJalrXUtnFEMI"), false);
    const bareLower = `q7w8${"e9r0t1y2u3".repeat(4)}`;
    assert.ok(bareLower.length >= 32 && bareLower.length <= 64);
    assert.equal(scrub(bareLower).includes(bareLower), false);
    assert.equal(scrub("Proxy-Authorization: Basic dXNlcjpwYXNz").includes("dXNlcjpwYXNz"), false);
    assert.equal(scrub("passwd=abcdef1234567890").includes("abcdef1234567890"), false);
    assert.equal(scrub("pwd=hunter2").includes("hunter2"), false);
    assert.equal(scrub("passphrase=hunter2").includes("hunter2"), false);
    assert.equal(scrub("-u user:pass").includes("user:pass"), false);
    assert.equal(scrub("-p hunter2").includes("hunter2"), false);
    assert.equal(scrub("-p 22").includes("22"), false);
    assert.equal(scrub("mkdir -p /tmp/yy-export").includes("/tmp/yy-export"), false);
    assert.equal(scrub("-p ./yy-export").includes("./yy-export"), false);
    assert.equal(scrub("-p ~/yy-export").includes("~/yy-export"), false);
    assert.equal(scrub("-p ~hunter2").includes("hunter2"), false);
    assert.equal(scrub("-p /hunter2xyz").includes("hunter2xyz"), false);
    assert.equal(scrub("find . -print").includes("rint"), false);
    assert.equal(scrub("gcc -pthread").includes("thread"), false);
    assert.equal(scrub("-ubob:hunter2").includes("bob:hunter2"), false);
    assert.equal(scrub("-phunter2").includes("hunter2"), false);
    assert.equal(scrub("https://bob:hun@ter2@h/x").includes("ter2"), false);
    assert.equal(scrub("rclone --dry-run --password hunter2").includes("hunter2"), false);
    assert.equal(scrub("rclone --dry-run --password --hunter2").includes("hunter2"), false);
    assert.equal(scrub("--dry-run --password = hunter2").includes("hunter2"), false);
    assert.equal(scrub("rclone copy --verbose --api-key : hunter2").includes("hunter2"), false);
    assert.equal(scrub("--password\t=\thunter2").includes("hunter2"), false);
    assert.equal(scrub("--log-level = INFO"), "--log-level = INFO");
    assert.equal(scrub("--transfers : 4"), "--transfers : 4");
    assert.equal(scrub("-password: hunter2").includes("hunter2"), false);
    assert.equal(scrub("-password :hunter2").includes("hunter2"), false);
    assert.equal(scrub("-password = hunter2").includes("hunter2"), false);
    assert.equal(scrub("-upload_token: hunter2").includes("hunter2"), false);
    assert.equal(scrub("db.password.prod:4829").includes("4829"), false);
    assert.equal(scrub("kit.auth.pin:4829").includes("4829"), false);
    assert.equal(scrub("session.prod.db.user:49").includes("49"), false);
    assert.equal(scrub("password.example.com:4829").includes("4829"), false);
    assert.equal(scrub("session.prod.io:4829").includes("4829"), false);
    assert.equal(scrub("db.password:4829").includes("4829"), false);
    assert.equal(scrub("auth.pin:4829").includes("4829"), false);
    assert.equal(scrub("smtp.pass:1234").includes("1234"), false);
    assert.equal(scrub("client.secret:65535").includes("65535"), false);
    assert.equal(scrub("user.password:1234 ok").includes("1234"), false);
    assert.equal(scrub("x.y.password:1234").includes("1234"), false);
    assert.equal(scrub("db.password: 4829").includes("4829"), false);
    assert.equal(scrub("db.password:482913").includes("482913"), false);
    assert.equal(scrub("client.secret:99999").includes("99999"), false);
    assert.equal(scrub('"auth.pin":4829').includes("4829"), false);
    assert.equal(scrub("db.password:4829x").includes("4829"), false);
    assert.equal(scrub("keys.openpgp.org: 443").includes("443"), false);
    assert.equal(scrub("keys.openpgp.org:443443").includes("443443"), false);
    assert.equal(scrub("keys.openpgp.org:99999").includes("99999"), false);
    assert.equal(scrub('"keys.openpgp.org":443').includes("443"), false);
    assert.equal(scrub("keys.openpgp.org:443x").includes("443"), false);
    assert.equal(scrub("rclone --password --hunter2").includes("hunter2"), false);
    assert.equal(scrub("mysql -psecret").includes("secret"), false);
    assert.equal(scrub("db.password: 482913").includes("482913"), false);
    assert.equal(scrub('"auth.pin": 482913').includes("482913"), false);
    assert.equal(scrub("auth0_domain=tenant.auth0.com").includes("tenant.auth0.com"), false);
    assert.equal(scrub("connect tenant.auth0.com:443").includes("auth0.com:443"), false);
    assert.equal(scrub("keys.openpgp.org:000443").includes("000443"), false);
    assert.equal(scrub("keys..openpgp.org:443").includes("443"), false);
    assert.equal(scrub("keys.openpgp.123:443").includes("443"), false);
    assert.equal(scrub("keys.openpgp.x:443").includes("443"), false);
    assert.match(scrub("cdn.example.com:443"), /cdn\.example\.com:443/);
    assert.equal(scrub("keys.openpgp.org:443").includes("443"), false);
    assert.equal(scrub("api.token.example.com:443").includes("443"), false);
    const longTail = "q".repeat(20);
    const longBearer = `${"a1".repeat(200)}${longTail}`;
    assert.equal(longBearer.length, 420);
    assert.equal(scrub(`Bearer ${longBearer}`).includes(longTail), false);
    assert.equal(scrub(`--client-secret ${longBearer}`).includes(longTail), false);
    assert.match(scrub("/srv/exports/yada-diy-test-export-2026-11-19"), /\/srv\/exports\/yada-diy-test-export-2026-11-19/);
    const lowerSecret = "qwertyuiopasdfghjklzxcvbnmqwertyuiopasdf";
    assert.equal(lowerSecret.length, 40);
    assert.equal(scrub(lowerSecret).includes(lowerSecret), false);
    assert.match(scrub("supercalifragilisticexpialidocious"), /supercalifragilisticexpialidocious/);
    assert.equal(scrub("postgres://u:p4ss@h/db").includes("p4ss"), false);
    assert.equal(scrub("https://user:pw@host/x").includes("user:pw"), false);
    assert.equal(scrub("Failed to authenticate: HTTP 401").includes("401"), false);
    assert.equal(scrub("Author: gil committed").includes("gil"), false);
    assert.equal(scrub("keyword: sqlite").includes("sqlite"), false);
    assert.equal(scrub("turkey=2").includes("2"), false);
    assert.equal(scrub(String.raw`Failed to open C:\temp\new\audio.wav: access denied`), String.raw`Failed to open C:\temp\new\audio.wav: access denied`);
    assert.equal(scrub(String.raw`{"message":"line one\nline two\tend"}`), String.raw`{"message":"line one\nline two\tend"}`);
    assert.equal(scrub("  -u, --update                 Skip files that are newer on the destination").includes("Skip files"), false);
    assert.equal(scrub("flags: -u, -p").includes("-p"), false);
    assert.equal(scrub("rclone [-u] [-p] copy").includes("copy"), false);
    assert.equal(scrub("Usage: rclone copy [-p|--progress] source:path dest:path").includes("source:path"), false);
    assert.equal(scrub("*types.NoSuchKey: The specified key does not exist.").includes("does not exist"), false);
    assert.equal(scrub("hotkey.enabled: true (from settings)").includes("true"), false);
    assert.equal(scrub("monkey_patch: applied to 3 modules").includes("applied"), false);
    assert.equal(scrub(String.raw`\u{110000}`), String.raw`\u{110000}`);
    assert.equal(scrub(String.raw`\u{10FFFF}`), String.raw`\u{10FFFF}`);
    assert.equal(scrub(String.raw`ok \u{fffffe} ok`), String.raw`ok \u{fffffe} ok`);
    assert.equal(scrub(String.raw`password=\u{110000}hunter2`).includes("hunter2"), false);
    assert.equal(scrub("Bearer hunter2").includes("hunter2"), false);
    assert.equal(scrub("X-Amz-Signature=hunter2").includes("hunter2"), false);
    const realPoint = String.fromCodePoint;
    String.fromCodePoint = () => {
      throw new Error("forced");
    };
    try {
      assert.equal(scrub(String.raw`\u{41}`), "<redacted>");
    } finally {
      String.fromCodePoint = realPoint;
    }
    assert.equal(scrub(String.raw`C:\Users\a-pham\recordings`), String.raw`C:\Users\a-pham\recordings`);
    assert.equal(scrub("café-photos"), "café-photos");
    assert.equal(scrub('rclone copy --include "*-prod*"'), 'rclone copy --include "*-prod*"');
    assert.match(scrub('object "x" not found, retrying in 5s'), /retrying in 5s/);
    assert.match(scrub('{"error":"not found","code":7500} while running the query'), /code":7500} while running/);
    assert.match(scrub('Failed to load config file "/home/op/.config/rclone/rclone.conf" - using defaults'), /using defaults/);
    assert.equal(scrub('error: unknown flag "--foo" for "rclone copy"').includes("<redacted>"), false);
    const beside = `call_${"a1".repeat(16)}`;
    const keptCall = scrub(`Cookie: a=1 ${beside}`);
    assert.equal(keptCall.includes("a=1"), false);
    assert.ok(keptCall.includes(beside));
    const unmarked = `Zz9${"g".repeat(30)}`;
    assert.equal(unmarked.length >= 32, true);
    assert.equal(scrub(unmarked).includes(unmarked), false);
    const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    assert.equal(scrub(aws).includes("wJalrXUtnFEMI"), false);
    assert.equal(scrub(aws).includes("EXAMPLEKEY"), false);
    const plus = `ab+CD12${"efGH".repeat(8)}`;
    assert.equal(plus.length >= 32, true);
    assert.equal(scrub(plus).includes("ab+CD12"), false);
    const kit = `kit_${"a1".repeat(30)}`;
    assert.ok(scrub(`copied ${kit} done`).includes(kit));
    const call = `call_${"a1".repeat(16)}`;
    assert.ok(scrub(`copied ${call} done`).includes(call));
    assert.equal(scrub("tokenizer monkey donkey keyboard: yes").includes("yes"), false);
  });

  it("hides every secret shape the original scrub hides", () => {
    const bearer = `B${"a1".repeat(20)}`;
    const long = `q7w8${"e9r0t1y2u3".repeat(4)}`;
    const slash = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY12";
    const cases = [
      [`Bearer ${bearer}`, bearer],
      ["AKIAXXXXXXXXXXXXXXXX", "AKIAXXXXXXXXXXXXXXXX"],
      ["Credential=abc123SECRETVALUE", "abc123SECRETVALUE"],
      ["Signature=abc123SECRETVALUE", "abc123SECRETVALUE"],
      ["CLOUDFLARE_API_KEY=cfkeyvalue123456", "cfkeyvalue123456"],
      ["CLOUDFLARE_API_TOKEN=cftokenvalue123456", "cftokenvalue123456"],
      ["--password hunter2", "hunter2"],
      ["--dry-run --password hunter2", "hunter2"],
      ["--dry-run --password = hunter2", "hunter2"],
      ["rclone copy --verbose --api-key : hunter2", "hunter2"],
      ["--password\t=\thunter2", "hunter2"],
      ["--dry-run --password --hunter2", "hunter2"],
      ["-u user:pass", "user:pass"],
      ["-p hunter2", "hunter2"],
      ["-password: hunter2", "hunter2"],
      ["-password :hunter2", "hunter2"],
      ["-password = hunter2", "hunter2"],
      ["-upload_token: hunter2", "hunter2"],
      ["https://bob:hun@ter2@h/x", "ter2"],
      ["postgres://u:p4ss@h/db", "p4ss"],
      ["password=hunter2", "hunter2"],
      ["password: hunter2", "hunter2"],
      ["db.password:4829", "4829"],
      ["db.password.prod:4829", "4829"],
      ["kit.auth.pin:4829", "4829"],
      ["password.example.com:4829", "4829"],
      ["session.prod.io:4829", "4829"],
      ["--password: \"correct horse\"", "correct"],
      ["--password: \"correct horse\"", "horse"],
      ["--password: 'correct horse'", "correct"],
      ["--password: 'correct horse'", "horse"],
      ["--password=\"correct horse\"", "horse"],
      ["--password='correct horse'", "horse"],
      ["--password= \"correct horse\"", "horse"],
      ["--dry-run --password = \"correct horse\"", "horse"],
      ["--dry-run --password = 'correct horse'", "horse"],
      ["--dry-run --password : \"correct horse\"", "horse"],
      ["--dry-run --password=\"correct horse\"", "horse"],
      ["--authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["--dry-run --authorization=Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["--cookie: a=1; sid=hunter2", "hunter2"],
      ["--verbose --cookie=a=1; sid=hunter2", "hunter2"],
      ["--password = --token hunter2", "hunter2"],
      ["--password: --token hunter2", "hunter2"],
      ["--password= --token hunter2", "hunter2"],
      ["password: --token hunter2", "hunter2"],
      ["DB_PASSWORD = --s3-secret-access-key hunter2", "hunter2"],
      ["--password= --password hunter2", "hunter2"],
      ["--dry-run --password : --cookie hunter2", "hunter2"],
      ["--password = -u bob:hunter2", "bob:hunter2"],
      ["--password = -p hunter2", "hunter2"],
      ["--password= -u bob:hunter2", "bob:hunter2"],
      ["--password = token: hunter2", "hunter2"],
      ["--password = secret = hunter2", "hunter2"],
      ["--password = Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["--password = Cookie: a=1; sid=hunter2", "hunter2"],
      ["--password = password=\"correct horse\"", "horse"],
      ["--password --passwd -p hunter2", "hunter2"],
      ["password=\"a --token=\"correct horse\"", "horse"],
      ["token =\"a, --s3-secret-access-key =\"correct horse\"", "horse"],
      ["DB_PASSWORD:\"a --password=\"correct horse\"", "horse"],
      ["password='a --token='correct horse'", "horse"],
      ["sh -c \"rclone --password \\\"hunter2\\\"\"", "hunter2"],
      ["invalid config \"password=\\\"hunter2\\\"\"", "hunter2"],
      ["args=\"--password=\\\"hunter2\\\"\"", "hunter2"],
      ["\"token: \\\"hunter2\\\"\"", "hunter2"],
      ["curl -H \"Authorization: Basic dXNlcjpwYXNz\" -d user=bob:hunter2", "hunter2"],
      ["curl -H \"Authorization: Basic dXNlcjpwYXNz\" -d user=bob:hunter2", "dXNlcjpwYXNz"],
      ["curl -H 'Cookie: a=1' -d pin=hunter2", "hunter2"],
      ["--header \"Cookie: theme=dark\" hunter2", "hunter2"],
      ["\"Cookie: a=1\", \"sid\": \"hunter2\"", "hunter2"],
      ["body='{\"password\":\"it's hunter2\"}' status=400", "hunter2"],
      ["'token=abc'hunter2", "hunter2"],
      ["\"x -u bob:a\"hunter2", "hunter2"],
      ["\"--token = \"it's hunter2", "hunter2"],
      ["error \"token: \"it's hunter2\"\"", "hunter2"],
      ["x=\"password=\"it's hunter2", "hunter2"],
      ["\"password: \"don't hunter2", "hunter2"],
      ["config \"password=\" isn't hunter2", "hunter2"],
      ["strconv.ParseBool: parsing \"token=hunter2\": invalid syntax", "hunter2"],
      ["\"password=hunter2\": invalid syntax", "hunter2"],
      ["\"token:hunter2\": unauthorized", "hunter2"],
      ["'secret=hunter2' = x", "hunter2"],
      ["invalid value \"--s3-secret-access-key=hunter2\": unknown", "hunter2"],
      ["\"Authorization:Basic_dXNlcjpwYXNz\": bad", "dXNlcjpwYXNz"],
      ["{\"api_key=hunter2\":1}", "hunter2"],
      ["a\"password\":\"hunter2\"", "hunter2"],
      ["{a\"api_key\": \"hunter2\"}", "hunter2"],
      ["id\"secret\"=\"hunter2\"", "hunter2"],
      ["error \"hunter2 more", "hunter2"],
      ['{"1monkey": "hunter2"}', "hunter2"],
      ['"9donkey": "hunter2"', "hunter2"],
      ['{"1monkey"="hunter2"}', "hunter2"],
      ['"2turkey": hunter2', "hunter2"],
      ['"_1monkey": hunter2', "hunter2"],
      ['"1monkey.id": hunter2', "hunter2"],
      ['{\\"password\\":\\"hunter2\\"}', "hunter2"],
      ['message: "{\\"token\\": \\"hunter2\\"}"', "hunter2"],
      ["{\\'secret\\': \\'hunter2\\'}", "hunter2"],
      ['"GET / HTTP/1.1\\r\\nAuthorization: Basic hunter2\\r\\n"', "hunter2"],
      ['"a\\npassphrase: hunter2"', "hunter2"],
      ['"a\\nsession=hunter2"', "hunter2"],
      ['"a\\tpwd=hunter2"', "hunter2"],
      ['"x\\nconnection: hunter2"', "hunter2"],
      ['"-u bob:hunter2"', "hunter2"],
      ["'-p hunter2'", "hunter2"],
      ["args=-u bob:hunter2", "hunter2"],
      ["(-p hunter2)", "hunter2"],
      ['exec: "curl" "-u" "bob:hunter2"', "hunter2"],
      ['["curl", "-u", "bob:hunter2"]', "hunter2"],
      ["kit_token=hunter2", "hunter2"],
      ["my-kit_secret: hunter2", "hunter2"],
      ['{"kit_password": "hunter2"}', "hunter2"],
      [String.raw`\token=hunter2`, "hunter2"],
      [String.raw`\ntoken=hunter2`, "hunter2"],
      [String.raw`\rpassword: hunter2`, "hunter2"],
      [String.raw`\tapi_key=hunter2`, "hunter2"],
      [String.raw`C:\Users\op\token=hunter2`, "hunter2"],
      [String.raw`{"message":"bad header.\nQzK3mP9xL2vB8nR4tY6wE1aS5dF7gH0"}`, "QzK3mP9xL2vB8nR4tY6wE1aS5dF7gH0"],
      [String.raw`"GET / HTTP/1.1\nAuthorization: Basic hunter2"`, "hunter2"],
      [String.raw`"code: 7\nAuthorization: Basic hunter2"`, "hunter2"],
      [String.raw`"1\tpwd=hunter2"`, "hunter2"],
      ["kit_token = hunter2", "hunter2"],
      [String.raw`{\"1monkey\":\"hunter2\"}`, "hunter2"],
      [String.raw`"cmd\n--password hunter2"`, "hunter2"],
      [String.raw`"cmd\t--token hunter2"`, "hunter2"],
      [String.raw`"cmd\n-u bob:hunter2"`, "hunter2"],
      [String.raw`"cmd\t-p hunter2"`, "hunter2"],
      [String.raw`{\\"password\\":\\"hunter2\\"}`, "hunter2"],
      [String.raw`exec: \"curl\" \"-u\" \"bob:hunter2\"`, "hunter2"],
      ['("-u") ("bob:hunter2")', "hunter2"],
      ["{-u bob:hunter2}", "hunter2"],
      [";-p hunter2", "hunter2"],
      ["|-u bob:hunter2", "hunter2"],
      ["`-u bob:hunter2`", "hunter2"],
      ["<-u bob:hunter2>", "hunter2"],
      [String.raw`"a\bAuthorization: Basic hunter2"`, "hunter2"],
      [String.raw`\u0022password\u0022: \u0022hunter2\u0022`, "hunter2"],
      ["1monkey=hunter2", "hunter2"],
      ["kit_secret.v2: hunter2", "hunter2"],
      ["kit_password.old=hunter2", "hunter2"],
      ["kit_token-x=hunter2", "hunter2"],
      ['kit_token""=hunter2', "hunter2"],
      ['password"" = hunter2', "hunter2"],
      ["password'' = hunter2", "hunter2"],
      ['token""=hunter2 x', "hunter2"],
      ["1pwd=hunter2", "hunter2"],
      ["2pass: hunter2", "hunter2"],
      ["%20Authorization: Basic hunter2", "hunter2"],
      [String.raw`C:\x\1pwd=hunter2`, "hunter2"],
      ["mysql -p |hunter2", "hunter2"],
      ["mysql -p|hunter2 db", "hunter2"],
      ["mysql -p ,,,, db", "db"],
      [String.raw`x \u0022donkey:hunter2`, "hunter2"],
      [String.raw`\u0070wd=hunter2`, "hunter2"],
      [String.raw`\x70wd=hunter2`, "hunter2"],
      [String.raw`"x)\nAuthorization: Basic hunter2"`, "hunter2"],
      ['exec: "curl" "-uhunter2" "https://x"', "hunter2"],
      ["-p/tmp/x:1,-ubob:hunter2", "hunter2"],
      ['["mysql", "-p", "hunter2"]', "hunter2"],
      ["RCLONE_CONFIG_R2CALLS_SECRET_ACCESS_KEY: hunter2", "hunter2"],
      ['export CLOUDFLARE_R2_SECRET_ACCESS_KEY="hunter2"', "hunter2"],
      ['{"cloudflareAccountR2SecretAccessKey": "hunter2"}', "hunter2"],
      [String.raw`\x0cookie=hunter2`, "hunter2"],
      [String.raw`\x0credential=hunter2`, "hunter2"],
      ["qq9VAL--Authorization = x", "qq9VAL"],
      [String.raw`\u{0070}wd=hunter2`, "hunter2"],
      ["--user hunter2", "hunter2"],
      ["--USER bob:hunter2", "hunter2"],
      ["--User bob:hunter2", "hunter2"],
      ["pw: hunter2", "hunter2"],
      ["otp=hunter2", "hunter2"],
      ["dsn=hunter2", "hunter2"],
      ["jwt=hunter2", "hunter2"],
      ["connection: hunter2", "hunter2"],
      [String.raw`password=\u{110000}hunter2`, "hunter2"],
      [String.raw`SE\x41SSIONID: hunter2`, "hunter2"],
      [String.raw`pa\u{1F600}ss=hunter2`, "hunter2"],
      [String.raw`pa\u200Bss=hunter2`, "hunter2"],
      ["p-a-s-s=hunter2", "hunter2"],
      ["p a s s: hunter2", "hunter2"],
      ["pa\u200Bss=hunter2", "hunter2"],
      ["se\u00ADcret: hunter2", "hunter2"],
      ["Proxy-Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      [`got /${slash} back`, "wJalrXUtnFEMI"],
      [long, long],
    ];
    for (const [input, hidden] of cases) {
      assert.equal(scrub(input).includes(hidden), false, input);
    }
    assert.match(scrub("cdn.example.com:443"), /cdn\.example\.com:443/);
    assert.equal(scrub("connect tenant.auth0.com:443").includes("auth0.com:443"), false);
    assert.equal(scrub("--log-level = INFO"), "--log-level = INFO");
  });

  it("hides every marker the original scrub hides", () => {
    const mark = "qq9VAL";
    const prefixes = ["", "--dry-run ", "rclone copy --verbose "];
    const keys = ["password", "--password", "DB_PASSWORD", "token", "api-key"];
    const seps = ["=", " = ", ":", " : ", "= ", " =", ":\t", "\t=\t"];
    const values = [
      mark,
      `"${mark}"`,
      `'${mark}'`,
      `"${mark} more"`,
      `'${mark} more'`,
      `"${mark}`,
      `'${mark}`,
      `--token ${mark}`,
      `--password ${mark}`,
      `-u bob:${mark}`,
      `-p ${mark}`,
      `token: ${mark}`,
      `secret = ${mark}`,
      `Authorization: Basic ${mark}`,
      `Cookie: a=1; sid=${mark}`,
      `password="${mark}"`,
      `"a --token="${mark}"`,
      `'a --token='${mark}'`,
    ];
    const inputs = [];
    for (const prefix of prefixes) {
      for (const key of keys) {
        for (const sep of seps) {
          for (const value of values) inputs.push(`${prefix}${key}${sep}${value}`);
        }
      }
    }
    inputs.push(
      `password="${mark} --token="other"`,
      `token ="a, --s3-secret-access-key ="${mark}"`,
      `--password = --token ${mark}`,
      `--password --passwd -p ${mark}`,
      `--password = -u bob:${mark}`,
      `--password = Cookie: a=1; sid=${mark}`,
    );
    const phrase = `password=${mark}`;
    const wrappers = [
      (text) => text,
      (text) => `{"errors":[{"code":10000,"message":"bad request: ${text}"}]}`,
      (text) => `{"message":"login failed for ${text}"}`,
      (text) => `{"msg":"Authorization: Basic ${mark}"}`,
      (text) => `config "${text}" rejected`,
      (text) => `config '${text}' rejected`,
      (text) => `error: "rclone --password ${mark}"`,
      (text) => `"--password=${mark}"`,
      (text) => `can't connect, --password ${mark} isn't valid`,
      (text) => `"db password: ${mark}": invalid`,
      (text) => `error: "token: ${mark}": unauthorized`,
      (text) => `msg "${text}`,
      (text) => `' -u ${mark}`,
    ];
    for (const wrap of wrappers) inputs.push(wrap(phrase));
    inputs.push(
      `--2fa-token ${mark}`,
      `rclone --1password-token ${mark}`,
      `--0password ${mark}`,
      `-u ${mark}`,
      `curl -u ${mark} https://x`,
      `-upload_token=${mark}`,
      `-url_secret=${mark}`,
      `-p /tmp/x?token=${mark}`,
      `mkdir -p ./out,password=${mark}`,
      `Transferred: 0 B\r-p ${mark}`,
      `x\u00a0-p ${mark}`,
      `x\u2028-p ${mark}`,
      `x\v-u bob:${mark}`,
      `-u\u00a0${mark}`,
      `x\f-p ${mark}`,
      `x\u2029-p ${mark}`,
      `x\u3000-p ${mark}`,
      `x\ufeff-p ${mark}`,
      `sh -c "rclone --password \\"${mark}\\""`,
      `invalid config "password=\\"${mark}\\""`,
      `args="--password=\\"${mark}\\""`,
      `"token: \\"${mark}\\""`,
      `curl -H "Authorization: Basic ${mark}" -d user=bob:${mark}`,
      `curl -H 'Cookie: a=1' -d pin=${mark}`,
      `--header "Cookie: theme=dark" ${mark}`,
      `"Cookie: a=1", "sid": "${mark}"`,
      `body='{"password":"it\\'s ${mark}"}' status=400`,
      `'token=abc'${mark}`,
      `"x -u bob:a"${mark}`,
      `"--token = "it's ${mark}`,
      `error "token: "it's ${mark}""`,
      `x="password="it's ${mark}`,
      `"password: "don't ${mark}`,
      `config "password=" isn't ${mark}`,
      `strconv.ParseBool: parsing "token=${mark}": invalid syntax`,
      `"password=${mark}": invalid syntax`,
      `"token:${mark}": unauthorized`,
      `'secret=${mark}' = x`,
      `invalid value "--s3-secret-access-key=${mark}": unknown`,
      `{"api_key=${mark}":1}`,
      `a"password":"${mark}"`,
      `{a"api_key": "${mark}"}`,
      `id"secret"="${mark}"`,
      `error "${mark} more`,
      `' -u ${mark}`,
      `{"1monkey": "${mark}"}`,
      `"9donkey": "${mark}"`,
      `{"1monkey"="${mark}"}`,
      `"2turkey": ${mark}`,
      `"_1monkey": ${mark}`,
      `"1monkey.id": ${mark}`,
      `{\\"password\\":\\"${mark}\\"}`,
      `message: "{\\"token\\": \\"${mark}\\"}"`,
      `{\\'secret\\': \\'${mark}\\'}`,
      `"GET / HTTP/1.1\\r\\nAuthorization: Basic ${mark}\\r\\n"`,
      `"a\\npassphrase: ${mark}"`,
      `"a\\nsession=${mark}"`,
      `"a\\tpwd=${mark}"`,
      `"x\\nconnection: ${mark}"`,
      `"-u bob:${mark}"`,
      `'-p ${mark}'`,
      `args=-u bob:${mark}`,
      `(-p ${mark})`,
      `exec: "curl" "-u" "bob:${mark}"`,
      `["curl", "-u", "bob:${mark}"]`,
      `kit_token=${mark}`,
      `my-kit_secret: ${mark}`,
      `{"kit_password": "${mark}"}`,
      String.raw`\token=${mark}`,
      String.raw`\ntoken=${mark}`,
      String.raw`\rpassword: ${mark}`,
      String.raw`\tapi_key=${mark}`,
      String.raw`C:\Users\op\token=${mark}`,
      String.raw`"GET / HTTP/1.1\nAuthorization: Basic ${mark}"`,
      String.raw`"1\tpwd=${mark}"`,
      `kit_token = ${mark}`,
      String.raw`{\"1monkey\":\"${mark}\"}`,
      String.raw`"cmd\n--password ${mark}"`,
      String.raw`"cmd\n-u bob:${mark}"`,
      String.raw`{\\"password\\":\\"${mark}\\"}`,
      String.raw`exec: \"curl\" \"-u\" \"bob:${mark}\"`,
      `1monkey=${mark}`,
      `kit_secret.v2: ${mark}`,
      `kit_token""=${mark}`,
      `password"" = ${mark}`,
      `password'' = ${mark}`,
      `1pwd=${mark}`,
      `2pass: ${mark}`,
      `%20Authorization: Basic ${mark}`,
      String.raw`C:\x\1pwd=${mark}`,
      `mysql -p |${mark}`,
      `mysql -p|${mark} db`,
      String.raw`x \u0022donkey:${mark}`,
      String.raw`\u0070wd=${mark}`,
      String.raw`\x70ass=${mark}`,
      String.raw`"x)\nAuthorization: Basic ${mark}"`,
      `exec: "curl" "-u${mark}" "https://x"`,
      `-p/tmp/x:1,-ubob:${mark}`,
      `["mysql", "-p", "${mark}"]`,
      `RCLONE_CONFIG_R2CALLS_SECRET_ACCESS_KEY: ${mark}`,
      `export CLOUDFLARE_R2_SECRET_ACCESS_KEY="${mark}"`,
      `{"cloudflareAccountR2SecretAccessKey": "${mark}"}`,
      String.raw`\x0cookie=${mark}`,
      String.raw`\x0credential=${mark}`,
      `${mark}--Authorization = x`,
      String.raw`\u{0070}wd=${mark}`,
      `--user ${mark}`,
      `Bearer ${mark}`,
      `X-Amz-Signature=${mark}`,
      `sig=${mark}`,
      String.raw`\npassword=${mark}`,
      String.raw`\tsecret=${mark}`,
      `pass word ${mark}`,
      `${mark}password=${mark}`,
    );
    let checked = 0;
    for (const input of inputs) {
      const hiddenByMain = !scrubAtMain(input).includes(mark);
      const hiddenByPrior = !scrubAt18(input).includes(mark);
      if (!hiddenByMain && !hiddenByPrior) continue;
      checked += 1;
      assert.equal(scrub(input).includes(mark), false, input);
    }
    assert.ok(checked > 1000);
  });

  it("reports an uncaught error without skipping the crash cleanup", () => {
    const order = [];
    let exited = null;
    handleUncaught(new Error("upstream said password=hunter2xyz"), {
      kill: () => order.push("kill"),
      remove: () => order.push("remove"),
    }, {
      write: (text) => order.push(text),
      exit: (code) => {
        exited = code;
      },
      interrupted: () => false,
      stop: () => order.push("stop"),
    });
    assert.equal(exited, 1);
    assert.match(order[0], /export failed:/);
    assert.match(order[0], /<redacted>/);
    assert.equal(order[0].includes("hunter2xyz"), false);
    const odd = [];
    handleUncaught(new Error(String.raw`upstream said password=\u{110000}hunter2xyz`), {
      kill: () => odd.push("kill"),
      remove: () => odd.push("remove"),
    }, {
      write: (text) => odd.push(text),
      exit: () => odd.push("exit"),
      interrupted: () => false,
      stop: () => odd.push("stop"),
    });
    assert.equal(odd.join("").includes("hunter2xyz"), false);
    assert.deepEqual(odd.slice(1), ["kill", "remove", "exit"]);
    assert.deepEqual(order.slice(1), ["kill", "remove"]);
    const during = [];
    handleUncaught(new Error("boom"), {
      kill: () => during.push("kill"),
      remove: () => during.push("remove"),
    }, {
      write: () => during.push("write"),
      exit: () => during.push("exit"),
      interrupted: () => true,
      stop: () => during.push("stop"),
    });
    assert.deepEqual(during, ["write"]);
    const closed = [];
    const pipe = Object.assign(new Error("closed"), { code: "EPIPE" });
    handleUncaught(pipe, {
      kill: () => closed.push("kill"),
      remove: () => closed.push("remove"),
    }, {
      write: () => closed.push("write"),
      exit: () => closed.push("exit"),
      interrupted: () => false,
      stop: (code) => closed.push(code),
    });
    assert.deepEqual(closed, [13]);
    const traced = [];
    let tracedExit = null;
    handleUncaught(new Error("password=hunter2xyz"), crashSteps({
      kill: () => traced.push("kill"),
      remove: () => traced.push("remove"),
    }), {
      write: () => {},
      exit: (code) => {
        tracedExit = code;
      },
      interrupted: () => false,
      stop: () => {},
    });
    assert.deepEqual(traced, ["kill", "remove"]);
    assert.equal(tracedExit, 1);
    const realExit = process.exit;
    let wiredExit = null;
    const writes = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
      writes.push(String(chunk));
      return true;
    };
    process.exit = (code) => {
      wiredExit = code;
    };
    try {
      onUncaughtException(new Error("upstream said password=hunter2xyz"));
    } finally {
      process.exit = realExit;
      process.stderr.write = realWrite;
    }
    assert.equal(wiredExit, 1);
    assert.equal(writes.join("").includes("hunter2xyz"), false);
    installSignalHandlers();
    assert.equal(signalStopInstalled(), true);
    assert.ok(process.listeners("uncaughtException").includes(onUncaughtException));
  });

  it("scrubs a long blank line quickly", () => {
    const line = " ".repeat(128 * 1024);
    const started = Date.now();
    const out = scrub(line);
    const elapsed = Date.now() - started;
    assert.equal(out, line);
    assert.ok(elapsed < 100, String(elapsed));
    const time = (sample) => {
      const began = Date.now();
      scrub(sample);
      return Date.now() - began;
    };
    for (const shape of ['"-u",', ",-ux", ",-p/tmp/x", "kit_a.", "kit_a-", "a.", String.raw`\u{`, "pw:", "key "]) {
      const small = shape.repeat(Math.ceil((32 * 1024) / shape.length)).slice(0, 32 * 1024);
      const busy = shape.repeat(Math.ceil((128 * 1024) / shape.length)).slice(0, 128 * 1024);
      let passes = 0;
      let short = 0;
      const began = Date.now();
      do {
        scrub(small);
        passes += 1;
        short = Date.now() - began;
      } while (short < 20 && passes < 30);
      const largeBegan = Date.now();
      for (let n = 0; n < passes; n += 1) scrub(busy);
      const took = Date.now() - largeBegan;
      assert.ok(took < Math.max(short, 20) * 10, `${shape} ${short} x${passes} -> ${took}`);
      assert.ok(time(busy) < 1000, `${shape} slow`);
    }
  });

  it("kills child groups before it removes partials", () => {
    const steps = crashSteps();
    assert.equal(steps.kill, killLiveChildren);
    assert.notEqual(steps.remove, killLiveChildren);
    const order = [];
    crashCleanup({
      kill: () => order.push("kill"),
      remove: () => order.push("remove"),
    });
    assert.deepEqual(order, ["kill", "remove"]);
  });

  it("keeps the emergency lists equal to the worker source", () => {
    const source = readFileSync(new URL("../shared/schema/flow.ts", import.meta.url), "utf8");
    const arrayOf = (name) => {
      const match = source.match(new RegExp(`export const ${name} = (\\[[^\\]]*\\])`));
      assert.ok(match, name);
      return JSON.parse(match[1].replaceAll("'", '"'));
    };
    assert.deepEqual(EMERGENCY_NUMBERS, arrayOf("EMERGENCY_NUMBERS"));
    assert.deepEqual(EMERGENCY_WORDS, arrayOf("EMERGENCY_WORDS"));
  });

  it("names --allow-config wherever --database-id is offered", () => {
    const setup = readFileSync(new URL("../docs/SETUP.md", import.meta.url), "utf8");
    const doc = readFileSync(new URL("../docs/EXPORT-RECORDINGS.md", import.meta.url), "utf8");
    assert.match(setup, /--database-id` together with `--allow-config`/);
    assert.match(doc, /--database-id <uuid>` overrides that id and requires `--allow-config`/);
    assert.match(usage(), /requires --allow-config/);
  });

  it("prints an override database id before the query and does not pair it with the config name", async () => {
    const out = join(root, "db-line");
    const events = [];
    const calls = [];
    const io = ioFor(out, calls, { manifest: [], gap: [], bytes: 0, checkCode: 0 });
    const spawnFn = io.spawn;
    io.log = (line) => events.push(line.trim());
    io.spawn = async (command) => {
      events.push("query");
      return spawnFn(command);
    };
    const id = "11111111-1111-4111-8111-111111111111";
    const result = await runExport(
      { ...runOptions(out), databaseName: "yada-diy-test-config", databaseArg: id, resolvedDatabaseId: id },
      io,
    );
    assert.equal(events[0], `database id ${id}`);
    assert.equal(events[1], "query");
    assert.equal(result.text.includes(`database id ${id}`), false);
    assert.equal(result.text.includes(`database yada-diy-test-config id ${id}`), false);
    const named = join(root, "db-named");
    const namedResult = await runExport(
      { ...runOptions(named), databaseArg: "yada-diy-test-config", resolvedDatabaseId: id },
      ioFor(named, [], { manifest: [], gap: [], bytes: 0, checkCode: 0 }),
    );
    assert.match(namedResult.text, new RegExp(`database yada-diy-test-config id ${id}`));
  });

  it("refuses a placeholder database id on a real run", () => {
    const fresh = join(root, "placeholder-out");
    const config = join(root, "placeholder.jsonc");
    writeFileSync(
      config,
      JSON.stringify({
        d1_databases: [{ binding: "CONFIG_DB", database_name: "yada-diy-test-config", database_id: "REPLACE_WITH_TEST_D1_DATABASE_ID" }],
        r2_buckets: [{ binding: "CALL_CAPTURE", bucket_name: "yada-diy-test-calls" }],
      }),
    );
    const error = thrown(() =>
      resolveOptions(parseArgs(["--out", fresh, "--remote", "r2calls:yada-diy-test-calls", "-c", config, "--allow-config"])),
    );
    assert.equal(error.code, "bad_config");
    assert.match(error.message, /placeholder/);
    assert.equal(existsSync(fresh), false);
  });

  it("does not create the output directory when wrangler is missing", async () => {
    const out = join(root, "no-wrangler-out");
    let made = false;
    await assert.rejects(
      () =>
        runExport(
          { ...runOptions(out), allowGlobalWrangler: false, wranglerPath: join(root, "missing-wrangler.js") },
          {
            mkdir() {
              made = true;
            },
            spawn() {
              throw new Error("spawned");
            },
          },
        ),
      (error) => error instanceof ExportError && error.code === "wrangler_missing",
    );
    assert.equal(made, false);
    assert.equal(existsSync(out), false);
  });

  it("recovers when the first copy fails and the second check passes", async () => {
    const out = join(root, "copy-then-recover");
    const calls = [];
    let copies = 0;
    let checks = 0;
    const key = `calls/${KIT}/${CALL_A}/audio.wav`;
    const result = await runExport(
      runOptions(out),
      {
        mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
        writeFile: (file, text) => writeFileSync(file, text, { mode: 0o600 }),
        spawn: async (command) => {
          calls.push(command);
          const sql = command.args.includes("--command") ? command.args[command.args.indexOf("--command") + 1] : "";
          if (sql) assertSelectOnly(sql);
          if (command.command === "wrangler") return { code: 0, stdout: d1(sql.includes("call_log") ? [] : [captureRow()]), stderr: "" };
          if (command.args[0] === "copy") {
            copies += 1;
            if (copies === 1) return { code: 1, stdout: "", stderr: "copy failed" };
            const dir = join(out, "calls", KIT, CALL_A);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "audio.wav"), Buffer.alloc(64));
            return { code: 0, stdout: "", stderr: "" };
          }
          if (command.args[0] === "check") {
            checks += 1;
            if (checks === 1) return { code: 1, stdout: `* ${key}\n* /etc/passwd\n`, stderr: "" };
            return { code: 0, stdout: "", stderr: "" };
          }
          throw new Error("unexpected command");
        },
      },
    );
    assert.equal(copies, 2);
    assert.equal(checks, 2);
    assert.equal(result.exitCode, 0);
    assert.match(result.text, /recovered/);
    assert.equal(JSON.parse(readFileSync(join(out, "verify-report.json"), "utf8")).recovered, true);
    const list = readFileSync(join(out, "redownload.txt"), "utf8");
    assert.equal(list.includes("/etc/passwd"), false);
    assert.match(list, new RegExp(key.replaceAll("/", "\\/")));
    assert.equal(calls.filter((spec) => spec.args.includes("--ignore-times")).length, 1);
  });

  it("does not redownload when --no-redownload is set", async () => {
    const out = join(root, "no-redownload");
    const calls = [];
    const result = await runExport(
      { ...runOptions(out), redownloadMismatched: false },
      {
        ...ioFor(out, calls, { manifest: [captureRow()], gap: [], bytes: 64, checkCode: 1 }),
        spawn: async (command) => {
          calls.push(command);
          if (command.command === "rclone" && command.args[0] === "check") {
            return { code: 1, stdout: `* calls/${KIT}/${CALL_A}/audio.wav\n`, stderr: "" };
          }
          if (command.command === "rclone" && command.args[0] === "copy") {
            const dir = join(out, "calls", KIT, CALL_A);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "audio.wav"), Buffer.alloc(64));
            return { code: 0, stdout: "", stderr: "" };
          }
          if (command.command === "wrangler") {
            const sql = command.args[command.args.indexOf("--command") + 1];
            return { code: 0, stdout: d1(sql.includes("call_log") ? [] : [captureRow()]), stderr: "" };
          }
          throw new Error("unexpected command");
        },
      },
    );
    assert.equal(result.exitCode, 1);
    assert.equal(calls.filter((spec) => spec.args[0] === "copy").length, 1);
    assert.equal(existsSync(join(out, "redownload.txt")), false);
    assert.equal(result.text.includes("recovered"), false);
  });

  it("scrubs a secret that straddles each cut before shortening the text", async () => {
    const headSecret = `Q7${"m8".repeat(19)}`;
    const tailSecret = `Z9${"n7".repeat(19)}`;
    assert.equal(headSecret.length, 40);
    assert.equal(tailSecret.length, 40);
    const lines = [];
    while (lines.join("\n").length + (lines.length ? 1 : 0) < 860) lines.push("plain");
    const headLine = `xx ${headSecret} yy`;
    lines.push(headLine);
    lines.push("MIDDLE");
    while (lines.join("\n").length < 5000) lines.push("plain");
    const tailLine = `aa ${tailSecret} bb`;
    lines.push(tailLine);
    let extra = 0;
    while (extra < 870) {
      lines.push("plain");
      extra += "plain\n".length;
    }
    lines.push("ENDTAIL");
    const raw = `${lines.join("\n")}\n`;
    const headIndex = raw.indexOf(headLine);
    const tailIndex = raw.lastIndexOf(tailLine);
    const cut = raw.length - 900;
    assert.ok(headIndex < 900 && headIndex + headLine.length > 900);
    assert.ok(tailIndex < cut && tailIndex + tailLine.length > cut);
    const middleIndex = raw.indexOf("MIDDLE");
    assert.ok(middleIndex >= 900 && middleIndex + "MIDDLE".length <= cut);
    assert.ok(raw.lastIndexOf("ENDTAIL") >= cut);
    let message = "";
    const out = join(root, "cut-edges");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr: lines.join("\n") }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.equal(message.includes("MIDDLE"), false);
    assert.equal(message.split("…").length - 1, 1);
    assert.match(message, /ENDTAIL/);
    assert.equal(message.includes(headSecret.slice(0, 20)), false);
    assert.equal(message.includes(tailSecret.slice(15)), false);
    assert.equal(message.includes(headSecret), false);
    assert.equal(message.includes(tailSecret), false);
  });

  it("marks one dropped middle when the kept lines are short", async () => {
    const head = [`H1 ${`Q7${"m8".repeat(420)}`}`, `H2 ${`Q7${"m8".repeat(40)}`}`];
    const gap = `MIDDLE ${"pad ".repeat(40)}`;
    const tailLine = "T1 aa\nT2 bb\nT3 cc\nT4 dd\n";
    const tail = tailLine.repeat(40).slice(0, 900);
    const stderr = `${head.join("\n")}\n${gap}\n${tail}`;
    const raw = `${stderr}\n`;
    assert.ok(raw.length > 1800);
    assert.ok(raw.indexOf("H2 ") < 900);
    assert.ok(raw.indexOf("MIDDLE") >= 900);
    assert.ok(raw.lastIndexOf("MIDDLE") + "MIDDLE".length <= raw.length - 900);
    assert.ok(raw.includes("T1 aa"));
    assert.ok(raw.includes("T4 dd"));
    let message = "";
    const out = join(root, "one-gap");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.equal(message.split("…").length - 1, 1);
    assert.match(message, /H1/);
    assert.match(message, /H2/);
    assert.match(message, /T1 aa/);
    assert.match(message, /T4 dd/);
    assert.equal(message.includes("MIDDLE"), false);
    assert.equal(message.includes(head[0].slice(3, 15)), false);
  });

  it("scrubs a password whose name is split by the tail cut", async () => {
    const name = "password=";
    const value = "hunter2hunter2";
    const secretLine = `${name}${value}`;
    const lines = ["HEAD"];
    while (lines.join("\n").length < 2000) lines.push("plain");
    lines.push("MIDDLE");
    while (lines.join("\n").length < 3500) lines.push("plain");
    lines.push(secretLine);
    const tailPad = `${"-.".repeat(436)}ENDTAIL`;
    const stderr = `${lines.join("\n")}\n${tailPad}`;
    const raw = `${stderr}\n`;
    const index = raw.lastIndexOf(secretLine);
    const cut = raw.length - 900;
    assert.ok(index < cut && index + secretLine.length > cut);
    assert.ok(index < cut && index + name.length > cut);
    const middleIndex = raw.indexOf("MIDDLE");
    assert.ok(middleIndex >= 900 && middleIndex + "MIDDLE".length <= cut);
    assert.ok(raw.lastIndexOf("ENDTAIL") >= cut);
    let message = "";
    const out = join(root, "cut-password");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.match(message, /…/);
    assert.equal(message.includes("MIDDLE"), false);
    assert.match(message, /ENDTAIL/);
    assert.equal(message.includes(value), false);
  });

  it("keeps failed-command text inside the head and tail windows", async () => {
    const filler = "ab cd ";
    const first = `HEAD ${filler.repeat(900)}`.slice(0, 5000);
    const last = `${filler.repeat(900)} TAIL`.slice(-5000);
    assert.equal(first.length, 5000);
    assert.equal(last.length, 5000);
    assert.ok(first.startsWith("HEAD "));
    assert.ok(last.endsWith(" TAIL"));
    let message = "";
    const out = join(root, "bounded-lines");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr: `${first}\nMIDDLE\n${last}` }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.match(message, /HEAD/);
    assert.match(message, /TAIL/);
    assert.match(message, /ab cd/);
    assert.match(message, /…/);
    assert.equal(message.includes("MIDDLE"), false);
    assert.ok(message.length >= 1500, String(message.length));
    assert.ok(message.length <= 1810, String(message.length));
  });

  it("keeps a tail line that starts on a boundary", async () => {
    const head = `HEAD ${"ab cd ".repeat(200)}`.slice(0, 1000);
    const tail = `ERROR : kept ${"ab cd ".repeat(200)}`.slice(0, 899);
    assert.ok(tail.startsWith("ERROR : kept "));
    assert.equal(tail.length, 899);
    let message = "";
    const out = join(root, "tail-boundary");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr: `${head}\nMIDDLE\n${tail}` }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.match(message, /ERROR/);
    assert.equal(message.includes("MIDDLE"), false);
  });

  it("prints a line that spans both windows once", async () => {
    const secret = `Q7${"m8".repeat(1100)}`;
    const line = `ONCE ${secret} ONLY`;
    assert.ok(line.length > 1800);
    let message = "";
    const out = join(root, "span-once");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr: line }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.equal(message.split("ONCE").length - 1, 1);
    assert.equal(message.split("ONLY").length - 1, 1);
    assert.equal(message.includes(secret.slice(0, 20)), false);
  });

  it("replaces a line over 1 MiB with a length marker", async () => {
    const huge = "a".repeat(1024 * 1024 + 1);
    assert.equal(huge.length, 1048577);
    let message = "";
    const out = join(root, "huge-line");
    await assert.rejects(
      () =>
        runExport(runOptions(out), {
          mkdir: (dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }),
          writeFile: () => {},
          spawn: async () => ({ code: 1, stdout: "", stderr: huge }),
        }),
      (error) => {
        message = error instanceof ExportError ? error.message : "";
        return error instanceof ExportError;
      },
    );
    assert.match(message, /\[line of 1048577 characters omitted\]/);
    assert.equal(message.includes("aaa"), false);
    assert.ok(message.length < 200);
  });

  it("kills the child process group when output exceeds the cap", async () => {
    const pidFile = join(root, "overflow.pid");
    const result = await spawnCaptured(
      { command: "sh", args: ["-c", `sleep 30 & echo $! > ${pidFile}; while true; do echo xxxxxxxxxx; done`], role: "rclone" },
      { maxOutput: 2000, timeoutMs: 5000, env: childEnv({ PATH: "/usr/bin:/bin" }, { role: "rclone" }) },
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /too large/);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assertDead(result.pid);
    assertDead(Number(readFileSync(pidFile, "utf8")));
  });

  it("pins env split, metrics, timeout, spawned SQL, file mode, the zero uuid, and the repo root", async () => {
    const wranglerEnv = childEnv(
      {
        PATH: "/usr/bin",
        RCLONE_CONFIG: "/tmp/rclone.conf",
        AWS_ACCESS_KEY_ID: "akia-fixture",
        AWS_SECRET_ACCESS_KEY: SECRET,
        CLOUDFLARE_API_TOKEN: "cf-token",
      },
      { role: "wrangler" },
    );
    assert.equal(wranglerEnv.RCLONE_CONFIG, undefined);
    assert.equal(wranglerEnv.AWS_ACCESS_KEY_ID, undefined);
    assert.equal(wranglerEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(wranglerEnv.WRANGLER_SEND_METRICS, "false");
    assert.equal(wranglerEnv.CLOUDFLARE_API_TOKEN, "cf-token");
    assert.equal(childEnv({ PATH: "/bin" }, { role: "rclone" }).WRANGLER_SEND_METRICS, "false");
    assert.equal(RCLONE_TIMEOUT_MS, 30 * 60_000);
    let spawned = false;
    await assert.rejects(
      () =>
        runQuery(
          { command: "wrangler", args: ["d1", "execute", "db", "--remote", "--command", "SELECT 1; DROP TABLE t"] },
          "SELECT call_id FROM call_capture",
          {
            spawn() {
              spawned = true;
              throw new Error("spawned");
            },
          },
        ),
      (error) => error instanceof ExportError && error.code === "sql_refused",
    );
    assert.equal(spawned, false);
    const modeFile = join(root, "mode.txt");
    const previous = process.umask(0o222);
    try {
      writeFileNoFollow(modeFile, "x");
    } finally {
      process.umask(previous);
    }
    assert.equal(statSync(modeFile).mode & 0o777, 0o600);
    refuses(() => assertDatabaseId("00000000-0000-0000-0000-000000000000"), "bad_args");
    const realRepo = fileURLToPath(new URL("../..", import.meta.url));
    refuses(() => assertLocalOutput(join(realRepo, "worker", "inside-export")), "bad_args");
    const partialDir = join(root, "partials");
    const callDir = join(partialDir, "calls", KIT, CALL_A);
    mkdirSync(callDir, { recursive: true });
    const preexisting = join(callDir, "audio.wav.11111111.partial");
    const preexistingRandom = join(callDir, "audio.wav.bukeqiz7.partial");
    const preexistingCrc = join(callDir, "audio.wav.1a2b3c4.partial");
    const fresh = join(callDir, "audio.wav.bbbb2222.partial");
    const callDirB = join(partialDir, "calls", KIT, CALL_B);
    mkdirSync(callDirB, { recursive: true });
    const freshRandom = join(callDirB, "audio.wav.bukeqiz7.partial");
    const freshCrc = join(callDirB, "audio.wav.1a2b3c4.partial");
    const shortHex = join(callDir, "audio.wav.zz.partial");
    const longHex = join(callDir, `audio.wav.${"ab".repeat(8)}.partial`);
    const otherBase = join(callDir, "cover.wav.1a2b3c4d.partial");
    writeFileSync(preexisting, "old");
    writeFileSync(preexistingRandom, "old-random");
    writeFileSync(preexistingCrc, "old-crc");
    writeFileSync(fresh, "new");
    writeFileSync(freshRandom, "new-random");
    writeFileSync(freshCrc, "new-crc");
    writeFileSync(shortHex, "wide");
    writeFileSync(longHex, "longer");
    writeFileSync(otherBase, "other");
    writeFileSync(join(callDir, "transcript.json.abcdef01.partial"), "t");
    writeFileSync(join(callDir, "audio.wav"), "keep");
    writeFileSync(join(partialDir, "notes.partial"), "user");
    writeFileSync(join(partialDir, "calls", "mine.partial"), "user");
    writeFileSync(join(callDir, "audio.wav.partialx"), "user");
    writeFileSync(join(callDir, "audio.wav.123456789.partial"), "user");
    writeFileSync(join(callDir, "audio.wav.abcdefg1.partial"), "user");
    writeFileSync(join(callDir, "notes.12345678.partial"), "user");
    writeFileSync(join(callDir, "audio.wav.bak.12345678.partial"), "user");
    writeFileSync(join(callDir, "audio.WAV.12345678.partial"), "user");
    writeFileSync(join(partialDir, "audio.wav.12345678.partial"), "user");
    writeFileSync(join(partialDir, "calls", "audio.wav.12345678.partial"), "user");
    mkdirSync(join(partialDir, "calls", KIT), { recursive: true });
    writeFileSync(join(partialDir, "calls", KIT, "audio.wav.12345678.partial"), "user");
    mkdirSync(join(callDir, "sub"));
    writeFileSync(join(callDir, "sub", "audio.wav.12345678.partial"), "user");
    const outside = join(root, "outside-partial");
    mkdirSync(join(outside, CALL_A), { recursive: true });
    const victim = join(outside, CALL_A, "audio.wav.22222222.partial");
    writeFileSync(victim, "victim");
    symlinkSync(outside, join(partialDir, "calls", "linkedkit"));
    const victimFile = join(root, "victim-file.txt");
    writeFileSync(victimFile, "safe");
    const fileLink = join(callDir, "audio.wav.33333333.partial");
    symlinkSync(victimFile, fileLink);
    removePartialFiles(partialDir, new Set([preexisting, preexistingRandom, preexistingCrc]));
    assert.equal(existsSync(fresh), false);
    assert.equal(existsSync(freshRandom), false);
    assert.equal(existsSync(freshCrc), false);
    assert.equal(existsSync(join(callDir, "transcript.json.abcdef01.partial")), false);
    assert.equal(readFileSync(preexisting, "utf8"), "old");
    assert.equal(readFileSync(preexistingRandom, "utf8"), "old-random");
    assert.equal(readFileSync(preexistingCrc, "utf8"), "old-crc");
    assert.equal(readFileSync(shortHex, "utf8"), "wide");
    assert.equal(readFileSync(longHex, "utf8"), "longer");
    assert.equal(readFileSync(otherBase, "utf8"), "other");
    assert.equal(readFileSync(join(callDir, "audio.wav"), "utf8"), "keep");
    assert.equal(readFileSync(join(partialDir, "notes.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(partialDir, "calls", "mine.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "audio.wav.partialx"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "audio.wav.123456789.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "audio.wav.abcdefg1.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "notes.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "audio.wav.bak.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "audio.WAV.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(partialDir, "audio.wav.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(partialDir, "calls", "audio.wav.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(partialDir, "calls", KIT, "audio.wav.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(join(callDir, "sub", "audio.wav.12345678.partial"), "utf8"), "user");
    assert.equal(readFileSync(victim, "utf8"), "victim");
    assert.equal(lstatSync(join(partialDir, "calls", "linkedkit")).isSymbolicLink(), true);
    assert.equal(lstatSync(fileLink).isSymbolicLink(), true);
    assert.equal(readFileSync(victimFile, "utf8"), "safe");
    assert.equal(childTimeoutMs({ command: "rclone", args: ["copy"], role: "rclone" }), RCLONE_TIMEOUT_MS);
    assert.equal(childTimeoutMs({ command: "wrangler", args: ["d1"], role: "wrangler" }), WRANGLER_TIMEOUT_MS);
    assert.equal(childTimeoutMs({ command: "rclone", args: [] }, 50), 50);
  });

  async function interruptRun({ signal, second, phase, label, ignoreTerm = false, closePipes = false, expected }) {
    const bin = join(root, `sig-${label}`);
    const out = join(root, `out-${label}`);
    const log = join(root, `log-${label}`);
    const term = join(root, `term-${label}`);
    const started = join(root, `started-${label}`);
    mkdirSync(bin);
    const onTerm = ignoreTerm
      ? `process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); process.on("SIGHUP", () => {});`
      : `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(term)}, "term"); process.exit(${phase === "wrangler" ? 1 : 0}); });`;
    writeFileSync(
      join(bin, "wrangler"),
      phase === "gap"
        ? `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const sql = args[args.indexOf("--command") + 1] ?? "";
const body = (results) => JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false } }]);
if (sql.includes("call_log")) {
  process.on("SIGTERM", () => process.exit(1));
  appendFileSync(${JSON.stringify(log)}, "gap\\n");
  writeFileSync(${JSON.stringify(started)}, "gap");
  writeFileSync(${JSON.stringify(join(root, `pid-${label}`))}, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  appendFileSync(${JSON.stringify(log)}, "manifest\\n");
  process.stdout.write(body([{ call_id: ${JSON.stringify(CALL_A)}, kit_id: ${JSON.stringify(KIT)}, started_at: 10, ended_at: 20, audio_bytes: 64, status: "saved", expires_at: 9000000000000 }]));
}
`
        : phase === "wrangler"
        ? `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
${onTerm}
appendFileSync(${JSON.stringify(log)}, "wrangler\\n");
writeFileSync(${JSON.stringify(started)}, "wrangler");
writeFileSync(${JSON.stringify(join(root, `pid-${label}`))}, String(process.pid));
setInterval(() => {}, 1000);
`
        : `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "wrangler\\n");
const args = process.argv.slice(2);
const sql = args[args.indexOf("--command") + 1] ?? "";
const body = (results) => JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false } }]);
if (sql.includes("call_log")) process.stdout.write(body([]));
else process.stdout.write(body([{ call_id: ${JSON.stringify(CALL_A)}, kit_id: ${JSON.stringify(KIT)}, started_at: 10, ended_at: 20, audio_bytes: 64, status: "saved", expires_at: 9000000000000 }]));
`,
    );
    writeFileSync(
      join(bin, "rclone"),
      `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, (args[0] ?? "rclone") + "\\n");
if (args[0] === "copy") {
  const callDir = join(args[2], "calls", ${JSON.stringify(KIT)}, ${JSON.stringify(CALL_A)});
  mkdirSync(callDir, { recursive: true });
  writeFileSync(join(callDir, "audio.wav.bbbb2222.partial"), "new");
  writeFileSync(join(callDir, "transcript.json.bukeqiz7.partial"), "new-random");
  writeFileSync(join(callDir, "transcript.json.1a2b3c4.partial"), "new-crc");
  writeFileSync(join(callDir, "audio.wav.zz.partial"), "wide");
  writeFileSync(join(callDir, "audio.wav.${"ab".repeat(8)}.partial"), "longer");
  writeFileSync(join(callDir, "cover.wav.1a2b3c4d.partial"), "other");
  writeFileSync(${JSON.stringify(started)}, "copy");
  writeFileSync(${JSON.stringify(join(root, `pid-${label}`))}, String(process.pid));
  ${onTerm}
  setInterval(() => {}, 1000);
} else process.exit(0);
`,
    );
    chmodSync(join(bin, "wrangler"), 0o755);
    chmodSync(join(bin, "rclone"), 0o755);
    if (phase === "rclone") {
      const callDir = join(out, "calls", KIT, CALL_A);
      mkdirSync(callDir, { recursive: true });
      writeFileSync(join(callDir, "audio.wav.11111111.partial"), "old");
      writeFileSync(join(callDir, "audio.wav.bukeqiz7.partial"), "old-random");
      writeFileSync(join(callDir, "audio.wav.1a2b3c4.partial"), "old-crc");
      writeFileSync(join(out, "notes.partial"), "user");
    }
    const stderr = [];
    const proc = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./export-recordings.mjs", import.meta.url)),
        "--out",
        out,
        "--remote",
        "r2calls:yada-diy-test-calls",
        "--allow-global-wrangler",
        "--allow-config",
        "--database-id",
        "11111111-1111-4111-8111-111111111111",
        ...(phase === "rclone" ? ["--force"] : []),
      ],
      { env: { PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: process.env.HOME ?? "/tmp" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    proc.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (existsSync(started)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(started), stderr.join(""));
    if (closePipes) {
      proc.stdout.destroy();
      proc.stderr.destroy();
    }
    const marked = Date.now();
    process.kill(proc.pid, signal);
    if (second) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try {
        process.kill(proc.pid, second);
      } catch {
        // The first signal already ended the process.
      }
    }
    const code = await Promise.race([
      new Promise((resolve) => proc.on("close", resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error(stderr.join(""))), 4_000)),
    ]);
    assert.ok(Date.now() - marked < 1_500, `exit took ${Date.now() - marked}ms`);
    assert.equal(code, expected, stderr.join(""));
    if (!closePipes) {
      const interruptedLines = stderr.join("").split("\n").filter((line) => line.includes("interrupted"));
      assert.equal(interruptedLines.length, 1, stderr.join(""));
    }
    assert.equal(existsSync(join(out, "verify-report.json")), false);
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    if (phase === "rclone") {
      assert.deepEqual(lines.filter((line) => line === "check"), []);
      assert.equal(lines.includes("copy"), true);
      const callDir = join(out, "calls", KIT, CALL_A);
      assert.equal(existsSync(join(callDir, "audio.wav.bbbb2222.partial")), false);
      assert.equal(readFileSync(join(callDir, "audio.wav.11111111.partial"), "utf8"), "old");
      assert.equal(readFileSync(join(callDir, "audio.wav.bukeqiz7.partial"), "utf8"), "old-random");
      assert.equal(readFileSync(join(callDir, "audio.wav.1a2b3c4.partial"), "utf8"), "old-crc");
      assert.equal(readFileSync(join(callDir, "audio.wav.zz.partial"), "utf8"), "wide");
      assert.equal(readFileSync(join(callDir, `audio.wav.${"ab".repeat(8)}.partial`), "utf8"), "longer");
      assert.equal(readFileSync(join(callDir, "cover.wav.1a2b3c4d.partial"), "utf8"), "other");
      assert.equal(existsSync(join(callDir, "transcript.json.bukeqiz7.partial")), false);
      assert.equal(existsSync(join(callDir, "transcript.json.1a2b3c4.partial")), false);
      assert.equal(readFileSync(join(out, "notes.partial"), "utf8"), "user");
    } else if (phase === "gap") {
      const found = [];
      const walk = (dir) => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else found.push(full);
        }
      };
      walk(out);
      assert.deepEqual(found, []);
    } else {
      assert.deepEqual(lines, ["wrangler"]);
    }
    if (!ignoreTerm && phase !== "gap") assert.equal(readFileSync(term, "utf8"), "term");
    const pidPath = join(root, `pid-${label}`);
    if (existsSync(pidPath)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertDead(Number(readFileSync(pidPath, "utf8")));
    }
    return { out, lines };
  }

  for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    it(`does not continue the rclone phase after ${signal}`, { timeout: 20_000 }, () =>
      interruptRun({ signal, phase: "rclone", label: `rclone-${signal}`, expected }),
    );
    it(`does not continue the wrangler phase after ${signal}`, { timeout: 20_000 }, () =>
      interruptRun({ signal, phase: "wrangler", label: `wrangler-${signal}`, expected }),
    );
  }

  it("keeps the first signal when a second arrives", { timeout: 20_000 }, () =>
    interruptRun({ signal: "SIGINT", second: "SIGTERM", phase: "rclone", label: "double", expected: 130 }),
  );

  it("sigkills a child that ignores SIGTERM within the grace period", { timeout: 20_000 }, () =>
    interruptRun({ signal: "SIGINT", phase: "rclone", label: "ignore", ignoreTerm: true, expected: 130 }),
  );

  it("cleans up on hangup when the output pipe is already closed", { timeout: 20_000 }, () =>
    interruptRun({ signal: "SIGHUP", phase: "rclone", label: "hangup", closePipes: true, expected: 129 }),
  );

  it("writes nothing when the signal arrives during the gap query", { timeout: 20_000 }, () =>
    interruptRun({ signal: "SIGINT", phase: "gap", label: "gap", expected: 130 }),
  );

  it("exits 141 when the output pipe is closed before the first write", { timeout: 10_000 }, async () => {
    const bin = join(root, "sig-closed");
    const out = join(root, "out-closed");
    const log = join(root, "log-closed");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "wrangler"),
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "wrangler\\n");
process.stdout.write("[]");
`,
    );
    writeFileSync(
      join(bin, "rclone"),
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "rclone\\n");
`,
    );
    chmodSync(join(bin, "wrangler"), 0o755);
    chmodSync(join(bin, "rclone"), 0o755);
    const proc = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./export-recordings.mjs", import.meta.url)),
        "--out",
        out,
        "--remote",
        "r2calls:yada-diy-test-calls",
        "--allow-global-wrangler",
        "--allow-config",
        "--database-id",
        "11111111-1111-4111-8111-111111111111",
      ],
      { env: { PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: process.env.HOME ?? "/tmp" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    proc.stdout.destroy();
    proc.stderr.destroy();
    const code = await Promise.race([
      new Promise((resolve) => proc.on("close", resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error("closed pipe did not exit")), 4_000)),
    ]);
    assert.equal(code, 141);
    assert.equal(existsSync(log), false);
    const found = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else found.push(full);
      }
    };
    walk(out);
    assert.deepEqual(found, []);
  });

  it("removes this run's partials when the process throws", { timeout: 10_000 }, async () => {
    const bin = join(root, "sig-throw");
    const out = join(root, "out-throw");
    const callDir = join(out, "calls", KIT, CALL_A);
    const fresh = join(callDir, "audio.wav.00000000.partial");
    const preexisting = join(callDir, "audio.wav.11111111.partial");
    mkdirSync(callDir, { recursive: true });
    writeFileSync(preexisting, "old");
    const preload = join(root, "throw-preload.mjs");
    const orderLog = join(root, "throw-order.txt");
    writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const events = [];
const realKill = process.kill;
process.kill = function (pid, signal, ...rest) {
  events.push("kill:" + String(signal));
  return realKill.call(process, pid, signal, ...rest);
};
const realUnlink = fs.unlinkSync;
fs.unlinkSync = function (file, ...rest) {
  events.push("unlink");
  return realUnlink.call(fs, file, ...rest);
};
syncBuiltinESMExports();
process.on("exit", () => {
  if (process.env.YY_ORDER_LOG) fs.writeFileSync(process.env.YY_ORDER_LOG, events.join("\\n"));
});
setInterval(() => {
  if (process.env.YY_THROW_PARTIAL && fs.existsSync(process.env.YY_THROW_PARTIAL)) {
    events.push("throw");
    throw new Error("upstream said password=hunter2xyz");
  }
}, 20);
`,
    );
    mkdirSync(bin);
    writeFileSync(
      join(bin, "wrangler"),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const sql = args[args.indexOf("--command") + 1] ?? "";
const body = (results) => JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false } }]);
if (sql.includes("call_log")) process.stdout.write(body([]));
else process.stdout.write(body([{ call_id: ${JSON.stringify(CALL_A)}, kit_id: ${JSON.stringify(KIT)}, started_at: 10, ended_at: 20, audio_bytes: 64, status: "saved", expires_at: 9000000000000 }]));
`,
    );
    writeFileSync(
      join(bin, "rclone"),
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "copy") {
  const dir = join(args[2], "calls", ${JSON.stringify(KIT)}, ${JSON.stringify(CALL_A)});
  mkdirSync(dir, { recursive: true });
  let n = 0;
  const write = () => {
    writeFileSync(join(dir, "audio.wav." + n.toString(16).padStart(8, "0") + ".partial"), "new");
    n += 1;
  };
  write();
  setInterval(write, 5);
} else process.exit(0);
`,
    );
    chmodSync(join(bin, "wrangler"), 0o755);
    chmodSync(join(bin, "rclone"), 0o755);
    const stderr = [];
    const proc = spawn(
      process.execPath,
      [
        "--import",
        preload,
        fileURLToPath(new URL("./export-recordings.mjs", import.meta.url)),
        "--out",
        out,
        "--remote",
        "r2calls:yada-diy-test-calls",
        "--allow-global-wrangler",
        "--allow-config",
        "--database-id",
        "11111111-1111-4111-8111-111111111111",
        "--force",
      ],
      {
        env: {
          PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
          HOME: process.env.HOME ?? "/tmp",
          YY_THROW_PARTIAL: fresh,
          YY_ORDER_LOG: orderLog,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    proc.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    const code = await Promise.race([
      new Promise((resolve) => proc.on("close", resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error(stderr.join("") || "throw did not exit")), 4_000)),
    ]);
    const text = stderr.join("");
    assert.equal(code, 1, text);
    assert.match(text, /export failed:/);
    assert.match(text, /<redacted>/);
    assert.equal(text.includes("hunter2xyz"), false);
    assert.equal(existsSync(fresh), false);
    assert.equal(readFileSync(preexisting, "utf8"), "old");
    assert.deepEqual(
      readdirSync(callDir).filter((name) => name.endsWith(".partial")).sort(),
      ["audio.wav.11111111.partial"],
    );
    const order = readFileSync(orderLog, "utf8").split("\n").filter(Boolean);
    const threw = order.indexOf("throw");
    const after = threw >= 0 ? order.slice(threw + 1) : [];
    const killAt = after.indexOf("kill:SIGKILL");
    const unlinkAt = after.indexOf("unlink");
    assert.ok(threw >= 0, order.join(","));
    assert.ok(killAt >= 0, order.join(","));
    assert.ok(unlinkAt > killAt, order.join(","));
  });

  it("keeps the interrupt exit code when a timer throws during the grace period", { timeout: 10_000 }, async () => {
    const bin = join(root, "sig-grace");
    const out = join(root, "out-grace");
    const started = join(root, "started-grace");
    mkdirSync(bin);
    const preload = join(root, "grace-preload.mjs");
    writeFileSync(
      preload,
      `process.on("SIGINT", () => {
  setTimeout(() => {
    throw new Error("upstream said password=hunter2xyz");
  }, 50);
});
`,
    );
    writeFileSync(
      join(bin, "wrangler"),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const sql = args[args.indexOf("--command") + 1] ?? "";
const body = (results) => JSON.stringify([{ success: true, results, meta: { rows_written: 0, changed_db: false } }]);
if (sql.includes("call_log")) process.stdout.write(body([]));
else process.stdout.write(body([{ call_id: ${JSON.stringify(CALL_A)}, kit_id: ${JSON.stringify(KIT)}, started_at: 10, ended_at: 20, audio_bytes: 64, status: "saved", expires_at: 9000000000000 }]));
`,
    );
    writeFileSync(
      join(bin, "rclone"),
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "copy") {
  writeFileSync(${JSON.stringify(started)}, "copy");
  setInterval(() => {}, 1000);
} else process.exit(0);
`,
    );
    chmodSync(join(bin, "wrangler"), 0o755);
    chmodSync(join(bin, "rclone"), 0o755);
    const stderr = [];
    const proc = spawn(
      process.execPath,
      [
        "--import",
        preload,
        fileURLToPath(new URL("./export-recordings.mjs", import.meta.url)),
        "--out",
        out,
        "--remote",
        "r2calls:yada-diy-test-calls",
        "--allow-global-wrangler",
        "--allow-config",
        "--database-id",
        "11111111-1111-4111-8111-111111111111",
      ],
      { env: { PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: process.env.HOME ?? "/tmp" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    proc.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (existsSync(started)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(existsSync(started), stderr.join(""));
    process.kill(proc.pid, "SIGINT");
    const code = await Promise.race([
      new Promise((resolve) => proc.on("close", resolve)),
      new Promise((_, reject) => setTimeout(() => reject(new Error(stderr.join("") || "grace throw did not exit")), 4_000)),
    ]);
    const text = stderr.join("");
    assert.equal(code, 130, text);
    assert.equal(text.includes("hunter2xyz"), false);
    assert.equal(text.split("\n").filter((line) => line.includes("interrupted")).length, 1);
  });

  it("kills the child process group when the leader exits", { timeout: 10_000 }, async () => {
    const pidFile = join(root, "leader-sleep.pid");
    const started = Date.now();
    try {
      const result = await spawnCaptured(
        { command: "sh", args: ["-c", `sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 0`], role: "rclone" },
        { timeoutMs: 5000, env: childEnv({ PATH: "/usr/bin:/bin" }, { role: "rclone" }) },
      );
      assert.equal(result.code, 0);
      assert.ok(Date.now() - started < 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertDead(Number(readFileSync(pidFile, "utf8")));
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        // The group kill already reaped it, or the pid file was never written.
      }
    }
  });
});
