import { describe, expect, it } from "vitest";
import { ACTIVITY_DETECTION, buildSetupMessage, BACKGROUND_AUDIO_INSTRUCTION, inputTranscriptionConfig, languageInstruction, standingInstructions } from "../backend/src/provider/gemini-live";
import { AGENT_LANGUAGES, agentStepLanguage, isAgentLanguage } from "../shared/contracts/flow";
import { validateFlow } from "../shared/schema/flow";

const PROMPT = "You are a friendly front desk.";
const MODEL = "gemini-3.8-live";

const ENGLISH_LINE =
  "Always speak and reply in English, whatever language the caller seems to use. " +
  "If you cannot understand the caller, ask them to repeat in English rather than switching to another language.";

function setupOf(options: Parameters<typeof buildSetupMessage>[2]) {
  const built = buildSetupMessage(MODEL, PROMPT, options);
  if (!built.ok) throw new Error("setup refused");
  return built.message.setup;
}

function flowWith(extra: Record<string, unknown>) {
  return {
    schemaVersion: "v0",
    flowId: "flow_language",
    name: "Language desk",
    revision: 1,
    entryStepId: "agent",
    steps: [{ id: "agent", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, ...extra }],
  };
}

describe("agent language in the setup message", () => {
  it("locks to English when the step has no language", () => {
    for (const setup of [setupOf(undefined), setupOf({}), setupOf({ language: "en-US" })]) {
      expect(setup.systemInstruction.parts[0].text).toBe(`${PROMPT}\n\n${ENGLISH_LINE}\n\n${BACKGROUND_AUDIO_INSTRUCTION}`);
    }
    expect(agentStepLanguage({})).toBe("en-US");
  });

  it("puts an explicit language in the standing line, after the owner's prompt", () => {
    const text = setupOf({ language: "es-US" }).systemInstruction.parts[0].text;
    expect(text.startsWith(`${PROMPT}\n\n`)).toBe(true);
    expect(text).toContain("Always speak and reply in Spanish");
    expect(text).toContain("ask them to repeat in Spanish rather than switching");
    expect(text).not.toContain("English");
  });

  it("adds the detect-language line for auto: follow the caller, and ask when unsure", () => {
    expect(languageInstruction("auto")).toBe(
      "Reply in the language the caller speaks. If you are not sure which language that is, ask the caller.",
    );
    expect(setupOf({ language: "auto" }).systemInstruction.parts[0].text).toBe(`${PROMPT}\n\n${standingInstructions("auto")}`);
    expect(setupOf({ language: "auto" }).systemInstruction.parts[0].text).not.toContain("Always speak");
  });

  it("never sends a speech language code: the native-audio model does not support one", () => {
    for (const language of [...Object.keys(AGENT_LANGUAGES), "auto"] as const) {
      const setup = setupOf({ language: language as never });
      expect(JSON.stringify(setup)).not.toContain("languageCode");
      expect(JSON.stringify(setup)).not.toContain("speechConfig");
      expect(setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    }
  });
});

describe("caller transcription language on a recording call", () => {
  it("hints the step's language to Google's input transcription, English when the step has none", () => {
    for (const options of [{ transcribe: true }, { transcribe: true, language: "en-US" as const }]) {
      expect(setupOf(options).inputAudioTranscription).toEqual({ languageCodes: ["en-US"] });
    }
    for (const language of Object.keys(AGENT_LANGUAGES) as (keyof typeof AGENT_LANGUAGES)[]) {
      expect(setupOf({ transcribe: true, language }).inputAudioTranscription).toEqual({ languageCodes: [language] });
      expect(inputTranscriptionConfig(language)).toEqual({ languageCodes: [language] });
    }
    expect(inputTranscriptionConfig()).toEqual({ languageCodes: ["en-US"] });
  });

  it("sends no hint for auto, leaving Google's automatic detection", () => {
    const setup = setupOf({ transcribe: true, language: "auto" });
    expect(setup.inputAudioTranscription).toEqual({});
    expect(inputTranscriptionConfig("auto")).toEqual({});
    expect(JSON.stringify(setup)).not.toContain("languageCodes");
  });

  it("hints only the caller's side, and only when recording; speech output gets no language code", () => {
    const setup = setupOf({ transcribe: true, language: "fr-FR" });
    expect(setup.outputAudioTranscription).toEqual({});
    expect(setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    expect(JSON.stringify(setup)).not.toContain("speechConfig");
    expect(JSON.stringify(setup)).not.toContain('"languageCode"');
    const off = setupOf({ language: "fr-FR" });
    expect(off.inputAudioTranscription).toBeUndefined();
    expect(JSON.stringify(off)).not.toContain("languageCodes");
  });
  it("leaves Detect language with recording on as the unrecorded setup plus exactly an empty input config", () => {
    const off = setupOf({ language: "auto" });
    const on = setupOf({ language: "auto", transcribe: true });
    const { inputAudioTranscription, outputAudioTranscription, ...rest } = on;
    expect(rest).toEqual(off);
    expect(Object.keys(inputAudioTranscription ?? { missing: true })).toEqual([]);
    expect(inputAudioTranscription).toStrictEqual({});
    expect(outputAudioTranscription).toStrictEqual({});
  });
});

describe("background audio line", () => {
  it("follows the language line on every setup, locked or auto", () => {
    for (const language of ["auto", "en-US", "fr-FR"] as const) {
      const text = setupOf({ language }).systemInstruction.parts[0].text;
      expect(text).toBe(`${PROMPT}\n\n${languageInstruction(language)}\n\n${BACKGROUND_AUDIO_INSTRUCTION}`);
    }
    expect(BACKGROUND_AUDIO_INSTRUCTION).toMatch(/podcast/);
  });
});

describe("turn detection in the setup message", () => {
  it("sends Google's automaticActivityDetection with the Worker's values on every setup", () => {
    const expected = {
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
        prefixPaddingMs: 200,
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 1000,
      },
    };
    for (const options of [{}, { transcribe: true }, { language: "auto" as const }, { language: "fr-FR" as const, transcribe: true }]) {
      expect(setupOf(options).realtimeInputConfig).toEqual(expected);
    }
    expect(ACTIVITY_DETECTION).toEqual(expected.automaticActivityDetection);
  });

  it("leaves recording on and off as before: only the two transcription keys differ", () => {
    const off = setupOf({ language: "de-DE" });
    const on = setupOf({ language: "de-DE", transcribe: true });
    expect(Object.keys(off)).toEqual(["model", "generationConfig", "systemInstruction", "realtimeInputConfig", "contextWindowCompression"]);
    expect(off.inputAudioTranscription).toBeUndefined();
    const { inputAudioTranscription, outputAudioTranscription, ...rest } = on;
    expect(inputAudioTranscription).toEqual({ languageCodes: ["de-DE"] });
    expect(outputAudioTranscription).toEqual({});
    expect(rest).toEqual(off);
  });
});

describe("validateFlow: agent language", () => {
  it("accepts no language, every listed code, and auto, and keeps the value", () => {
    const absent = validateFlow(flowWith({}));
    expect(absent.ok).toBe(true);
    if (absent.ok) expect("language" in absent.flow.steps[0]!).toBe(false);
    for (const language of [...Object.keys(AGENT_LANGUAGES), "auto"]) {
      const validated = validateFlow(flowWith({ language }));
      expect(validated.ok).toBe(true);
      if (validated.ok) expect(validated.flow.steps[0]).toMatchObject({ type: "agent", language });
    }
  });

  it("refuses an unlisted, malformed, or non-string language", () => {
    for (const language of ["en", "EN-US", "en_US", "sv-SE", "Auto", "", " en-US", null, 1, true, ["en-US"], { code: "en-US" }]) {
      expect(isAgentLanguage(language)).toBe(false);
      const validated = validateFlow(flowWith({ language }));
      expect(validated.ok).toBe(false);
      if (!validated.ok) expect(validated.errors.map((error) => error.code)).toContain("invalid_flow");
    }
  });

  it("refuses a language on a step that is not an agent step", () => {
    const flow = {
      ...flowWith({}),
      entryStepId: "bye",
      steps: [{ id: "bye", type: "hangup", reason: "completed", language: "en-US" }],
    };
    expect(validateFlow(flow).ok).toBe(false);
  });
});
