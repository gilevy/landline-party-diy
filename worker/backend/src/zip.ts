/**
 * A streamed, uncompressed ("stored") zip writer for call exports.
 *
 * Entries are opened one at a time, only when the reader asks for more bytes, so at most one entry's body is open.
 * WAV audio barely compresses, so entries are stored, not deflated, which keeps CPU to copying bytes.
 *
 * Every entry's CRC-32 is known before it is opened. A WAV that already stores `crc32` is piped. That includes a WAV
 * the daily sweep kept: `assemble` wrote the metadata, and the sweep does not strip it. The CRC is missing only when
 * the stored segments did not match what the recorder queued, so `assemble` omitted it. A WAV with no `crc32`, a
 * transcript, and `skipped.txt` are buffered (a 15-minute μ-law file is about 14.4 MB, a 16-bit PCM file about twice
 * that) and their CRC is computed first, then written on the same known-size path. The local header carries the CRC
 * and sizes. There is no data descriptor.
 *
 * Plain zip only, no zip64: the export cap keeps every archive far below 4 GiB and 65,535 entries, and the writer
 * errors the stream rather than write a corrupt archive past either limit.
 */

export interface ZipEntryBody {
  body: ReadableStream<Uint8Array>;
  /** Exact byte length of `body`. The stream errors if the body yields a different count. */
  size: number;
  /** CRC-32 of the body. The export computes it before opening an entry that did not store one. */
  crc32: number;
}

export interface ZipEntry {
  /** Path inside the archive, `/`-separated, UTF-8. */
  name: string;
  modified: Date;
  /** Opens the body. Called only when the reader reaches this entry. Null skips it: nothing is written for it. */
  open(): Promise<ZipEntryBody | null>;
  /** Called with the entry when `open` returns null, before the next entry is opened. */
  onSkipped?(): void;
}

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const VERSION = 20;
const MAX_U32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;

interface Written {
  name: Uint8Array;
  flags: number;
  crc: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
}

/**
 * The archive as a pull stream. `entries` may be extended while the stream runs (an `entries` iterator is read
 * lazily), which is how the export adds its `skipped.txt` last, once it knows what was skipped.
 */
type ZipPiece = Uint8Array | { pipe: ReadableStream<Uint8Array>; size: number };

export function zipStream(entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>): ReadableStream<Uint8Array> {
  const chunks = zipChunks(entries);
  let piping: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let piped = 0;
  let pipeSize = 0;
  let stopped = false;
  /** A size mismatch, a body error, or a cancel that landed during an await: close the open body and the generator. */
  async function stopSources(): Promise<void> {
    await piping?.cancel().catch(() => undefined);
    piping = null;
    await chunks.return(undefined).catch(() => undefined);
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (stopped) return;
          if (piping) {
            const next = await piping.read();
            if (stopped) return stopSources();
            if (!next.done) {
              piped += next.value.byteLength;
              if (piped > pipeSize) throw new Error("zip_entry_size_mismatch");
              controller.enqueue(next.value);
              return;
            }
            if (piped !== pipeSize) throw new Error("zip_entry_size_mismatch");
            piping.releaseLock();
            piping = null;
          }
          const next = await chunks.next();
          if (stopped) return stopSources();
          if (next.done) {
            controller.close();
            return;
          }
          if (next.value instanceof Uint8Array) {
            controller.enqueue(next.value);
            return;
          }
          // A known-CRC body. The response stream reads it directly; the generator does not pull its chunks.
          piping = next.value.pipe.getReader();
          piped = 0;
          pipeSize = next.value.size;
          const first = await piping.read();
          if (stopped) return stopSources();
          if (first.done) {
            if (pipeSize !== 0) throw new Error("zip_entry_size_mismatch");
            piping.releaseLock();
            piping = null;
            return;
          }
          piped += first.value.byteLength;
          if (piped > pipeSize) throw new Error("zip_entry_size_mismatch");
          controller.enqueue(first.value);
        } catch (error) {
          await stopSources();
          if (!stopped) controller.error(error);
        }
      },
      async cancel() {
        stopped = true;
        await stopSources();
      },
    },
    // One chunk at a time: the next entry is not opened until the reader has taken what came before.
    { highWaterMark: 0 },
  );
}

