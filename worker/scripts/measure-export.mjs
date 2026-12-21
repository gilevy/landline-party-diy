#!/usr/bin/env node
// Measures what one "Download selected" zip costs, to set EXPORT_LIMITS.maxCallsPerZip
// (shared/contracts/capture.ts). See docs/CALL-EXPORT.md for how the numbers were read.
//
//   node scripts/measure-export.mjs [calls=2] [--runs 5] [--out file.zip]
//
// Streams synthetic 15-minute calls through the same zip writer the export route uses.
// μ-law is about 14.4 MB (58-byte header + 16000*900). PCM is about 28.8 MB (44-byte header + 16000*2*900),
// the size a 16-bit recording from the previous build still has. Each size is timed twice: with the WAV's
// CRC-32 already stored, and with no stored CRC (the bytes are buffered and the CRC is computed before the
// entry opens). A missing CRC is not the sweep: a WAV the sweep keeps was written by assemble and normally
// already has crc32. The CRC is missing only when the object has no crc32 metadata.
// With no call count, it measures 1, 2 and 3 calls and prints the median of --runs.
// Also times linearToMulaw on speech-level samples, for fifteen minutes and for one ten-second segment.
// Prints CPU time. Synthetic noise only; no real audio is read or written.
// Needs Node 22.18 or later (it imports the TypeScript writer directly).
import { createWriteStream } from "node:fs";
import { linearToMulaw } from "../backend/src/mulaw.ts";
import { crc32, zipStream } from "../backend/src/zip.ts";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt >= 0 ? args[outAt + 1] : null;
const runsAt = args.indexOf("--runs");
const runs = Math.max(1, Number(runsAt >= 0 ? args[runsAt + 1] : 5) || 5);
const callsArg = args.find((arg, i) => /^\d+$/.test(arg) && args[i - 1] !== "--out" && args[i - 1] !== "--runs");
const counts = callsArg ? [Number(callsArg)] : [1, 2, 3];
const MULAW_BYTES = 58 + 16_000 * 900; // captureWavHeader plus fifteen minutes of 8-bit μ-law
const PCM_BYTES = 44 + 16_000 * 2 * 900; // a 16-bit PCM WAV of the same fifteen minutes
const CHUNK = 64 * 1024; // R2 bodies arrive in chunks about this size

// One shared buffer, the PCM size, so the measurement is the zip writer and not the generator.
const noise = new Uint8Array(PCM_BYTES);
for (let i = 0, x = 1; i < noise.length; i++) noise[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;

function bodyOf(bytes) {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, Math.min(at + CHUNK, bytes.length)));
      at += CHUNK;
    },
  }, { highWaterMark: 0 });
}

async function run(byteLength, callCount, storedCrc, sink) {
  const bytes = noise.subarray(0, byteLength);
  const stored = crc32(bytes);
  if (globalThis.gc) globalThis.gc();
  const entries = Array.from({ length: callCount }, (_, n) => ({
    name: `2026-11-17 16-${String(n).padStart(2, "0")} UTC Kitchen Phone/audio.wav`,
    modified: new Date(),
    open: async () => {
      if (storedCrc) return { body: bodyOf(bytes), size: bytes.length, crc32: stored };
      // No crc32 on the object. The export buffers the body and computes the CRC before the entry opens.
      const buffered = bytes.slice();
      return { body: bodyOf(buffered), size: buffered.length, crc32: crc32(buffered) };
    },
  }));
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  let written = 0;
  let reads = 0;
  const cpu = process.cpuUsage();
  const reader = zipStream(entries).getReader();
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    written += next.value.byteLength;
    reads += 1;
    if (sink) await new Promise((resolve) => (sink.write(next.value) ? resolve() : sink.once("drain", resolve)));
    // Sampling every chunk dominated the measurement. A sample every 64 reads is enough for the peak.
    if (reads % 64 === 0) {
      const rss = process.memoryUsage().rss;
      if (rss > peak) peak = rss;
    }
  }
  const rss = process.memoryUsage().rss;
  if (rss > peak) peak = rss;
  const used = process.cpuUsage(cpu);
  return { cpuMs: (used.user + used.system) / 1000, peakMb: (peak - baseline) / 1e6, zipMb: written / 1e6 };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function series(byteLength, callCount, storedCrc, path) {
  const samples = [];
  let peak = 0;
  let zipMb = 0;
  for (let n = 0; n < runs; n++) {
    const sink = path && n === runs - 1 ? createWriteStream(path) : null;
    const result = await run(byteLength, callCount, storedCrc, sink);
    if (sink) await new Promise((resolve) => sink.end(resolve));
    samples.push(result.cpuMs);
    peak = Math.max(peak, result.peakMb);
    zipMb = result.zipMb;
  }
  return { cpuMs: median(samples), samples, peakMb: peak, zipMb };
}

console.log(`Node ${process.version}, median of ${runs} runs`);
for (const [label, byteLength] of [["mulaw", MULAW_BYTES], ["pcm", PCM_BYTES]]) {
  for (const callCount of counts) {
    const storedOut = out && label === "mulaw" ? out.replace(/(\.zip)?$/, `-${callCount}.zip`) : null;
    const computedOut = storedOut ? storedOut.replace(/(\.zip)?$/, "-computed.zip") : null;
    const stored = await series(byteLength, callCount, true, storedOut);
    const computed = await series(byteLength, callCount, false, computedOut);
    const mb = (byteLength / 1e6).toFixed(1);
    console.log(
      `${label} ${callCount} x ${mb} MB  stored median ${stored.cpuMs.toFixed(1)} ms [${stored.samples.map((n) => n.toFixed(1)).join(", ")}]  ` +
        `buffered median ${computed.cpuMs.toFixed(1)} ms [${computed.samples.map((n) => n.toFixed(1)).join(", ")}]  ` +
        `peak stored +${stored.peakMb.toFixed(1)} MB / buffered +${computed.peakMb.toFixed(1)} MB  zip ${stored.zipMb.toFixed(1)} MB`,
    );
  }
}
if (out) console.log(`wrote ${out}; check with: unzip -t <file>`);

// Encoding cost, separate from the zip. Speech level, not a full-scale ramp: a sine near conversational amplitude.
const samples = 16_000 * 900;
const pcm = new Int16Array(samples);
for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.sin(i / 16) * 8000);
let sink = 0;
const encodeCpu = process.cpuUsage();
for (let i = 0; i < pcm.length; i++) sink ^= linearToMulaw(pcm[i]);
const encodeUsed = process.cpuUsage(encodeCpu);
const segmentSamples = 16_000 * 10;
const segmentCpus = [];
for (let n = 0; n < 5; n++) {
  const segmentCpu = process.cpuUsage();
  for (let i = 0; i < segmentSamples; i++) sink ^= linearToMulaw(pcm[(n * segmentSamples + i) % pcm.length]);
  const segmentUsed = process.cpuUsage(segmentCpu);
  segmentCpus.push((segmentUsed.user + segmentUsed.system) / 1000);
}
const cpuOf = (used) => ((used.user + used.system) / 1000).toFixed(2);
const fifteen = (encodeUsed.user + encodeUsed.system) / 1000;
console.log(
  `encode speech-level sine: 15 min ${cpuOf(encodeUsed)} ms CPU (${(fifteen / 90).toFixed(2)} ms per 10 s of that one run); ` +
    `10 s segment median ${median(segmentCpus).toFixed(2)} ms CPU [${segmentCpus.map((n) => n.toFixed(2)).join(", ")}]; sink ${sink}`,
);
