import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TEST_CALL_HELP, TEST_CALL_NEEDS_PROMPT, TEST_CALL_UNAVAILABLE } from "@/components/test-call";
import { addTestCallWords, testCallClock, testCallEndMessage } from "@/port/test-call";
import type { DashboardPort, TestCallEndReason, TestCallEvent, TestCallStart } from "@/port/types";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import { Downsampler, fromPcm16, readWorkerFrame, testCallUrl, toPcm16, UPLINK_FRAME_SAMPLES } from "../live/test-call";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";

const editorPath = "/phones/kit_desk_handset/flow/steps/agent_entry";

const ALL_REASONS: TestCallEndReason[] = [
  "hung_up",
  "time_limit",
  "provider_error",
  "opt_in_required",
  "not_configured",
  "rate_limited",
  "bad_request",
  "busy",
  "signed_out",
  "connect_failed",
  "connection_lost",
  "microphone_denied",
  "microphone_unavailable",
];

/** The sample preview, given a fake test call so the button is live. */
function portWithTestCall() {
  const port = new SamplePreviewAdapter() as SamplePreviewAdapter & DashboardPort;
  const calls: { input: TestCallStart; emit: (event: TestCallEvent) => void; hungUp: boolean }[] = [];
  port.startTestCall = vi.fn((input: TestCallStart, onEvent: (event: TestCallEvent) => void) => {
    const call = { input, emit: onEvent, hungUp: false };
    calls.push(call);
    return {
      hangUp() {
        call.hungUp = true;
        onEvent({ type: "ended", reason: "hung_up" });
      },
    };
  });
  return { port, calls };
}

