# Bulk export of call recordings

Operator script for a copy of DIY call recordings and their transcripts. It does not deploy, does not change the Worker, and does not upload.

This script does not run on Windows.

Run it from `worker/` after `npm ci`:

```sh
node scripts/export-recordings.mjs --help
npm run export:recordings -- --help
```

`rclone` must be on `PATH`. Wrangler is the copy installed by `npm ci`. Commands are argument lists, with no shell. The script does not accept SQL.

## What it reads

Recordings live in the R2 bucket bound as `CALL_CAPTURE`. In `wrangler.test.jsonc` that bucket is `yada-diy-test-calls`. Keys are `calls/<kitId>/<callId>/audio.wav` (mono 16 kHz μ-law WAV) and, when the call has one, `transcript.json` beside it.

Wrangler has no `r2 list` command, so the manifest comes from D1:

| Table | What a row is |
| --- | --- |
| `call_capture` (migration 0011) | A call whose recording switch was on. `status` is `recording`, `saved`, or `not_saved`. Only `saved` has an assembled `audio.wav`. `audio_bytes` is the WAV object size, header included. |
| `call_log` (migration 0012) | Every call, recorded or not. `other_party` is a contact name, the last 4 digits, or null. |

The default wrangler config is `wrangler.test.jsonc`. Another `-c` file is refused unless you pass `--allow-config`. The database name is `CONFIG_DB`'s `database_name` in that file (`yada-diy-test-config` for the test Worker). Before a real run, replace `REPLACE_WITH_TEST_D1_DATABASE_ID` in that file with the id from `npx wrangler d1 create` (see [SETUP.md](SETUP.md)). A real run refuses a placeholder id before it starts wrangler. `--database-id <uuid>` overrides that id and requires `--allow-config`, because it selects a database by id rather than by the test config's name. Before the first query it prints the database. With no override that line is the config name and id. With `--database-id` the line is that id alone, because the config name is not the database being queried. It always passes `--remote`. The wrangler binary is this repo's `node_modules/wrangler`. `--allow-global-wrangler` is what uses a `wrangler` on `PATH` instead. The rclone remote must name the config's `CALL_CAPTURE` bucket (`r2calls:yada-diy-test-calls` for the test Worker). A different bucket is refused.

## What it writes

`--out` is required. It is resolved with `realpath`, and it must be a local directory outside this repository (the comparison ignores case on macOS). Windows is not supported. A dangling symlink is refused, and so is a `calls/` directory that is itself a symlink. A path that contains `:` is refused, so the destination cannot be an rclone remote. A directory that already has files needs `--force`. For the run, the process umask is `077`. The script creates directories mode `0700`, chmod's an existing `--out` to `0700` as well, and writes the files it creates itself mode `0600`.

| File | Contents |
| --- | --- |
| `manifest.json`, `manifest.csv` | Every matching `call_capture` row: `call_id`, `kit_id`, `started_at`, `ended_at`, `audio_bytes`, `status`, `expires_at`. Times are Unix milliseconds. |
| `include.txt` | Keys for saved calls: `calls/<kit>/<call>/audio.wav` and `transcript.json`. |
| `calls/<kit>/<call>/audio.wav` | The recording, when `status` is `saved`. |
| `calls/<kit>/<call>/transcript.json` | Copied when the bucket has one. The script never opens it. |
| `verify-report.json` | Saved count, files present, missing calls, size mismatches, rclone exit codes. |
| `gap-report.json`, `gap-report.csv` | Answered calls in range with no saved recording. |

A rerun into the same directory needs `--force`. The first `rclone copy` uses `--size-only`, which only skips a file whose size already matches. That is not the proof. `rclone check` then compares size and, when the remote has a hash, the hash. Files the check marks missing or different, and that are in this run's include list, are copied again with `--ignore-times` and checked once more. When that second copy and the final check both succeed, the run exits 0 and the verify report says `recovered`. `--no-redownload` skips that second copy. The copy does not delete local files.

An empty manifest (no `call_capture` rows) exits 0 and prints `manifest 0 calls, 0 saved. Nothing to download.` rclone is not run. A manifest with rows but none `saved` does the same. Do not point `rclone --include-from` at an empty `include.txt` yourself.

## Queries

Both statements are built in `scripts/export-recordings-lib.mjs`. The process refuses any SQL that is not one `SELECT`: a second statement, a comment, `INSERT`, `UPDATE`, `DELETE`, `DROP`, `UNION`, and the other write forms. There is no flag for SQL. `--command`, `--sql`, `--file`, and `--local` are refused.

`--since` and `--until` both filter `started_at`, as a half-open range `[since, until)`. A call that starts at the `--until` instant belongs to the next window, so adjacent windows do not overlap and do not leave a call out. The gap query uses those same bounds. A value is a real UTC calendar day (`2026-11-01`, that midnight), a UTC instant with an uppercase `Z` (`2026-11-01T00:00:00Z`), or 13-digit Unix milliseconds. The year has to be 2000 or later, including the 13-digit form. `2026-02-30`, a lowercase `z`, an offset, and a locale string are refused. `--since 2026-11-01 --until 2026-12-01` is every start in November UTC. `--kit` is one kit id.

