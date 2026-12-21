// PARTLY PORTED to the P1/P2 editor, and not run. Element selectors were renamed (#step-label, #step-editor-title),
// but the geometry gates and long sample text were written for the old prompt textarea: it types 1,200+ characters
// into the 40-character #step-label input, measures PROMPT_FLOOR on that input while the editor anchors on
// #step-fields, and waits for an alert after an empty label, which is now a valid "clear". Its results would be
// meaningless, so it refuses to run instead of failing silently. Finishing the port means driving the error with a
// 41-character label and re-basing the geometry checks on #step-fields, then re-running and re-recording qa.json.
//
// The guard runs before anything is loaded: every import below is dynamic, so a missing puppeteer-core cannot replace
// this message with a module error.
console.error(
  "capture-screenshots.mjs is only partly ported to the P1/P2 editor (label, branch targets, Apply). " +
    "Its gates would not measure what they claim, so it exits without capturing.",
);
process.exit(2);

const { mkdir, writeFile } = await import("node:fs/promises");
const { default: puppeteer } = await import("puppeteer-core");
const { FOCUS_VISIBLE_MIN, PROMPT_FLOOR, readingBand } = await import("../src/port/editor-band.mjs");

const preview = process.env.PREVIEW_URL ?? "http://127.0.0.1:43127";
const plain = process.env.PLAIN_URL ?? "http://127.0.0.1:43129";
const out = process.env.SHOT_DIR ?? "/opt/cursor/artifacts/yada-yada-dashboard";

const shots = [
  ["kits-mobile", preview, "/", "mobile"],
  ["kits-desktop", preview, "/", "desktop"],
  ["flows-mobile", preview, "/flows", "mobile"],
  ["flows-desktop", preview, "/flows", "desktop"],
  ["flow-stack-mobile", preview, "/flows/flow_agent_first_desk", "mobile"],
  ["flow-stack-desktop", preview, "/flows/flow_agent_first_desk", "desktop"],
  ["agent-editor-mobile", preview, "/flows/flow_agent_first_desk/steps/agent_entry", "mobile"],
  ["agent-editor-desktop", preview, "/flows/flow_agent_first_desk/steps/agent_entry", "desktop"],
  ["chats-denied-mobile", preview, "/chats", "mobile"],
  ["chats-denied-desktop", preview, "/chats", "desktop"],
  ["unconfigured-mobile", plain, "/", "mobile"],
  ["unconfigured-desktop", plain, "/", "desktop"],
];

const viewports = {
  mobile: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};

await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

const report = [];

