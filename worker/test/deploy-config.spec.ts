import { describe, expect, it } from "vitest";
import mainConfigText from "../wrangler.jsonc?raw";
import testConfigText from "../wrangler.test.jsonc?raw";
import setupDoc from "../docs/SETUP.md?raw";
import { deployProblems, parseJsonc as parseJsoncForDeploy } from "../scripts/predeploy-check.mjs";
import { kitSetupCode, workerOrigin } from "../scripts/operator-client.mjs";

/** Removes // and block comments outside strings, then trailing commas. Enough for these two JSONC files. */
function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index += 1;
      } else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

const main = parseJsonc(mainConfigText);
const test = parseJsonc(testConfigText);

describe("test deploy configuration (R6-9)", () => {
  it("is a separate workers.dev-only Worker with its own placeholder D1 and no routes", () => {
    expect(test.name).toBe("yada-diy-test");
    expect(test.name).not.toBe(main.name);
    expect(test.workers_dev).toBe(true);
    expect(test.preview_urls).toBe(false);
    for (const key of ["route", "routes", "custom_domain", "zone_id", "zone_name"]) {
      expect(key in test, key).toBe(false);
      expect(key in main, key).toBe(false);
    }
    expect(JSON.stringify(test)).not.toMatch(/yadayada|yada-yada\.(com|net|org|io|app)/i);
    const testDb = (test.d1_databases as { binding: string; database_name: string; database_id: string }[])[0];
    const mainDb = (main.d1_databases as { binding: string; database_name: string; database_id: string }[])[0];
    expect(testDb?.binding).toBe("CONFIG_DB");
    expect(testDb?.database_name).toBe("yada-diy-test-config");
    expect(testDb?.database_id).toBe("REPLACE_WITH_TEST_D1_DATABASE_ID");
    expect(testDb?.database_name).not.toBe(mainDb?.database_name);
    expect(testDb?.database_id).not.toBe(mainDb?.database_id);
    // Three buckets: the synthesized-speech cache (R7), recorded calls, and firmware builds for
    // OTA updates (Nov 28 2026). Each is test-only on the test Worker and distinct from the local placeholder.
    const testBuckets = test.r2_buckets as { binding: string; bucket_name: string }[];
    const mainBuckets = main.r2_buckets as { binding: string; bucket_name: string }[];
    expect(testBuckets.map((bucket) => bucket.binding)).toEqual(["TTS_CACHE", "CALL_CAPTURE", "FIRMWARE"]);
    expect(mainBuckets.map((bucket) => bucket.binding)).toEqual(["TTS_CACHE", "CALL_CAPTURE", "FIRMWARE"]);
    for (const [index, bucket] of testBuckets.entries()) {
      expect(bucket.bucket_name).toMatch(/^yada-diy-test-/);
      expect(bucket.bucket_name).not.toBe(mainBuckets[index]?.bucket_name);
    }
    // Recorded calls and firmware never share a bucket with the speech cache, whose cleanup deletes by age.
    expect(new Set([...testBuckets, ...mainBuckets].map((bucket) => bucket.bucket_name)).size).toBe(6);
    expect(test.ai).toEqual({ binding: "AI" });
    expect(main.ai).toEqual({ binding: "AI" });
    const vars = test.vars as Record<string, string>;
    expect(vars.OPERATOR_ORIGIN).toBe("https://yada-diy-test.<subdomain>.workers.dev");
    // R7: GEMINI_EPHEMERAL_TOKEN is optional (unset means unconfigured) and must never be listed as required again.
    expect((test.secrets as { required: string[] }).required).toEqual(["OPERATOR_BOOTSTRAP_TOKEN"]);
    expect((main.secrets as { required: string[] }).required).toEqual(["OPERATOR_BOOTSTRAP_TOKEN"]);
    expect(vars.EMERGENCY_EXTRA_NUMBERS).toBe("");
    // Every deploy of this config keeps OTA working: the maintainer's public signing key, never empty and never a private key.
    expect(vars.FIRMWARE_SIGNING_KEY).toMatch(/^-----BEGIN PUBLIC KEY-----\n[\s\S]+\n-----END PUBLIC KEY-----$/);
    expect(vars.FIRMWARE_SIGNING_KEY).not.toMatch(/PRIVATE/);
  });

  it("keeps the main config undeployable and keeps test hooks out of both configs", () => {
    expect(main.workers_dev).toBe(false);
    expect(main.preview_urls).toBe(false);
    for (const config of [main, test]) {
      expect(JSON.stringify(config)).not.toContain("YY_TEST_HOOKS");
      const observability = config.observability as { logs: { persist: boolean }; traces: { persist: boolean } };
      expect(observability.logs.persist).toBe(false);
      expect(observability.traces.persist).toBe(false);
    }
    // Same bindings and Durable Object class, so the test Worker runs the same code paths.
    expect(JSON.stringify(test.durable_objects)).toBe(JSON.stringify(main.durable_objects));
    expect(JSON.stringify(test.migrations)).toBe(JSON.stringify(main.migrations));
    expect(Object.keys(test.vars as object).sort()).toEqual(Object.keys(main.vars as object).sort());
  });

  it("serves the dashboard from the test Worker only, with every API path handled by the Worker first", () => {
    expect(test.assets).toEqual({
      directory: "../dashboard/dashboard/dist-live",
      not_found_handling: "single-page-application",
      run_worker_first: ["/v0/*", "/mcp", "/.well-known/*", "/oauth/*"],
    });
    // The local config stays API-only: the dashboard reaches it through the dev server's proxy.
    expect("assets" in main).toBe(false);
  });

  it("refuses to call the committed test config deployable, and accepts it once the placeholders are filled", () => {
    const committed = parseJsoncForDeploy(testConfigText) as Record<string, unknown>;
    const built = { assetsIndexExists: true, assetsHeadersExist: true };
    const problems = deployProblems(committed, built);
    expect(problems.some((item) => item.includes("database_id"))).toBe(true);
    expect(problems.some((item) => item.includes("OPERATOR_ORIGIN"))).toBe(true);
    const filled = {
      ...committed,
      d1_databases: [{ ...(committed.d1_databases as Record<string, unknown>[])[0], database_id: "12345678-1234-4234-8234-123456789abc" }],
      vars: { ...(committed.vars as Record<string, string>), OPERATOR_ORIGIN: "https://yada-diy-test.example-owner.workers.dev" },
    };
    expect(deployProblems(filled, built)).toEqual([]);
    expect(deployProblems(filled, { assetsIndexExists: false, assetsHeadersExist: false })).toEqual(["the dashboard is not built: run `npm run build:dashboard:test`"]);
    // An origin with a path, another Worker's origin, plain http, or a route is refused.
    const withOrigin = (origin: string) => ({ ...filled, vars: { ...filled.vars, OPERATOR_ORIGIN: origin } });
    for (const origin of ["https://yada-diy-test.example-owner.workers.dev/", "https://other.example-owner.workers.dev", "http://yada-diy-test.example-owner.workers.dev", "https://operators.invalid"]) {
      expect(deployProblems(withOrigin(origin), built).length, origin).toBeGreaterThan(0);
    }
    expect(deployProblems({ ...filled, routes: [{ pattern: "example.invalid/*" }] }, built).length).toBeGreaterThan(0);
    expect(deployProblems(parseJsoncForDeploy(mainConfigText) as Record<string, unknown>, built).length).toBeGreaterThan(0);
  });

  it("sends owner secrets only to an https Worker origin, or loopback", () => {
    expect(workerOrigin("https://yada-diy-test.example-owner.workers.dev")).toEqual({ ok: true, origin: "https://yada-diy-test.example-owner.workers.dev" });
    expect(workerOrigin("http://127.0.0.1:8787")).toEqual({ ok: true, origin: "http://127.0.0.1:8787" });
    expect(workerOrigin("http://yada-diy-test.example-owner.workers.dev")).toEqual({ ok: false, error: "https_required" });
    expect(workerOrigin("https://yada-diy-test.example-owner.workers.dev/v0/session")).toEqual({ ok: false, error: "invalid_url" });
    expect(workerOrigin("https://user:pass@owner.invalid")).toEqual({ ok: false, error: "invalid_url" });
  });

  it("builds the kit's setup code only from values the kit's setup page accepts", () => {
    const token = "0123456789abcdef";
    expect(kitSetupCode({ workerUrl: "https://my-worker.example.workers.dev/", credentialGeneration: 7, token })).toEqual({ ok: true, setupCode: "yy1:my-worker.example.workers.dev:7:0123456789abcdef" });
    expect(kitSetupCode({ workerUrl: "https://a.b", credentialGeneration: 4294967295, token: "0123456789:abcdef" })).toEqual({ ok: true, setupCode: "yy1:a.b:4294967295:0123456789:abcdef" });
    // The kit takes a bare host name with a dot: no port, no single-label name, nothing over 96 characters. It
    // dials https only, so a loopback http address or a bare IP address (however it is written) has no code.
    for (const workerUrl of ["http://127.0.0.1", "https://127.0.0.1", "https://7", "https://1.2.3.4", "https://0x7f.1", "http://localhost:8787", "https://a.b:8443", `https://${"h".repeat(60)}.${"h".repeat(60)}.dev`, "ftp://a.b", "not a url"]) {
      expect(kitSetupCode({ workerUrl, credentialGeneration: 1, token }).ok).toBe(false);
    }
    for (const credentialGeneration of [0, -1, 1.5, 4294967296, Number.NaN]) {
      expect(kitSetupCode({ workerUrl: "https://a.b", credentialGeneration, token }).ok).toBe(false);
    }
    for (const bad of ["short", "0123456789abcde f", "0123456789abcde\n", "0123456789abcdé", "t".repeat(257)]) {
      expect(kitSetupCode({ workerUrl: "https://a.b", credentialGeneration: 1, token: bad }).ok).toBe(false);
    }
  });

  it("documents the authorized test deploy command and the secret names", () => {
    expect(setupDoc).toContain("npx wrangler deploy -c wrangler.test.jsonc --keep-vars");
    expect(testConfigText).toContain("npx wrangler deploy -c wrangler.test.jsonc --keep-vars");
    expect(setupDoc).toContain("OPERATOR_BOOTSTRAP_TOKEN");
    expect(setupDoc).toContain("GEMINI_EPHEMERAL_TOKEN");
    expect(setupDoc).toMatch(/explicit/i);
  });
});
