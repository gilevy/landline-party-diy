/** G.711 μ-law bias. Added to the clipped magnitude before the segment and mantissa are taken. */
const MULAW_BIAS = 0x84;
/** G.711 clips the magnitude here. 32635 plus the bias is the top of the encode table. */
const MULAW_CLIP = 32635;

/**
 * Linear 16-bit sample to G.711 μ-law. Table-free: at most eight bit tests, then a shift.
 * 0 encodes as 0xFF. A positive sample sets the high bit of the byte; a negative sample clears it.
 * `capture.ts` runs this over each mixed sample when it writes a segment.
 */
export function linearToMulaw(sample: number): number {
  let sign = 0;
  let magnitude = sample;
  if (magnitude < 0) {
    magnitude = -magnitude;
    sign = 0x80;
  }
  if (magnitude > MULAW_CLIP) magnitude = MULAW_CLIP;
  magnitude += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && (magnitude & mask) === 0; exponent -= 1) mask >>= 1;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/** G.711 μ-law byte back to the linear sample that byte stands for. */
export function mulawToLinear(ulaw: number): number {
  const complement = (~ulaw) & 0xff;
  const exponent = (complement >> 4) & 0x07;
  const mantissa = complement & 0x0f;
  const magnitude = (((mantissa << 3) + MULAW_BIAS) << exponent) - MULAW_BIAS;
  // Both silence codes are linear 0. Negating 0 would be -0.
  if (magnitude === 0) return 0;
  return complement & 0x80 ? -magnitude : magnitude;
}
