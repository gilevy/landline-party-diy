# Call downloads (recording steps 7 and 8)

Built 2026-11-17. Not deployed.

It reads only what step 4 stores: the `call_capture` row and `calls/<kitId>/<callId>/audio.wav` in the
`CALL_CAPTURE` bucket, plus step 5's `transcript.json` next to it when one exists. Step 4 binds the bucket in both
wrangler configs (on the maintainer's OK, 2026-11-18). A Worker without the binding answers every download route with 503
`capture_unavailable`.

## Routes

All three are the signed-in operator's only: the same session cookie check as every other operator route. The POST
also passes the origin and CSRF check. A phone's device token gets 401.

| Route | Answer |
| --- | --- |
| `GET /v0/kits/:kitId/calls` | `{ kitId, recording, truncated, calls: [{ callId, startedAt, durationMs, expiresAt }] }`, newest first, at most 500. `truncated` is true when an older call exists and was left out. Only downloadable calls. The minimum the tick boxes need; step 6 adds the first caller line, `not_saved` rows and the player. |
| `GET /v0/calls/:callId/export` | A zip with one folder, `2026-11-17 16-12 UTC Kitchen Phone/`, holding `audio.wav` and, when the call has one, `transcript.json`. 404 otherwise. |
| `POST /v0/calls/export` `{ callIds }` | One streamed zip, a folder per call, in the order sent. 1 to `maxCallsPerZip` ids, or 400. Calls that can't be downloaded are left out and named in `skipped.txt`. If none of them can be downloaded the answer is 404. |

A call can be downloaded only while all three hold: its `call_capture` row says `saved`, `expires_at` is still in
the future, and its phone has recording on. A phone whose recording was switched off keeps its stored calls until they
expire, but none of them is listed or downloadable. Switching recording back on makes them downloadable again.

`transcript.json` is copied byte for byte. A plain-text `transcript.txt` is not added yet. Step 5's branch has a
`transcriptPlainText()` helper made for this, and adding the file is a small follow-up once step 5 is merged.

The only log line is a content-free `capture_read` event, one per download, with the kit id for a single call and
nothing else for a zip. Call ids, audio and text are never logged.

## The zip

Entries are *stored* (not compressed). WAV speech barely compresses, and compressing costs CPU. The writer
(`backend/src/zip.ts`) opens one R2 object at a time, only when the browser has taken the bytes before it.
When the capture writer stored the WAV's CRC-32 in the object's `customMetadata.crc32`, the bytes pass through
untouched. `assemble` stores that CRC, and a WAV the daily sweep keeps still has it. The CRC is missing only when the
stored segments did not match what the recorder queued, so `assemble` omitted it. A WAV with no `crc32` is buffered
(about 14.4 MB of μ-law at the 15-minute cap, about 28.8 MB for a 16-bit PCM file of the same length) and its CRC is
computed before the entry is opened, then written on that same known-size path. A transcript and `skipped.txt` are
buffered the same way. There is no data-descriptor path. Plain zip, no zip64: the cap keeps every archive under 4 GiB.
DOS times in the headers are UTC, at 2-second resolution.

`bodyOf` copies the stored bytes and does not read the WAV header. A μ-law call and a PCM call from the build already on the test Worker export the same way. The test `zips a μ-law call with its stored CRC and header, and still zips a PCM call unchanged` covers both.

Both variants were checked with `unzip -t`, Python's `zipfile.testzip`, macOS `ditto -x -k` (the Archive Utility
engine) and `bsdtar`.

## The cap: 2 calls per zip, and how it was found

Cloudflare's Workers limits (developers.cloudflare.com/workers/platform/limits, read 2026-11-17; page updated Nov 13, 2026):

| Limit | Free | Paid |
| --- | --- | --- |
| Subrequests per request (R2 and D1 calls count) | 50 | 10,000 |
| CPU per HTTP request | 10 ms | 30 s default, up to 5 min |
| Memory per isolate | 128 MB | 128 MB |
| Response body size and duration while the client is connected | no limit | no limit |

Measured with `node scripts/measure-export.mjs` (Node 22.23.4, V8, a different version from the Worker runtime) on
2026-11-19 UTC. It runs the real zip writer over synthetic fifteen-minute calls and prints the median of five runs.
μ-law is the agent step's `maxAgentDurationMs` (900000) at mono 16 kHz, 8-bit: `16000 * 900` bytes, plus the 58-byte
header from `captureWavHeader`, 14.4 MB. PCM is the same fifteen minutes as 16-bit samples plus a 44-byte header,
28.8 MB, which is what a recording from the build already on the test Worker still is. "Buffered, no stored CRC" is a
WAV whose object has no `crc32`: the bytes are copied and the CRC is computed before the entry opens. That is not the
sweep. A WAV the sweep keeps was written by `assemble` and normally already has `crc32`.

The figure is the median. The five runs are in parentheses, first run first. The first run of the process pays for
warming the writer up. That cold run for one μ-law call was 13.2 ms, over the 10 ms budget, so even a cap of 1 can
miss 10 ms before the writer is warm. The Node 24.22.1 numbers below are one pass on another runtime, not this
median. Confirm in Observability after real exports.

