import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AGENT_PROMPT_LIMITS } from "../../shared/contracts/agent-prompt";
import { formatCount, STEP_LABEL_MAX_CHARS } from "@/port/flow-draft";
import type { SaveStepDraftResult } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";

const editorPath = "/phones/kit_desk_handset/flow/steps/agent_entry";
/** One character over the label cap. It is the validation error these layout tests submit. */
const TOO_LONG = "a".repeat(STEP_LABEL_MAX_CHARS + 1);
const TOO_LONG_MESSAGE = `Step label is longer than ${STEP_LABEL_MAX_CHARS} characters.`;
const PROMPT_MAX = formatCount(AGENT_PROMPT_LIMITS.maxChars);

function installPinnedMetrics(start: { tag: number; column: number }) {
  const current = { ...start };
  const realScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
  const realClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const realObserver = window.ResizeObserver;
  const realFonts = Object.getOwnPropertyDescriptor(Document.prototype, "fonts") ?? Object.getOwnPropertyDescriptor(document, "fonts");
  const fontListeners = new Set<() => void>();
  class ColumnObserver {
    static instances: ColumnObserver[] = [];
    observed: Element[] = [];
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      ColumnObserver.instances.push(this);
    }
    observe(target: Element) {
      this.observed.push(target);
    }
    unobserve() {}
    disconnect() {}
    fire() {
      this.callback(this.observed.map((target) => ({ target }) as ResizeObserverEntry), this as unknown as ResizeObserver);
    }
  }
  ColumnObserver.instances = [];
  window.ResizeObserver = ColumnObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get() {
      return this.classList?.contains("sample-tag") ? current.tag : 20;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      return this.hasAttribute("data-title-column") ? current.column : 240;
    },
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      ready: Promise.resolve(),
      addEventListener(_type: string, listener: () => void) {
        fontListeners.add(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        fontListeners.delete(listener);
      },
    },
  });
  return {
    current,
    fireColumn() {
      const column = document.querySelector("[data-title-column]");
      const observer = ColumnObserver.instances.find((item) => column && item.observed.includes(column));
      if (!observer) throw new Error("title column was not observed");
      observer.fire();
    },
    fireFonts() {
      if (fontListeners.size === 0) throw new Error("font listener was not registered");
      for (const listener of fontListeners) listener();
    },
    restore() {
      if (realScroll) Object.defineProperty(HTMLElement.prototype, "scrollWidth", realScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollWidth");
      if (realClient) Object.defineProperty(HTMLElement.prototype, "clientWidth", realClient);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
      if (realObserver) window.ResizeObserver = realObserver;
      else Reflect.deleteProperty(window, "ResizeObserver");
      if (realFonts) Object.defineProperty(document, "fonts", realFonts);
      else Reflect.deleteProperty(document, "fonts");
    },
  };
}

async function loadSample() {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

function installEditorLayout(options: {
  overlay: boolean;
  stickyBar: boolean;
  messageBelowBand?: boolean;
  prompt?: { top: number; bottom: number };
  summary?: { top: number; bottom: number };
  message?: { top: number; bottom: number };
}) {
  const realRect = HTMLElement.prototype.getBoundingClientRect;
  const realStyle = window.getComputedStyle.bind(window);
  const realObserver = window.ResizeObserver;
  const promptBox = options.prompt ?? { top: 120, bottom: 200 };
  const rectFor = (node: HTMLElement) => {
    const box = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON() { return {}; } }) as DOMRect;
    if (node.classList.contains("editor-chrome")) return box(0, 80);
    if (node.classList.contains("editor-actions")) return box(700, 780);
    if (node.closest(".editor-actions")) return box(720, 768);
    if (node.id === "step-fields") return box(promptBox.top, promptBox.bottom);
    if (node.tagName === "SUMMARY" && options.summary) return box(options.summary.top, options.summary.bottom);
    if (node.closest("#editor-feedback")) {
      if (options.message) return box(options.message.top, options.message.bottom);
      return options.messageBelowBand ? box(900, 980) : box(220, 280);
    }
    if (node.classList.contains("editor-screen")) return box(0, 844);
    return box(120, 160);
  };
  HTMLElement.prototype.getBoundingClientRect = function rect() {
    return rectFor(this);
  };
  window.getComputedStyle = ((element: Element) => {
    const base = realStyle(element);
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "overflowY" && element instanceof HTMLElement && element.classList.contains("editor-screen")) {
          return options.overlay ? "auto" : "visible";
        }
        if (prop === "position" && element instanceof HTMLElement && element.classList.contains("editor-actions")) {
          return options.stickyBar ? "sticky" : "static";
        }
        if (prop === "getPropertyValue") {
          return (name: string) => (name === "--editor-bar-shadow" ? "12px" : target.getPropertyValue(name));
        }
        const value = target[prop as keyof CSSStyleDeclaration];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as typeof window.getComputedStyle;
  class ControlledResizeObserver {
    static instances: ControlledResizeObserver[] = [];
    callback: ResizeObserverCallback;
    observed: Element[] = [];
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      ControlledResizeObserver.instances.push(this);
    }
    observe(target: Element) {
      this.observed.push(target);
    }
    unobserve() {}
    disconnect() {}
    /** Test-only. This is not a browser ResizeObserver. */
    fire() {
      this.callback(this.observed.map((target) => ({ target }) as ResizeObserverEntry), this as unknown as ResizeObserver);
    }
  }
  ControlledResizeObserver.instances = [];
  window.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
  const writes: HTMLElement[] = [];
  const screen = () => document.querySelector(".editor-screen");
  const watch = (node: HTMLElement) => {
    Object.defineProperty(node, "scrollTop", {
      configurable: true,
      get: () => 0,
      set: () => {
        writes.push(node);
      },
    });
  };
  return {
    writes,
    watch,
    observers: () => (window.ResizeObserver as unknown as { instances: { observed: Element[]; fire: () => void }[] }).instances,
    restore() {
      HTMLElement.prototype.getBoundingClientRect = realRect;
      window.getComputedStyle = realStyle;
      if (realObserver) window.ResizeObserver = realObserver;
      else Reflect.deleteProperty(window, "ResizeObserver");
      for (const node of [screen(), document.scrollingElement, document.documentElement]) {
        if (node) Reflect.deleteProperty(node, "scrollTop");
      }
    },
  };
}

