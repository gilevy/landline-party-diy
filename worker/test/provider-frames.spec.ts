import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGreetingMessage, classifyProviderFrame, decodeProviderData, USAGE_COUNT_KEYS, usageCounts } from "../backend/src/provider/gemini-live";
import { providerDiagnostic, providerSessionMetrics } from "../backend/src/security/redact";
import { snapshotFlow, type FlowRevision } from "../shared/contracts/flow";
import { validateFlow } from "../shared/schema/flow";
import geminiLiveDoc from "../docs/GEMINI-LIVE.md?raw";

const SETUP = JSON.stringify({ setupComplete: {} });

describe("provider frame decoding", () => {
  it("reads the same JSON from a string, an ArrayBuffer, a typed-array view and a Blob", async () => {
    const bytes = new TextEncoder().encode(SETUP);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    expect(await decodeProviderData(SETUP)).toBe(SETUP);
    expect(await decodeProviderData(buffer)).toBe(SETUP);
    expect(await decodeProviderData(bytes)).toBe(SETUP);
    expect(await decodeProviderData(new DataView(buffer))).toBe(SETUP);
    expect(await decodeProviderData(new Blob([bytes]))).toBe(SETUP);
    // A view onto part of a larger buffer reads only its own bytes.
    const padded = new Uint8Array(bytes.byteLength + 8);
    padded.set(bytes, 4);
    expect(await decodeProviderData(padded.subarray(4, 4 + bytes.byteLength))).toBe(SETUP);
  });

  it("gives null for anything else, and for a Blob that cannot be read", async () => {
    expect(await decodeProviderData(undefined)).toBeNull();
    expect(await decodeProviderData(null)).toBeNull();
    expect(await decodeProviderData(42)).toBeNull();
    expect(await decodeProviderData({ setupComplete: {} })).toBeNull();
    const broken = new Blob(["x"]);
    Object.defineProperty(broken, "text", { value: () => Promise.reject(new Error("unreadable")) });
    expect(await decodeProviderData(broken)).toBeNull();
  });
});

