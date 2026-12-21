import { describe, expect, it } from "vitest";
import {
  REALTIME_MODEL_ALLOWLIST,
  buildRealtimeGreeting,
  buildRealtimeSessionUpdate,
  createRealtimeReader,
  createUpsampler16kTo24k,
  realtimeModel,
} from "../backend/src/provider/realtime";
import { createVoiceSession } from "../backend/src/provider/voice";
import { validateFlow } from "../shared/schema/flow";
import { AI_AGENTS, isVoiceOf } from "../shared/contracts/ai-voices";
import workerVoices from "../shared/contracts/ai-voices.ts?raw";
import dashboardVoices from "../../dashboard/shared/contracts/ai-voices.ts?raw";
import workerSchema from "../shared/schema/flow.ts?raw";
import { GREETING_INSTRUCTION, buildGreetingMessage, buildSetupMessage, standingInstructions } from "../backend/src/provider/gemini-live";

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe("OpenAI Realtime frames (ChatGPT and xAI)", () => {
  it("takes session.updated as the handshake, and audio deltas as 24 kHz PCM", () => {
    const read = createRealtimeReader();
    expect(read({ type: "session.created", session: {} }).frame).toEqual({ kind: "noop" });
    expect(read({ type: "session.updated", session: {} }).frame).toEqual({ kind: "handshake_observed" });
    for (const type of ["response.output_audio.delta", "response.audio.delta"]) {
      const frame = read({ type, delta: b64([9, 8, 7, 6]) });
      expect(frame.frame.kind).toBe("output_audio");
      expect(frame.pcm.map((chunk) => [...chunk])).toEqual([[9, 8, 7, 6]]);
    }
    expect(read({ type: "response.output_audio.delta", delta: 7 }).frame.kind).toBe("unsupported_frame");
  });

  it("keeps the odd byte of an audio chunk for the next one, and drops empty chunks", () => {
    const read = createRealtimeReader();
    const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
    expect(read({ type: "response.output_audio.delta", delta: b64([1, 2, 3]) }).pcm).toEqual([new Uint8Array([1, 2])]);
    expect(read({ type: "response.output_audio.delta", delta: b64([4, 5, 6]) }).pcm).toEqual([new Uint8Array([3, 4, 5, 6])]);
    expect(read({ type: "response.output_audio.delta", delta: "" }).frame).toEqual({ kind: "noop" });
    // A new reply does not start with a byte left from the one cut off.
    read({ type: "response.output_audio.delta", delta: b64([7]) });
    read({ type: "input_audio_buffer.speech_started" });
    expect(read({ type: "response.output_audio.delta", delta: b64([8, 9]) }).pcm).toEqual([new Uint8Array([8, 9])]);
  });

  it("stops playback when the caller starts speaking, and ends the agent's turn", () => {
    const read = createRealtimeReader();
    const frame = read({ type: "input_audio_buffer.speech_started", audio_start_ms: 10 });
    expect(frame.frame).toEqual({ kind: "barge_in_stop_playback" });
    expect(frame.words.agentTurnEnded).toBe(true);
  });

  it("ends the call on an error before setup and on a real one after it; only known races are let go", () => {
    const before = createRealtimeReader();
    expect(before({ type: "error", error: { type: "invalid_request_error", code: "unknown_parameter" } }).frame.kind).toBe("provider_error");
    const after = createRealtimeReader();
    after({ type: "session.updated" });
    expect(after({ type: "error", error: { type: "invalid_request_error", code: "response_cancel_not_active" } }).frame.kind).toBe("unsupported_frame");
    expect(after({ type: "error", error: { code: "invalid_api_key" } }).frame.kind).toBe("auth_failed");
    expect(after({ type: "error", error: { type: "invalid_request_error", code: "insufficient_quota" } }).frame).toEqual({
      kind: "provider_error",
      publicError: "provider_unavailable",
    });
    expect(createRealtimeReader()({ type: "error", error: { type: "authentication_error" } }).frame.kind).toBe("auth_failed");
  });

  it("collects the caller's words once, whether they come as deltas, cumulative updates or one final text", () => {
    const read = createRealtimeReader();
    const caller = (message: Record<string, unknown>) => read(message).words.caller;
    // OpenAI: deltas, then the completed text, which adds nothing new.
    expect(caller({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "Hello " })).toBe("Hello ");
    expect(caller({ type: "conversation.item.input_audio_transcription.delta", item_id: "a", delta: "there" })).toBe("there");
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "Hello there" })).toBeNull();
    // xAI: cumulative updates.
    expect(caller({ type: "conversation.item.input_audio_transcription.updated", item_id: "b", transcript: "Good" })).toBe("Good");
    expect(caller({ type: "conversation.item.input_audio_transcription.updated", item_id: "b", transcript: "Good morning" })).toBe(" morning");
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", item_id: "b", transcript: "Good morning." })).toBe(".");
    // Only a final text.
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", item_id: "c", transcript: "Yes" })).toBe("Yes");
  });

  it("keeps following a revised cumulative text, and takes id-less cumulative text only when final", () => {
    const read = createRealtimeReader();
    const caller = (message: Record<string, unknown>) => read(message).words.caller;
    expect(caller({ type: "conversation.item.input_audio_transcription.updated", item_id: "r", transcript: "hello world" })).toBe("hello world");
    // Revised: what was passed on stays, and the new text past that length is still passed on.
    expect(caller({ type: "conversation.item.input_audio_transcription.updated", item_id: "r", transcript: "Hello, world. How are you" })).toBe(" How are you");
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", item_id: "r", transcript: "Hello, world. How are you?" })).toBe("?");
    // No item id: two utterances are both kept.
    expect(caller({ type: "conversation.item.input_audio_transcription.updated", transcript: "One" })).toBeNull();
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", transcript: "One two" })).toBe("One two");
    expect(caller({ type: "conversation.item.input_audio_transcription.completed", transcript: "Three" })).toBe("Three");
  });

  it("follows unspaced text by characters, and never repeats words after a shrink and regrow", () => {
    const read = createRealtimeReader();
    const caller = (message: Record<string, unknown>) => read(message).words.caller;
    const update = (item: string, transcript: string) => caller({ type: "conversation.item.input_audio_transcription.updated", item_id: item, transcript });
    expect(update("j", "こんにちは")).toBe("こんにちは");
    expect(update("j", "こんにちわ、元気")).toBe("、元気");
    expect(update("s", "hello world")).toBe("hello world");
    expect(update("s", "hello")).toBeNull();
    expect(update("s", "hello world today")).toBe(" today");
  });

  it("does not carry a stray byte past the end of a reply's audio", () => {
    const read = createRealtimeReader();
    const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
    read({ type: "response.output_audio.delta", delta: b64([1, 2, 3]) });
    expect(read({ type: "response.output_audio.done" }).frame).toEqual({ kind: "noop" });
    expect(read({ type: "response.output_audio.delta", delta: b64([4, 5]) }).pcm).toEqual([new Uint8Array([4, 5])]);
  });

  it("ends the call on a failed response rather than leaving the caller in silence", () => {
    const read = createRealtimeReader();
    read({ type: "session.updated" });
    const quota = read({ type: "response.done", response: { status: "failed", status_details: { error: { type: "insufficient_quota", code: "insufficient_quota" } } } });
    expect(quota.frame).toEqual({ kind: "provider_error", publicError: "provider_unavailable" });
    const auth = read({ type: "response.done", response: { status: "failed", status_details: { error: { code: "invalid_api_key" } } } });
    expect(auth.frame.kind).toBe("auth_failed");
    expect(read({ type: "response.done", response: { status: "cancelled" } }).frame).toEqual({ kind: "noop" });
  });

  it("collects the agent's words, ends its turn on response.done, and reads usage there", () => {
    const read = createRealtimeReader();
    expect(read({ type: "response.output_audio_transcript.delta", delta: "Hi!" }).words.agent).toBe("Hi!");
    const done = read({
      type: "response.done",
      response: { usage: { total_tokens: 30, input_tokens: 20, output_tokens: 10, input_token_details: { cached_tokens: 4 } } },
    });
    expect(done.frame).toEqual({ kind: "noop" });
    expect(done.words.agentTurnEnded).toBe(true);
    expect(done.usage).toEqual({ promptTokenCount: 20, responseTokenCount: 10, totalTokenCount: 30, cachedContentTokenCount: 4 });
  });

  it("logs an event it does not know, rather than acting on it", () => {
    expect(createRealtimeReader()({ type: "something.new" }).frame.kind).toBe("unsupported_frame");
    expect(createRealtimeReader()({ nope: true }).frame.kind).toBe("unsupported_frame");
  });
});

