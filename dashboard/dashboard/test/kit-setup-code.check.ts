import { describe, expect, it } from "vitest";
import { kitSetupCode as scriptSetupCode } from "../../../worker/scripts/operator-client.mjs";
import { kitHost, kitSetupCode } from "@/port/kit-setup-code";
import { WorkerHttpAdapter } from "../live/http-adapter";

/** Made-up values in the token's shape. None is a credential. */
const TOKEN = "test-token-not-a-credential-0001";
const DEPLOYED = { protocol: "https:", hostname: "yada-diy-test.example.workers.dev", port: "" };

describe("kit setup code", () => {
  it("is yy1:host:generation:token, under the kit's own limits", () => {
    expect(kitSetupCode({ source: DEPLOYED, generation: 3, token: TOKEN })).toEqual({ ok: true, setupCode: `yy1:${DEPLOYED.hostname}:3:${TOKEN}` });
    // The token is last because it alone may hold a colon.
    expect(kitSetupCode({ source: DEPLOYED, generation: 1, token: `${TOKEN}:x` })).toMatchObject({ ok: true });
    const refused = [
      { hostname: "localhost", port: "" },
      { hostname: "worker.example.com", port: "8787" },
      { hostname: "-bad.example.com", port: "" },
      { hostname: `${"a".repeat(60)}.${"b".repeat(40)}`, port: "" },
      { hostname: "[::1]", port: "" },
      // The kit connects over TLS only, and an IP address is not a name it can be given.
      { protocol: "http:", hostname: DEPLOYED.hostname, port: "" },
      { protocol: "", hostname: DEPLOYED.hostname, port: "" },
      { hostname: "192.168.4.1", port: "" },
      { hostname: "phones.example.123", port: "" },
    ].map((item) => ({ protocol: "https:", ...item }));
    // A last label with a digit in it is still a name.
    expect(kitHost({ protocol: "https:", hostname: "phones.example.x1", port: "" })).toMatchObject({ ok: true });
    for (const source of refused) {
      expect(kitHost(source), `${source.protocol}//${source.hostname}`).toEqual({ ok: false, error: "worker_host_not_usable_by_kit" });
      expect(kitSetupCode({ source, generation: 1, token: TOKEN })).toEqual({ ok: false, error: "worker_host_not_usable_by_kit" });
    }
    for (const generation of [0, -1, 1.5, 4294967296, "2", undefined, Number.NaN]) {
      expect(kitSetupCode({ source: DEPLOYED, generation, token: TOKEN }), String(generation)).toEqual({ ok: false, error: "generation_not_usable_by_kit" });
    }
    for (const token of ["short", "a".repeat(257), "has a space in it 0001", "line\nbreak-0000000000", 42, undefined]) {
      expect(kitSetupCode({ source: DEPLOYED, generation: 1, token })).toEqual({ ok: false, error: "token_not_usable_by_kit" });
    }
  });

  it("builds the same text as the credential script, and refuses what it refuses", () => {
    const cases: { url: string; generation: number; token: string }[] = [
      { url: "https://yada-diy-test.example.workers.dev", generation: 1, token: TOKEN },
      { url: "https://phones.example.com", generation: 4294967295, token: "a".repeat(256) },
      { url: "https://phones.example.com", generation: 7, token: `${TOKEN}:with:colons` },
      { url: "https://phones.example.com:8443", generation: 1, token: TOKEN },
      { url: "https://nodot", generation: 1, token: TOKEN },
      // https only, and an address is not a name.
      { url: "http://phones.example.com", generation: 1, token: TOKEN },
      { url: "https://192.168.4.1", generation: 1, token: TOKEN },
      { url: "https://phones.example.x1", generation: 1, token: TOKEN },
      { url: "https://phones.example.com", generation: 0, token: TOKEN },
      { url: "https://phones.example.com", generation: 1, token: "short" },
      { url: "https://phones.example.com", generation: 1, token: "has a space in it 0001" },
    ];
    expect(scriptSetupCode({ workerUrl: "http://phones.example.com", credentialGeneration: 1, token: TOKEN })).toMatchObject({ ok: false });
    for (const item of cases) {
      const url = new URL(item.url);
      const mine = kitSetupCode({ source: { protocol: url.protocol, hostname: url.hostname, port: url.port }, generation: item.generation, token: item.token });
      const theirs = scriptSetupCode({ workerUrl: item.url, credentialGeneration: item.generation, token: item.token });
      // The script refuses plain http when it reads the Worker address, under its own name; here it is a host the kit cannot use.
      const expected = !theirs.ok && theirs.error === "https_required" ? { ok: false, error: "worker_host_not_usable_by_kit" } : theirs;
      expect(mine, item.url).toEqual(expected);
    }
  });
});