try {
  for (const [name, origin, path, size] of shots) {
    const page = await browser.newPage();
    await page.setViewport(viewports[size]);
    await page.goto(origin + path, { waitUntil: "networkidle0" });
    await page.waitForSelector("h1");
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      heading: document.querySelector("h1")?.textContent ?? "",
      banner: document.querySelector(".banner")?.textContent?.trim() ?? "",
      flowLineHeight: document.querySelector(".flow-ref-line")?.getBoundingClientRect().height ?? null,
    }));
    const file = `${out}/${name}.png`;
    await page.screenshot({ path: file });
    report.push({ name, path, size, file, overflowX: metrics.scrollWidth > metrics.clientWidth + 1, ...metrics });
    await page.close();
  }

  const facts = await browser.newPage();
  await facts.setViewport(viewports.mobile);
  await facts.goto(`${preview}/`, { waitUntil: "networkidle0" });
  await facts.waitForSelector("table");
  await facts.evaluate(() => document.querySelector("table")?.scrollIntoView({ block: "start" }));
  const factsFile = `${out}/kits-facts-mobile.png`;
  await facts.screenshot({ path: factsFile });
  const factsIds = await facts.evaluate(() => [...document.querySelectorAll("table .id")].map((node) => node.textContent));
  const factsMeasure = await facts.evaluate(() => {
    const wrap = document.querySelector(".fact-wrap");
    const cells = [...document.querySelectorAll(".fact-table td")].map((node) => ({
      text: (node.textContent ?? "").slice(0, 80),
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
      overflow: node.scrollWidth > node.clientWidth + 1,
    }));
    const wrapBox = wrap?.getBoundingClientRect();
    return {
      documentScrollWidth: document.documentElement.scrollWidth,
      documentClientWidth: document.documentElement.clientWidth,
      wrapScrollWidth: wrap?.scrollWidth ?? 0,
      wrapClientWidth: wrap?.clientWidth ?? 0,
      wrapHeight: wrapBox?.height ?? 0,
      clippedCells: cells.filter((cell) => cell.overflow),
      cells,
    };
  });
  report.push({
    name: "kits-facts-mobile",
    file: factsFile,
    overflowX: factsMeasure.documentScrollWidth > factsMeasure.documentClientWidth + 1 || factsMeasure.clippedCells.length > 0,
    factsIds,
    factsMeasure,
  });
  await facts.close();

  const focus = await browser.newPage();
  await focus.setViewport(viewports.mobile);
  await focus.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "networkidle0" });
  await focus.waitForSelector("#step-label");
  await focus.keyboard.press("Tab");
  await focus.keyboard.press("Tab");
  const focused = await focus.evaluate(() => {
    const el = document.activeElement;
    const style = el ? getComputedStyle(el) : null;
    return {
      id: el?.id ?? "",
      tag: el?.tagName ?? "",
      text: (el?.textContent ?? "").trim().slice(0, 80),
      outlineWidth: style?.outlineWidth ?? "",
      outlineStyle: style?.outlineStyle ?? "",
    };
  });
  const focusFile = `${out}/agent-editor-focus-mobile.png`;
  await focus.screenshot({ path: focusFile });
  report.push({ name: "agent-editor-focus-mobile", file: focusFile, focused });

  await focus.$eval("#step-label", (node) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, `${"Sample line for a scroll check. ".repeat(40)}`);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await focus.evaluate(() => {
    const scroller = document.querySelector(".editor-screen");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  const overflow = await focus.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    editorScrollHeight: document.querySelector(".editor-screen")?.scrollHeight ?? 0,
    editorClientHeight: document.querySelector(".editor-screen")?.clientHeight ?? 0,
  }));
  const overflowFile = `${out}/agent-editor-overflow-mobile.png`;
  await focus.screenshot({ path: overflowFile });
  report.push({
    name: "agent-editor-overflow-mobile",
    file: overflowFile,
    overflowX: overflow.scrollWidth > overflow.clientWidth + 1,
    editorScrolls: overflow.editorScrollHeight > overflow.editorClientHeight + 1,
    ...overflow,
  });
  await focus.close();

  const qaPage = await browser.newPage();
  await qaPage.setViewport(viewports.mobile);
  await qaPage.goto(`${preview}/flows/flow_agent_first_desk`, { waitUntil: "networkidle0" });
  const editBox = await qaPage.$eval('a[href*="/steps/"]', (node) => {
    const box = node.getBoundingClientRect();
    return { width: box.width, height: box.height };
  });
  const crumbBox = await qaPage.$eval('a[href="/flows"]', (node) => {
    const box = node.getBoundingClientRect();
    return { height: box.height };
  });
  await qaPage.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "networkidle0" });
  await qaPage.waitForSelector("#step-label");
  const promptBox = await qaPage.$eval("#step-label", (node) => {
    const box = node.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom };
  });
  const saveContrast = await qaPage.$eval('button[type="submit"]', (node) => {
    const style = getComputedStyle(node);
    return { color: style.color, backgroundColor: style.backgroundColor };
  });
  await qaPage.$eval("#step-label", (node) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, "Unsaved desk note.");
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const buttons = await qaPage.$$("button");
  for (const button of buttons) {
    const label = await qaPage.evaluate((node) => node.textContent ?? "", button);
    if (label.includes("Cancel")) await button.click();
  }
  await qaPage.waitForSelector("[role=dialog]");
  const discardContrast = await qaPage.$eval("[role=dialog] button.yy-primary", (node) => {
    const style = getComputedStyle(node);
    return { color: style.color, backgroundColor: style.backgroundColor };
  });
  await qaPage.screenshot({ path: `${out}/agent-editor-dialog-mobile.png` });
  const keep = await qaPage.$$("button");
  for (const button of keep) {
    const label = await qaPage.evaluate((node) => node.textContent ?? "", button);
    if (label.includes("Keep editing")) await button.click();
  }
  await qaPage.$eval("#step-label", (node) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, "");
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const actionAtRest = await qaPage.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    const bar = document.querySelector(".editor-actions");
    if (!screen || !bar) return null;
    screen.scrollTop = 0;
    const box = bar.getBoundingClientRect();
    return { scrollTop: screen.scrollTop, bottom: box.bottom, viewH: window.innerHeight };
  });
  await qaPage.click('button[type="submit"]');
  await qaPage.waitForSelector("[role=alert]");
  const errorBox = await feedbackBox(qaPage, "[role=alert]");
  await qaPage.screenshot({ path: `${out}/agent-editor-error-mobile.png` });
  await qaPage.$eval("#step-label", (node) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, "Hello from the desk.");
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await qaPage.click('button[type="submit"]');
  await qaPage.waitForSelector("[data-draft=saved]");
  const savedBox = await feedbackBox(qaPage, "[data-draft=saved]");
  const savedNotice = await feedbackBox(qaPage, "#editor-feedback [role=status]");
  await qaPage.screenshot({ path: `${out}/agent-editor-draft-mobile.png` });
  await qaPage.close();

  const narrow = await browser.newPage();
  await narrow.setViewport({ width: 320, height: 700, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await narrow.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry?yySaveDelay=4000`, { waitUntil: "networkidle0" });
  await narrow.waitForSelector('button[type="submit"]');
  await narrow.$eval("#step-label", (node) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(node, "Hello from the desk.");
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const promptTopBeforeSave = await narrow.evaluate(() => document.querySelector("#step-label")?.getBoundingClientRect().top ?? null);
  const scrollBeforeSave = await narrow.evaluate(() => document.querySelector(".editor-screen")?.scrollTop ?? 0);
  await narrow.click('button[type="submit"]');
  await narrow.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Saving draft" && node.disabled));
  const promptTopWhileSaving = await narrow.evaluate(() => document.querySelector("#step-label")?.getBoundingClientRect().top ?? null);
  const scrollWhileSaving = await narrow.evaluate(() => document.querySelector(".editor-screen")?.scrollTop ?? 0);
  const narrowActions = await narrow.evaluate(() => {
    const buttons = [...document.querySelectorAll(".editor-actions button")].map((node) => {
      const box = node.getBoundingClientRect();
      return {
        text: node.textContent ?? "",
        right: box.right,
        width: box.width,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        disabled: node.disabled,
        ariaBusy: node.getAttribute("aria-busy"),
      };
    });
    const viewW = window.innerWidth;
    return {
      viewW,
      scrollWidth: document.documentElement.scrollWidth,
      buttons,
      overflow: document.documentElement.scrollWidth > viewW + 1 || buttons.some((button) => button.right > viewW + 1 || button.scrollWidth > button.clientWidth + 2),
    };
  });
  const narrowFile = `${out}/agent-editor-saving-320.png`;
  await narrow.screenshot({ path: narrowFile });
  const savingPrompt = await promptSlice(narrow);
  await narrow.setViewport({ width: 360, height: 700, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const scrollAfterBarResize = await narrow.evaluate(() => document.querySelector(".editor-screen")?.scrollTop ?? 0);
  report.push({
    name: "agent-editor-saving-320",
    file: narrowFile,
    overflowX: narrowActions.overflow,
    promptTopBeforeSave,
    promptTopWhileSaving,
    scrollBeforeSave,
    scrollWhileSaving,
    scrollAfterBarResize,
    savingPrompt,
    ...narrowActions,
  });
  await narrow.close();

  const savingWidths = [];
  for (const [width, height] of [
    [320, 640],
    [320, 639],
    [320, 600],
    [320, 561],
    [320, 560],
    [360, 600],
  ]) {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry?yySaveDelay=4000`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector("#step-label");
    await page.$eval("#step-label", (node) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(node, "Hello from the desk.");
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Saving draft"));
    const measured = await page.evaluate(() => {
      const labelSlack = (node) => {
        const style = getComputedStyle(node);
        const probe = document.createElement("span");
        probe.textContent = node.textContent ?? "";
        probe.style.font = style.font;
        probe.style.whiteSpace = "nowrap";
        probe.style.position = "absolute";
        probe.style.visibility = "hidden";
        document.body.appendChild(probe);
        const textWidth = probe.getBoundingClientRect().width;
        probe.remove();
        const pad = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
        return node.clientWidth - pad - textWidth;
      };
      const buttons = [...document.querySelectorAll(".editor-actions button")].map((node) => {
        const box = node.getBoundingClientRect();
        return {
          text: node.textContent ?? "",
          right: box.right,
          width: box.width,
          height: box.height,
          scrollWidth: node.scrollWidth,
          clientWidth: node.clientWidth,
          slack: labelSlack(node),
        };
      });
      return {
        viewW: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        buttons,
        overflow:
          document.documentElement.scrollWidth > window.innerWidth + 1 ||
          buttons.some((button) => button.right > window.innerWidth + 1 || button.scrollWidth > button.clientWidth + 2),
      };
    });
    savingWidths.push({ width, height, ...measured });
    await page.close();
  }
  report.push({ name: "editor-saving-widths", savingWidths });

  const feedbackByWidth = [];
  for (const [width, height] of [
    [320, 700],
    [320, 641],
    [320, 640],
    [320, 639],
    [320, 600],
    [320, 561],
    [320, 560],
    [320, 480],
    [360, 800],
    [360, 700],
    [360, 641],
    [360, 640],
    [360, 600],
    [360, 480],
    [361, 641],
    [361, 640],
    [375, 553],
    [390, 641],
    [390, 640],
    [390, 844],
    [412, 641],
    [412, 640],
    [667, 375],
    [700, 641],
    [700, 640],
    [667, 320],
    [568, 320],
    [844, 390],
    [932, 430],
    [1024, 480],
  ]) {
    const page = await browser.newPage();
    feedbackByWidth.push(await measureEditor(page, width, height));
    await page.close();
  }
  report.push({ name: "editor-feedback-widths", feedbackByWidth });
  const focusPage = await browser.newPage();
  await focusPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  await focusPage.goto(`${preview}/hangup-focus.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await focusPage.waitForSelector("button");
  const focusSteps = [];
  const readFocus = () =>
    focusPage.evaluate(() => {
      const el = document.activeElement;
      return {
        tag: el?.tagName ?? "",
        text: (el?.textContent ?? "").trim().slice(0, 80),
        ariaDisabled: el?.getAttribute("aria-disabled"),
        ariaBusy: el?.getAttribute("aria-busy"),
        disabled: el instanceof HTMLButtonElement ? el.disabled : false,
      };
    });
  await focusPage.click("button::-p-text(Hang up)");
  await focusPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Hanging up"));
  focusSteps.push({ step: "first-pending", ...(await readFocus()) });
  await focusPage.evaluate(() => window.__yyRelease?.("fail"));
  await focusPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Try hangup again"));
  focusSteps.push({ step: "unconfirmed-retry", ...(await readFocus()) });
  await focusPage.click("button::-p-text(Try hangup again)");
  await focusPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Hanging up"));
  focusSteps.push({ step: "retry-pending", ...(await readFocus()) });
  await focusPage.evaluate(() => window.__yyRelease?.("ok"));
  await focusPage.waitForFunction(() => (document.body.textContent ?? "").includes("Nothing from that generation restored it"));
  focusSteps.push({ step: "confirmed", ...(await readFocus()) });
  const hangupFocusFile = `${out}/hangup-focus-confirmed.png`;
  await focusPage.screenshot({ path: hangupFocusFile });

  await focusPage.goto(`${preview}/hangup-focus.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await focusPage.waitForSelector("button::-p-text(Hang up)");
  await focusPage.click("button::-p-text(Hang up)");
  await focusPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Hanging up"));
  await focusPage.keyboard.down("Shift");
  await focusPage.keyboard.press("Tab");
  await focusPage.keyboard.up("Shift");
  focusSteps.push({ step: "nav-before-ack", ...(await readFocus()) });
  await focusPage.evaluate(() => window.__yyRelease?.("ok"));
  await focusPage.waitForFunction(() => (document.body.textContent ?? "").includes("Nothing from that generation restored it"));
  focusSteps.push({ step: "confirmed-after-nav", ...(await readFocus()) });

  await focusPage.goto(`${preview}/hangup-focus.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await focusPage.waitForSelector("button::-p-text(Hang up)");
  await focusPage.click("button::-p-text(Hang up)");
  await focusPage.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Hanging up"));
  await focusPage.evaluate(() => window.__yyRelease?.("ok"));
  await focusPage.waitForFunction(() => (document.body.textContent ?? "").includes("Nothing from that generation restored it"));
  focusSteps.push({ step: "note-before-newer", ...(await readFocus()) });
  await focusPage.evaluate(() => window.__yyShowNewer?.());
  await focusPage.waitForFunction(() => (document.body.textContent ?? "").includes("In call"));
  focusSteps.push({ step: "note-removed", ...(await readFocus()) });
  const noteRemovedFile = `${out}/hangup-focus-note-removed.png`;
  await focusPage.screenshot({ path: noteRemovedFile });
  report.push({ name: "hangup-focus", file: hangupFocusFile, noteRemovedFile, focusSteps });
  await focusPage.close();

  const rotations = [];
  for (const [from, to] of [
    [[375, 667], [667, 375]],
    [[390, 844], [844, 390]],
    [[430, 932], [932, 430]],
  ]) {
    const page = await browser.newPage();
    const viewport = { deviceScaleFactor: 1, isMobile: false, hasTouch: false };
    await page.setViewport({ ...viewport, width: from[0], height: from[1] });
    await page.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector("#step-label");
    const before = await promptSlice(page);
    const focusBefore = await page.evaluate(() => document.activeElement?.id ?? document.activeElement?.tagName ?? "");
    await page.setViewport({ ...viewport, width: to[0], height: to[1] });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const after = await promptSlice(page);
    const focusAfter = await page.evaluate(() => document.activeElement?.id ?? document.activeElement?.tagName ?? "");
    const titleAfter = await page.evaluate(() => {
      const title = document.querySelector("#step-editor-title");
      if (!(title instanceof HTMLElement)) return null;
      const range = document.createRange();
      range.selectNodeContents(title);
      const text = range.getBoundingClientRect().width;
      const box = title.getBoundingClientRect();
      return { focused: document.activeElement === title, box: box.width, text, id: document.activeElement instanceof HTMLElement ? document.activeElement.id : "" };
    });
    const close = await page.evaluate(() => {
      const node = document.querySelector('button[aria-label="Close editor"]');
      if (!(node instanceof HTMLElement)) return null;
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    });
    const file = `${out}/agent-editor-rotate-${to[0]}x${to[1]}.png`;
    await page.screenshot({ path: file });
    rotations.push({ from, to, before, after, focusBefore, focusAfter, titleAfter, close, file });
    await page.close();
  }
  report.push({ name: "editor-rotation", rotations });

  const focusRotations = [];
  for (const focus of ["prompt", "summary"]) {
    for (const [from, to] of [
      [[375, 667], [667, 375]],
      [[390, 844], [844, 390]],
      [[430, 932], [932, 430]],
    ]) {
      const page = await browser.newPage();
      const viewport = { deviceScaleFactor: 1, isMobile: false, hasTouch: false };
      await page.setViewport({ ...viewport, width: from[0], height: from[1] });
      await page.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForSelector(focus === "prompt" ? "#step-label" : "summary");
      await page.evaluate((kind) => {
        document.querySelector(kind === "prompt" ? "#step-label" : "summary")?.scrollIntoView({ block: "center" });
      }, focus);
      if (focus === "prompt") await page.click("#step-label");
      else await page.click("summary");
      const focusBefore = await describeFocus(page);
      const before = await page.evaluate((kind) => {
        const node = document.querySelector(kind === "prompt" ? "#step-label" : "summary");
        const box = node.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, height: box.height };
      }, focus);
      await page.setViewport({ ...viewport, width: to[0], height: to[1] });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const focusAfter = await describeFocus(page);
      const after = await page.evaluate((kind) => {
        const screen = document.querySelector(".editor-screen");
        const chrome = document.querySelector(".editor-chrome");
        const bar = document.querySelector(".editor-actions");
        const node = document.querySelector(kind === "prompt" ? "#step-label" : "summary");
        const box = node.getBoundingClientRect();
        return {
          top: box.top,
          bottom: box.bottom,
          height: box.height,
          overlay: screen instanceof HTMLElement && ["auto", "scroll"].includes(getComputedStyle(screen).overflowY),
          sticky: getComputedStyle(bar).position === "sticky",
          chromeBottom: chrome.getBoundingClientRect().bottom,
          actionsTop: bar.getBoundingClientRect().top,
          shadow: Number.parseFloat(getComputedStyle(bar).getPropertyValue("--editor-bar-shadow")) || 0,
          viewH: window.innerHeight,
        };
      }, focus);
      const afterBand = withReadingBand(after);
      focusRotations.push({ focus, from, to, focusBefore, focusAfter, before, after: afterBand });
      await page.close();
    }
  }
  report.push({ name: "editor-focus-rotation", focusRotations });

  const desktopNotices = [];
  for (const [width, height] of [
    [1280, 720],
    [1280, 540],
    [1093, 526],
    [1024, 600],
  ]) {
    const page = await browser.newPage();
    page.on("dialog", (dialog) => {
      void dialog.accept();
    });
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry?yySaveDelay=2000`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector("#step-label");
    await page.evaluate(() => {
      const spacer = document.createElement("div");
      spacer.setAttribute("data-qa-spacer", "below-fold");
      spacer.style.height = "900px";
      document.body.prepend(spacer);
    });
    await page.click("#step-label");
    await page.keyboard.type("Hello from the desk.");
    await page.click('button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Saving draft"));
    await page.click("#step-label");
    const before = await page.evaluate(() => {
      const prompt = document.getElementById("step-label");
      const feedback = document.getElementById("editor-feedback");
      if (!(prompt instanceof HTMLElement) || !(feedback instanceof HTMLElement)) return null;
      const top = feedback.getBoundingClientRect().top;
      window.scrollTo(0, window.scrollY + top - window.innerHeight + 24);
      const box = feedback.getBoundingClientRect();
      return { scrollY: window.scrollY, feedbackTop: box.top, feedbackBottom: box.bottom, viewH: window.innerHeight };
    });
    const caretBefore = await page.evaluate(() => {
      const node = document.querySelector("#step-label");
      return node instanceof HTMLInputElement ? { start: node.selectionStart, end: node.selectionEnd, value: node.value } : null;
    });
    await page.keyboard.type(" More");
    await page.waitForSelector("#editor-feedback [role=status]");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const notice = await page.evaluate(() => {
      const node = document.querySelector("#editor-feedback [role=status]");
      const prompt = document.querySelector("#step-label");
      const box = node.getBoundingClientRect();
      return {
        top: box.top,
        bottom: box.bottom,
        height: box.height,
        viewH: window.innerHeight,
        scrollY: window.scrollY,
        barTop: document.querySelector(".editor-actions")?.getBoundingClientRect().top ?? 0,
        barBottom: document.querySelector(".editor-actions")?.getBoundingClientRect().bottom ?? 0,
        sticky: getComputedStyle(document.querySelector(".editor-actions")).position === "sticky",
        activeId: document.activeElement instanceof HTMLElement ? document.activeElement.id : "",
        caret: prompt instanceof HTMLInputElement ? { start: prompt.selectionStart, end: prompt.selectionEnd, value: prompt.value } : null,
      };
    });
    const file = `${out}/agent-editor-desktop-notice-${width}x${height}.png`;
    await page.screenshot({ path: file });
    let summary = null;
    if (width > 700 && height > 500 && height <= 560) {
      await page.evaluate(() => {
        const summary = document.querySelector("summary");
        if (!(summary instanceof HTMLElement)) return;
        const top = summary.getBoundingClientRect().top + window.scrollY;
        window.scrollTo(0, Math.max(0, top - window.innerHeight + 8));
      });
      for (let step = 0; step < 8 && (await page.evaluate(() => document.activeElement?.tagName)) !== "SUMMARY"; step += 1) {
        await page.keyboard.press("Tab");
      }
      summary = await page.evaluate(() => {
        const node = document.querySelector("summary");
        const bar = document.querySelector(".editor-actions");
        if (!(node instanceof HTMLElement) || !(bar instanceof HTMLElement)) return null;
        const box = node.getBoundingClientRect();
        const barBox = bar.getBoundingClientRect();
        const sticky = getComputedStyle(bar).position === "sticky";
        const barInView = barBox.bottom > 0 && barBox.top < window.innerHeight;
        return {
          tag: document.activeElement?.tagName ?? "",
          top: box.top,
          bottom: box.bottom,
          height: box.height,
          viewH: window.innerHeight,
          sticky,
          barInView,
          overlapsBar: barInView && box.bottom > barBox.top + 1 && box.top < barBox.bottom - 1,
        };
      });
    }
    desktopNotices.push({ width, height, file, before, caretBefore, notice, summary });
    await page.close();
  }
  report.push({ name: "editor-desktop-notice", desktopNotices });

  const fallback = await browser.newPage();
  await fallback.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await fallback.goto(`${preview}/flows/flow_agent_first_desk/steps/no_such_step`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await fallback.waitForSelector("h1");
  const fallbackInfo = await fallback.evaluate(() => ({
    screen: document.querySelector(".app")?.getAttribute("data-screen") ?? "",
    heading: document.querySelector("h1")?.textContent ?? "",
    back: [...document.querySelectorAll("a")].find((node) => node.textContent?.includes("Back to flow"))?.getAttribute("href") ?? "",
    nav: Boolean(document.querySelector("nav")),
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  const fallbackFile = `${out}/editor-fallback-mobile.png`;
  await fallback.screenshot({ path: fallbackFile });
  report.push({
    name: "editor-fallback-mobile",
    file: fallbackFile,
    overflowX: fallbackInfo.scrollWidth > fallbackInfo.clientWidth + 1,
    ...fallbackInfo,
  });
  await fallback.close();

  report.push({
    name: "browser-qa",
    editBox,
    crumbBox,
    promptBox,
    saveContrast,
    discardContrast,
    actionAtRest,
    errorBox,
    savedBox,
    savedNotice,
    dialogFile: `${out}/agent-editor-dialog-mobile.png`,
    errorFile: `${out}/agent-editor-error-mobile.png`,
    draftFile: `${out}/agent-editor-draft-mobile.png`,
    saveContrastRatio: contrastRatio(saveContrast.color, saveContrast.backgroundColor),
    discardContrastRatio: contrastRatio(discardContrast.color, discardContrast.backgroundColor),
  });

  const longSentence = "Local contract fixtures for this desk handset sample preview still are not connected to a kit or provider.";
  const longBannerRows = [];
  for (const [width, height] of [
    [320, 560],
    [844, 390],
    [1280, 800],
  ]) {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 800, hasTouch: width < 800 });
    await page.goto(`${preview}/long-banner.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector(".editor-banner");
    const before = await page.evaluate(() => document.querySelector(".editor-chrome")?.getBoundingClientRect().height ?? 0);
    await page.$eval("#step-label", (node) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(node, "");
      node.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.click('button[type="submit"]');
    await page.waitForSelector("#editor-feedback [role=alert]");
    const measured = await page.evaluate((expected) => {
      const banner = document.querySelector(".editor-banner");
      const tag = document.querySelector(".sample-tag");
      const chrome = document.querySelector(".editor-chrome");
      const prompt = document.querySelector("#step-label");
      const alert = document.querySelector("#editor-feedback [role=alert]");
      const bar = document.querySelector(".editor-actions");
      const screen = document.querySelector(".editor-screen");
      const promptBox = prompt.getBoundingClientRect();
      const style = getComputedStyle(prompt);
      const pad = Number.parseFloat(style.paddingTop) || 0;
      const chromeBox = chrome.getBoundingClientRect();
      const barBox = bar.getBoundingClientRect();
      const overlay = ["auto", "scroll"].includes(getComputedStyle(screen).overflowY);
      const sticky = getComputedStyle(bar).position === "sticky";
      const shadow = Number.parseFloat(getComputedStyle(bar).getPropertyValue("--editor-bar-shadow")) || 0;
      const bandTop = overlay ? chromeBox.bottom : 0;
      const bandBottom = sticky ? barBox.top - shadow - 4 : window.innerHeight - 4;
      const visible = Math.max(0, Math.min(promptBox.bottom, bandBottom) - Math.max(promptBox.top, bandTop));
      const alertBox = alert.getBoundingClientRect();
      const alertVisible = alertBox.height > 8 && alertBox.top >= bandTop - 1 && alertBox.bottom <= bandBottom + 0.5;
      const wrap = tag instanceof HTMLElement ? tag.closest(".pinned-measure") : null;
      const shown = wrap instanceof HTMLElement && wrap.dataset.pinned === "shown";
      const tagBox = tag instanceof HTMLElement ? tag.getBoundingClientRect() : null;
      return {
        banner: banner?.textContent ?? "",
        pinned: wrap instanceof HTMLElement ? (wrap.dataset.pinned ?? "") : "",
        measureHeight: wrap instanceof HTMLElement ? wrap.getBoundingClientRect().height : 0,
        tagBoxHeight: tagBox?.height ?? 0,
        screenScrollWidth: screen.scrollWidth,
        screenClientWidth: screen.clientWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        tag: shown ? (tag.textContent ?? "") : null,
        tagHidden: tag instanceof HTMLElement && tag.getAttribute("aria-hidden") === "true",
        tagScrollWidth: shown ? tag.scrollWidth : null,
        tagClientWidth: shown ? tag.clientWidth : null,
        chromeHeight: chromeBox.height,
        chromeBefore: 0,
        promptVisible: visible,
        textTop: promptBox.top + pad,
        bandTop,
        alertVisible,
        shadow,
        buttonHeight: [...document.querySelectorAll(".editor-actions button")].map((node) => node.getBoundingClientRect().height),
      };
    }, longSentence);
    measured.chromeBefore = before;
    const file = `${out}/agent-editor-long-banner-${width}x${height}.png`;
    await page.screenshot({ path: file });
    const columnChange = await page.evaluate(async () => {
      const column = document.querySelector("[data-title-column]");
      const readPin = () => {
        const wrap = document.querySelector(".pinned-measure");
        const tag = document.querySelector(".sample-tag");
        return {
          pinned: wrap instanceof HTMLElement ? (wrap.dataset.pinned ?? "") : "",
          measureHeight: wrap instanceof HTMLElement ? wrap.getBoundingClientRect().height : 0,
          tagBoxHeight: tag instanceof HTMLElement ? tag.getBoundingClientRect().height : 0,
        };
      };
      const overflow = () => {
        const screen = document.querySelector(".editor-screen");
        return {
          screenScrollWidth: screen.scrollWidth,
          screenClientWidth: screen.clientWidth,
          documentScrollWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
        };
      };
      const beforePin = readPin();
      const beforeOverflow = overflow();
      if (!(column instanceof HTMLElement)) return { beforePin, beforeOverflow, narrowed: "", restored: "", fontNarrowed: "", fontRestored: "" };
      const previous = column.style.maxWidth;
      column.style.maxWidth = "48px";
      await new Promise((resolve) => setTimeout(resolve, 80));
      const narrowed = readPin();
      const narrowedOverflow = overflow();
      column.style.maxWidth = previous;
      await new Promise((resolve) => setTimeout(resolve, 80));
      const restored = readPin();
      const style = document.createElement("style");
      style.textContent = ".sample-tag{font-size:48px !important}";
      document.head.appendChild(style);
      document.fonts?.dispatchEvent(new Event("loadingdone"));
      await new Promise((resolve) => setTimeout(resolve, 80));
      const fontNarrowed = readPin();
      const fontOverflow = overflow();
      style.remove();
      document.fonts?.dispatchEvent(new Event("loadingdone"));
      await new Promise((resolve) => setTimeout(resolve, 80));
      const fontRestored = readPin();
      const afterOverflow = overflow();
      return { beforePin, beforeOverflow, narrowed, narrowedOverflow, restored, fontNarrowed, fontOverflow, fontRestored, afterOverflow };
    });
    longBannerRows.push({ width, height, file, ...measured, columnChange });
    await page.close();
  }
  report.push({ name: "editor-long-banner", sentence: longSentence, rows: longBannerRows });

  const mutationPage = await browser.newPage();
  await mutationPage.setViewport({ width: 844, height: 390, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await mutationPage.goto(`${preview}/long-banner.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await mutationPage.waitForSelector(".pinned-measure");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const wrapperMutation = await mutationPage.evaluate(async () => {
    const read = () => {
      const wrap = document.querySelector(".pinned-measure");
      const tag = document.querySelector(".sample-tag");
      const screen = document.querySelector(".editor-screen");
      return {
        pinned: wrap instanceof HTMLElement ? (wrap.dataset.pinned ?? "") : "",
        measureHeight: wrap instanceof HTMLElement ? wrap.getBoundingClientRect().height : 0,
        tagBoxHeight: tag instanceof HTMLElement ? tag.getBoundingClientRect().height : 0,
        tagPinned: tag instanceof HTMLElement ? tag.getAttribute("data-pinned") : null,
        screenScrollWidth: screen.scrollWidth,
        screenClientWidth: screen.clientWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      };
    };
    const natural = read();
    const wrap = document.querySelector(".pinned-measure");
    wrap.dataset.pinned = "omitted";
    await new Promise((resolve) => setTimeout(resolve, 50));
    const forcedOmitted = read();
    wrap.dataset.pinned = natural.pinned;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const restored = read();
    wrap.style.height = "0px";
    await new Promise((resolve) => setTimeout(resolve, 50));
    const forcedHeight = read();
    wrap.style.height = "";
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cleared = read();
    return { natural, forcedOmitted, restored, forcedHeight, cleared };
  });
  report.push({ name: "editor-pinned-wrapper-mutation", ...wrapperMutation });
  await mutationPage.close();

  const heightPage = await browser.newPage();
  await heightPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await heightPage.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await heightPage.waitForSelector("#step-label");
  await heightPage.click("#step-label");
  for (let step = 0; step < 8; step += 1) {
    const text = await heightPage.evaluate(() => (document.activeElement?.textContent ?? "").trim());
    if (text === "Save draft") break;
    await heightPage.keyboard.press("Tab");
  }
  const heightBefore = await heightPage.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    const max = Math.max(0, screen.scrollHeight - screen.clientHeight);
    screen.scrollTop = Math.round(max / 2);
    return {
      scroll: screen.scrollTop,
      width: window.innerWidth,
      height: window.innerHeight,
      sticky: getComputedStyle(document.querySelector(".editor-actions")).position,
      focus: (document.activeElement?.textContent ?? "").trim(),
    };
  });
  await heightPage.setViewport({ width: 390, height: 700, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const heightAfter = await heightPage.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    return {
      scroll: screen.scrollTop,
      width: window.innerWidth,
      height: window.innerHeight,
      sticky: getComputedStyle(document.querySelector(".editor-actions")).position,
      focus: (document.activeElement?.textContent ?? "").trim(),
    };
  });
  report.push({ name: "editor-save-height-resize", before: heightBefore, after: heightAfter });
  await heightPage.close();

  const titlePages = [];
  for (const [width, height] of [
    [390, 844],
    [1440, 900],
  ]) {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 800, hasTouch: width < 800 });
    await page.goto(`${preview}/flows/flow_agent_first_desk/steps/agent_entry`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector("#step-editor-title");
    const title = await page.evaluate(() => {
      const node = document.querySelector("#step-editor-title");
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect().width;
      const box = node.getBoundingClientRect();
      return { focused: document.activeElement === node, box: box.width, text, id: document.activeElement?.id ?? "" };
    });
    titlePages.push({ width, height, title });
    await page.close();
  }
  report.push({ name: "editor-title-focus", titlePages });
} finally {
  await browser.close();
}

function withReadingBand(raw) {
  if (!raw) return null;
  const band = readingBand({
    overlay: raw.overlay,
    sticky: raw.sticky,
    chromeBottom: raw.chromeBottom,
    barTop: raw.actionsTop,
    barShadow: raw.shadow,
    viewHeight: raw.viewH,
  });
  const visible = Math.max(0, Math.min(raw.bottom, band.bottom) - Math.max(raw.top, band.top));
  return {
    ...raw,
    bandTop: band.top,
    limit: band.bottom,
    visible,
    fullyVisible: raw.height > 8 && raw.top >= band.top - 1 && raw.bottom <= band.bottom + 0.5,
  };
}

async function readFrame(page) {
  return page.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    const bar = document.querySelector(".editor-actions");
    const chrome = document.querySelector(".editor-chrome");
    if (!(screen instanceof HTMLElement) || !(bar instanceof HTMLElement) || !(chrome instanceof HTMLElement)) return null;
    return {
      overlay: ["auto", "scroll"].includes(getComputedStyle(screen).overflowY),
      sticky: getComputedStyle(bar).position === "sticky",
      chromeBottom: chrome.getBoundingClientRect().bottom,
      actionsTop: bar.getBoundingClientRect().top,
      actionsBottom: bar.getBoundingClientRect().bottom,
      shadow: Number.parseFloat(getComputedStyle(bar).getPropertyValue("--editor-bar-shadow")) || 0,
      viewH: window.innerHeight,
    };
  });
}

async function promptSlice(page) {
  const frame = await readFrame(page);
  const box = await page.evaluate(() => {
    const prompt = document.querySelector("#step-label");
    const label = document.querySelector("label[for='step-label']");
    if (!(prompt instanceof HTMLElement)) return null;
    const rect = prompt.getBoundingClientRect();
    const style = getComputedStyle(prompt);
    const pad = Number.parseFloat(style.paddingTop) || 0;
    const line = Number.parseFloat(style.lineHeight) || 0;
    const labelBox = label instanceof HTMLElement ? label.getBoundingClientRect() : null;
    return {
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      textTop: rect.top + pad,
      textBottom: rect.top + pad + line,
      labelTop: labelBox?.top ?? null,
      labelBottom: labelBox?.bottom ?? null,
    };
  });
  if (!frame || !box) return null;
  return withReadingBand({ ...frame, ...box });
}

async function topHit(page) {
  return page.evaluate(() => {
    const chrome = document.querySelector(".editor-chrome");
    const x = Math.round(window.innerWidth / 2);
    const node = document.elementFromPoint(x, 4);
    return {
      x,
      y: 4,
      tag: node?.tagName ?? "",
      inChrome: Boolean(chrome && node && (node === chrome || chrome.contains(node))),
    };
  });
}

async function describeFocus(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    return {
      tag: el?.tagName ?? "",
      id: el instanceof HTMLElement ? el.id : "",
      label: el instanceof HTMLElement ? (el.getAttribute("aria-label") ?? "") : "",
      text: (el?.textContent ?? "").trim().slice(0, 80),
    };
  });
}

