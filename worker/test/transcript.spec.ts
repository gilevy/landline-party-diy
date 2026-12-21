import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_TEXT_CAP_CHARS,
  collectTranscription,
  createTranscriptCollector,
  serializeTranscript,
  transcriptDocument,
  transcriptPlainText,
  transcriptionInFrame,
} from "../backend/src/transcript";
import { ACTIVITY_DETECTION, buildSetupMessage, classifyProviderFrame, standingInstructions } from "../backend/src/provider/gemini-live";

const PROMPT = "You are a friendly front desk.";

const caller = (text: string) => ({ serverContent: { inputTranscription: { text } } });
const agent = (text: string) => ({ serverContent: { outputTranscription: { text } } });

describe("setup message and transcription", () => {
  it("has no transcription keys when the session is not recording", () => {
    const before = JSON.stringify({
      setup: {
        model: "models/gemini-3.8-live",
        generationConfig: { responseModalities: ["AUDIO"] },
        systemInstruction: { parts: [{ text: `${PROMPT}\n\n${standingInstructions("en-US")}` }] },
        realtimeInputConfig: { automaticActivityDetection: ACTIVITY_DETECTION },
        contextWindowCompression: { slidingWindow: {} },
      },
    });
    for (const setup of [
      buildSetupMessage("gemini-3.8-live", PROMPT),
      buildSetupMessage("gemini-3.8-live", PROMPT, {}),
      buildSetupMessage("gemini-3.8-live", PROMPT, { transcribe: false }),
    ]) {
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      expect(JSON.stringify(setup.message)).toBe(before);
      expect(Object.keys(setup.message.setup)).toEqual(["model", "generationConfig", "systemInstruction", "realtimeInputConfig", "contextWindowCompression"]);
    }
  });

  it("asks for both sides' text, as top-level setup fields, only when recording", () => {
    const setup = buildSetupMessage("gemini-3.8-live", PROMPT, { transcribe: true });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(setup.message.setup.inputAudioTranscription).toEqual({ languageCodes: ["en-US"] });
    expect(setup.message.setup.outputAudioTranscription).toEqual({});
    // Not inside generationConfig, and nothing else changes.
    expect(setup.message.setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    expect(setup.message.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(setup.message.setup.model).toBe("models/gemini-3.8-live");
    expect(JSON.stringify(setup.message)).not.toContain("tools");
    expect(buildSetupMessage("gemini-3.8-live-extended-thinking", PROMPT, { transcribe: true }).ok).toBe(false);
  });

  it("still classifies transcript-only frames as no-ops, and audio with a transcript as audio", () => {
    expect(classifyProviderFrame(caller("hello"))).toEqual({ kind: "noop" });
    expect(classifyProviderFrame(agent("hi there"))).toEqual({ kind: "noop" });
    const both = {
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] },
        outputTranscription: { text: "hi" },
      },
    };
    expect(classifyProviderFrame(both)).toEqual({ kind: "output_audio", playback: "credit_not_playout" });
    expect(transcriptionInFrame(both).agent).toBe("hi");
  });
});

