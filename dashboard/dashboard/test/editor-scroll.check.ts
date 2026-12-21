import { describe, expect, it } from "vitest";
import { compactBanner } from "@/port/editor-banner";
import { readingBand } from "@/port/editor-band.mjs";
import { applyScrollDelta, fineFloorDelta, FOCUS_VISIBLE_MIN, nearestDelta, placeReading, PROMPT_FLOOR } from "@/port/editor-scroll";

describe("editor reading placement", () => {
  it("keeps a prompt and a message together when the band can hold both", () => {
    const band = { top: 60, bottom: 300 };
    const prompt = { top: 220, bottom: 294 };
    const message = { top: 310, bottom: 360 };
    const placed = placeReading(band, prompt, [message]);
    expect(placed.together).toBe(true);
    expect(placed.promptFloor).toBe(PROMPT_FLOOR);
    expect(placed.delta).toBeGreaterThan(0);
    expect(message.bottom - placed.delta).toBeLessThanOrEqual(band.bottom + 0.5);
    expect(prompt.bottom - placed.delta - Math.max(prompt.top - placed.delta, band.top)).toBeGreaterThanOrEqual(PROMPT_FLOOR);
  });

  it("keeps the message whole and lowers the prompt floor when both cannot fit", () => {
    const band = { top: 80, bottom: 200 };
    const prompt = { top: 90, bottom: 170 };
    const message = { top: 180, bottom: 280 };
    const placed = placeReading(band, prompt, [message]);
    expect(placed.together).toBe(false);
    expect(placed.promptFloor).toBeLessThan(PROMPT_FLOOR);
    expect(message.top - placed.delta).toBeGreaterThanOrEqual(band.top - 0.5);
    expect(message.bottom - placed.delta).toBeLessThanOrEqual(band.bottom + 0.5);
    expect(placed.promptVisible).toBeCloseTo(placed.promptFloor);
  });

  it("scrolls a desktop window band so a late notice is inside the viewport", () => {
    const band = { top: 0, bottom: 720 };
    const prompt = { top: 40, bottom: 220 };
    const notice = { top: 760, bottom: 840 };
    const placed = placeReading(band, prompt, [notice]);
    expect(notice.bottom - placed.delta).toBeLessThanOrEqual(720.5);
    expect(notice.top - placed.delta).toBeGreaterThanOrEqual(-0.5);
    expect(placed.promptVisible).toBeGreaterThanOrEqual(PROMPT_FLOOR);
  });

  it("does not scroll a block that is already inside the band", () => {
    const band = { top: 0, bottom: 800 };
    const placed = placeReading(band, { top: 100, bottom: 200 }, [{ top: 220, bottom: 280 }]);
    expect(placed.delta).toBe(0);
    expect(nearestDelta(band, { top: 100, bottom: 200 })).toBe(0);
  });

  it("keeps a window-scroller notice above a sticky action bar", () => {
    const band = readingBand({
      overlay: false,
      sticky: true,
      chromeBottom: 80,
      barTop: 700,
      barShadow: 12,
      viewHeight: 800,
    });
    expect(band.bottom).toBe(700 - 12 - 4);
    const message = { top: 760, bottom: 840 };
    const placed = placeReading(band, { top: 400, bottom: 480 }, [message]);
    expect(message.bottom - placed.delta).toBeLessThanOrEqual(band.bottom + 0.5);
  });

  it("writes the window scroller when the editor section itself does not scroll", () => {
    document.body.innerHTML = '<section class="editor-screen"></section>';
    const screen = document.querySelector(".editor-screen");
    if (!(screen instanceof HTMLElement)) throw new Error("missing screen");
    const root = document.scrollingElement ?? document.documentElement;
    let rootWrites = 0;
    let sectionWrites = 0;
    try {
      Object.defineProperty(root, "scrollTop", {
        configurable: true,
        get: () => 0,
        set: () => {
          rootWrites += 1;
        },
      });
      Object.defineProperty(screen, "scrollTop", {
        configurable: true,
        get: () => 0,
        set: () => {
          sectionWrites += 1;
        },
      });
      applyScrollDelta(screen, 40);
      expect(rootWrites).toBe(1);
      expect(sectionWrites).toBe(0);
      screen.style.overflowY = "auto";
      applyScrollDelta(screen, 40);
      expect(sectionWrites).toBe(1);
    } finally {
      Reflect.deleteProperty(root, "scrollTop");
      Reflect.deleteProperty(screen, "scrollTop");
      document.body.innerHTML = "";
    }
  });
});

describe("compact banner identity", () => {
  it("keeps the first sentence, including a decimal, and leaves the rest to the full banner", () => {
    expect(compactBanner("")).toBe("");
    expect(compactBanner("  Night desk only. Not a hosted service.  ")).toBe("Night desk only.");
    expect(compactBanner("No period in this banner")).toBe("No period in this banner");
    expect(compactBanner("Version 3.8 is not ready. The rest stays in the banner.")).toBe("Version 3.8 is not ready.");
    expect(compactBanner("First.\nSecond stays out.")).toBe("First.");
    expect(compactBanner("First.\tSecond stays out.")).toBe("First.");
    expect(compactBanner("First.\u00a0Second stays out.")).toBe("First.");
    expect(compactBanner("First.  Second stays out.")).toBe("First.");
    expect(compactBanner("Question? Next stays in the same sentence.")).toBe("Question? Next stays in the same sentence.");
  });

  it("does not hard-slice a long first sentence around a negation", () => {
    const sentence = "Local contract fixtures for this desk handset sample preview still are not connected to a kit.";
    const notAt = sentence.indexOf("not");
    expect(notAt).toBeGreaterThanOrEqual(64);
    expect(notAt).toBeLessThanOrEqual(76);
    expect(sentence.slice(0, 69).endsWith(" ")).toBe(false);
    expect(compactBanner(sentence)).toBe(sentence);
    expect(compactBanner(sentence)).toContain("not connected");
    expect(compactBanner(`${sentence} The following sentence stays out of the pinned line.`)).toBe(sentence);
    expect(compactBanner(sentence).includes("…")).toBe(false);
  });

  it("shares the focus floor used by the editor", () => {
    expect(FOCUS_VISIBLE_MIN).toBe(24);
  });

  it("nudges a prompt that misses the floor by less than a pixel", () => {
    const band = { top: 56, bottom: 264 };
    expect(fineFloorDelta(band, { top: 200.42, bottom: 264.42 })).toBe(1);
    expect(fineFloorDelta(band, { top: 200, bottom: 264 })).toBe(0);
    expect(fineFloorDelta(band, { top: 400, bottom: 464 })).toBe(0);
  });
});