async function* zipChunks(entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>): AsyncGenerator<ZipPiece> {
  const written: Written[] = [];
  let offset = 0;
  for await (const entry of entries) {
    const opened = await entry.open();
    if (!opened) {
      entry.onSkipped?.();
      continue;
    }
    let consumed = false;
    try {
      if (written.length >= MAX_ENTRIES) throw new Error("zip_too_many_entries");
      const name = new TextEncoder().encode(entry.name);
      const { dosTime, dosDate } = dosDateTime(entry.modified);
      const flags = FLAG_UTF8;
      const header = localHeader(name, flags, dosTime, dosDate, opened.crc32, opened.size);
      const entryOffset = offset;
      offset += header.byteLength;
      yield header;
      offset += opened.size;
      if (offset > MAX_U32) throw new Error("zip_too_large");
      // The response stream pipes this body. This generator does not read it.
      yield { pipe: opened.body, size: opened.size };
      consumed = true;
      written.push({ name, flags, crc: opened.crc32, size: opened.size, offset: entryOffset, dosTime, dosDate });
    } finally {
      // An error, or the reader cancelling the archive mid-entry, closes a body this generator still holds.
      if (!consumed) await opened.body.cancel().catch(() => undefined);
    }
  }
  const centralStart = offset;
  for (const item of written) {
    const header = centralHeader(item);
    offset += header.byteLength;
    yield header;
  }
  if (offset > MAX_U32) throw new Error("zip_too_large");
  yield endOfCentral(written.length, offset - centralStart, centralStart);
}

function localHeader(name: Uint8Array, flags: number, time: number, date: number, crc: number, size: number): Uint8Array {
  const out = new Uint8Array(30 + name.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, LOCAL_HEADER, true);
  view.setUint16(4, VERSION, true);
  view.setUint16(6, flags, true);
  view.setUint16(8, 0, true); // stored
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, name.byteLength, true);
  view.setUint16(28, 0, true);
  out.set(name, 30);
  return out;
}

function centralHeader(item: Written): Uint8Array {
  const out = new Uint8Array(46 + item.name.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, CENTRAL_HEADER, true);
  view.setUint16(4, VERSION, true); // made by: MS-DOS, spec 2.0
  view.setUint16(6, VERSION, true);
  view.setUint16(8, item.flags, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, item.dosTime, true);
  view.setUint16(14, item.dosDate, true);
  view.setUint32(16, item.crc, true);
  view.setUint32(20, item.size, true);
  view.setUint32(24, item.size, true);
  view.setUint16(28, item.name.byteLength, true);
  // Extra, comment, disk number, internal and external attributes: all zero.
  view.setUint32(42, item.offset, true);
  out.set(item.name, 46);
  return out;
}

function endOfCentral(count: number, size: number, start: number): Uint8Array {
  const out = new Uint8Array(22);
  const view = new DataView(out.buffer);
  view.setUint32(0, END_OF_CENTRAL, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, size, true);
  view.setUint32(16, start, true);
  return out;
}

/**
 * MS-DOS date and time fields, from the UTC clock (the Worker has no time zone of its own). These are UTC DOS times
 * at 2-second resolution. The 0x5455 extended timestamp is not written.
 */
function dosDateTime(at: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    dosTime: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

/** Slicing-by-8 CRC-32 (IEEE 802.3, the zip and PNG polynomial). Shared with the recording writer. */
const CRC_TABLES = (() => {
  const tables = new Uint32Array(8 * 256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tables[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) {
    let c = tables[n] ?? 0;
    for (let t = 1; t < 8; t++) {
      c = (tables[c & 0xff] ?? 0) ^ (c >>> 8);
      tables[t * 256 + n] = c >>> 0;
    }
  }
  return tables;
})();

/** Continues a running CRC. Start from `0xffffffff` and finish with `^ 0xffffffff`. */
export function crc32Update(crc: number, bytes: Uint8Array): number {
  const t = CRC_TABLES;
  let c = crc >>> 0;
  let i = 0;
  const end8 = bytes.byteLength - (bytes.byteLength % 8);
  while (i < end8) {
    const lo = (c ^ ((bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8) | ((bytes[i + 2] ?? 0) << 16) | ((bytes[i + 3] ?? 0) << 24))) >>> 0;
    c =
      (t[1792 + (lo & 0xff)] ?? 0) ^
      (t[1536 + ((lo >>> 8) & 0xff)] ?? 0) ^
      (t[1280 + ((lo >>> 16) & 0xff)] ?? 0) ^
      (t[1024 + (lo >>> 24)] ?? 0) ^
      (t[768 + (bytes[i + 4] ?? 0)] ?? 0) ^
      (t[512 + (bytes[i + 5] ?? 0)] ?? 0) ^
      (t[256 + (bytes[i + 6] ?? 0)] ?? 0) ^
      (t[bytes[i + 7] ?? 0] ?? 0);
    i += 8;
  }
  while (i < bytes.byteLength) {
    c = (t[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    i++;
  }
  return c >>> 0;
}

/** CRC-32 of `bytes`, continuing from a finished `previous` (0 for a fresh buffer). The recording writer uses this too. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  return (crc32Update(~previous >>> 0, bytes) ^ 0xffffffff) >>> 0;
}