The manifest query reads `call_capture` only. The gap query is a `SELECT` of answered `call_log` rows left-joined to `call_capture` on `call_id` and `kit_id`. Both statements end with `LIMIT 20001`. More than 20,000 rows is refused; narrow the dates. The two queries run one after the other, before the download, so they share one pair of bounds.

Wrangler is invoked as `wrangler d1 execute <database> --remote --json --command <SELECT> -c <config>`. The statement has already been checked to be one `SELECT`, and a result that reports `rows_written` or `changed_db` aborts the run. That check is in this process only. It does not limit what the Cloudflare token wrangler uses is allowed to do. Sign in with `npx wrangler login` on the account that owns the test Worker, or set `CLOUDFLARE_API_TOKEN` to a token that can read this D1 database and nothing broader. The child process receives that token when it is set, and the script does not print it.

## Download and check

The rclone remote is the source and `--out` is the destination, in that order. The script runs `rclone copy` and then `rclone check`. It does not run `sync` or `move`. Each child gets its own environment, not the parent shell. Both get `PATH`, `HOME`, `USER`, `LOGNAME`, locale (`LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`), `TMPDIR` (and `TMP` / `TEMP`), `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, CA bundle variables, and `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`. Wrangler also gets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_API_KEY`, and `CLOUDFLARE_ACCOUNT_ID` when they are set. rclone also gets `RCLONE_CONFIG`, `RCLONE_CONFIG_*`, and `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE`, and `AWS_REGION`. `RCLONE_VERBOSE`, `RCLONE_DUMP`, and a parent `RCLONE_LOG_LEVEL` are not copied; the rclone child is set to `NOTICE`. A timeout kills the child process group: wrangler after 2 minutes, rclone after 30 minutes. Ctrl-C, SIGTERM, and SIGHUP set a flag that stops every later spawn and write. A write to a closed output pipe does the same. The script notices that on its next write. A run that already finished keeps its own exit code. The script sends SIGTERM to each child process group, waits up to 200 ms, sends SIGKILL, then deletes rclone partials created during this run. It prints `interrupted; <out> is incomplete` and exits 128 plus the signal number (129 for hangup, 141 for a closed pipe). rclone before 1.63 writes the final name, so an interrupt can leave a short `audio.wav`. rclone 1.63 through 1.67 names a partial `audio.wav.bukeqiz7.partial`: eight characters, consonant and vowel alternating, then a digit. rclone 1.68 through 1.71.0 uses an unpadded CRC, `audio.wav.<1-8 hex>.partial`. rclone 1.71.1 and newer inserts exactly 8 hex characters: `audio.wav.<8 hex>.partial`. The same suffixes are used for `transcript.json`. rclone 1.68 and newer reuse the same partial name, so a partial left by an earlier killed run is kept. Only those names under `calls/<kit>/<call>/`, and only if they were not already there when the run started, are deleted. A symlink and any other file are left alone. A SIGKILL of the script itself cannot do that cleanup. Output over the capture cap kills the process group and keeps none of that output. Text from a failed command scrubs each whole line that falls in a head or a tail window, replaces any line longer than 1 MiB with a length marker, then keeps the first 900 characters of the head and the last 900 of the tail. A secret is scrubbed before that cut, so a fragment is not printed. The script checks that this repo's wrangler exists before it creates the output directory.

`rclone check` compares size, and the hash when the remote has one. A single-part R2 ETag is an MD5. A multipart object may have no MD5; check then uses size. Each local `audio.wav` is also compared to the manifest `audio_bytes`. `transcript.json` is not part of that count. A missing transcript is not a failure. A missing or wrong-sized `audio.wav` is. A hash or size difference is downloaded again once and checked again.

Exit `0` means the number of `saved` manifest rows equals the number of `audio.wav` files under `calls/<kit>/<call>/`, every one of those files has the manifest `audio_bytes` length, there is no extra `audio.wav`, and rclone check passed. Exit `1` is a mismatch, a failed check, or a failed query. Exit `2` is a refused argument, a refused statement, or a transfer that is not a download. Missing and mismatched calls are printed and listed in `verify-report.json`.

A saved row whose `expires_at` is already past is still downloaded when it is in this manifest. The gap report calls it `saved_past_expiry` only when that same manifest row was downloaded, the local size matches, and the final check passed. Otherwise it is `expired` (the file was missing or the wrong size) or `unverified` (this run did not check that file). It is not counted as a call without a recording only in the `saved_past_expiry` case.

## Gap report

Answered calls in the same range that do not still have a saved recording:

