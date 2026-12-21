import { describe, expect, it } from "vitest";
import { walkFrom, type FlowAnswer } from "../backend/src/flow-runner";
import { DtmfListener, VoiceListener, dtmfKeyOf, tidyTranscript, transcribeAnswer, wav16k, TRANSCRIBE_MODEL } from "../backend/src/speech/answer";
import { stepWebhookEvent } from "../backend/src/step-webhooks";
import type { FlowRevision, WebhookStep } from "../shared/contracts/flow";
import { validateFlow } from "../shared/schema/flow";

const RATE = 16_000;
const FREQS: Record<string, [number, number]> = {
  "1": [697, 1209], "2": [697, 1336], "3": [697, 1477], A: [697, 1633],
  "4": [770, 1209], "5": [770, 1336], "6": [770, 1477], B: [770, 1633],
  "7": [852, 1209], "8": [852, 1336], "9": [852, 1477], C: [852, 1633],
  "*": [941, 1209], "0": [941, 1336], "#": [941, 1477], D: [941, 1633],
};

/** 16-bit little-endian PCM of `ms` of a key's two tones (or silence for null), each at `amplitude`. */
function pcm(key: string | null, ms: number, amplitude = 6000, offset = 0): Uint8Array {
  const samples = Math.round((ms / 1000) * RATE);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  const pair = key ? FREQS[key]! : null;
  for (let index = 0; index < samples; index += 1) {
    const t = (index + offset) / RATE;
    const value = pair ? amplitude * (Math.sin(2 * Math.PI * pair[0] * t) + Math.sin(2 * Math.PI * pair[1] * t)) : 0;
    view.setInt16(index * 2, Math.round(value), true);
  }
  return out;
}

