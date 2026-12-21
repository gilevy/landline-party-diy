export const BAND_GAP: number;
export const PROMPT_FLOOR: number;
export const FOCUS_VISIBLE_MIN: number;

export function readingBand(input: {
  overlay: boolean;
  sticky: boolean;
  chromeBottom: number;
  barTop: number;
  barShadow: number;
  viewHeight: number;
}): { top: number; bottom: number };