describe("OpenAI Realtime setup", () => {
  it("sends OpenAI 24 kHz both ways, its voice, and an ISO-639-1 language for the caller's transcript", () => {
    const update = buildRealtimeSessionUpdate("openai", "Be kind.", { transcribe: true, language: "es-US" }) as {
      type: string;
      session: { type: string; instructions: string; audio: { input: Record<string, unknown>; output: Record<string, unknown> } };
    };
    expect(update.type).toBe("session.update");
    expect(update.session.type).toBe("realtime");
    expect(update.session.instructions).toBe(`Be kind.\n\n${standingInstructions("es-US")}`);
    expect(update.session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(update.session.audio.input.transcription).toEqual({ model: "gpt-4o-mini-transcribe", language: "es" });
    expect(update.session.audio.output).toEqual({ format: { type: "audio/pcm", rate: 24000 }, voice: "marin" });
  });

  it("sends xAI 16 kHz in and 24 kHz out, and no transcription unless asked", () => {
    const update = buildRealtimeSessionUpdate("xai", "Be kind.", { language: "auto" }) as {
      session: { audio: { input: Record<string, unknown> } };
    };
    expect(update.session.audio.input).toEqual({ format: { type: "audio/pcm", rate: 16000 } });
    const transcribed = buildRealtimeSessionUpdate("xai", "Be kind.", { transcribe: true, language: "he-IL" }) as {
      session: { audio: { input: { transcription: unknown } } };
    };
    expect(transcribed.session.audio.input.transcription).toEqual({ model: "grok-transcribe", language_hint: "he-IL" });
  });

  it("greets with the same fixed instruction Gemini gets", () => {
    const [item, create] = buildRealtimeGreeting() as [{ item: { content: { text: string }[] } }, { type: string }];
    expect(item.item.content[0]?.text).toBe(GREETING_INSTRUCTION);
    expect(create.type).toBe("response.create");
  });

  it("picks the model from a Worker var only when it is on the allowlist", () => {
    expect(realtimeModel("openai", {})).toBe(REALTIME_MODEL_ALLOWLIST.openai[0]);
    expect(realtimeModel("openai", { OPENAI_REALTIME_MODEL: "gpt-realtime" })).toBe("gpt-realtime");
    expect(realtimeModel("xai", { XAI_VOICE_MODEL: "something-else" })).toBe("grok-voice-latest");
  });
});

describe("16 to 24 kHz resampling", () => {
  const pcm = (samples: number[]) => {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
    return bytes;
  };
  const samples = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return Array.from({ length: bytes.byteLength / 2 }, (_, index) => view.getInt16(index * 2, true));
  };

  it("makes three samples for every two over a run of frames, without a step at the frame edges", () => {
    const upsample = createUpsampler16kTo24k();
    const ramp = Array.from({ length: 640 }, (_, index) => index * 30);
    const out = [...samples(upsample(pcm(ramp.slice(0, 320)))), ...samples(upsample(pcm(ramp.slice(320))))];
    // 640 in gives 3 * 639 / 2 out, rounded up, with the last sample held for the next frame.
    expect(out.length).toBe(959);
    // A straight ramp stays a straight ramp: every step is 20 (30 * 2/3), across the frame edge too.
    const steps = out.slice(1).map((value, index) => value - (out[index] as number));
    expect(steps.every((step) => step === 20)).toBe(true);
  });

  it("keeps an odd trailing byte out, and holds a single sample until the next frame", () => {
    const upsample = createUpsampler16kTo24k();
    expect(upsample(new Uint8Array([1])).byteLength).toBe(0);
    expect(samples(upsample(pcm([300])))).toEqual([]);
    expect(samples(upsample(pcm([600])))).toEqual([300, 500]);
  });
});