describe("provider frame classes", () => {
  it("treats bookkeeping frames as no-ops, never as failures", () => {
    expect(classifyProviderFrame({})).toEqual({ kind: "noop" });
    expect(classifyProviderFrame({ sessionResumptionUpdate: {} })).toEqual({ kind: "noop" });
    expect(classifyProviderFrame({ sessionResumptionUpdate: { newHandle: "h", resumable: true } })).toEqual({ kind: "noop" });
    expect(classifyProviderFrame({ usageMetadata: { totalTokenCount: 3 } })).toEqual({ kind: "noop" });
    expect(classifyProviderFrame({ serverContent: { turnComplete: true } })).toEqual({ kind: "noop" });
    expect(classifyProviderFrame({ serverContent: { generationComplete: true }, usageMetadata: {} })).toEqual({ kind: "noop" });
  });

  it("still recognises the frames that matter, alone or beside bookkeeping", () => {
    expect(classifyProviderFrame({ setupComplete: {} })).toEqual({ kind: "handshake_observed" });
    expect(classifyProviderFrame({ setupComplete: {}, usageMetadata: {} })).toEqual({ kind: "handshake_observed" });
    expect(classifyProviderFrame({ goAway: { timeLeft: "5s" } }).kind).toBe("provider_going_away");
    expect(classifyProviderFrame({ serverContent: { interrupted: true } }).kind).toBe("barge_in_stop_playback");
    expect(classifyProviderFrame({ error: { code: 401, status: "UNAUTHENTICATED" } }).kind).toBe("auth_failed");
    expect(
      classifyProviderFrame({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AA==" } }] } } }).kind,
    ).toBe("output_audio");
    // Audio anywhere in the turn counts, not only in its first part.
    const audio = { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AA==" } };
    expect(classifyProviderFrame({ serverContent: { modelTurn: { parts: [{ text: "thinking", thought: true }, audio] } } }).kind).toBe("output_audio");
    expect(classifyProviderFrame({ serverContent: { modelTurn: { parts: [{ text: "a" }, { text: "b" }, audio] } } }).kind).toBe("output_audio");
    // A turn of thoughts or text alone is a no-op; inline data that is not 24 kHz PCM is reported.
    expect(classifyProviderFrame({ serverContent: { modelTurn: { parts: [{ text: "thinking", thought: true }] } } })).toEqual({ kind: "noop" });
    expect(
      classifyProviderFrame({ serverContent: { modelTurn: { parts: [{ text: "x" }, { inlineData: { mimeType: "audio/pcm;rate=16000", data: "AA==" } }] } } }),
    ).toEqual({ kind: "unsupported_frame" });
    // Any top-level error ends the call, whatever its code. A 401 is still the auth failure.
    expect(classifyProviderFrame({ error: { code: 500, status: "INTERNAL" } })).toEqual({ kind: "provider_error", publicError: "provider_unavailable" });
    // The provider's errors are objects. A null or a bare string under `error` is not one, and ends nothing.
    expect(classifyProviderFrame({ error: null })).toEqual({ kind: "unsupported_frame" });
    expect(classifyProviderFrame({ error: "anything" })).toEqual({ kind: "unsupported_frame" });
    expect(classifyProviderFrame({ error: null, setupComplete: {} }).kind).toBe("handshake_observed");
    expect(classifyProviderFrame({ error: { code: 429 }, setupComplete: {} }).kind).toBe("provider_error");
    expect(classifyProviderFrame({ toolCall: {} }).kind).toBe("ignored_no_tool_authority");
    // Something this Worker has never heard of is reported, not acted on.
    expect(classifyProviderFrame({ somethingNew: 1 })).toEqual({ kind: "unsupported_frame" });
    expect(classifyProviderFrame("text")).toEqual({ kind: "unsupported_frame" });
    expect(classifyProviderFrame([{}])).toEqual({ kind: "unsupported_frame" });
  });

  it("builds a greeting turn that holds only the fixed instruction", () => {
    expect(buildGreetingMessage()).toEqual({
      clientContent: { turns: [{ role: "user", parts: [{ text: "The caller just picked up. Greet them briefly." }] }], turnComplete: true },
    });
  });
});

describe("provider diagnostics", () => {
  afterEach(() => vi.restoreAllMocks());

  function lines(run: () => void): Record<string, unknown>[] {
    const seen: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      seen.push(String(line));
    });
    run();
    return seen.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("logs a reason code and the frame's top-level key names, and never a value", () => {
    const secret = "sk-secret-prompt-and-audio-AAAA";
    const [line] = lines(() =>
      providerDiagnostic("provider_frame_dropped", "unsupported_frame", {
        frame: { serverContent: { modelTurn: { parts: [{ text: secret, inlineData: { data: secret } }] } }, weird: secret, [secret]: 1, "bad key!": 2 },
      }),
    );
    expect(line?.event).toBe("provider_frame_dropped");
    expect(line?.reason).toBe("unsupported_frame");
    expect(line?.keys).toEqual(["serverContent", "weird"]);
    // No timestamp of its own: Workers Logs stamps every line.
    expect(Object.keys(line ?? {}).sort()).toEqual(["event", "keys", "reason"]);
    expect(JSON.stringify(line)).not.toContain(secret);
  });

  it("keeps only reasons from the fixed list, at most eight keys, and a real close code", () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${String(index).padStart(2, "0")}`, index]));
    const out = lines(() => {
      providerDiagnostic("provider_frame_dropped", "anything the caller likes <script>", { frame: many });
      providerDiagnostic("provider_frame_dropped", "decode_error");
      providerDiagnostic("provider_session_closed", "closed", { closeCode: 1011 });
      providerDiagnostic("provider_session_closed", "closed", { closeCode: "1000; DROP" });
      providerDiagnostic("provider_session_closed", "closed", { closeCode: 70000 });
      providerDiagnostic("provider_session_closed", "decode_error");
    });
    expect(out[0]?.reason).toBe("other");
    expect((out[0]?.keys as string[]).length).toBe(8);
    expect(out[1]).toMatchObject({ event: "provider_frame_dropped", reason: "decode_error" });
    expect(out[1]?.keys).toBeUndefined();
    expect(out[2]).toMatchObject({ event: "provider_session_closed", reason: "closed", closeCode: 1011 });
    expect(out[3]?.closeCode).toBeUndefined();
    expect(out[4]?.closeCode).toBeUndefined();
    // A frame-drop reason is not a session-end reason.
    expect(out[5]?.reason).toBe("other");
  });
});

describe("provider usage and session metrics", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads only whole-number token counts from usageMetadata", () => {
    expect(usageCounts({ serverContent: { turnComplete: true } })).toBeNull();
    expect(usageCounts({ usageMetadata: "12 tokens" })).toBeNull();
    expect(usageCounts("usageMetadata")).toBeNull();
    expect(usageCounts({ usageMetadata: {} })).toEqual({});
    expect(
      usageCounts({
        serverContent: { turnComplete: true },
        usageMetadata: {
          promptTokenCount: 3_120,
          cachedContentTokenCount: 0,
          responseTokenCount: 41,
          toolUsePromptTokenCount: -1,
          thoughtsTokenCount: 2.5,
          totalTokenCount: "3161",
          promptTokensDetails: [{ modality: "TEXT", tokenCount: 3_120 }],
          note: "text that is never read",
        },
      }),
    ).toEqual({ promptTokenCount: 3_120, cachedContentTokenCount: 0, responseTokenCount: 41 });
  });

  it("prints only whole numbers under fixed names, never text", () => {
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      seen.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    const secret = "sk-secret-prompt-text";
    providerSessionMetrics({
      setupSentMs: 412,
      promptChars: 30_000,
      setupMs: 1_830,
      firstAudioMs: 2_950,
      usageReports: 3,
      firstPromptTokenCount: 3_120,
      totalTokenCount: 4_000,
      responseTokenCount: -5,
      thoughtsTokenCount: 1.5,
      promptTokenCount: secret,
      prompt: secret,
      [secret]: 7,
    });
    providerSessionMetrics({});
    expect(seen).toEqual([
      {
        event: "provider_session_metrics",
        setupSentMs: 412,
        promptChars: 30_000,
        setupMs: 1_830,
        firstAudioMs: 2_950,
        usageReports: 3,
        firstPromptTokenCount: 3_120,
        totalTokenCount: 4_000,
      },
      { event: "provider_session_metrics" },
    ]);
    expect(JSON.stringify(seen)).not.toContain(secret);
  });

  it("prints every token count it reads, and the metrics line has no count name of its own", () => {
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      seen.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    const usageMetadata = Object.fromEntries(USAGE_COUNT_KEYS.map((key, index) => [key, index + 1]));
    const counts = usageCounts({ usageMetadata });
    expect(counts).toEqual(usageMetadata);
    providerSessionMetrics({ ...counts, someNewTokenCount: 9 });
    expect(seen).toEqual([{ event: "provider_session_metrics", ...usageMetadata }]);
  });

  it("prints usageReports 0 on a setup-timeout payload", () => {
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      seen.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    providerSessionMetrics({ setupSentMs: 12, usageReports: 0 });
    expect(seen).toEqual([{ event: "provider_session_metrics", setupSentMs: 12, usageReports: 0 }]);
  });

  it("notes that a setup-timeout line carries usageReports 0, and that an eviction or deploy prints no line", () => {
    expect(geminiLiveDoc).toContain("`usageReports: 0`");
    expect(geminiLiveDoc).toContain("A Durable Object eviction or a deploy mid-call prints no line");
  });
});

describe("provider diagnostics: the suppressed count", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints a count the caller supplies, and only a positive whole number", () => {
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      seen.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    providerDiagnostic("provider_session_closed", "local", { suppressed: 4 });
    providerDiagnostic("provider_session_closed", "local", { suppressed: 0 });
    providerDiagnostic("provider_session_closed", "local", { suppressed: -3 });
    providerDiagnostic("provider_session_closed", "local", { suppressed: 2.5 });
    providerDiagnostic("provider_session_closed", "local", { suppressed: "9 lines" });
    providerDiagnostic("provider_session_closed", "device_closed");
    providerDiagnostic("provider_session_closed", "error_frame", { frame: { error: { message: "no" } } });
    expect(seen).toEqual([
      { event: "provider_session_closed", reason: "local", suppressed: 4 },
      { event: "provider_session_closed", reason: "local" },
      { event: "provider_session_closed", reason: "local" },
      { event: "provider_session_closed", reason: "local" },
      { event: "provider_session_closed", reason: "local" },
      { event: "provider_session_closed", reason: "device_closed" },
      { event: "provider_session_closed", reason: "error_frame", keys: ["error"] },
    ]);
    // Nothing here limits how many lines are printed: that is kept per session, in device-link.ts.
    for (let index = 0; index < 40; index += 1) providerDiagnostic("provider_frame_dropped", "unsupported_frame", { frame: { odd: index } });
    expect(seen).toHaveLength(47);
  });
});

describe("greetFirst on an agent step", () => {
  const base = {
    schemaVersion: "v0",
    flowId: "flow_greet",
    name: "Greet",
    revision: 1,
    entryStepId: "agent_entry",
  };
  const step = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

  it("is optional, defaults to on, and must be a boolean when given", () => {
    const absent = validateFlow({ ...base, steps: [step] });
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      expect("greetFirst" in (absent.flow.steps[0] ?? {})).toBe(false);
      expect(snapshotFlow(absent.flow)?.greetFirst).toBe(true);
    }
    const off = validateFlow({ ...base, steps: [{ ...step, greetFirst: false }] });
    expect(off.ok).toBe(true);
    if (off.ok) expect(snapshotFlow(off.flow)?.greetFirst).toBe(false);
    const on = validateFlow({ ...base, steps: [{ ...step, greetFirst: true }] });
    expect(on.ok).toBe(true);
    if (on.ok) expect(snapshotFlow(on.flow)?.greetFirst).toBe(true);
    for (const bad of ["no", 0, null, {}]) {
      expect(validateFlow({ ...base, steps: [{ ...step, greetFirst: bad }] }).ok).toBe(false);
    }
    // Any other extra key is still refused.
    expect(validateFlow({ ...base, steps: [{ ...step, greetFirst: true, extra: 1 }] }).ok).toBe(false);
  });

  it("is never on for a flow that does not start with an agent", () => {
    const flow: FlowRevision = {
      schemaVersion: "v0",
      flowId: "flow_hang",
      name: "Hang",
      revision: 1,
      entryStepId: "end",
      steps: [{ id: "end", type: "hangup", reason: "completed" }],
    };
    expect(snapshotFlow(flow)?.greetFirst).toBe(false);
  });
});