async function keyboardPrompt(page) {
  await page.click("#step-label");
  const scrollBefore = await page.evaluate(() => document.querySelector(".editor-screen")?.scrollTop ?? window.scrollY);
  const forwardFocus = await describeFocus(page);
  const forward = await promptSlice(page);
  await page.keyboard.down("Shift");
  await page.keyboard.press("Tab");
  await page.keyboard.up("Shift");
  const backFocus = await describeFocus(page);
  await page.keyboard.press("Tab");
  const returnedFocus = await describeFocus(page);
  const returned = await promptSlice(page);
  const loop = [{ ...returnedFocus, scrollTop: scrollBefore, scrollDelta: 0 }];
  for (let step = 0; step < 6; step += 1) {
    const previous = loop[loop.length - 1]?.scrollTop ?? scrollBefore;
    await page.keyboard.press("Tab");
    const focus = await describeFocus(page);
    const scrollTop = await page.evaluate(() => document.querySelector(".editor-screen")?.scrollTop ?? window.scrollY);
    loop.push({ ...focus, scrollTop, scrollDelta: scrollTop - previous });
    if (focus.text === "Save draft" || focus.text === "Saving draft") break;
  }
  return { scrollBefore, forwardFocus, forward, backFocus, returnedFocus, returned, loop };
}