describe("agent editor", () => {
  it("places the same validation error again on a second submit and does not scroll while typing", async () => {
    const snapshot = await loadSample();
    const port = snapshotPort(snapshot);
    const layout = installEditorLayout({ overlay: true, stickyBar: true, messageBelowBand: true });
    try {
      renderAt(port, editorPath);
      const prompt = await screen.findByLabelText("Step label");
      const editor = document.querySelector(".editor-screen");
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      fireEvent.change(prompt, { target: { value: TOO_LONG } });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const firstAlert = await screen.findByText(TOO_LONG_MESSAGE);
      expect(layout.writes.length).toBeGreaterThan(0);
      layout.writes.length = 0;
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      const secondAlert = await screen.findByText(TOO_LONG_MESSAGE);
      expect(layout.writes.length).toBeGreaterThan(0);
      expect(secondAlert).not.toBe(firstAlert);
      expect(document.querySelectorAll("#step-errors [role=alert]")).toHaveLength(1);
      layout.writes.length = 0;
      fireEvent.change(prompt, { target: { value: "H" } });
      fireEvent.change(prompt, { target: { value: "He" } });
      fireEvent.change(prompt, { target: { value: "Hel" } });
      expect(layout.writes).toEqual([]);
      expect((prompt as HTMLInputElement).value).toBe("Hel");
    } finally {
      layout.restore();
    }
  });

  it("places a persistent refresh warning once when the saved notice clears, then not on later keystrokes", async () => {
    const snapshot = await loadSample();
    let reads = 0;
    const port = snapshotPort(snapshot, {
      async saveStepDraft() {
        return { ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    });
    const failingReread = {
      ...port,
      async read() {
        reads += 1;
        if (reads > 1) return { ok: false as const, error: "adapter_failed" as const, message: "The read failed." };
        return { ok: true as const, snapshot };
      },
    };
    const layout = installEditorLayout({ overlay: true, stickyBar: true, messageBelowBand: true });
    try {
      renderAt(failingReread, editorPath);
      const prompt = await screen.findByLabelText("Step label");
      const editor = document.querySelector(".editor-screen");
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
      layout.writes.length = 0;
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      expect(await screen.findByText(/could not refresh/i)).toBeInTheDocument();
      expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
      // The placement write comes from a passive effect after the save promise settles, outside act(). Under full-suite
      // load the DOM text can appear before that effect has run, so wait for the write instead of asserting at once.
      await waitFor(() => expect(layout.writes.length).toBeGreaterThan(0));
      // Let any trailing passive effect from the same commit finish before the keystroke window opens.
      await act(async () => undefined);
      layout.writes.length = 0;
      fireEvent.change(prompt, { target: { value: "Hello from the desk. A" } });
      expect(layout.writes.length).toBeLessThanOrEqual(1);
      layout.writes.length = 0;
      fireEvent.change(prompt, { target: { value: "Hello from the desk. AB" } });
      fireEvent.change(prompt, { target: { value: "Hello from the desk. ABC" } });
      expect(layout.writes).toEqual([]);
      expect(screen.getByText(/could not refresh/i)).toBeInTheDocument();
      expect((prompt as HTMLInputElement).value).toBe("Hello from the desk. ABC");
    } finally {
      layout.restore();
    }
  });

  it("does not scroll when an enabled Save button has focus during resize", async () => {
    const layout = installEditorLayout({ overlay: true, stickyBar: true, prompt: { top: 900, bottom: 980 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const editor = await screen.findByRole("region", { name: "Agent step" });
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      const save = screen.getByRole("button", { name: "Save draft" });
      expect(save).toBeEnabled();
      expect(save).not.toHaveAttribute("aria-busy", "true");
      save.focus();
      expect(document.activeElement).toBe(save);
      layout.writes.length = 0;
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      expect(document.activeElement).toBe(save);
      expect(layout.writes).toEqual([]);
    } finally {
      layout.restore();
    }
  });

  it("scrolls a focused summary when less than the shared floor is visible", async () => {
    const layout = installEditorLayout({ overlay: true, stickyBar: true, summary: { top: 670, bottom: 690 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const editor = await screen.findByRole("region", { name: "Agent step" });
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      const summary = document.querySelector("summary");
      if (!(summary instanceof HTMLElement)) throw new Error("missing summary");
      summary.focus();
      expect(document.activeElement).toBe(summary);
      layout.writes.length = 0;
      window.dispatchEvent(new Event("resize"));
      expect(layout.writes.length).toBeGreaterThan(0);
    } finally {
      layout.restore();
    }
  });

  it("does not scroll a focused summary that already clears the shared floor", async () => {
    const layout = installEditorLayout({ overlay: true, stickyBar: true, summary: { top: 600, bottom: 640 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const editor = await screen.findByRole("region", { name: "Agent step" });
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      const summary = document.querySelector("summary");
      if (!(summary instanceof HTMLElement)) throw new Error("missing summary");
      summary.focus();
      expect(document.activeElement).toBe(summary);
      layout.writes.length = 0;
      window.dispatchEvent(new Event("resize"));
      expect(layout.writes).toEqual([]);
    } finally {
      layout.restore();
    }
  });

  it("nudges one pixel on resize when the prompt misses the floor by a fraction", async () => {
    const layout = installEditorLayout({ overlay: true, stickyBar: true, prompt: { top: 620.4, bottom: 684.4 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const editor = await screen.findByRole("region", { name: "Agent step" });
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      const focused = document.activeElement;
      layout.writes.length = 0;
      window.dispatchEvent(new Event("resize"));
      expect(layout.writes).toHaveLength(1);
      expect(document.activeElement).toBe(focused);
    } finally {
      layout.restore();
    }
  });

  it("writes a subpixel desktop message placement even when the floor nudge is zero", async () => {
    const realHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const layout = installEditorLayout({
      overlay: false,
      stickyBar: false,
      prompt: { top: 40, bottom: 120 },
      message: { top: 700, bottom: 796.8 },
    });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const root = document.scrollingElement ?? document.documentElement;
      layout.watch(root instanceof HTMLElement ? root : document.documentElement);
      const prompt = await screen.findByLabelText("Step label");
      layout.writes.length = 0;
      fireEvent.change(prompt, { target: { value: TOO_LONG } });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await screen.findByText(TOO_LONG_MESSAGE);
      expect(layout.writes.length).toBeGreaterThan(0);
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: realHeight });
      layout.restore();
    }
  });

  it("runs placement when the controlled section observer fires and the prompt is below the band", async () => {
    const layout = installEditorLayout({ overlay: true, stickyBar: true, prompt: { top: 900, bottom: 980 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const editor = await screen.findByRole("region", { name: "Agent step" });
      if (!(editor instanceof HTMLElement)) throw new Error("missing editor");
      layout.watch(editor);
      const observer = layout.observers().find((item) => item.observed.includes(editor));
      if (!observer) throw new Error("section was not observed");
      layout.writes.length = 0;
      observer.fire();
      expect(layout.writes.length).toBeGreaterThan(0);
    } finally {
      layout.restore();
    }
  });

  it("places a window-scroller notice above a sticky action bar", async () => {
    const layout = installEditorLayout({ overlay: false, stickyBar: true, messageBelowBand: true });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const root = document.scrollingElement ?? document.documentElement;
      let delta = 0;
      Object.defineProperty(root, "scrollTop", {
        configurable: true,
        get: () => 0,
        set: (value: number) => {
          delta = value;
        },
      });
      const prompt = await screen.findByLabelText("Step label");
      fireEvent.change(prompt, { target: { value: TOO_LONG } });
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await screen.findByText(TOO_LONG_MESSAGE);
      expect(980 - delta).toBeLessThanOrEqual(700 - 12 - 4);
    } finally {
      const root = document.scrollingElement ?? document.documentElement;
      Reflect.deleteProperty(root, "scrollTop");
      layout.restore();
    }
  });

  it("shows the full adapter banner and a compact line for any banner text", async () => {
    const snapshot = await loadSample();
    const sample = renderAt(snapshotPort(snapshot), editorPath);
    const disclosure = await screen.findByText(/not connected to a kit, Worker, or provider/);
    expect(disclosure).toHaveClass("editor-banner");
    expect(disclosure).toHaveAttribute("role", "status");
    expect(disclosure.textContent).toMatch(/Local contract fixtures only/);
    expect(disclosure.textContent).toMatch(/not connected to a kit, Worker, or provider/);
    expect(document.querySelector(".sample-tag")?.textContent).toBe("Sample preview.");
    expect(document.querySelector(".sample-tag")).toHaveAttribute("aria-hidden", "true");
    sample.unmount();

    const foreign =
      "Night desk only. Not a hosted service. This line is long enough that the sticky tag must stay compact while the editor still shows every word of the adapter banner.";
    const other = renderAt(snapshotPort({ ...snapshot, banner: foreign }), editorPath);
    const full = await screen.findByText(/every word of the adapter banner/);
    expect(full).toHaveClass("editor-banner");
    expect(full.textContent).toBe(foreign);
    expect(full).toHaveAttribute("role", "status");
    expect(document.querySelector(".sample-tag")?.textContent).toBe("Night desk only.");
    expect(document.querySelector(".sample-tag")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText(/Sample preview/)).not.toBeInTheDocument();
    other.unmount();
  });

  it("clips an omitted line from the wrapper and does not give the tag its own pin state", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
    expect(css).toContain('.pinned-measure[data-pinned="omitted"] > .sample-tag');
    expect(css).not.toContain(".sample-tag[data-pinned");
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/components/agent-editor.tsx"), "utf8");
    // Text counts over the whole file, not a JSX parse, so a `>` inside an attribute expression cannot hide anything.
    // The sample-tag element is still in this file, and the text data-pinned appears once: on the pinned-measure wrapper.
    const count = (text: string) => source.split(text).length - 1;
    expect(count('className="sample-tag"')).toBe(1);
    expect(count("data-pinned")).toBe(1);
    expect(source).toMatch(/<div\s+className="pinned-measure"\s+data-pinned=\{/);
  });

  it("omits a pinned sentence that is wider than the title column and shows it when the line fits", async () => {
    const snapshot = await loadSample();
    const sentence = "Local contract fixtures for this desk handset sample preview still are not connected to a kit or provider.";
    const metrics = installPinnedMetrics({ tag: 400, column: 120 });
    try {
      const omitted = renderAt(snapshotPort({ ...snapshot, banner: `${sentence} The sample warning stays after this sentence.` }), editorPath);
      expect(await screen.findByText(/The sample warning stays/)).toBeInTheDocument();
      expect(document.querySelector(".sample-tag")?.hasAttribute("data-pinned")).toBe(false);
      expect(document.querySelector(".sample-tag")?.parentElement).toHaveClass("pinned-measure");
      expect(document.querySelector(".pinned-measure")).toHaveAttribute("data-pinned", "omitted");
      expect(document.querySelector(".editor-banner")?.textContent).toContain("not connected to a kit");
      omitted.unmount();

      metrics.current.tag = 80;
      metrics.current.column = 220;
      const shown = renderAt(snapshotPort({ ...snapshot, banner: `${sentence} Second sentence stays in the banner.` }), editorPath);
      expect(await screen.findByText(/Second sentence stays/)).toBeInTheDocument();
      const tag = document.querySelector(".sample-tag");
      expect(tag?.hasAttribute("data-pinned")).toBe(false);
      expect(document.querySelector(".pinned-measure")).toHaveAttribute("data-pinned", "shown");
      expect(tag?.textContent).toBe(sentence);
      expect(tag?.textContent).toContain("not connected");
      shown.unmount();
    } finally {
      metrics.restore();
    }
  });

  it("hides the pinned sentence when the column shrinks and shows it again after fonts settle", async () => {
    const snapshot = await loadSample();
    const sentence = "Local contract fixtures for this desk handset sample preview still are not connected to a kit or provider.";
    const metrics = installPinnedMetrics({ tag: 80, column: 220 });
    try {
      renderAt(snapshotPort({ ...snapshot, banner: sentence }), editorPath);
      await screen.findByText("Agent step");
      expect(document.querySelector(".editor-banner")?.textContent).toBe(sentence);
      expect(document.querySelector(".pinned-measure")).toHaveAttribute("data-pinned", "shown");
      expect(document.querySelector(".sample-tag")?.hasAttribute("data-pinned")).toBe(false);
      metrics.current.tag = 500;
      act(() => metrics.fireColumn());
      expect(document.querySelector(".pinned-measure")).toHaveAttribute("data-pinned", "omitted");
      metrics.current.tag = 40;
      act(() => metrics.fireFonts());
      expect(document.querySelector(".pinned-measure")).toHaveAttribute("data-pinned", "shown");
      expect(document.querySelector(".sample-tag")?.hasAttribute("data-pinned")).toBe(false);
      expect(document.querySelector(".sample-tag")?.textContent).toBe(sentence);
    } finally {
      metrics.restore();
    }
  });

  it("does not pull the desktop window back to the prompt on resize", async () => {
    const layout = installEditorLayout({ overlay: false, stickyBar: false, prompt: { top: -400, bottom: -200 } });
    try {
      renderAt(new SamplePreviewAdapter(), editorPath);
      const root = document.scrollingElement ?? document.documentElement;
      layout.watch(root instanceof HTMLElement ? root : document.documentElement);
      layout.writes.length = 0;
      window.dispatchEvent(new Event("resize"));
      expect(layout.writes).toEqual([]);
    } finally {
      layout.restore();
    }
  });

  it("shows only the declared gemini pair and labels it unverified", async () => {
    renderAt(new SamplePreviewAdapter(), editorPath);
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    // No model picker: an agent step's selects are its Language, AI agent and Voice.
    expect(screen.getAllByRole("combobox").map((item) => item.id)).toEqual(["agent-language", "agent-provider", "agent-voice"]);
    const note = document.getElementById("model-note");
    expect(note?.textContent?.match(/unverified development configuration/gi)?.length).toBe(1);
    expect(note?.textContent).toContain("gemini-live · gemini-3.8-live");
    expect(note?.textContent).toContain("not a proven or supported provider");
    expect(note?.textContent).toContain("not call-ready");
    expect(screen.queryByText(/Workers AI/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Llama/)).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Anthropic/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Claude/)).not.toBeInTheDocument();
    // ChatGPT and xAI appear only as AI agent choices, whose keys live in Integrations.
    expect(within(screen.getByLabelText("AI agent")).getAllByRole("option").map((item) => item.textContent)).toEqual(["Gemini", "ChatGPT", "xAI"]);
    expect(screen.queryByLabelText(/api key/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect(note?.textContent).toContain("Read-only here.");
    expect(document.body.textContent ?? "").toContain("prompt_adult_desk");
  });

  it("shows the agent prompt as read-only text with its source note", async () => {
    const snapshot = await loadSample();
    const fixtureText = snapshot.prompts[0]?.text ?? "";
    expect(fixtureText.length).toBeGreaterThan(0);
    const view = renderAt(snapshotPort(snapshot), editorPath);
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    const prompt = document.getElementById("agent-prompt");
    expect(prompt?.tagName).toBe("P");
    expect(prompt?.hasAttribute("contenteditable")).toBe(false);
    expect(prompt?.textContent).toBe(fixtureText);
    // Product decision 5: the sample has no real source path, so it reports none and nothing is invented.
    expect(snapshot.prompts[0]?.sourcePath).toBeNull();
    expect(screen.getByText("Read-only · from the flow definition")).toBeInTheDocument();
    expect(screen.queryByText(/flows\/agent-first-desk\.md/)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /prompt/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("textbox").map((box) => box.id)).toEqual(["step-label"]);
    expect(screen.queryByLabelText("Spoken line")).not.toBeInTheDocument();
    expect(document.querySelector("input[type=file]")).toBeNull();
    view.unmount();

    const withSource = { ...snapshot, prompts: snapshot.prompts.map((item) => ({ ...item, sourcePath: "flows/front-desk.md" })) };
    renderAt(snapshotPort(withSource), editorPath);
    expect(await screen.findByText("Read-only · from flows/front-desk.md")).toBeInTheDocument();
    expect(screen.queryByText("Read-only · from the flow definition")).not.toBeInTheDocument();
  });

  it("explains an empty declared list instead of inventing a provider", async () => {
    const snapshot = await loadSample();
    renderAt(snapshotPort({ ...snapshot, declaredPairs: [] }), editorPath);
    expect(await screen.findByRole("alert")).toHaveTextContent(/No API or model is declared/);
    expect(screen.queryByLabelText("API")).not.toBeInTheDocument();
    expect(screen.queryByText(/Workers AI/)).not.toBeInTheDocument();
  });

  it("counts label characters and blocks a 41-character label without calling the port", async () => {
    const user = userEvent.setup();
    const save = vi.fn();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort(snapshot, {
        saveStepDraft: save,
      }),
      editorPath,
    );
    const label = await screen.findByLabelText("Step label");
    fireEvent.change(label, { target: { value: "Hi" } });
    expect(screen.getByText("2 / 40")).toBeInTheDocument();
    fireEvent.change(label, { target: { value: TOO_LONG } });
    expect(screen.getByText("41 / 40")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(TOO_LONG_MESSAGE)).toBeInTheDocument();
    expect(label).toHaveAttribute("aria-invalid", "true");
    expect(label.getAttribute("aria-describedby")).toContain("step-errors");
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(label, { target: { value: "a".repeat(STEP_LABEL_MAX_CHARS) } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toEqual({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { label: "a".repeat(STEP_LABEL_MAX_CHARS) },
    });
  });

  it("saves a draft without publishing a revision, and says Apply is separate and affects the next call only", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    renderAt(adapter, editorPath);
    const label = await screen.findByLabelText("Step label");
    fireEvent.change(label, { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText("Draft saved. Not applied. Apply it from the flow page; applying affects the next call only."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
    const again = await adapter.read();
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.snapshot.flows[0]?.revision).toBe(1);
    expect(again.snapshot.kits[0]?.revision).toBe(1);
    expect(again.snapshot.stepAnnotations).toEqual([{ flowId: "flow_agent_first_desk", revision: 1, steps: {} }]);
    expect(again.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { label: "Hello from the desk." } },
    ]);
    expect(again.snapshot.appliedToKit).toBe(false);
    expect(JSON.stringify(again.snapshot.flows)).not.toContain("Hello from the desk.");
    expect(again.snapshot.flows[0]?.steps[0]).toMatchObject({ type: "agent", promptId: "prompt_adult_desk" });
  });

  it("shows an adapter failure without a saved or applied draft", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft(): Promise<SaveStepDraftResult> {
          return {
            ok: false,
            error: "adapter_failed",
            applied: false,
            message: "The adapter failed before keeping a draft. Nothing was saved or applied.",
          };
        },
      }),
      editorPath,
    );
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/The adapter failed before keeping a draft/)).toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveValue("Hello from the desk.");
    expect(screen.queryByText(/Draft saved\. Not applied\./)).not.toBeInTheDocument();
  });

  it("refuses a save result that claims it was applied", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort(snapshot, {
        async saveStepDraft() {
          return {
            ok: true,
            stored: true,
            persistence: "local_sample_only",
            applied: true,
            message: "Applied to kit",
          } as unknown as SaveStepDraftResult;
        },
      }),
      editorPath,
    );
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Hello from the desk." } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/It was not treated as applied/)).toBeInTheDocument();
    expect(screen.queryByText(/Draft saved\. Not applied\./)).not.toBeInTheDocument();
  });

  it("discards nothing on cancel when the prompt is clean, and blocks a dirty cancel or navigation", async () => {
    const user = userEvent.setup();
    const clean = renderAt(new SamplePreviewAdapter(), editorPath);
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("heading", { name: "Agent first desk" })).toBeInTheDocument();
    // Cancel goes back to the phone's Flow section, where the step's Edit link is.
    expect(clean.router.state.location.pathname).toBe("/phones/kit_desk_handset/flow");
    clean.unmount();

    const dirty = renderAt(new SamplePreviewAdapter(), editorPath);
    const prompt = await screen.findByLabelText("Step label");
    fireEvent.change(prompt, { target: { value: "Unsaved desk note." } });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("dialog", { name: /Discard unsaved changes/ })).toBeInTheDocument();
    expect(dirty.router.state.location.pathname).toBe(editorPath);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveValue("Unsaved desk note.");

    await user.click(within(screen.getByRole("navigation", { name: "Dashboard" })).getByRole("link", { name: "Phones" }));
    expect(await screen.findByRole("dialog", { name: /Discard unsaved changes/ })).toBeInTheDocument();
    expect(dirty.router.state.location.pathname).toBe(editorPath);
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByRole("heading", { name: "Phones" })).toBeInTheDocument();
    expect(dirty.router.state.location.pathname).toBe("/");
    expect(screen.queryByDisplayValue("Unsaved desk note.")).not.toBeInTheDocument();
  });

  it("does not open the step editor when the dashboard is unconfigured", async () => {
    renderAt(new UnconfiguredAdapter(), editorPath);
    expect(await screen.findByRole("heading", { name: "Step unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save draft" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Step label")).not.toBeInTheDocument();
    expect(screen.queryByText("Desk Handset")).not.toBeInTheDocument();
    expect(document.body.textContent).toContain("no_http_routes_in_bootstrap");
  });
});

describe("agent prompt editor", () => {
  const NEXT = "Answer ordinary front-desk questions in one or two sentences.";

  it("keeps the prompt read-only unless the snapshot and the port both allow editing", async () => {
    const snapshot = await loadSample();
    const saveAgentPrompt = async () => ({ ok: true as const, stored: true, persistence: "local_sample_only" as const, applied: false as const, message: "kept" });
    const hidden = renderAt(snapshotPort({ ...snapshot, promptEditing: false }, { saveAgentPrompt }), editorPath);
    expect(await screen.findByRole("heading", { name: "Agent prompt" })).toBeInTheDocument();
    expect(document.getElementById("agent-prompt")?.tagName).toBe("P");
    expect(screen.queryByRole("textbox", { name: "Agent prompt" })).not.toBeInTheDocument();
    hidden.unmount();
    renderAt(snapshotPort({ ...snapshot, promptEditing: true }, { saveAgentPrompt }), editorPath);
    expect(await screen.findByRole("textbox", { name: "Agent prompt" })).toBeInTheDocument();
    expect(screen.queryByText(/Only the first agent step's prompt is used on a call/)).not.toBeInTheDocument();
  });

  it("says only the entry agent step's prompt is used on a call, and only when this step is not the entry", async () => {
    const snapshot = await loadSample();
    const saveAgentPrompt = async () => ({ ok: true as const, stored: true, persistence: "local_sample_only" as const, applied: false as const, message: "kept" });
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    const entry = flow?.steps.find((step) => step.id === "agent_entry");
    if (!flow || !entry || entry.type !== "agent") throw new Error("missing entry agent step");
    const flows = snapshot.flows.map((item) =>
      item.flowId !== flow.flowId
        ? item
        : {
            ...item,
            steps: [...item.steps.map((step) => (step.id === "agent_entry" ? { ...step, nextStepId: "agent_later" } : step)), { ...entry, id: "agent_later" }],
          },
    );
    renderAt(snapshotPort({ ...snapshot, flows, promptEditing: true }, { saveAgentPrompt }), "/flows/flow_agent_first_desk/steps/agent_later");
    expect(await screen.findByRole("textbox", { name: "Agent prompt" })).toBeInTheDocument();
    expect(screen.getByText(/Only the first agent step's prompt is used on a call/)).toBeInTheDocument();
  });

  it("saves a label when the unchanged prompt is over the limit", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const prompts = snapshot.prompts.map((item) => ({ ...item, text: "x".repeat(AGENT_PROMPT_LIMITS.maxChars + 1) }));
    const saveStepDraft = vi.fn(async () => ({ ok: true as const, stored: true, removedEarlierDraft: false, persistence: "local_sample_only" as const, applied: false as const, message: "kept" }));
    const saveAgentPrompt = vi.fn();
    renderAt(snapshotPort({ ...snapshot, prompts, promptEditing: true }, { saveStepDraft, saveAgentPrompt }), editorPath);
    const label = await screen.findByLabelText("Step label");
    fireEvent.change(label, { target: { value: "Desk" } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
    expect(saveAgentPrompt).not.toHaveBeenCalled();
    expect(saveStepDraft).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/longer than/)).not.toBeInTheDocument();
  });

  it("marks the character count when the prompt is over the limit", async () => {
    const snapshot = await loadSample();
    renderAt(snapshotPort({ ...snapshot, promptEditing: true }, {
      async saveAgentPrompt() {
        return { ok: true, stored: true, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    }), editorPath);
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    fireEvent.change(field, { target: { value: "y".repeat(AGENT_PROMPT_LIMITS.maxChars + 1) } });
    const count = document.getElementById("prompt-count");
    expect(count).toHaveAttribute("data-over-limit", "true");
    expect(count).toHaveTextContent(`${formatCount(AGENT_PROMPT_LIMITS.maxChars + 1)} / ${PROMPT_MAX} characters`);
    expect(count?.textContent).toBe("30,001 / 30,000 characters");
    expect(field).toHaveAttribute("aria-invalid", "true");
  });

  it("puts the counter under the prompt and turns amber at 90 percent", async () => {
    const snapshot = await loadSample();
    renderAt(snapshotPort({ ...snapshot, promptEditing: true }, {
      async saveAgentPrompt() {
        return { ok: true, stored: true, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    }), editorPath);
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    const count = document.getElementById("prompt-count");
    const help = document.getElementById("prompt-help");
    expect(field.compareDocumentPosition(count!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(count!.compareDocumentPosition(help!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(field).not.toHaveAttribute("maxLength");
    const near = Math.ceil(AGENT_PROMPT_LIMITS.maxChars * 0.9);
    fireEvent.change(field, { target: { value: "n".repeat(near - 1) } });
    expect(count).toHaveAttribute("data-near-limit", "false");
    expect(count).toHaveAttribute("data-over-limit", "false");
    expect(count).toHaveTextContent(`${formatCount(near - 1)} / ${PROMPT_MAX} characters`);
    fireEvent.change(field, { target: { value: "n".repeat(near) } });
    expect(count).toHaveAttribute("data-near-limit", "true");
    expect(count).toHaveAttribute("data-over-limit", "false");
    expect(count).toHaveTextContent(`${formatCount(near)} / ${PROMPT_MAX} characters`);
    expect(field).toHaveAttribute("aria-invalid", "false");
    fireEvent.change(field, { target: { value: "n".repeat(AGENT_PROMPT_LIMITS.maxChars) } });
    expect(count).toHaveAttribute("data-near-limit", "true");
    expect(count).toHaveAttribute("data-over-limit", "false");
    expect(count?.textContent).toBe("30,000 / 30,000 characters");
    expect(field).toHaveAttribute("aria-invalid", "false");
    fireEvent.change(field, { target: { value: "n".repeat(AGENT_PROMPT_LIMITS.maxChars + 1) } });
    expect(count).toHaveAttribute("data-near-limit", "false");
    expect(count).toHaveAttribute("data-over-limit", "true");
    expect(field).toHaveAttribute("aria-invalid", "true");
  });

  it("says in the hint that the cap counts code points", async () => {
    const snapshot = await loadSample();
    renderAt(snapshotPort({ ...snapshot, promptEditing: true }, {
      async saveAgentPrompt() {
        return { ok: true, stored: true, persistence: "local_sample_only", applied: false, message: "kept" };
      },
    }), editorPath);
    await screen.findByRole("textbox", { name: "Agent prompt" });
    expect(document.getElementById("prompt-help")).toHaveTextContent(
      "Plain text, up to 30,000 characters (an emoji can count as more than one).",
    );
  });

  it("colours the near-limit count with an amber that meets 4.5:1 on the card", () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"), "utf8");
    const rule = /#prompt-count\[data-near-limit="true"\]\s*\{[^}]*color:\s*var\((--[\w-]+)\)/.exec(css);
    expect(rule?.[1]).toBe("--yellow-ink");
    const token = (name: string) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "i").exec(css)?.[1] ?? "";
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((index) => {
        const value = parseInt(hex.slice(index, index + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (light! + 0.05) / (dark! + 0.05);
    };
    expect(contrast(token("--yellow-ink"), token("--card"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("--yellow-ink"), token("--yellow-tint"))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the prompt read-only when the port cannot save one", async () => {
    const snapshot = await loadSample();
    renderAt(snapshotPort(snapshot), editorPath);
    expect(await screen.findByRole("heading", { name: "Agent prompt" })).toBeInTheDocument();
    expect(document.getElementById("agent-prompt")?.tagName).toBe("P");
    expect(screen.queryByRole("textbox", { name: "Agent prompt" })).not.toBeInTheDocument();
    expect(screen.getByText("Read-only · from the flow definition")).toBeInTheDocument();
    expect(screen.getByText(/Read-only here/)).toBeInTheDocument();
  });

  it("shows the step's own prompt text when no prompt document was loaded", async () => {
    const snapshot = await loadSample();
    const text = "Applied wording that lives on the step.";
    const flows = snapshot.flows.map((flow) =>
      flow.flowId !== "flow_agent_first_desk"
        ? flow
        : {
            ...flow,
            steps: flow.steps.map((step) => (step.id === "agent_entry" && step.type === "agent" ? { ...step, promptText: text } : step)),
          },
    );
    renderAt(snapshotPort({ ...snapshot, flows, prompts: [] }), editorPath);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText("Read-only · from the flow definition")).toBeInTheDocument();
    expect(screen.queryByText(/No prompt document was loaded/)).not.toBeInTheDocument();
  });

  it("attributes the step's own prompt to the flow, not to a loaded prompt file", async () => {
    const snapshot = await loadSample();
    const text = "Wording stored on the step.";
    const flows = snapshot.flows.map((flow) =>
      flow.flowId !== "flow_agent_first_desk"
        ? flow
        : {
            ...flow,
            steps: flow.steps.map((step) => (step.id === "agent_entry" && step.type === "agent" ? { ...step, promptText: text } : step)),
          },
    );
    const prompts = snapshot.prompts.map((item) =>
      item.promptId === "prompt_adult_desk" ? { ...item, sourcePath: "flows/desk.md", text: "Table body that is not on the step." } : item,
    );
    renderAt(snapshotPort({ ...snapshot, flows, prompts }), editorPath);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByText("Read-only · from the flow definition")).toBeInTheDocument();
    expect(screen.queryByText(/flows\/desk\.md/)).not.toBeInTheDocument();
    expect(screen.queryByText("Table body that is not on the step.")).not.toBeInTheDocument();
  });

  it("saves an edited prompt as a draft and leaves the published prompt unchanged until Apply", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    const before = await adapter.read();
    if (!before.ok) throw new Error("read failed");
    const published = before.snapshot.prompts[0]?.text ?? "";
    renderAt(adapter, editorPath);
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    expect(field).toHaveValue(published);
    expect(screen.getByText(`${formatCount([...published].length)} / ${PROMPT_MAX} characters`)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: `  ${NEXT}  ` } });
    expect(screen.getByText(`${formatCount([...NEXT].length)} / ${PROMPT_MAX} characters`)).toBeInTheDocument();
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved\. Not applied\. Apply it from the flow page/)).toBeInTheDocument();
    const saved = await adapter.read();
    if (!saved.ok) throw new Error("read failed");
    expect(saved.snapshot.flows[0]?.revision).toBe(1);
    expect(saved.snapshot.prompts[0]?.text).toBe(published);
    expect(saved.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { promptText: NEXT } },
    ]);
    expect(JSON.stringify(saved.snapshot.flows)).not.toContain(NEXT);
    const applied = await adapter.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 });
    expect(applied).toMatchObject({ ok: true, revision: 2, affects: "next_call_only" });
    const after = await adapter.read();
    if (!after.ok) throw new Error("read failed");
    expect(after.snapshot.prompts[0]?.text).toBe(NEXT);
    expect(after.snapshot.stepDrafts).toEqual([]);
    expect(after.snapshot.flows[0]?.revision).toBe(2);
  });

  it("says the prompt draft was kept when the label save fails after it", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort({ ...snapshot, promptEditing: true }, {
        async saveAgentPrompt() {
          return { ok: true, stored: true, persistence: "local_sample_only", applied: false, message: "kept" };
        },
        async saveStepDraft() {
          return { ok: false, error: "adapter_failed", applied: false, message: "The label was not saved." };
        },
      }),
      editorPath,
    );
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Desk" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Agent prompt" }), { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The label was not saved. The agent prompt draft was kept.");
  });

  it("says the prompt already matches the saved draft when that draft is a newer revision", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort({ ...snapshot, promptEditing: true }, {
        async saveAgentPrompt() {
          return { ok: true, stored: false, persistence: "worker_draft", applied: false, revision: 4, message: "unchanged" };
        },
      }),
      editorPath,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Agent prompt" }), { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("The prompt already matches the saved draft. Nothing was applied.")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing differs from revision/)).not.toBeInTheDocument();
  });

  it("says an earlier draft was removed when that save also matches a newer draft", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow) throw new Error("missing flow");
    renderAt(
      snapshotPort({ ...snapshot, promptEditing: true }, {
        async saveAgentPrompt() {
          return { ok: true, stored: false, persistence: "worker_draft", applied: false, revision: flow.revision + 3, message: "unchanged" };
        },
        async saveStepDraft() {
          return { ok: true, stored: false, removedEarlierDraft: true, persistence: "worker_draft", applied: false, message: "removed" };
        },
      }),
      editorPath,
    );
    fireEvent.change(await screen.findByLabelText("Step label"), { target: { value: "Desk" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Agent prompt" }), { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText(
        `Nothing differs from revision ${flow.revision}, so no draft is kept. Your earlier draft was removed. Nothing was applied.`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/already matches the saved draft/)).not.toBeInTheDocument();
  });

  it("says this step has nothing to apply when the saved prompt leaves no draft for it", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow) throw new Error("missing flow");
    const published = snapshot.prompts.find((item) => item.promptId === "prompt_adult_desk")?.text ?? "";
    expect(published).not.toBe("");
    const withDraft = {
      ...snapshot,
      promptEditing: true,
      stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: "agent_entry", changes: { promptText: NEXT } }],
    };
    let saved = false;
    let reads = 0;
    const port = snapshotPort(withDraft, {
      async saveAgentPrompt() {
        saved = true;
        return { ok: true, stored: true, persistence: "worker_draft", applied: false, revision: flow.revision + 1, message: "kept" };
      },
    });
    renderAt(
      {
        ...port,
        async read() {
          reads += 1;
          return { ok: true, snapshot: saved ? { ...withDraft, stepDrafts: [] } : withDraft };
        },
      },
      editorPath,
    );
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    expect(field).toHaveValue(NEXT);
    fireEvent.change(field, { target: { value: published } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("The prompt now matches the applied revision; this step has nothing to apply.")).toBeInTheDocument();
    expect(screen.queryByText(/Apply it from the flow page/)).not.toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it("keeps the apply notice when the reload after a prompt save does not succeed", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    let reads = 0;
    const port = snapshotPort({ ...snapshot, promptEditing: true }, {
      async saveAgentPrompt() {
        return { ok: true, stored: true, persistence: "worker_draft", applied: false, revision: 2, message: "kept" };
      },
    });
    renderAt(
      {
        ...port,
        async read() {
          reads += 1;
          if (reads === 1) return { ok: true as const, snapshot: { ...snapshot, promptEditing: true } };
          return { ok: false as const, error: "adapter_failed" as const, message: "The dashboard adapter failed while reading." };
        },
      },
      editorPath,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Agent prompt" }), { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft saved. Not applied. Apply it from the flow page; applying affects the next call only.")).toBeInTheDocument();
    expect(screen.queryByText(/this step has nothing to apply/)).not.toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it("keeps the apply notice when the newest revision cannot be read as a draft", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow) throw new Error("missing flow");
    const published = snapshot.prompts.find((item) => item.promptId === "prompt_adult_desk")?.text ?? "";
    const withDraft = {
      ...snapshot,
      promptEditing: true,
      stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: "agent_entry", changes: { promptText: NEXT } }],
    };
    let saved = false;
    const port = snapshotPort(withDraft, {
      async saveAgentPrompt() {
        saved = true;
        return { ok: true, stored: true, persistence: "worker_draft", applied: false, revision: flow.revision + 1, message: "kept" };
      },
    });
    renderAt(
      {
        ...port,
        async read() {
          return {
            ok: true,
            snapshot: saved ? { ...withDraft, stepDrafts: [], unreadableDraftFlowIds: [flow.flowId] } : withDraft,
          };
        },
      },
      editorPath,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Agent prompt" }), { target: { value: published } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Draft saved. Not applied. Apply it from the flow page; applying affects the next call only.")).toBeInTheDocument();
    expect(screen.queryByText(/this step has nothing to apply/)).not.toBeInTheDocument();
  });

  it("points to Apply for the flow when another step still has a draft", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow) throw new Error("missing flow");
    const published = snapshot.prompts.find((item) => item.promptId === "prompt_adult_desk")?.text ?? "";
    const withDraft = {
      ...snapshot,
      promptEditing: true,
      stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: "agent_entry", changes: { promptText: NEXT } }],
    };
    let saved = false;
    const port = snapshotPort(withDraft, {
      async saveAgentPrompt() {
        saved = true;
        return { ok: true, stored: true, persistence: "worker_draft", applied: false, revision: flow.revision + 1, message: "kept" };
      },
    });
    renderAt(
      {
        ...port,
        async read() {
          return {
            ok: true,
            snapshot: saved
              ? {
                  ...withDraft,
                  stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: "other_step", changes: { label: "Hold" } }],
                }
              : withDraft,
          };
        },
      },
      editorPath,
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Agent prompt" }), { target: { value: published } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText(
        "The prompt now matches the applied revision; this step has nothing to apply. Apply the other drafts from the flow page; applying affects the next call only.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the port's error and keeps the typed prompt", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    renderAt(
      snapshotPort(snapshot, {
        async saveAgentPrompt() {
          return { ok: false, error: "adapter_failed", applied: false, message: "The agent prompt was not saved. Nothing was applied." };
        },
      }),
      editorPath,
    );
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    fireEvent.change(field, { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The agent prompt was not saved. Nothing was applied.");
    expect(screen.getByRole("textbox", { name: "Agent prompt" })).toHaveValue(NEXT);
    expect(screen.queryByText(/Draft saved\. Not applied\./)).not.toBeInTheDocument();
  });

  it("marks Save as busy without disabling it, and ignores a second click", async () => {
    const user = userEvent.setup();
    const snapshot = await loadSample();
    const flow = snapshot.flows.find((item) => item.flowId === "flow_agent_first_desk");
    if (!flow) throw new Error("missing flow");
    let calls = 0;
    let release: (value: { ok: true; stored: true; persistence: "local_sample_only"; applied: false; message: string }) => void = () => undefined;
    renderAt(
      snapshotPort({
        ...snapshot,
        stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: "agent_entry", changes: { promptText: "Old desk draft." } }],
      }, {
        async saveAgentPrompt() {
          calls += 1;
          return new Promise((resolve) => {
            release = resolve;
          });
        },
      }),
      editorPath,
    );
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    fireEvent.change(field, { target: { value: NEXT } });
    const pending = user.click(screen.getByRole("button", { name: "Save draft" }));
    const busy = await screen.findByRole("button", { name: "Saving draft" });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect((busy as HTMLButtonElement).disabled).toBe(false);
    expect(field).toHaveAttribute("aria-disabled", "true");
    expect((field as HTMLTextAreaElement).disabled).toBe(false);
    await user.click(busy);
    expect(calls).toBe(1);
    release({ ok: true, stored: true, persistence: "local_sample_only", applied: false, message: "kept" });
    await pending;
    expect(await screen.findByText(/Draft saved\. Not applied\./)).toBeInTheDocument();
  });

  it("asks before leaving an unsaved prompt edit", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    renderAt(adapter, editorPath);
    const field = await screen.findByRole("textbox", { name: "Agent prompt" });
    fireEvent.change(field, { target: { value: NEXT } });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("dialog", { name: /Discard unsaved changes/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Agent prompt" })).toHaveValue(NEXT);
  });
});