describe("one interface for every AI voice", () => {
  it("gives Gemini exactly the setup, greeting and audio messages it had before", () => {
    const made = createVoiceSession("gemini", { GEMINI_LIVE_MODEL: "gemini-3.8-live" }, { prompt: "Hi", language: "en-US", voice: null, transcribe: true });
    if (!made.ok) throw new Error("not made");
    const before = buildSetupMessage("gemini-3.8-live", "Hi", { transcribe: true, language: "en-US", voice: null });
    if (!before.ok) throw new Error("not built");
    expect(made.session.setupMessages).toEqual([JSON.stringify(before.message)]);
    expect(made.session.languageHinted).toBe(true);
    expect(made.session.greetingMessages()).toEqual([JSON.stringify(buildGreetingMessage())]);
    expect(made.session.callerAudio(new Uint8Array([1, 2]))).toEqual([
      JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: b64([1, 2]) } } }),
    ]);
  });

  it("still refuses a Gemini model that is not on the allowlist, and has no model to refuse for the others", () => {
    const options = { prompt: "Hi", language: "en-US" as const, voice: null, transcribe: false };
    expect(createVoiceSession("gemini", { GEMINI_LIVE_MODEL: "nope" }, options)).toEqual({ ok: false, error: "model_not_allowlisted" });
    expect(createVoiceSession("xai", { GEMINI_LIVE_MODEL: "nope" }, options).ok).toBe(true);
  });

  it("sends xAI the kit's audio as it is, and ChatGPT its audio at 24 kHz", () => {
    const options = { prompt: "Hi", language: "en-US" as const, voice: null, transcribe: false };
    const xai = createVoiceSession("xai", {}, options);
    const openai = createVoiceSession("openai", {}, options);
    if (!xai.ok || !openai.ok) throw new Error("not made");
    expect(xai.session.callerAudio(new Uint8Array([1, 0, 2, 0]))).toEqual([JSON.stringify({ type: "input_audio_buffer.append", audio: b64([1, 0, 2, 0]) })]);
    const sent = JSON.parse(openai.session.callerAudio(new Uint8Array(640))[0] ?? "{}") as { audio: string };
    expect(atob(sent.audio).length).toBe(958);
  });
});

