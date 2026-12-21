/**
 * Call recording downloads.
 *
 * `maxCallsPerZip` is the most calls one "Download selected" zip may hold. It was found by measuring 15-minute calls
 * (the agent step's max duration); the method and the numbers are in worker/docs/CALL-EXPORT.md. The cap stays 2 for
 * a μ-law call and for an older 16-bit PCM call. On Node 22.23.4 the median of five stored-CRC runs was about 1 ms
 * for two calls of either format (two PCM calls are about 57.6 MB, twice two μ-law calls). An independent run on
 * Node 24.22.1 measured 11 ms for two stored-CRC μ-law calls, over the 10 ms Free-plan budget, so the cap is not
 * raised and two long calls of either format may still exceed 10 ms there. A WAV with no stored crc32 is buffered
 * (about 14.4 MB of μ-law, about 28.8 MB of PCM). That happens when assemble omitted the CRC, not because the sweep
 * kept the file. Confirm in Observability after real exports. A Paid plan could raise this.
 *
 * The dashboard keeps its own copy of this file (dashboard/shared/contracts/capture.ts); the two must match.
 */
export const EXPORT_LIMITS = {
  maxCallsPerZip: 2,
} as const;