type Reply = { status: number; body: Record<string, unknown> };

function workerThat(reply: Reply | "unreachable") {
  const calls: { method: string; path: string; body: string | undefined; headers: Headers }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ method: init?.method ?? "GET", path: String(input), body: typeof init?.body === "string" ? init.body : undefined, headers: new Headers(init?.headers) });
    if (reply === "unreachable") throw new TypeError("network");
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

describe("worker http adapter: kit setup code", () => {
  it("replaces the credential with one same-origin request and returns the code without keeping it", async () => {
    const worker = workerThat({ status: 201, body: { kitId: "kit_desk_handset", generation: 4, token: TOKEN } });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, kitHostSource: DEPLOYED });
    expect(await port.createKitSetupCode("kit_desk_handset")).toEqual({
      ok: true,
      setupCode: `yy1:${DEPLOYED.hostname}:4:${TOKEN}`,
      generation: 4,
      earlierConnectionEnded: true,
    });
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]).toMatchObject({ method: "POST", path: "/v0/kits/kit_desk_handset/device-credential", body: "{}" });
    expect(worker.calls[0]?.headers.get("x-yy-request")).toBe("1");
    // Nothing on the adapter holds the token or the code afterwards.
    expect(JSON.stringify(Object.entries(port))).not.toContain(TOKEN);
  });

  it("replaces nothing when a kit could not be pointed at the page's address", async () => {
    for (const kitHostSource of [
      { protocol: "http:", hostname: "localhost", port: "43130" },
      { protocol: "https:", hostname: "localhost", port: "" },
      { protocol: "https:", hostname: "phones.example.com", port: "8443" },
      { protocol: "http:", hostname: "phones.example.com", port: "" },
      { protocol: "http:", hostname: "192.168.1.20", port: "" },
      { protocol: "https:", hostname: "192.168.1.20", port: "" },
    ]) {
      const worker = workerThat({ status: 201, body: { generation: 1, token: TOKEN } });
      const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, kitHostSource });
      const result = await port.createKitSetupCode("kit_desk_handset");
      expect(result).toMatchObject({ ok: false, replaced: false });
      expect(result.ok ? "" : result.message).toContain("Nothing was changed.");
      expect(worker.calls).toHaveLength(0);
    }
  });

  it("still hands over the code when the Worker replaced the credential but could not confirm the earlier connection ended", async () => {
    const worker = workerThat({ status: 503, body: { error: "revocation_pending", generation: 9, token: TOKEN } });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, kitHostSource: DEPLOYED });
    expect(await port.createKitSetupCode("kit_desk_handset")).toEqual({
      ok: true,
      setupCode: `yy1:${DEPLOYED.hostname}:9:${TOKEN}`,
      generation: 9,
      earlierConnectionEnded: false,
    });
  });

  it("says whether the earlier credential still works when no code comes back, and never puts a token in a message", async () => {
    const outcome = async (reply: Reply | "unreachable") => {
      let signedOut = 0;
      const worker = workerThat(reply);
      const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, kitHostSource: DEPLOYED, onSignedOut: () => (signedOut += 1) });
      const result = await port.createKitSetupCode("kit_desk_handset");
      if (result.ok) throw new Error("expected a refusal");
      expect(result.message).not.toContain(TOKEN);
      return { ...result, signedOut };
    };
    expect(await outcome({ status: 401, body: { error: "unauthorized" } })).toMatchObject({ replaced: false, signedOut: 1 });
    expect(await outcome({ status: 404, body: { error: "not_found" } })).toMatchObject({ replaced: false });
    expect((await outcome({ status: 404, body: { error: "not_found" } })).message).toContain("Nothing was changed.");
    // The Worker failed or never answered: the write may have happened.
    expect(await outcome({ status: 503, body: { error: "revocation_pending" } })).toMatchObject({ replaced: "unknown" });
    expect(await outcome({ status: 500, body: {} })).toMatchObject({ replaced: "unknown" });
    expect(await outcome("unreachable")).toMatchObject({ replaced: "unknown" });
    // Replaced, but the reply cannot be given to a kit.
    expect(await outcome({ status: 201, body: { generation: 2, token: "short" } })).toMatchObject({ replaced: true });
    expect(await outcome({ status: 201, body: { generation: "2", token: TOKEN } })).toMatchObject({ replaced: true });
    expect(await outcome({ status: 201, body: {} })).toMatchObject({ replaced: true });
  });
});