describe("each Talk to AI step picks its agent and that agent's voice", () => {
  const flowWith = (extra: Record<string, unknown>) => ({
    schemaVersion: "v0",
    flowId: "flow_agent_pick",
    name: "Agent pick",
    revision: 1,
    entryStepId: "agent",
    steps: [{ id: "agent", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null, ...extra }],
  });

  it("lists each agent's own voices, and keeps the dashboard's copy identical", () => {
    expect(AI_AGENTS.map((agent) => agent.id)).toEqual(["gemini", "openai", "xai"]);
    expect(AI_AGENTS.find((agent) => agent.id === "gemini")?.voices).toHaveLength(30);
    expect(AI_AGENTS.find((agent) => agent.id === "openai")?.voices.map((voice) => voice.id)).toContain("marin");
    expect(AI_AGENTS.find((agent) => agent.id === "xai")?.voices.map((voice) => voice.id)).toEqual(["eve", "ara", "leo", "rex", "sal"]);
    expect(isVoiceOf("xai", "rex")).toBe(true);
    expect(isVoiceOf("xai", "Gacrux")).toBe(false);
    expect(isVoiceOf("gemini", "rex")).toBe(false);
    expect(dashboardVoices).toBe(workerVoices);
    expect(workerSchema).toContain("isVoiceOf(agent, raw.voice)");
  });

  it("accepts a step with an agent and one of its voices, and refuses a voice of another agent", () => {
    const xai = validateFlow(flowWith({ provider: "xai", voice: "ara" }));
    expect(xai.ok && xai.flow.steps[0]).toMatchObject({ type: "agent", provider: "xai", voice: "ara" });
    expect(validateFlow(flowWith({ provider: "openai" })).ok).toBe(true);
    // No provider is Gemini, so a Gemini voice still works on its own, as on every step saved before.
    expect(validateFlow(flowWith({ voice: "Gacrux" })).ok).toBe(true);
    for (const extra of [{ provider: "xai", voice: "Gacrux" }, { voice: "ara" }, { provider: "claude" }, { provider: null }, { provider: "openai", voice: "Marin" }]) {
      expect(validateFlow(flowWith(extra)).ok).toBe(false);
    }
  });
});
