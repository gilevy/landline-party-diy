import { describe, expect, it } from "vitest";
import { buildSetupMessage, geminiLiveVoice } from "../backend/src/provider/gemini-live";
import { validateFlow } from "../shared/schema/flow";
import { GEMINI_LIVE_VOICES, GEMINI_LIVE_VOICES_SUGGESTED, isGeminiLiveVoice } from "../shared/contracts/gemini-voices";
import workerCopy from "../shared/contracts/gemini-voices.ts?raw";
import dashboardCopy from "../../dashboard/shared/contracts/gemini-voices.ts?raw";

const PROMPT = "You answer the phone for the household.";

describe("Gemini Live voice", () => {
  it("lists Google's 30 prebuilt voices once each, with the suggested ones among them", () => {
    const names = GEMINI_LIVE_VOICES.map((voice) => voice.name);
    expect(names).toHaveLength(30);
    expect(new Set(names).size).toBe(30);
    for (const name of GEMINI_LIVE_VOICES_SUGGESTED) expect(names).toContain(name);
    expect(isGeminiLiveVoice("Gacrux")).toBe(true);
    for (const bad of ["gacrux", "Nova", "", " Kore", 7, null, undefined]) expect(isGeminiLiveVoice(bad)).toBe(false);
  });

  it("keeps the dashboard's copy of the list identical", () => {
    expect(dashboardCopy).toBe(workerCopy);
  });

  it("sends no speechConfig without a voice, as before", () => {
    for (const options of [{}, { voice: null }, { transcribe: true }]) {
      const setup = buildSetupMessage("gemini-3.8-live", PROMPT, options);
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      expect(setup.message.setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
      expect(JSON.stringify(setup.message)).not.toContain("speechConfig");
    }
  });

  it("sets the prebuilt voice where Google documents it", () => {
    const setup = buildSetupMessage("gemini-3.8-live", PROMPT, { voice: "Gacrux", transcribe: true, language: "en-US" });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(setup.message.setup.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Gacrux" } } },
    });
    expect(setup.message.setup.outputAudioTranscription).toEqual({});
  });

  it("reads GEMINI_LIVE_VOICE loosely: a listed name, trimmed, or else Google's default", () => {
    expect(geminiLiveVoice({ GEMINI_LIVE_VOICE: "Kore" })).toBe("Kore");
    expect(geminiLiveVoice({ GEMINI_LIVE_VOICE: " Sulafat " })).toBe("Sulafat");
    for (const env of [{}, { GEMINI_LIVE_VOICE: "" }, { GEMINI_LIVE_VOICE: "kore" }, { GEMINI_LIVE_VOICE: "Nova" }, { GEMINI_LIVE_VOICE: 3 }, null]) {
      expect(geminiLiveVoice(env)).toBeNull();
    }
  });

  it("lets a Talk to AI step carry its own voice, and refuses one not on the list or on another step", () => {
    const flowWith = (extra: Record<string, unknown>) => ({
      schemaVersion: "v0",
      flowId: "flow_voice",
      name: "Voice desk",
      revision: 1,
      entryStepId: "agent",
      steps: [{ id: "agent", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, ...extra }],
    });
    const absent = validateFlow(flowWith({}));
    expect(absent.ok && "voice" in absent.flow.steps[0]!).toBe(false);
    const set = validateFlow(flowWith({ voice: "Gacrux" }));
    expect(set.ok && set.flow.steps[0]).toMatchObject({ type: "agent", voice: "Gacrux" });
    for (const voice of ["gacrux", "Nova", "", null, 1]) expect(validateFlow(flowWith({ voice })).ok).toBe(false);
    const onHangup = { ...flowWith({}), entryStepId: "bye", steps: [{ id: "bye", type: "hangup", reason: "completed", voice: "Kore" }] };
    expect(validateFlow(onHangup).ok).toBe(false);
  });
});