| `capture_status` | Meaning |
| --- | --- |
| `missing` | No `call_capture` row. |
| `not_saved` | The row is `not_saved`. |
| `recording` | The row is still `recording`. |
| `expired` | The row is `saved`, `expires_at` is at or before now, and the file was not downloaded and verified. |
| `saved_past_expiry` | The row is in this manifest, retention has passed, the local file matched, and the transfer check passed. |
| `unverified` | The capture row was not in this manifest, or the transfer check did not succeed, so the file was not confirmed. |

A `saved` row that has not expired is left out. `other_party` is masked with the same rules as the Worker: format characters are stripped, digits in other scripts are read as ASCII, an emergency number or word becomes null, and a longer number is kept as its last 4 digits. The report is metadata. The script does not print transcript text and does not log audio.

## Credentials

Create the R2 token yourself. The script never creates one, and it never reads, stores, or prints the secret.

Use a token whose permission is **Object Read only**, applied to the one bucket (`yada-diy-test-calls` for a test-Worker rehearsal). That permission can list and get objects. Do not grant write or admin.

Put the Access Key ID and Secret Access Key in the rclone config (`rclone config` writes `~/.config/rclone/rclone.conf`) or in the environment variables rclone already reads, such as `RCLONE_CONFIG_R2CALLS_ACCESS_KEY_ID` and `RCLONE_CONFIG_R2CALLS_SECRET_ACCESS_KEY`. The script does not accept those values as flags. It sets rclone's log level to `NOTICE` for the child process so a debug setting in the parent shell is not what rclone runs with. Child output is scrubbed before it is printed.

After the export, revoke the token and delete the rclone remote (`rclone config delete r2calls`). Keep `--out` on an encrypted disk. The script does not copy it anywhere else.

## Rehearsal on test calls

This rehearsal reads the private test Worker. It does not deploy, does not create a token for you, and does not place a call. Use calls that are already `saved` on that Worker (the phone's recording switch was on when the call started, and the call has finished).

1. From `worker/`, install dependencies if you have not: `npm ci`.
2. In the Cloudflare dashboard open **R2 → Manage R2 API tokens → Create API token**. Choose **Object Read only** and apply it only to the bucket `yada-diy-test-calls`. Do not add a write permission. Copy the Access Key ID and Secret Access Key from the confirmation page.
3. Create the rclone remote. Prefer `rclone config` so the secret is not in shell history:
   - name: `r2calls`
   - type: `s3`
   - provider: `Cloudflare`
   - access key and secret: paste at the prompts
   - endpoint: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
   - acl: `private`
4. Pick a directory on an encrypted disk, outside this checkout. The examples below use `/path/on/encrypted/disk/yy-test-export`.
5. Log in to wrangler once if this machine has no session: `npx wrangler login`. Prefer an account token that can read the test D1 database. The script does not print it. Its SELECT check runs in this process only and does not limit that token.
6. Put the real D1 id in `wrangler.test.jsonc` (`REPLACE_WITH_TEST_D1_DATABASE_ID`). A run without `--dry-run` refuses a placeholder id. To pass the id on the command instead, add `--allow-config --database-id <uuid>`. The dry-run prints the database before the queries: the config name and id, or `database id <uuid>` alone when `--database-id` is set. `--database-id` requires `--allow-config`. Then dry-run from `worker/`. Nothing is queried and nothing is downloaded:

```sh
node scripts/export-recordings.mjs \
  --out /path/on/encrypted/disk/yy-test-export \
  --remote r2calls:yada-diy-test-calls \
  --since 2026-11-01 \
  --until 2026-12-01 \
  --dry-run
```

   Leave `-c` unset so the config stays `wrangler.test.jsonc`. Do not pass `-c wrangler.jsonc`. The printed database is `yada-diy-test-config` and the printed bucket is `yada-diy-test-calls`. Optional: add `--kit kit_desk_handset` when the test calls are on that kit.
7. Read the two queries. Each is one `SELECT`, and both filter `started_at >= since AND started_at < until`. The first reads `call_capture`. The second reads answered `call_log` rows and left-joins `call_capture` on `call_id` and `kit_id`. `--until 2026-12-01` is the first instant of December, so a call that starts then is not in this window.
8. Read the rclone lines. `rclone copy` and `rclone check` both name `r2calls:yada-diy-test-calls` first and the local directory second.
9. Run the same command without `--dry-run`.
10. Exit 0, `verify-report.json` with `"ok": true`, and `manifest.csv` whose `audio_bytes` match the local `audio.wav` lengths are the success check. `gap-report.json` lists answered test calls that have no saved recording. You do not need to open `transcript.json` to confirm the export.
11. Revoke the R2 token in the dashboard. Run `rclone config delete r2calls`. Leave the directory on the encrypted disk.

## Tests

`npm test` runs `npm run test:scripts`, which includes `scripts/export-recordings-checks.mjs`. The fixtures are made-up kit and call ids. Phone numbers in the mask tests are fictional, and the fixtures contain no transcript text.