async function measureEditor(page, width, height) {
  page.on("dialog", (dialog) => {
    void dialog.accept();
  });
  const mobile = width < 800;
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  const base = `${preview}/flows/flow_agent_first_desk/steps/agent_entry`;
  const scenarios = [];
  const open = async (query) => {
    await page.goto(`${base}${query}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector("#step-label");
  };
  const setPrompt = async (value) => {
    await page.$eval(
      "#step-label",
      (node, next) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(node, next);
        node.dispatchEvent(new Event("input", { bubbles: true }));
      },
      value,
    );
  };
  const keep = async (name, selector) => {
    const box = await feedbackBox(page, selector);
    const file = `${out}/${name}.png`;
    await page.screenshot({ path: file });
    const reading = await page.evaluate(() => {
      const chrome = document.querySelector(".editor-chrome");
      const tag = chrome?.querySelector(".sample-tag");
      const chromeBox = chrome instanceof HTMLElement ? chrome.getBoundingClientRect() : null;
      const tagBox = tag instanceof HTMLElement ? tag.getBoundingClientRect() : null;
      const labelSlack = (node) => {
        const style = getComputedStyle(node);
        const probe = document.createElement("span");
        probe.textContent = node.textContent ?? "";
        probe.style.font = style.font;
        probe.style.whiteSpace = "nowrap";
        probe.style.position = "absolute";
        probe.style.visibility = "hidden";
        document.body.appendChild(probe);
        const textWidth = probe.getBoundingClientRect().width;
        probe.remove();
        const pad = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
        return node.clientWidth - pad - textWidth;
      };
      const buttons = [...document.querySelectorAll(".editor-actions button")].map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          text: node.textContent ?? "",
          top: rect.top,
          bottom: rect.bottom,
          right: rect.right,
          height: rect.height,
          scrollWidth: node.scrollWidth,
          clientWidth: node.clientWidth,
          slack: labelSlack(node),
          fontSize: Number.parseFloat(getComputedStyle(node).fontSize) || 0,
          visible: rect.height >= 44 && rect.top >= -1 && rect.bottom <= window.innerHeight + 1,
          inWidth: rect.right <= window.innerWidth + 1 && node.scrollWidth <= node.clientWidth + 2,
        };
      });
      return {
        promptFloor: Number(document.querySelector(".editor-screen")?.dataset.promptFloor ?? "64"),
        together: document.querySelector(".editor-screen")?.dataset.readingTogether ?? "yes",
        identity: {
          tagText: tag?.textContent ?? "",
          tagHeight: tagBox?.height ?? 0,
          tagHidden: tag?.getAttribute("aria-hidden") === "true",
          tagInside: Boolean(tagBox && chromeBox && tagBox.height > 8 && tagBox.top >= chromeBox.top - 1 && tagBox.bottom <= chromeBox.bottom + 1),
          measurePinned: tag?.closest(".pinned-measure")?.dataset.pinned ?? "",
          measureHeight: tag?.closest(".pinned-measure")?.getBoundingClientRect().height ?? 0,
          bannerText: document.querySelector(".editor-banner")?.textContent ?? "",
        },
        actions: buttons,
      };
    });
    return { file, box, prompt: await promptSlice(page), hit: await topHit(page), ...reading };
  };
  await open("");
  const promptAtRest = await promptSlice(page);
  const titleFocus = await page.evaluate(() => {
    const title = document.querySelector("#step-editor-title");
    if (!(title instanceof HTMLElement)) return null;
    const range = document.createRange();
    range.selectNodeContents(title);
    const text = range.getBoundingClientRect().width;
    const box = title.getBoundingClientRect();
    return {
      focused: document.activeElement === title,
      box: box.width,
      text,
      id: document.activeElement instanceof HTMLElement ? document.activeElement.id : "",
    };
  });
  const restHit = await topHit(page);
  let restFile = null;
  const identity = await page.evaluate(() => {
    const chrome = document.querySelector(".editor-chrome");
    const tag = chrome?.querySelector(".sample-tag");
    const disclosure = document.querySelector(".editor-banner");
    if (!(chrome instanceof HTMLElement) || !(tag instanceof HTMLElement) || !(disclosure instanceof HTMLElement)) return null;
    const chromeBox = chrome.getBoundingClientRect();
    const tagBox = tag.getBoundingClientRect();
    return {
      tagText: tag.textContent ?? "",
      tagTop: tagBox.top,
      tagBottom: tagBox.bottom,
      tagHeight: tagBox.height,
      tagHidden: tag.getAttribute("aria-hidden") === "true",
      tagInside: tagBox.height > 8 && tagBox.top >= chromeBox.top - 1 && tagBox.bottom <= chromeBox.bottom + 1,
      measurePinned: tag.closest(".pinned-measure")?.dataset.pinned ?? "",
      measureHeight: tag.closest(".pinned-measure")?.getBoundingClientRect().height ?? 0,
      bannerText: disclosure.textContent ?? "",
      chromeBottom: chromeBox.bottom,
    };
  });
  if ([375, 568, 667].includes(width)) {
    restFile = `${out}/agent-editor-rest-${width}x${height}.png`;
    await page.screenshot({ path: restFile });
  }
  await setPrompt("");
  await page.click('button[type="submit"]');
  await page.waitForSelector("#editor-feedback [role=alert]");
  scenarios.push({ scenario: "empty-error", ...(await keep(`agent-editor-error-${width}x${height}`, "#editor-feedback [role=alert]")), promptAtRest });
  await open("");
  await setPrompt("Hello from the desk.");
  await page.click('button[type="submit"]');
  await page.waitForSelector("[data-draft=saved]");
  scenarios.push({ scenario: "saved", ...(await keep(`agent-editor-saved-${width}x${height}`, "[data-draft=saved]")), notice: await feedbackBox(page, "#editor-feedback [role=status]") });
  await open("?yyFailSave=1");
  await setPrompt("Hello from the desk.");
  await page.click('button[type="submit"]');
  await page.waitForSelector("#editor-feedback [role=alert]");
  scenarios.push({ scenario: "save-failed", ...(await keep(`agent-editor-save-failed-${width}x${height}`, "#editor-feedback [role=alert]")) });
  await open("?yyFailRefresh=1");
  await setPrompt("Hello from the desk.");
  await page.click('button[type="submit"]');
  await page.waitForSelector("#editor-feedback [role=alert]");
  scenarios.push({
    scenario: "refresh-failed",
    ...(await keep(`agent-editor-refresh-${width}x${height}`, "#editor-feedback [role=alert]")),
    notice: await feedbackBox(page, "#editor-feedback [role=status]"),
  });
  await open("?yySaveDelay=2000");
  await setPrompt("Hello from the desk.");
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((node) => node.textContent === "Saving draft"));
  await setPrompt("Hello from the desk. More.");
  await page.waitForSelector("#editor-feedback [role=status]");
  scenarios.push({ scenario: "typed-during-save", ...(await keep(`agent-editor-typed-during-${width}x${height}`, "#editor-feedback [role=status]")) });
  await open("");
  const keyboard = await keyboardPrompt(page);
  const saveFocusBefore = await describeFocus(page);
  const scrollBeforeResize = await page.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    const overlay = screen instanceof HTMLElement && ["auto", "scroll"].includes(getComputedStyle(screen).overflowY);
    const root = overlay && screen instanceof HTMLElement ? screen : (document.scrollingElement ?? document.documentElement);
    const max = Math.max(0, root.scrollHeight - root.clientHeight);
    root.scrollTop = Math.round(max / 2);
    return {
      scroll: root.scrollTop,
      max,
      clientWidth: root.clientWidth,
      clientHeight: root.clientHeight,
    };
  });
  let nextWidth = width >= 600 ? width - 80 : width + 80;
  const nextHeight = height;
  if (width > 700 && nextWidth <= 700) nextWidth = width + 80;
  if (width <= 700 && nextWidth > 700) nextWidth = width - 80;
  await page.setViewport({
    width: nextWidth,
    height: nextHeight,
    deviceScaleFactor: 1,
    isMobile: mobile,
    hasTouch: mobile,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const saveFocusAfter = await describeFocus(page);
  const scrollAfterResize = await page.evaluate(() => {
    const screen = document.querySelector(".editor-screen");
    const overlay = screen instanceof HTMLElement && ["auto", "scroll"].includes(getComputedStyle(screen).overflowY);
    const root = overlay && screen instanceof HTMLElement ? screen : (document.scrollingElement ?? document.documentElement);
    return {
      scroll: root.scrollTop,
      max: Math.max(0, root.scrollHeight - root.clientHeight),
      clientWidth: root.clientWidth,
      clientHeight: root.clientHeight,
    };
  });
  return {
    width,
    height,
    promptAtRest,
    restFile,
    restHit,
    identity,
    titleFocus,
    keyboard,
    saveFocusBefore,
    saveFocusAfter,
    scrollBeforeResize,
    scrollAfterResize,
    scenarios,
  };
}

async function feedbackBox(page, selector) {
  const frame = await readFrame(page);
  const box = await page.evaluate((sel) => {
    const node = document.querySelector(sel);
    if (!(node instanceof HTMLElement)) return null;
    const rect = node.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height };
  }, selector);
  if (!frame || !box) return null;
  const measured = withReadingBand({ ...frame, ...box });
  return { ...measured, visible: measured.fullyVisible };
}

function channel(value) {
  const scaled = value / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(foreground, background) {
  const parse = (input) => {
    const match = input.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!match) throw new Error(`unparsed color ${input}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const lum = (rgb) => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  const fg = lum(parse(foreground));
  const bg = lum(parse(background));
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

await writeFile(`${out}/qa.json`, JSON.stringify({ capturedAt: new Date().toISOString(), report }, null, 2));
const bad = report.filter((item) => item.overflowX);
const qa = report.find((item) => item.name === "browser-qa");
if (!qa || qa.saveContrastRatio < 4.5 || qa.discardContrastRatio < 4.5) {
  console.error("contrast below 4.5:1", qa);
  process.exit(1);
}
if (qa.promptBox.top >= 844 || qa.promptBox.top < 0) {
  console.error("prompt starts outside the first mobile viewport", qa.promptBox);
  process.exit(1);
}
if (!qa.actionAtRest || Math.abs(qa.actionAtRest.bottom - qa.actionAtRest.viewH) > 2) {
  console.error("action bar does not sit on the viewport edge", qa.actionAtRest);
  process.exit(1);
}
for (const box of [qa.errorBox, qa.savedBox, qa.savedNotice]) {
  if (!box?.visible) {
    console.error("editor feedback is hidden or covered", { errorBox: qa.errorBox, savedBox: qa.savedBox, savedNotice: qa.savedNotice });
    process.exit(1);
  }
}
if (qa.editBox.height < 44 || qa.editBox.width < 44 || qa.crumbBox.height < 44) {
  console.error("link target below 44px", qa.editBox, qa.crumbBox);
  process.exit(1);
}
const facts = report.find((item) => item.name === "kits-facts-mobile");
if (facts?.factsMeasure?.clippedCells?.length) {
  console.error("fact cells clip their text", facts.factsMeasure.clippedCells);
  process.exit(1);
}
const hangupFocus = report.find((item) => item.name === "hangup-focus");
const focusOk =
  hangupFocus?.focusSteps?.[0]?.tag === "BUTTON" &&
  hangupFocus.focusSteps[0].text === "Hanging up" &&
  hangupFocus.focusSteps[0].ariaDisabled === "true" &&
  hangupFocus.focusSteps[0].disabled === false &&
  hangupFocus.focusSteps[1]?.tag === "BUTTON" &&
  hangupFocus.focusSteps[1].text === "Try hangup again" &&
  hangupFocus.focusSteps[2]?.tag === "BUTTON" &&
  hangupFocus.focusSteps[2].text === "Hanging up" &&
  hangupFocus.focusSteps[3]?.tag === "P" &&
  hangupFocus.focusSteps[3].text?.includes("Nothing from that generation") &&
  hangupFocus.focusSteps[4]?.tag === "A" &&
  hangupFocus.focusSteps[4].text?.includes("flow_agent_first_desk") &&
  hangupFocus.focusSteps[5]?.tag === "A" &&
  hangupFocus.focusSteps[5].text?.includes("flow_agent_first_desk") &&
  hangupFocus.focusSteps[6]?.tag === "P" &&
  hangupFocus.focusSteps[7]?.tag === "H3" &&
  hangupFocus.focusSteps[7].text?.includes("Desk Handset");
if (!focusOk) {
  console.error("hangup focus did not stay on a meaningful control", hangupFocus?.focusSteps);
  process.exit(1);
}
const kitsMobile = report.find((item) => item.name === "kits-mobile");
if (!kitsMobile?.flowLineHeight || kitsMobile.flowLineHeight > 130) {
  console.error("flow line is taller than a wrapped id plus revision", kitsMobile?.flowLineHeight);
  process.exit(1);
}
const narrow = report.find((item) => item.name === "agent-editor-saving-320");
if (narrow?.overflowX || !narrow?.buttons?.some((button) => button.text === "Saving draft" && button.disabled && button.ariaBusy === "true")) {
  console.error("saving controls are not a real pending save", narrow);
  process.exit(1);
}
const savingWidths = report.find((entry) => entry.name === "editor-saving-widths");
for (const row of savingWidths?.savingWidths ?? []) {
  if (row.overflow || row.buttons.some((button) => button.height < 44 || button.slack < 8)) {
    console.error("saving row overflows or the label has no slack", row);
    process.exit(1);
  }
}
if (!narrow.savingPrompt || narrow.savingPrompt.visible < PROMPT_FLOOR) {
  console.error("prompt is not usable above the action bar", narrow.savingPrompt);
  process.exit(1);
}
if (
  Math.abs((narrow.promptTopWhileSaving ?? 0) - (narrow.promptTopBeforeSave ?? 0)) > 8 ||
  Math.abs((narrow.scrollWhileSaving ?? 0) - (narrow.scrollBeforeSave ?? 0)) > 8 ||
  Math.abs((narrow.scrollAfterBarResize ?? 0) - (narrow.scrollWhileSaving ?? 0)) > 8
) {
  console.error("focusing or resizing with Save focused scrolled the sticky editor", narrow);
  process.exit(1);
}
const widths = report.find((item) => item.name === "editor-feedback-widths");
for (const width of widths?.feedbackByWidth ?? []) {
  if (!width.promptAtRest || width.promptAtRest.visible < PROMPT_FLOOR || width.promptAtRest.top < width.promptAtRest.bandTop - 1) {
    console.error("prompt is not in the open band before submit", width.width, width.height, width.promptAtRest);
    process.exit(1);
  }
  if (!width.restHit?.inChrome) {
    console.error("scrolled text is not covered by the sticky header", width.width, width.restHit);
    process.exit(1);
  }
  if (!width.titleFocus?.focused || width.titleFocus.id !== "step-editor-title" || width.titleFocus.box > width.titleFocus.text + 4) {
    console.error("heading focus indicator is wider than the title", width.width, width.height, width.titleFocus);
    process.exit(1);
  }
  if (!width.identity?.tagInside || width.identity.tagText !== "Sample preview." || !width.identity.tagHidden || width.identity.tagHeight > 24 || width.identity.measurePinned !== "shown" || !(width.identity.measureHeight > 8)) {
    console.error("compact identity is not one hidden line", width.width, width.height, width.identity);
    process.exit(1);
  }
  if (!width.identity?.bannerText.includes("Local contract fixtures only") || !width.identity.bannerText.includes("not connected to a kit, Worker, or provider")) {
    console.error("sample disclosure is missing", width.width, width.height, width.identity);
    process.exit(1);
  }
  const compactRow = width.width <= 700 || width.height <= 500;
  if (compactRow && (width.promptAtRest.shadow !== 0 || width.promptAtRest.actionsBottom - width.promptAtRest.actionsTop > 60)) {
    console.error("short overlay is not the compact action row", width.width, width.height, width.promptAtRest);
    process.exit(1);
  }
  if (width.keyboard?.forwardFocus?.id !== "step-label" || width.keyboard?.forwardFocus?.tag !== "INPUT" || width.keyboard?.returnedFocus?.id !== "step-label") {
    console.error("keyboard did not reach the prompt", width.width, width.keyboard);
    process.exit(1);
  }
  if (width.keyboard?.backFocus?.tag !== "BUTTON" || width.keyboard?.backFocus?.label !== "Close editor") {
    console.error("shift-tab did not land on Close", width.width, width.keyboard?.backFocus);
    process.exit(1);
  }
  const cancel = width.keyboard?.loop?.find((step) => step.text === "Cancel");
  const save = width.keyboard?.loop?.find((step) => step.text === "Save draft");
  if (!cancel || cancel.tag !== "BUTTON" || !save || save.tag !== "BUTTON") {
    console.error("tab did not reach Cancel and Save", width.width, width.keyboard?.loop);
    process.exit(1);
  }
  if (Math.abs(cancel.scrollDelta) > 1 || Math.abs(save.scrollDelta) > 1) {
    console.error("focusing the action bar scrolled the editor", width.width, cancel.scrollDelta, save.scrollDelta, width.keyboard.loop);
    process.exit(1);
  }
  if (width.saveFocusBefore?.tag !== "BUTTON" || width.saveFocusBefore.text !== "Save draft" || width.saveFocusBefore.label) {
    console.error("Save was not the enabled focused control before resize", width.width, width.saveFocusBefore);
    process.exit(1);
  }
  if (
    width.saveFocusAfter?.tag !== width.saveFocusBefore.tag ||
    width.saveFocusAfter?.id !== width.saveFocusBefore.id ||
    width.saveFocusAfter?.label !== width.saveFocusBefore.label ||
    width.saveFocusAfter?.text !== width.saveFocusBefore.text
  ) {
    console.error("resizing moved focus off the enabled Save button", width.width, width.saveFocusBefore, width.saveFocusAfter);
    process.exit(1);
  }
  const layoutChanged = Math.abs(width.scrollAfterResize.clientWidth - width.scrollBeforeResize.clientWidth) >= 40
    || Math.abs(width.scrollAfterResize.clientHeight - width.scrollBeforeResize.clientHeight) >= 40;
  if (!layoutChanged) {
    console.error("Save resize did not change the layout", width.width, width.scrollBeforeResize, width.scrollAfterResize);
    process.exit(1);
  }
  const allowedScroll = Math.min(width.scrollBeforeResize.scroll, width.scrollAfterResize.max);
  if (Math.abs(width.scrollAfterResize.scroll - allowedScroll) > 1) {
    console.error("resizing with Save focused scrolled the editor", width.width, width.scrollBeforeResize, width.scrollAfterResize);
    process.exit(1);
  }
  if (!width.keyboard.forward || width.keyboard.forward.visible < PROMPT_FLOOR || width.keyboard.forward.top < width.keyboard.forward.bandTop - 1) {
    console.error("focused prompt is under the chrome or the action bar", width.width, width.keyboard.forward);
    process.exit(1);
  }
  if (!width.keyboard.returned || width.keyboard.returned.visible < PROMPT_FLOOR) {
    console.error("prompt is covered after keyboard return", width.width, width.keyboard.returned);
    process.exit(1);
  }
  for (const scenario of width.scenarios) {
    if (!scenario.box?.visible || (scenario.notice && !scenario.notice.visible)) {
      console.error("editor feedback is covered", width.width, scenario.scenario, scenario.box, scenario.notice);
      process.exit(1);
    }
    if (!scenario.hit?.inChrome) {
      console.error("point at the top of the scroller is not the sticky header", width.width, scenario.scenario, scenario.hit);
      process.exit(1);
    }
    if (!scenario.identity?.tagInside || scenario.identity.tagText !== "Sample preview." || !scenario.identity.tagHidden || scenario.identity.tagHeight > 24 || scenario.identity.measurePinned !== "shown" || !(scenario.identity.measureHeight > 8)) {
      console.error("compact identity wraps or is announced twice", width.width, width.height, scenario.scenario, scenario.identity);
      process.exit(1);
    }
    if (!scenario.identity?.bannerText.includes("not connected to a kit, Worker, or provider")) {
      console.error("sample disclosure is missing in this state", width.width, width.height, scenario.scenario, scenario.identity);
      process.exit(1);
    }
    if (!scenario.actions?.length || scenario.actions.some((button) => !button.visible || button.inWidth === false)) {
      console.error("save or cancel is outside the viewport", width.width, width.height, scenario.scenario, scenario.actions);
      process.exit(1);
    }
    if (!scenario.prompt || scenario.prompt.visible < PROMPT_FLOOR) {
      console.error("prompt is under the 64px floor", width.width, width.height, scenario.scenario, scenario.prompt);
      process.exit(1);
    }
    if (scenario.prompt.textTop < scenario.prompt.bandTop - 1 || scenario.prompt.textBottom > scenario.prompt.limit + 0.5) {
      console.error("prompt text line is outside the open band", width.width, width.height, scenario.scenario, scenario.prompt);
      process.exit(1);
    }
    if (width.height >= 561 && scenario.prompt.labelBottom < scenario.prompt.bandTop + 8) {
      console.error("prompt label is under the header", width.width, width.height, scenario.scenario, scenario.prompt);
      process.exit(1);
    }
    if (compactRow && scenario.actions.some((button) => button.height < 43.5 || button.height > 44.5 || button.slack < 8)) {
      console.error("compact row is not 44px with label slack", width.width, width.height, scenario.scenario, scenario.actions);
      process.exit(1);
    }
    if (compactRow) {
      const expectedFont = width.width <= 320 ? 13 : 14;
      if (scenario.actions.some((button) => button.fontSize !== expectedFont)) {
        console.error("compact label font is wrong for this width", width.width, width.height, expectedFont, scenario.actions);
        process.exit(1);
      }
    }
  }
}
for (const [rowWidth, pairs] of [
  [320, [[560, 561], [561, 600], [600, 639], [639, 640], [640, 641], [641, 700]]],
  [360, [[640, 641], [641, 700]]],
  [361, [[640, 641]]],
  [390, [[640, 641]]],
  [412, [[640, 641]]],
  [700, [[640, 641]]],
]) {
  const rows = (widths?.feedbackByWidth ?? []).filter((row) => row.width === rowWidth);
  for (const [shorter, taller] of pairs) {
    const low = rows.find((row) => row.height === shorter);
    const high = rows.find((row) => row.height === taller);
    const lowBand = low ? low.promptAtRest.limit - low.promptAtRest.bandTop : 0;
    const highBand = high ? high.promptAtRest.limit - high.promptAtRest.bandTop : 0;
    if (!low || !high || !(highBand + 0.5 >= lowBand)) {
      console.error("reading band shrinks as the narrow window gets taller", rowWidth, shorter, lowBand, taller, highBand);
      process.exit(1);
    }
  }
}
const longBanner = report.find((item) => item.name === "editor-long-banner");
if (!longBanner || longBanner.sentence.length < 90 || longBanner.sentence.indexOf("not") < 64 || longBanner.sentence.indexOf("not") > 76) {
  console.error("long banner fixture is not the negation case", longBanner?.sentence);
  process.exit(1);
}
for (const row of longBanner.rows) {
  if (!row.banner.includes(longBanner.sentence) || !row.banner.includes("not connected to a kit, Worker, or provider") || !row.banner.includes("not call-ready")) {
    console.error("full banner lost the sentence or the sample warning", row.width, row.height, row.banner);
    process.exit(1);
  }
  if (row.tag !== null && (row.tag !== longBanner.sentence || !row.tag.includes("not connected") || row.tagScrollWidth > row.tagClientWidth + 1)) {
    console.error("pinned line clips the negation", row.width, row.height, row);
    process.exit(1);
  }
  const pinShown = (state) => state?.pinned === "shown" && state.measureHeight > 8;
  const pinOmitted = (state) => state?.pinned === "omitted" && state.measureHeight <= 1;
  if (!pinShown(row) && !pinOmitted(row)) {
    console.error("pinned wrapper attribute and height disagree", row.width, row.height, row.pinned, row.measureHeight, row.tagBoxHeight);
    process.exit(1);
  }
  if (row.pinned === "shown" && row.measureHeight <= 8) {
    console.error("shown wrapper is clipped", row.width, row.height, row.measureHeight);
    process.exit(1);
  }
  if (!pinOmitted(row.columnChange?.narrowed) || !pinOmitted(row.columnChange?.fontNarrowed)) {
    console.error("pinned line stayed after the column or font grew tighter", row.width, row.height, row.columnChange);
    process.exit(1);
  }
  if (row.columnChange?.restored?.pinned !== row.columnChange?.beforePin?.pinned || row.columnChange?.fontRestored?.pinned !== row.columnChange?.beforePin?.pinned || (row.columnChange?.beforePin?.pinned === "shown" && !pinShown(row.columnChange?.restored)) || (row.columnChange?.beforePin?.pinned === "shown" && !pinShown(row.columnChange?.fontRestored)) || (row.columnChange?.beforePin?.pinned === "omitted" && !pinOmitted(row.columnChange?.restored)) || (row.columnChange?.beforePin?.pinned === "omitted" && !pinOmitted(row.columnChange?.fontRestored))) {
    console.error("pinned line did not return to its measured state", row.width, row.height, row.columnChange);
    process.exit(1);
  }
  if (row.chromeHeight > 96 || Math.abs(row.chromeHeight - row.chromeBefore) > 4) {
    console.error("long banner changed the pinned chrome height", row.width, row.height, row.chromeHeight, row.chromeBefore);
    process.exit(1);
  }
  const tooWide = (box) => !box || box.screenScrollWidth > box.screenClientWidth + 1 || box.documentScrollWidth > box.viewportWidth + 1;
  if (tooWide(row) || tooWide(row.columnChange?.beforeOverflow) || tooWide(row.columnChange?.narrowedOverflow) || tooWide(row.columnChange?.fontOverflow) || tooWide(row.columnChange?.afterOverflow)) {
    console.error("omitted banner widens the editor or the page", row.width, row.height, row.screenScrollWidth, row.screenClientWidth, row.documentScrollWidth, row.columnChange);
    process.exit(1);
  }
  const compact = row.width <= 700 || row.height <= 500;
  if (row.promptVisible < PROMPT_FLOOR || row.textTop < row.bandTop - 1 || !row.alertVisible || (compact && (row.shadow !== 0 || row.buttonHeight.some((height) => height < 43.5 || height > 44.5)))) {
    console.error("long banner broke the prompt or message floor", row.width, row.height, row);
    process.exit(1);
  }
}
const wrapperMutation = report.find((item) => item.name === "editor-pinned-wrapper-mutation");
const tagRectStaysTall = (state) => state && state.tagBoxHeight > 8;
const wrapperClipped = (state) => state && state.measureHeight <= 1;
if (
  !wrapperMutation ||
  wrapperMutation.natural?.pinned !== "shown" ||
  !(wrapperMutation.natural.measureHeight > 8) ||
  wrapperMutation.natural.tagPinned !== null ||
  !tagRectStaysTall(wrapperMutation.forcedOmitted) ||
  !wrapperClipped(wrapperMutation.forcedOmitted) ||
  wrapperMutation.forcedOmitted.pinned !== "omitted" ||
  wrapperMutation.forcedOmitted.screenScrollWidth > wrapperMutation.forcedOmitted.screenClientWidth + 1 ||
  wrapperMutation.restored?.pinned !== "shown" ||
  !(wrapperMutation.restored.measureHeight > 8) ||
  wrapperMutation.forcedHeight?.pinned !== "shown" ||
  !wrapperClipped(wrapperMutation.forcedHeight) ||
  !tagRectStaysTall(wrapperMutation.forcedHeight) ||
  wrapperMutation.cleared?.pinned !== "shown" ||
  !(wrapperMutation.cleared.measureHeight > 8)
) {
  console.error("wrapper visibility mutation did not discriminate a clipped line", wrapperMutation);
  process.exit(1);
}
const heightResize = report.find((item) => item.name === "editor-save-height-resize");
if (
  !heightResize ||
  heightResize.before?.focus !== "Save draft" ||
  heightResize.after?.focus !== "Save draft" ||
  heightResize.before?.width !== 390 ||
  heightResize.after?.width !== 390 ||
  heightResize.before?.height !== 844 ||
  heightResize.after?.height !== 700 ||
  heightResize.before?.sticky !== "sticky" ||
  heightResize.after?.sticky !== "sticky" ||
  Math.abs(heightResize.after.scroll - heightResize.before.scroll) > 1
) {
  console.error("height-only Save resize moved focus or scroll", heightResize);
  process.exit(1);
}
const titlePages = report.find((item) => item.name === "editor-title-focus");
for (const page of titlePages?.titlePages ?? []) {
  if (!page.title?.focused || page.title.id !== "step-editor-title" || page.title.box > page.title.text + 4) {
    console.error("heading focus indicator is wider than the title", page.width, page.height, page.title);
    process.exit(1);
  }
}
const rotation = report.find((item) => item.name === "editor-rotation");
for (const step of rotation?.rotations ?? []) {
  if (!step.after || step.after.visible < PROMPT_FLOOR || step.after.top < step.after.bandTop - 1) {
    console.error("prompt is not usable after the viewport change", step.from, step.to, step.after);
    process.exit(1);
  }
  if (!step.close || step.close.height < 44 || step.close.top < -1 || step.close.bottom > step.after.chromeBottom + 1 || step.close.bottom > step.to[1] + 1) {
    console.error("close is not reachable after the viewport change", step.from, step.to, step.close, step.after);
    process.exit(1);
  }
  if (step.focusBefore !== step.focusAfter) {
    console.error("viewport change moved focus", step.from, step.to, step.focusBefore, step.focusAfter);
    process.exit(1);
  }
  if (!step.titleAfter?.focused || step.titleAfter.box > step.titleAfter.text + 4) {
    console.error("heading focus indicator stretched after rotation", step.from, step.to, step.titleAfter);
    process.exit(1);
  }
}
const focused = report.find((item) => item.name === "editor-focus-rotation");
for (const step of focused?.focusRotations ?? []) {
  if (step.focusBefore?.tag !== step.focusAfter?.tag || step.focusBefore?.id !== step.focusAfter?.id) {
    console.error("focused control lost focus during resize", step.focus, step.from, step.to, step.focusBefore, step.focusAfter);
    process.exit(1);
  }
  if (!step.after || step.after.visible < FOCUS_VISIBLE_MIN) {
    console.error("focused control is outside the open band after resize", step.focus, step.from, step.to, step.after);
    process.exit(1);
  }
}
const desktop = report.find((item) => item.name === "editor-desktop-notice");
for (const step of desktop?.desktopNotices ?? []) {
  if (!step.before || step.before.feedbackTop + 70 <= step.before.viewH) {
    console.error("desktop notice would already fit before it arrived", step.width, step.height, step.before);
    process.exit(1);
  }
  if (!step.notice || step.notice.top < -1 || step.notice.bottom > step.notice.viewH + 1 || step.notice.height < 8) {
    console.error("desktop save notice is outside the window", step.width, step.height, step.notice);
    process.exit(1);
  }
  if (!(step.notice.scrollY > step.before.scrollY + 1)) {
    console.error("desktop notice did not scroll the window", step.width, step.height, step.before, step.notice);
    process.exit(1);
  }
  if (step.notice.bottom > step.notice.barTop + 1 && step.notice.top < step.notice.barBottom - 1) {
    console.error("desktop notice is behind the action bar", step.width, step.height, step.notice);
    process.exit(1);
  }
  if (step.width > 700 && step.height > 500 && step.height <= 560 && step.notice.sticky) {
    console.error("short desktop window made the action bar sticky", step.width, step.height, step.notice);
    process.exit(1);
  }
  if (step.summary) {
    if (step.summary.sticky) {
      console.error("short desktop window made the action bar sticky", step.width, step.height, step.summary);
      process.exit(1);
    }
    if (step.summary.tag !== "SUMMARY" || step.summary.height < FOCUS_VISIBLE_MIN || step.summary.top < -1 || step.summary.bottom > step.summary.viewH + 1) {
      console.error("tab did not leave the summary visible near the fold", step.width, step.height, step.summary);
      process.exit(1);
    }
    if (step.summary.overlapsBar) {
      console.error("tabbed summary overlaps the action bar", step.width, step.height, step.summary);
      process.exit(1);
    }
  }
  if (step.notice.activeId !== "step-label") {
    console.error("desktop save moved focus off the prompt", step.width, step.height, step.notice);
    process.exit(1);
  }
  if (!step.caretBefore || !step.notice.caret || step.notice.caret.value !== `${step.caretBefore.value} More` || step.notice.caret.start !== step.notice.caret.value.length) {
    console.error("desktop save moved the caret", step.width, step.height, step.caretBefore, step.notice.caret);
    process.exit(1);
  }
}
if (bad.length > 0) {
  console.error("horizontal overflow", bad);
  process.exit(1);
}
console.log(JSON.stringify(report, null, 2));
