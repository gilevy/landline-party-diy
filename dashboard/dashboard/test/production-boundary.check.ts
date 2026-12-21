import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { forbiddenSourceFindings, hostedSeparationCopyAllowed } from "@/port/source-guard";
import { importEdges, importViolations, reachableFrom, resolveSpecifier } from "./import-graph";

const dashboardRoot = process.cwd();

function sourceFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry);
    const info = statSync(path);
    if (info.isDirectory()) files.push(...sourceFiles(path));
    else if (/\.(tsx?|css|html|mjs)$/.test(entry)) files.push(path);
  }
  return files;
}

const forbiddenInApp = [
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "GEMINI_API_KEY",
  "fetch(",
  "WebSocket",
  "XMLHttpRequest",
  "console.log",
  "console.debug",
  "console.info",
  "console.warn",
  "console.error",
  "setInterval",
  "setTimeout",
  'type="password"',
  "type='password'",
  'type="file"',
  "type='file'",
  "getUserMedia",
  "MediaRecorder",
  "<video",
  "SpeechRecognition",
  "webkitSpeechRecognition",
  'accept="audio',
  "accept='audio",
  "Workers AI",
  "Llama",
  "Landline Party",
  "Synthetic adult desk assistant",
  "__YY_DASHBOARD_PROBE__",
];

