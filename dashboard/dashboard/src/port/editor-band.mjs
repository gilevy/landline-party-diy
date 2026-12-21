/** One reading-band definition for the editor and the screenshot script. */

export const BAND_GAP = 4;
export const PROMPT_FLOOR = 64;
export const FOCUS_VISIBLE_MIN = 24;

/**
 * The open band is the viewport minus sticky chrome and a sticky action bar.
 * `barShadow` is the painted cover above the bar, not including `BAND_GAP`.
 */
export function readingBand({ overlay, sticky, chromeBottom, barTop, barShadow, viewHeight }) {
  const shadow = Number.isFinite(barShadow) ? barShadow : 0;
  const cover = shadow + BAND_GAP;
  if (!overlay) {
    const viewBottom = viewHeight - BAND_GAP;
    if (!sticky) return { top: 0, bottom: viewBottom };
    return { top: 0, bottom: Math.min(viewBottom, barTop - cover) };
  }
  return {
    top: chromeBottom,
    bottom: sticky ? barTop - cover : viewHeight,
  };
}
