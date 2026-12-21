import { BAND_GAP, FOCUS_VISIBLE_MIN, PROMPT_FLOOR, readingBand } from "./editor-band.mjs";

/** Shared editor placement. Overlay screens scroll themselves. Desktop cards scroll the window. */

export { BAND_GAP, FOCUS_VISIBLE_MIN, PROMPT_FLOOR, readingBand };

export interface Rect {
  top: number;
  bottom: number;
}

export interface Band {
  top: number;
  bottom: number;
}

export interface ReadingPlacement {
  delta: number;
  promptVisible: number;
  together: boolean;
  /** 64 when the prompt and the messages fit in the band. Otherwise the leftover above a fully shown message. */
  promptFloor: number;
}

function overlap(rect: Rect, band: Band): number {
  return Math.max(0, Math.min(rect.bottom, band.bottom) - Math.max(rect.top, band.top));
}

function shift(rect: Rect, delta: number): Rect {
  return { top: rect.top - delta, bottom: rect.bottom - delta };
}

function union(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null;
  return {
    top: Math.min(...rects.map((rect) => rect.top)),
    bottom: Math.max(...rects.map((rect) => rect.bottom)),
  };
}

/** Smallest scroll that brings a box into the band. Positive moves content up. */
export function nearestDelta(band: Band, box: Rect): number {
  if (box.bottom > band.bottom + 0.5) return box.bottom - band.bottom;
  if (box.top < band.top - 1) return box.top - band.top;
  return 0;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Place the prompt and any feedback in one band.
 * When they fit, both stay inside and the prompt keeps 64px.
 * When they do not, the message stays fully inside and the prompt keeps whatever room is left.
 */
export function placeReading(band: Band, prompt: Rect | null, messages: Rect[]): ReadingPlacement {
  const message = union(messages);
  const bandHeight = band.bottom - band.top;
  if (!prompt && !message) return { delta: 0, promptVisible: 0, together: true, promptFloor: PROMPT_FLOOR };
  if (!message && prompt) {
    const delta = nearestDelta(band, prompt);
    const promptVisible = overlap(shift(prompt, delta), band);
    const floor = Math.min(PROMPT_FLOOR, bandHeight, prompt.bottom - prompt.top);
    let adjusted = delta;
    if (promptVisible + 0.5 < floor) {
      adjusted = prompt.top - band.top;
    }
    return {
      delta: adjusted,
      promptVisible: overlap(shift(prompt, adjusted), band),
      together: true,
      promptFloor: floor,
    };
  }
  if (!prompt && message) {
    const delta = nearestDelta(band, message);
    return { delta, promptVisible: 0, together: message.bottom - message.top <= bandHeight + 0.5, promptFloor: 0 };
  }
  if (!prompt || !message) return { delta: 0, promptVisible: 0, together: true, promptFloor: PROMPT_FLOOR };
  const block = { top: Math.min(prompt.top, message.top), bottom: Math.max(prompt.bottom, message.bottom) };
  const together = block.bottom - block.top <= bandHeight + 0.5;
  if (together) {
    const delta = nearestDelta(band, block);
    return {
      delta,
      promptVisible: overlap(shift(prompt, delta), band),
      together: true,
      promptFloor: Math.min(PROMPT_FLOOR, prompt.bottom - prompt.top, bandHeight),
    };
  }
  const messageHeight = message.bottom - message.top;
  if (messageHeight <= bandHeight + 0.5) {
    const low = message.bottom - band.bottom;
    const high = message.top - band.top;
    const floor = Math.min(PROMPT_FLOOR, Math.max(0, bandHeight - messageHeight));
    const preferred = prompt.bottom - band.top - floor;
    let best = clamp(nearestDelta(band, message), low, high);
    let bestVisible = overlap(shift(prompt, best), band);
    for (const candidate of [low, high, clamp(preferred, low, high)]) {
      const visible = overlap(shift(prompt, candidate), band);
      if (visible > bestVisible + 0.01) {
        best = candidate;
        bestVisible = visible;
      }
    }
    return { delta: best, promptVisible: bestVisible, together: false, promptFloor: Math.min(PROMPT_FLOOR, bestVisible) };
  }
  const delta = message.top - band.top;
  return { delta, promptVisible: overlap(shift(prompt, delta), band), together: false, promptFloor: 0 };
}

export function isOverlayScroller(screen: HTMLElement): boolean {
  const overflow = getComputedStyle(screen).overflowY;
  return overflow === "auto" || overflow === "scroll";
}

export function barCover(bar: HTMLElement): number {
  const raw = getComputedStyle(bar).getPropertyValue("--editor-bar-shadow").trim();
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

/** Chrome, and a sticky action bar, already occupy the viewport. Scrolling them into the reading band only jumps the page. */
export function isPinnedControl(target: Node, chrome: HTMLElement, bar: HTMLElement): boolean {
  if (chrome.contains(target)) return true;
  return bar.contains(target) && getComputedStyle(bar).position === "sticky";
}

export function measureBand(screen: HTMLElement, chrome: HTMLElement, bar: HTMLElement): Band {
  return readingBand({
    overlay: isOverlayScroller(screen),
    sticky: getComputedStyle(bar).position === "sticky",
    chromeBottom: chrome.getBoundingClientRect().bottom,
    barTop: bar.getBoundingClientRect().top,
    barShadow: barCover(bar),
    viewHeight: window.innerHeight,
  });
}

/**
 * Returns 1 when the prompt's bottom is more than 0.05px and at most 1px past the band bottom
 * and less than 64px of the prompt is inside the band. scrollTop is an integer, so the move is 1px.
 * A prompt that is short only because its top is under the chrome, while its bottom is still
 * inside the band, is not moved here. Larger misses use placeReading.
 */
export function fineFloorDelta(band: Band, prompt: Rect): number {
  const visible = overlap(prompt, band);
  if (visible + 0.01 >= PROMPT_FLOOR) return 0;
  const shortfall = prompt.bottom - band.bottom;
  // scrollTop is an integer, so a fraction under a pixel has to move a whole pixel.
  if (shortfall > 0.05 && shortfall <= 1) return 1;
  return 0;
}

export function applyScrollDelta(screen: HTMLElement, delta: number, fine = false): void {
  if (Math.abs(delta) <= (fine ? 0.05 : 1)) return;
  if (isOverlayScroller(screen)) {
    screen.scrollTop += delta;
    return;
  }
  const root = document.scrollingElement ?? document.documentElement;
  root.scrollTop += delta;
}