describe("Try it gating", () => {
  it("is off in the sample preview, with the reason, because there is no Worker", async () => {
    renderAt(new SamplePreviewAdapter(), editorPath);
    const button = await screen.findByRole("button", { name: "Try it" });
    expect(button).toBeDisabled();
    expect(screen.getByText(TEST_CALL_UNAVAILABLE)).toBeInTheDocument();
    expect(button.getAttribute("aria-describedby")).toBe("test-call-unavailable");
  });

  it("the unconfigured production adapter cannot place a test call", () => {
    expect((new UnconfiguredAdapter() as DashboardPort).startTestCall).toBeUndefined();
  });

  it("uses the prompt in the box now, the language and greet-first, and shows words, the clock and the end", async () => {
    const user = userEvent.setup();
    const { port, calls } = portWithTestCall();
    renderAt(port, editorPath);
    const prompt = (await screen.findByLabelText("Agent prompt")) as HTMLTextAreaElement;
    await user.clear(prompt);
    await user.type(prompt, "  Unsaved draft prompt.  ");
    await user.selectOptions(screen.getByLabelText("Language"), "fr-FR");
    expect(screen.getByText(TEST_CALL_HELP)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try it" }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ prompt: "Unsaved draft prompt.", language: "fr-FR", greetFirst: true, provider: "gemini", voice: null });
    const call = calls[0]!;
    act(() => call.emit({ type: "ready" }));
    expect(screen.getByText("Connected. Speak now.")).toBeInTheDocument();
    act(() => {
      call.emit({ type: "words", who: "agent", text: "Bonjour" });
      call.emit({ type: "words", who: "agent", text: ", ça va ?" });
      call.emit({ type: "words", who: "caller", text: " Oui" });
      call.emit({ type: "tick", elapsedMs: 65_400 });
    });
    expect(screen.getByText("Bonjour, ça va ?")).toBeInTheDocument();
    expect(screen.getByText("Oui")).toBeInTheDocument();
    expect(screen.getByText("1:05 of 5:00")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hang up" }));
    expect(call.hungUp).toBe(true);
    expect(screen.getByText(testCallEndMessage("hung_up"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try it" })).toBeEnabled();
  });

  it("uses the editor's voice, saved or not", async () => {
    const user = userEvent.setup();
    const { port, calls } = portWithTestCall();
    renderAt(port, editorPath);
    await user.selectOptions(await screen.findByLabelText("Voice"), "Gacrux");
    await user.click(screen.getByRole("button", { name: "Try it" }));
    expect(calls[0]?.input.voice).toBe("Gacrux");
  });

  it("says what to do for each way a call can end", async () => {
    const user = userEvent.setup();
    const { port, calls } = portWithTestCall();
    renderAt(port, editorPath);
    for (const reason of ALL_REASONS.filter((item) => item !== "hung_up")) {
      await user.click(await screen.findByRole("button", { name: "Try it" }));
      act(() => calls[calls.length - 1]!.emit({ type: "ended", reason }));
      expect(screen.getByText(testCallEndMessage(reason))).toBeInTheDocument();
    }
  });

  it("is off with an empty prompt", async () => {
    const user = userEvent.setup();
    const { port, calls } = portWithTestCall();
    renderAt(port, editorPath);
    await user.clear(await screen.findByLabelText("Agent prompt"));
    expect(screen.getByRole("button", { name: "Try it" })).toBeDisabled();
    expect(screen.getByText(TEST_CALL_NEEDS_PROMPT)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
});

describe("Try it messages and helpers", () => {
  it("has a plain message for every reason, and the specific ones say what to do", () => {
    const messages = ALL_REASONS.map(testCallEndMessage);
    expect(new Set(messages).size).toBe(ALL_REASONS.length);
    for (const message of messages) expect(message).not.toMatch(/_|undefined|WebSocket|HTTP|\b40\d\b/);
    expect(testCallEndMessage("opt_in_required")).toContain("Switch AI on for a phone first");
    expect(testCallEndMessage("time_limit")).toContain("5-minute limit");
    expect(testCallEndMessage("not_configured")).toContain("Integrations page");
    expect(testCallEndMessage("rate_limited")).toContain("Wait a few minutes");
    expect(testCallEndMessage("microphone_denied")).toContain("Allow microphone access");
    expect(testCallEndMessage("busy")).toBe("A test call is already running. Hang that one up first.");
    expect(testCallEndMessage("signed_out")).toBe("You were signed out, so the test call ended.");
  });

  it("formats the clock against the 5-minute limit", () => {
    expect(testCallClock(0)).toBe("0:00 of 5:00");
    expect(testCallClock(59_999)).toBe("0:59 of 5:00");
    expect(testCallClock(600_000)).toBe("5:00 of 5:00");
  });

  it("joins pieces of words from the same speaker", () => {
    let lines = addTestCallWords([], "agent", "Hello");
    lines = addTestCallWords(lines, "agent", " there");
    lines = addTestCallWords(lines, "caller", " hi");
    expect(lines).toEqual([
      { who: "agent", text: "Hello there" },
      { who: "caller", text: "hi" },
    ]);
  });
});

describe("Try it browser audio", () => {
  it("downsamples 48 kHz to 16 kHz in 50 ms PCM16 frames, carrying the remainder", () => {
    const down = new Downsampler(48_000);
    expect(down.push(new Float32Array(2_399).fill(0.5))).toHaveLength(0);
    const frames = down.push(new Float32Array(1).fill(0.5));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.byteLength).toBe(UPLINK_FRAME_SAMPLES * 2);
    const view = new DataView(frames[0]!);
    expect(view.getInt16(0, true)).toBe(Math.trunc(0.5 * 0x7fff));
    // 44.1 kHz: a second of input gives twenty frames once the remainder is carried.
    const odd = new Downsampler(44_100);
    let count = 0;
    for (let block = 0; block < 100; block += 1) count += odd.push(new Float32Array(441)).length;
    // The last sample of the second waits for the next block's first input sample.
    expect(count).toBe(19);
    expect(odd.push(new Float32Array(441))).toHaveLength(1);
  });

  it("writes and reads PCM16 little-endian", () => {
    const bytes = toPcm16([0, 1, -1, 2, -2]);
    expect([...new Uint8Array(bytes)]).toEqual([0, 0, 0xff, 0x7f, 0x00, 0x80, 0xff, 0x7f, 0x00, 0x80]);
    expect([...fromPcm16(bytes)]).toEqual([0, 0x7fff / 0x8000, -1, 0x7fff / 0x8000, -1]);
    expect(fromPcm16(new Uint8Array([1, 0, 9]).buffer)).toHaveLength(1);
  });

  it("reads the Worker's text frames and ignores anything else", () => {
    expect(readWorkerFrame('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(readWorkerFrame('{"type":"interrupted"}')).toEqual({ type: "interrupted" });
    expect(readWorkerFrame('{"type":"words","who":"agent","text":"Hi"}')).toEqual({ type: "words", who: "agent", text: "Hi" });
    expect(readWorkerFrame('{"type":"ended","reason":"opt_in_required"}')).toEqual({ type: "ended", reason: "opt_in_required" });
    expect(readWorkerFrame('{"type":"ended","reason":"busy"}')).toEqual({ type: "ended", reason: "busy" });
    expect(readWorkerFrame('{"type":"ended","reason":"signed_out"}')).toEqual({ type: "ended", reason: "signed_out" });
    expect(readWorkerFrame('{"type":"ended","reason":"something_new"}')).toEqual({ type: "ended", reason: "provider_error" });
    expect(readWorkerFrame('{"type":"words","who":"nobody","text":"Hi"}')).toBeNull();
    expect(readWorkerFrame("not json")).toBeNull();
  });

  it("connects to this page's own Worker", () => {
    expect(testCallUrl({ protocol: "https:", host: "diy.example" })).toBe("wss://diy.example/v0/test-call");
    expect(testCallUrl({ protocol: "http:", host: "localhost:43130" })).toBe("ws://localhost:43130/v0/test-call");
  });
});