describe("transcript collector", () => {
  it("labels each side and joins fragments into turns", () => {
    const c = createTranscriptCollector(1_000);
    collectTranscription(c, caller("Hi, I wanted to ask"), 1_500);
    collectTranscription(c, caller(" about Friday."), 1_800);
    collectTranscription(c, agent("We're open "), 2_400);
    collectTranscription(c, agent("nine to five."), 2_600);
    collectTranscription(c, { serverContent: { generationComplete: true } }, 2_700);
    collectTranscription(c, { serverContent: { turnComplete: true } }, 2_710);
    collectTranscription(c, caller("Thanks."), 3_000);
    expect(transcriptDocument(c)).toEqual({
      v: 1,
      turns: [
        { speaker: "caller", text: "Hi, I wanted to ask about Friday.", startMs: 500 },
        { speaker: "agent", text: "We're open nine to five.", startMs: 1_400 },
        { speaker: "caller", text: "Thanks.", startMs: 2_000 },
      ],
    });
  });

  it("keeps a late caller fragment in the caller's turn while the agent is still talking", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Is anyone"), 10);
    collectTranscription(c, agent("Hello"), 20);
    // The caller's turn stays open until the agent's turn ends, so this fragment joins it.
    collectTranscription(c, caller(" there?"), 30);
    collectTranscription(c, agent(", yes."), 40);
    collectTranscription(c, { serverContent: { interrupted: true } }, 50);
    collectTranscription(c, agent("Go ahead."), 60);
    const doc = transcriptDocument(c);
    expect(doc?.turns.map((t) => [t.speaker, t.text])).toEqual([
      ["caller", "Is anyone there?"],
      ["agent", "Hello, yes."],
      ["agent", "Go ahead."],
    ]);
  });

  it("starts one caller turn on a barge-in, and later fragments join it: Book Friday / No, Saturday morning please", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Book Friday"), 0);
    collectTranscription(c, agent("No"), 100);
    collectTranscription(c, caller(" Saturday"), 1_200);
    collectTranscription(c, caller(" morning"), 1_400);
    collectTranscription(c, caller(" please"), 1_550);
    expect(transcriptDocument(c)?.turns.map((t) => [t.speaker, t.text])).toEqual([
      ["caller", "Book Friday"],
      ["agent", "No"],
      ["caller", "Saturday morning please"],
    ]);
  });

  it("starts a new caller turn when a caller fragment arrives more than 1.5 s after the last one, and the agent turn is still inside its first second", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Hello"), 0);
    collectTranscription(c, agent("Hi"), 700);
    collectTranscription(c, caller(" still here"), 1_600);
    expect(transcriptDocument(c)?.turns.map((t) => [t.speaker, t.text])).toEqual([
      ["caller", "Hello"],
      ["agent", "Hi"],
      ["caller", "still here"],
    ]);
  });

  it("does not close the caller turn on a boundary when no agent turn is open", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Hello"), 0);
    collectTranscription(c, { serverContent: { turnComplete: true } }, 100);
    collectTranscription(c, caller(" there"), 200);
    expect(transcriptDocument(c)?.turns.map((t) => [t.speaker, t.text])).toEqual([["caller", "Hello there"]]);
  });

  it("closes the caller turn on a boundary when an agent turn is open", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Hello"), 0);
    collectTranscription(c, agent("Hi"), 100);
    collectTranscription(c, { serverContent: { turnComplete: true } }, 200);
    collectTranscription(c, caller(" there"), 300);
    expect(transcriptDocument(c)?.turns.map((t) => [t.speaker, t.text])).toEqual([
      ["caller", "Hello"],
      ["agent", "Hi"],
      ["caller", "there"],
    ]);
  });

  it("stops before the serialized document would pass keep()'s 256 KB", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("ok"), 1);
    collectTranscription(c, caller("é".repeat(140_000)), 2);
    const doc = transcriptDocument(c);
    expect(doc?.truncated).toBe(true);
    expect(doc?.turns.map((t) => t.text)).toEqual(["ok"]);
    expect(new TextEncoder().encode(serializeTranscript(doc!)).byteLength).toBeLessThanOrEqual(256 * 1024);
  });

  it("adds text carried with a boundary before ending the turn", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, agent("One"), 1);
    collectTranscription(c, { serverContent: { outputTranscription: { text: " two." }, generationComplete: true } }, 2);
    collectTranscription(c, agent("Three."), 3);
    expect(transcriptDocument(c)?.turns.map((t) => t.text)).toEqual(["One two.", "Three."]);
  });

  it("never keeps the interim caller draft, and ignores frames with no text", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, { serverContent: { interimInputTranscription: { text: "draft" } } }, 1);
    collectTranscription(c, { serverContent: { inputTranscription: { text: "" } } }, 2);
    collectTranscription(c, { serverContent: { inputTranscription: { text: 42 } } }, 3);
    collectTranscription(c, { serverContent: { modelTurn: { parts: [{ text: "a thought" }] } } }, 4);
    collectTranscription(c, { setupComplete: {} }, 5);
    collectTranscription(c, null, 6);
    collectTranscription(c, "not a frame", 7);
    collectTranscription(c, caller("   "), 8);
    collectTranscription(c, agent(" \n\t "), 9);
    expect(c.turns).toEqual([]);
    expect(transcriptDocument(c)).toBeNull();
  });

  it("keeps a whitespace-only fragment between words in an open turn", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("hello"), 1);
    collectTranscription(c, caller(" "), 2);
    collectTranscription(c, caller("world"), 3);
    expect(transcriptDocument(c)?.turns.map((turn) => turn.text)).toEqual(["hello world"]);
  });

  it("counts bytes across fragments, a whitespace boundary, and a surrogate split in two", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("hello"), 1);
    collectTranscription(c, caller(" "), 2);
    collectTranscription(c, caller("world "), 3);
    collectTranscription(c, caller("\uD83D"), 4);
    collectTranscription(c, caller("\uDE00x"), 5);
    const doc = transcriptDocument(c);
    expect(doc?.turns.map((turn) => turn.text)).toEqual(["hello world \uD83D\uDE00x"]);
    const size = new TextEncoder().encode(JSON.stringify({ v: 1, turns: doc?.turns, truncated: true })).byteLength;
    expect(c.bytes).toBe(size);
  });

  it("keeps a document 30 bytes under 256 KB and drops the next turn", () => {
    const cap = 262144;
    const target = cap - 30;
    const emptyTurn = new TextEncoder().encode(
      JSON.stringify({ v: 1, turns: [{ speaker: "caller", text: "", startMs: 0 }], truncated: true }),
    ).byteLength;
    const room = target - emptyTurn;
    const count = Math.floor(room / 2);
    const text = `${room % 2 === 1 ? "a" : ""}${"é".repeat(count)}`;
    expect(count).toBeLessThan(TRANSCRIPT_TEXT_CAP_CHARS);
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller(text), 0);
    const kept = transcriptDocument(c);
    expect(kept?.truncated).toBeUndefined();
    expect(kept?.turns).toHaveLength(1);
    const truncatedForm = new TextEncoder().encode(JSON.stringify({ v: 1, turns: kept?.turns, truncated: true })).byteLength;
    expect(truncatedForm).toBe(target);
    collectTranscription(c, agent("hi"), 1);
    const doc = transcriptDocument(c);
    expect(doc?.truncated).toBe(true);
    expect(doc?.turns).toHaveLength(1);
    expect(new TextEncoder().encode(serializeTranscript(doc!)).byteLength).toBeLessThanOrEqual(cap);
  });

  it("stops at the cap and says so", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("x".repeat(TRANSCRIPT_TEXT_CAP_CHARS - 1)), 1);
    collectTranscription(c, agent("over the cap"), 2);
    collectTranscription(c, agent("y"), 3);
    const doc = transcriptDocument(c);
    expect(doc?.truncated).toBe(true);
    expect(doc?.turns).toHaveLength(1);
    expect(serializeTranscript(doc!).length).toBeLessThan(TRANSCRIPT_TEXT_CAP_CHARS + 200);
  });

  it("keeps a truncated document when the cap is hit before any turn is stored", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("x".repeat(TRANSCRIPT_TEXT_CAP_CHARS + 1)), 1);
    expect(transcriptDocument(c)).toEqual({ v: 1, turns: [], truncated: true });
  });
});

describe("plain-text transcript", () => {
  it("gives one labelled line per turn from the stored object", () => {
    const c = createTranscriptCollector(0);
    collectTranscription(c, caller("Hi,  is anyone\nthere?"), 1);
    collectTranscription(c, agent("Yes, hello."), 2);
    expect(transcriptPlainText(serializeTranscript(transcriptDocument(c)!))).toBe("Caller: Hi, is anyone there?\nAgent: Yes, hello.\n");
  });

  it("says when the call ran past the cap, and refuses anything that is not a v1 transcript", () => {
    expect(transcriptPlainText(JSON.stringify({ v: 1, turns: [{ speaker: "agent", text: "Hi", startMs: 0 }], truncated: true }))).toMatch(
      /^Agent: Hi\n\[The rest .*\]\n$/,
    );
    expect(transcriptPlainText("not json")).toBeNull();
    expect(transcriptPlainText(JSON.stringify({ v: 2, turns: [] }))).toBeNull();
    expect(transcriptPlainText(JSON.stringify({ v: 1, turns: [{ speaker: "someone", text: "x" }, { speaker: "caller", text: 3 }] }))).toBeNull();
  });
});