| Calls | Format | CPU, stored CRC | CPU, buffered, no stored CRC | Peak memory, stored / buffered | Zip size |
| --- | --- | --- | --- | --- | --- |
| 1 | μ-law, 14.4 MB | 1.4 ms (13.2, 1.4, 0.9, 0.9, 1.4) | 27.0 ms (30.1, 27.0, 20.2, 31.2, 15.3) | +1.8 MB / +14.4 MB | 14.4 MB |
| 2 | μ-law, 14.4 MB | 1.1 ms (3.8, 1.7, 0.6, 1.1, 0.5) | 38.4 ms (57.1, 57.3, 38.4, 37.8, 33.6) | +0.9 MB / +28.7 MB | 28.8 MB |
| 3 | μ-law, 14.4 MB | 0.9 ms (2.1, 0.9, 2.0, 0.8, 0.6) | 53.6 ms (53.6, 55.1, 48.2, 45.3, 55.5) | under +2 MB / +28.7 MB | 43.2 MB |
| 1 | PCM, 28.8 MB | 0.5 ms (0.4, 1.4, 0.5, 0.4, 0.5) | 37.1 ms (35.4, 51.1, 37.1, 41.1, 29.9) | under +2 MB / +28.8 MB | 28.8 MB |
| 2 | PCM, 28.8 MB | 0.9 ms (2.6, 0.9, 1.0, 0.8, 0.9) | 59.7 ms (75.7, 60.0, 59.7, 59.7, 59.6) | under +2 MB / +57.4 MB | 57.6 MB |
| 3 | PCM, 28.8 MB | 1.4 ms (3.2, 1.2, 1.4, 1.4, 1.3) | 89.7 ms (104.8, 91.4, 89.4, 89.7, 89.4) | under +2 MB / +57.5 MB | 86.4 MB |

Once the writer is warm, two stored-CRC calls cost about 1 ms here whether they are μ-law or PCM. The extra PCM bytes
did not show up as extra CPU: a stored CRC is piped, and the zip does not decode the samples. A WAV with no stored CRC
costs tens of milliseconds and a buffer about the size of the file. The Node figures also include the synthetic source
stream, so they overstate the Worker slightly. The Worker itself will be measured after deploy.

An independent run on Node 24.22.1, one pass and not a median, measured 7 ms, 11 ms and 11 ms for one, two and three
stored-CRC μ-law calls, and 26 / 56 / 83 ms buffered. Two stored-CRC calls at 11 ms is over the 10 ms Free-plan budget.
That run is why the cap is not treated as comfortably inside 10 ms.

Encoding is not part of the download. `node scripts/measure-export.mjs` prints one fifteen-minute pass and then the
median of five ten-second timings. On 2026-11-19 UTC that line was `15 min 97.92 ms CPU (1.09 ms per 10 s of that
one run); 10 s segment median 5.45 ms CPU [6.24, 5.45, 10.90, 1.11, 1.12]`. A ten-second interval is too short for a
stable CPU sample, so the per-segment figure is the long pass, 1.09 ms. `writeBefore` does that once per segment, on
the call, after the segment can no longer take late audio. It does not run when a zip is built.

What sets the cap:

1. **CPU on the Free plan.** The cap stays 2, for a μ-law call and for an older PCM call. On this machine the median
   of five stored-CRC runs was about 1 ms for two full calls of either format, so the PCM files do not earn a lower
   cap: two fifteen-minute PCM calls are 57.6 MB, twice the μ-law pair, and they measured 0.9 ms against the μ-law
   pair's 1.1 ms. The cap is not raised to 3. The independent run was already 11 ms at two stored-CRC μ-law calls, and
   three calls with no stored CRC measured 53.6 ms (μ-law) and 89.7 ms (PCM) here. Two long calls of either format may
   still exceed 10 ms on the Free plan, because that 11 ms run did, and a runtime that charges the copy would charge
   the larger PCM pair first. Confirm in Observability after real exports. A Paid plan's default 30 s covers either
   path and could raise the cap.
2. **Subrequests (Free plan).** One zip makes 3 D1 queries and 2 R2 reads per call: 3 + 2n ≤ 50 means n ≤ 23. Two is
   inside that.
3. **Memory.** A stored-CRC zip stays flat (under +2 MB). A WAV with no stored CRC is buffered, about 14.4 MB of μ-law
   or 28.8 MB of PCM, and two of the PCM files peaked at +57.4 MB, still under the 128 MB isolate limit.
   `transcript.json` is at most 256 KB on top of that.
4. **The browser.** The dashboard holds the zip as a blob: about 28.8 MB for two fifteen-minute μ-law calls, about
   57.6 MB for two fifteen-minute PCM calls. Typical calls are shorter.

The cap lives in `shared/contracts/capture.ts`, with a matching copy at `dashboard/shared/contracts/capture.ts`. A
known-CRC body is piped by the response stream instead of being pulled inside the zip generator. The recording writer
and the zip writer share one CRC-32.