describe("production boundary", () => {
  it("keeps the app source off preview fixtures, secrets, storage, and network calls", () => {
    const files = sourceFiles(join(dashboardRoot, "src"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const needle of forbiddenInApp) {
        expect(text, `${file} contains ${needle}`).not.toContain(needle);
      }
      expect(forbiddenSourceFindings(text), file).toEqual([]);
      expect(text, file).not.toMatch(/from ["'][^"']*\/preview\//);
      // The Worker-connected entry (live/) holds the network adapter and the sign-in form. src/ never imports it.
      expect(text, file).not.toMatch(/(from|import)\s*\(?\s*["'][^"']*\/live\//);
      expect(text, file).not.toContain("/v0/");
      expect(text, file).not.toContain("fixtures/adult");
      expect(text, file).not.toContain('className="ref"');
    }
  });

  it("allows an audio element in exactly one file, the call player, with no autoplay or speed control", () => {
    const files = sourceFiles(join(dashboardRoot, "src"));
    const withAudio = files.filter((file) => /<audio\b/i.test(readFileSync(file, "utf8")));
    expect(withAudio.map((file) => file.slice(dashboardRoot.length + 1))).toEqual([join("src", "components", "call-player.tsx")]);
    // The code only: the file's comment names what it must not do.
    const player = readFileSync(withAudio[0]!, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(player.match(/<audio\b/gi)).toHaveLength(1);
    for (const needle of [/autoplay/i, /autoPlay/, /playbackRate/, /preservesPitch/, /AudioContext/, /createAnalyser/, /\bloop\b/]) {
      expect(player, String(needle)).not.toMatch(needle);
    }
    // Sound starts only from the play button's handler: one play() call, inside toggle().
    expect(player.match(/\.play\(/g)).toHaveLength(1);
    expect(player).toMatch(/function toggle\(\)[\s\S]*?\.play\(\)/);
    // No other way to make sound or pick audio in the app source.
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/new Audio\(|AudioContext|createElement\(["']audio/);
      if (file !== withAudio[0]) expect(text, file).not.toMatch(/\.play\(\)/);
    }
  });

  it("lets the live page's security policy load the call player's audio from this Worker, and nothing else", () => {
    const build = readFileSync(join(dashboardRoot, "scripts/finish-live-build.mjs"), "utf8");
    // default-src is 'none', so without its own media-src the browser refuses every recording.
    expect(build).toContain(`"default-src 'none'"`);
    expect(build).toContain(`"media-src 'self'"`);
    expect(build).not.toMatch(/media-src[^"]*(\*|blob:|data:|https?:)/);
  });

  it("keeps the test-only refusedEdits helper out of the production adapter module", () => {
    const text = readFileSync(join(dashboardRoot, "src/port/unconfigured-adapter.ts"), "utf8");
    expect(text).not.toContain("refusedEdits");
    expect(text.match(/^export /gm)).toHaveLength(1);
  });

  it("does not use a regex lookbehind in dashboard source", () => {
    const files = sourceFiles(join(dashboardRoot, "src"));
    const hits = files.filter((file) => readFileSync(file, "utf8").includes("(?<"));
    expect(hits).toEqual([]);
  });

  it("keeps the preview adapter off storage, network, and key entry", () => {
    const files = sourceFiles(join(dashboardRoot, "preview"));
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const needle of ["localStorage", "sessionStorage", "indexedDB", "fetch(", "WebSocket", "GEMINI_API_KEY", "console.log"]) {
        expect(text, `${file} contains ${needle}`).not.toContain(needle);
      }
    }
  });

  it("builds from the unconfigured entry, not the preview", () => {
    const pkg = JSON.parse(readFileSync(join(dashboardRoot, "package.json"), "utf8")) as {
      scripts: { build: string; dev: string };
    };
    const vite = readFileSync(join(dashboardRoot, "vite.config.ts"), "utf8");
    const html = readFileSync(join(dashboardRoot, "index.html"), "utf8");
    expect(pkg.scripts.build).toContain("vite.config.ts");
    expect(pkg.scripts.build).not.toContain("vite.preview.config.ts");
    expect(pkg.scripts.build).toContain("check-production-bundle.mjs");
    expect(pkg.scripts.dev).toContain("vite.preview.config.ts");
    expect(vite).toContain("index.html");
    expect(vite).not.toContain("preview.html");
    expect(html).toContain("/src/main.tsx");
    expect(html).not.toContain("preview/main.tsx");
    expect(html).toContain("viewport-fit=cover");
    expect(readFileSync(join(dashboardRoot, "preview.html"), "utf8")).toContain("viewport-fit=cover");
    const css = readFileSync(join(dashboardRoot, "src/styles.css"), "utf8");
    for (const edge of ["safe-area-inset-top", "safe-area-inset-right", "safe-area-inset-bottom", "safe-area-inset-left"]) {
      expect(css, edge).toContain(`env(${edge})`);
    }
    const reached = reachableFrom(join(dashboardRoot, "src/main.tsx"), join(dashboardRoot, "src"));
    expect(reached.some((file) => file.endsWith("routes.tsx"))).toBe(true);
    expect(reached.some((file) => file.endsWith("kit-card.tsx"))).toBe(true);
    expect(importViolations(reached, join(dashboardRoot, "src"))).toEqual([]);
  });

  it("fails the import walk on alias, fixture, and dynamic preview imports", () => {
    const root = mkdtempSync(join(tmpdir(), "yy-import-"));
    const src = join(root, "src");
    writeFileSync(join(root, "package.json"), "{}");
    mkdir(src);
    writeFileSync(
      join(src, "main.tsx"),
      'import "../../fixtures/adult/desk-handset.json";\nimport { routes } from "@/routes";\nvoid import("@/preview/sample-adapter");\n',
    );
    writeFileSync(join(src, "routes.tsx"), 'export const routes = 1;\nexport { preview } from "@/preview/sample-adapter";\n');
    mkdir(join(src, "preview"));
    writeFileSync(join(src, "preview/sample-adapter.ts"), "export const preview = 1;\n");
    const reached = reachableFrom(join(src, "main.tsx"), src);
    expect(reached.some((file) => file.endsWith("routes.tsx"))).toBe(true);
    expect(reached.some((file) => file.endsWith("sample-adapter.ts"))).toBe(true);
    const violations = importViolations(reached, src);
    expect(violations.map((item) => item.reason).sort()).toEqual(["fixture file", "preview module", "preview module"].sort());
    expect(importEdges('import { x } from "@/preview/sample-adapter"').map((edge) => edge.specifier)).toEqual(["@/preview/sample-adapter"]);
    expect(resolveSpecifier(join(src, "main.tsx"), "@/routes", src)).toBe(join(src, "routes.tsx"));
    rmSync(root, { recursive: true, force: true });
    const leadingSideEffect = importEdges('import "../../fixtures/adult/desk-handset.json";\nimport { y } from "./y";\n');
    expect(leadingSideEffect).toEqual([
      { specifier: "../../fixtures/adult/desk-handset.json", kind: "side-effect" },
      { specifier: "./y", kind: "static" },
    ]);
    const commented = importEdges(
      '// import "@/preview/hidden";\n/* import "also-hidden"; */\nimport "@/preview/sample-adapter";\nexport { z } from "./other";\nvoid import("./dyn");\n',
    );
    expect(commented.map((edge) => edge.specifier)).toEqual(["@/preview/sample-adapter", "./other", "./dyn"]);
    expect(commented.map((edge) => edge.kind)).toEqual(["side-effect", "export-from", "dynamic"]);
  });

  it("points the bundle scripts at the event-feature check in both directions", () => {
    const pkg = JSON.parse(readFileSync(join(dashboardRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["build:live"]).toContain("check-event-features.mjs dist-live off");
    expect(pkg.scripts["build:test"]).toContain("check-event-features.mjs dist-live on");
    expect(pkg.scripts["check:bundle"]).toContain("check-production-bundle.mjs");
    expect(pkg.scripts.build?.trim().endsWith("node scripts/check-production-bundle.mjs")).toBe(true);
    const bundleCheck = readFileSync(join(dashboardRoot, "scripts/check-production-bundle.mjs"), "utf8");
    expect(bundleCheck).toContain('checkEventFeatures(dist, "off")');
    const predeploy = readFileSync(join(dashboardRoot, "../../worker/scripts/predeploy-check.mjs"), "utf8");
    expect(predeploy).toContain('checkEventFeatures(fileURLToPath(assets), "on")');
    expect(predeploy).toContain("build:dashboard:test");
  });

  it("rejects bracket console calls and still allows the hosted-separation name", () => {
    expect(forbiddenSourceFindings("console['log']('Hello from the desk.')")).toEqual(["console[log]"]);
    expect(forbiddenSourceFindings('console["error"]("x")')).toEqual(["console[error]"]);
    expect(hostedSeparationCopyAllowed("Hosted LandlineParty is a separate product.")).toBe(true);
    expect(forbiddenSourceFindings("Hosted LandlineParty is a separate product.")).toEqual([]);
    expect(forbiddenSourceFindings("Landline Party")).toEqual(["Landline Party"]);
  });
});

function mkdir(dir: string) {
  mkdirSync(dir, { recursive: true });
}