function noise(ms: number, amplitude: number, seed = 1): Uint8Array {
  const samples = Math.round((ms / 1000) * RATE);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  let state = seed;
  for (let index = 0; index < samples; index += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    view.setInt16(index * 2, Math.round(((state / 0x7fffffff) * 2 - 1) * amplitude), true);
  }
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** Hands `bytes` to the listener in the phone's 20 ms frames (640 bytes). */
function feed(listener: DtmfListener, bytes: Uint8Array): string[] {
  const keys: string[] = [];
  for (let at = 0; at < bytes.byteLength; at += 640) keys.push(...listener.push(bytes.subarray(at, at + 640)));
  return keys;
}

describe("keypad tones", () => {
  it("hears every key", () => {
    for (const key of Object.keys(FREQS)) {
      expect(feed(new DtmfListener(), concat(pcm(null, 40), pcm(key, 100), pcm(null, 60)))).toEqual([key]);
    }
  });

  it("counts a held key once, and the same key pressed again twice", () => {
    expect(feed(new DtmfListener(), pcm("5", 600))).toEqual(["5"]);
    expect(feed(new DtmfListener(), concat(pcm("7", 90), pcm(null, 60), pcm("7", 90), pcm(null, 60)))).toEqual(["7", "7"]);
  });

  it("does not count a key twice when one block drops out mid-press", () => {
    const dropout = concat(pcm("6", 100), pcm(null, 26), pcm("6", 100, 6000, 2016), pcm(null, 80));
    expect(feed(new DtmfListener(), dropout)).toEqual(["6"]);
  });

  it("hears quiet keys and keys with one tone louder than the other", () => {
    const quiet = feed(new DtmfListener(), pcm("9", 100, 400));
    expect(quiet).toEqual(["9"]);
    const samples = 1600;
    const out = new Uint8Array(samples * 2);
    const view = new DataView(out.buffer);
    for (let index = 0; index < samples; index += 1) {
      const t = index / RATE;
      view.setInt16(index * 2, Math.round(6000 * Math.sin(2 * Math.PI * 852 * t) + 3000 * Math.sin(2 * Math.PI * 1336 * t)), true);
    }
    expect(feed(new DtmfListener(), out)).toEqual(["8"]);
  });

  it("hears nothing in silence, noise, one tone alone or a press too short to be real", () => {
    expect(feed(new DtmfListener(), pcm(null, 500))).toEqual([]);
    expect(feed(new DtmfListener(), noise(500, 8000))).toEqual([]);
    const single = new Uint8Array(3200);
    const view = new DataView(single.buffer);
    for (let index = 0; index < 1600; index += 1) view.setInt16(index * 2, Math.round(8000 * Math.sin((2 * Math.PI * 770 * index) / RATE)), true);
    expect(feed(new DtmfListener(), single)).toEqual([]);
    expect(feed(new DtmfListener(), concat(pcm(null, 30), pcm("3", 25), pcm(null, 60)))).toEqual([]);
  });

  it("does not take a key from a tone with loud noise on top", () => {
    const tone = pcm("4", 200, 1000);
    const loud = noise(200, 9000, 7);
    const mixed = new Uint8Array(tone.byteLength);
    const a = new DataView(tone.buffer);
    const b = new DataView(loud.buffer);
    const m = new DataView(mixed.buffer);
    for (let at = 0; at < tone.byteLength; at += 2) m.setInt16(at, Math.max(-32768, Math.min(32767, a.getInt16(at, true) + b.getInt16(at, true))), true);
    expect(feed(new DtmfListener(), mixed)).toEqual([]);
  });

  it("reads one block's key directly", () => {
    const block = new Float64Array(410).map((_, index) => 6000 * (Math.sin((2 * Math.PI * 941 * index) / RATE) + Math.sin((2 * Math.PI * 1336 * index) / RATE)));
    expect(dtmfKeyOf(block)).toBe("0");
    expect(dtmfKeyOf(new Float64Array(410))).toBeNull();
  });
});

describe("spoken answers", () => {
  it("ends once the caller has talked and then gone quiet, and keeps only the answer", () => {
    const voice = new VoiceListener(30_000);
    let done = false;
    for (const part of [pcm(null, 500), noise(1000, 6000), pcm(null, 1400)]) {
      for (let at = 0; at < part.byteLength; at += 640) done = voice.push(part.subarray(at, at + 640)) || done;
    }
    expect(done).toBe(false);
    expect(voice.push(pcm(null, 200))).toBe(true);
    expect(voice.heard()).toBe(true);
    // From the first word: not the half second of silence before it.
    expect(voice.audio().byteLength).toBe(Math.round(2.6 * RATE) * 2);
  });

  it("keeps listening through silence, and stops keeping audio at its limit", () => {
    const silent = new VoiceListener(30_000);
    expect(silent.push(pcm(null, 5000))).toBe(false);
    expect(silent.heard()).toBe(false);
    const long = new VoiceListener(1000);
    let done = false;
    const talk = noise(3000, 6000);
    for (let at = 0; at < talk.byteLength; at += 640) done = long.push(talk.subarray(at, at + 640)) || done;
    expect(done).toBe(true);
    expect(long.audio().byteLength).toBe(RATE * 2);
  });

  it("transcribes with Workers AI and gives back one tidy line, or null", async () => {
    const calls: { model: string; input: Record<string, unknown> }[] = [];
    const env = {
      AI: {
        run: async (model: string, input: Record<string, unknown>) => {
          calls.push({ model, input });
          return { text: "  Pretty good,\n‮I think.  " };
        },
      },
    };
    expect(await transcribeAnswer(env, noise(500, 6000))).toBe("Pretty good, I think.");
    expect(calls[0]?.model).toBe(TRANSCRIBE_MODEL);
    const audio = atob(String(calls[0]?.input.audio));
    expect(audio.slice(0, 4)).toBe("RIFF");
    expect(audio.length).toBe(44 + 16_000);
    expect(await transcribeAnswer({}, noise(500, 6000))).toBeNull();
    expect(await transcribeAnswer({ AI: { run: async () => Promise.reject(new Error("down")) } }, noise(500, 6000))).toBeNull();
    expect(await transcribeAnswer({ AI: { run: async () => ({ text: "   " }) } }, noise(500, 6000))).toBeNull();
    expect(tidyTranscript("x".repeat(1200))?.length).toBe(1000);
    expect(wav16k(new Uint8Array(4)).byteLength).toBe(48);
  });
});

function flowOf(steps: unknown[], entryStepId = (steps[0] as { id: string }).id): FlowRevision {
  const result = validateFlow({ schemaVersion: "v0", flowId: "flow_q", name: "Workout", revision: 3, entryStepId, steps });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.flow;
}

describe("flow schema: Ask a question and Send to a webhook", () => {
  const base = (step: Record<string, unknown>) =>
    validateFlow({ schemaVersion: "v0", flowId: "flow_q", name: "Q", revision: 1, entryStepId: "step_one", steps: [{ id: "step_one", ...step }] });

  it("accepts a keypad or a spoken question, and an https webhook", () => {
    expect(base({ type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 10_000, promptText: "How was the workout? Press 1 to 9.", nextStepId: null }).ok).toBe(true);
    expect(base({ type: "gather", input: "speech", timeoutMs: 20_000, promptText: "How was the workout?", nextStepId: null }).ok).toBe(true);
    expect(base({ type: "webhook", address: "https://maker.ifttt.com/trigger/workout/json/with/key/abc123", nextStepId: null }).ok).toBe(true);
  });

  it("refuses a spoken question with a key count or a wait past a minute", () => {
    expect(base({ type: "gather", input: "speech", maxDigits: 1, timeoutMs: 20_000, nextStepId: null }).ok).toBe(false);
    expect(base({ type: "gather", input: "speech", timeoutMs: 61_000, nextStepId: null })).toEqual({ ok: false, errors: [{ code: "limit_exceeded" }] });
    expect(base({ type: "gather", input: "voice", timeoutMs: 20_000, nextStepId: null }).ok).toBe(false);
  });

  it("refuses webhook addresses that are not public https names", () => {
    for (const address of [
      "http://hooks.example.com/x",
      "https://127.0.0.1/x",
      "https://localhost/x",
      "https://printer.local/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com/x#frag",
      "https://hooks.example.com:22/x",
      "ftp://hooks.example.com/x",
      `https://hooks.example.com/${"a".repeat(500)}`,
    ]) {
      expect(base({ type: "webhook", address, nextStepId: null })).toEqual({ ok: false, errors: [{ code: "invalid_address" }] });
    }
    expect(base({ type: "webhook", address: "https://hooks.example.com/x", url: "https://hooks.example.com/y", nextStepId: null }).ok).toBe(false);
  });
});

describe("step runner: questions and webhooks", () => {
  const workout = flowOf([
    { id: "say_hi", type: "play", text: "Hi.", nextStepId: "ask_rating" },
    { id: "ask_rating", label: "Workout rating", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 10_000, promptText: "How was it?", nextStepId: "hook_log" },
    { id: "hook_log", type: "webhook", address: "https://hooks.example.com/log", nextStepId: "say_thanks" },
    { id: "say_thanks", type: "play", text: "Thanks.", nextStepId: "hang_done" },
    { id: "hang_done", type: "hangup", reason: "completed" },
  ]);

  it("stops at the question, then walks on with the answer", () => {
    const visits = new Map<string, number>();
    const first = walkFrom(workout, workout.entryStepId, [], visits);
    expect(first.says.map((say) => say.id)).toEqual(["say_hi"]);
    expect(first.stop).toMatchObject({ kind: "gather", step: { id: "ask_rating" } });
    const answers: FlowAnswer[] = [{ stepId: "ask_rating", label: "Workout rating", input: "dtmf", value: "7" }];
    const next = walkFrom(workout, "hook_log", answers, visits);
    expect(next.webhooks.map((hook) => hook.id)).toEqual(["hook_log"]);
    expect(next.says.map((say) => say.id)).toEqual(["say_thanks"]);
    expect(next.stop).toEqual({ kind: "end" });
    // Reached again in the same call, the webhook is a loop and is not sent twice.
    expect(walkFrom(workout, "hook_log", answers, visits).stop).toEqual({ kind: "loop" });
  });

  it("follows a branch on the last answer, and its default with none", () => {
    const menu = flowOf([
      { id: "ask", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, nextStepId: "pick" },
      { id: "pick", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "say_one" }], defaultStepId: "say_other" },
      { id: "say_one", type: "play", text: "One.", nextStepId: null },
      { id: "say_other", type: "play", text: "Other.", nextStepId: null },
    ]);
    expect(walkFrom(menu, "pick", [{ stepId: "ask", input: "dtmf", value: "1" }]).says.map((say) => say.id)).toEqual(["say_one"]);
    expect(walkFrom(menu, "pick", [{ stepId: "ask", input: "dtmf", value: "2" }]).says.map((say) => say.id)).toEqual(["say_other"]);
    expect(walkFrom(menu, "pick", [{ stepId: "ask", input: "dtmf", value: null }]).says.map((say) => say.id)).toEqual(["say_other"]);
  });

  it("builds the webhook body: the answers, the newest first-class, and IFTTT's value1 to value3", () => {
    const hook = workout.steps.find((step) => step.id === "hook_log") as WebhookStep;
    const event = stepWebhookEvent(
      hook,
      {
        kitId: "kit_gym",
        flow: workout,
        answers: [
          { stepId: "ask_mood", input: "speech", value: "Tired but happy" },
          { stepId: "ask_rating", label: "Workout rating", input: "dtmf", value: "7" },
        ],
      },
      "Gym phone",
      Date.UTC(2026, 11, 8, 5),
    );
    expect(event).toEqual({
      event: "flow.step",
      sentAt: "2026-12-08T05:00:00.000Z",
      phoneId: "kit_gym",
      phoneName: "Gym phone",
      flow: { flowId: "flow_q", name: "Workout", revision: 3 },
      stepId: "hook_log",
      answer: { stepId: "ask_rating", label: "Workout rating", input: "keypad", value: "7" },
      answers: [
        { stepId: "ask_mood", label: null, input: "voice", value: "Tired but happy" },
        { stepId: "ask_rating", label: "Workout rating", input: "keypad", value: "7" },
      ],
      value1: "7",
      value2: "Workout rating",
      value3: "Gym phone",
    });
    const empty = stepWebhookEvent(hook, { kitId: "kit_gym", flow: workout, answers: [] }, null);
    expect(empty).toMatchObject({ answer: null, answers: [], value1: "", value2: "", value3: "" });
  });
});
