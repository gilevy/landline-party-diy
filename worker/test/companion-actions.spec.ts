import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { CompanionRoom } from "../backend/src/do/companion-room";
import { describe, expect, it, vi } from "vitest";
import { CallActions, actionInstruction, declarations } from "../backend/src/provider/companion";
import { waitForPinPlayback } from "../backend/src/do/device-link";
import { DtmfListener, dtmfKeyOf, TouchToneScrubber } from "../backend/src/speech/answer";

const RATE = 16_000;
/** 16 kHz PCM16 of `ms` of key 7 (852 + 1209 Hz), or of a 440 Hz hum standing in for a voice when `key` is null. */
function sound(key: "7" | null, ms: number, amplitude = 6000): Uint8Array {
  const out = new Uint8Array(Math.round(ms * RATE / 1000) * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < out.byteLength / 2; i++) {
    const t = i / RATE;
    const value = key ? amplitude * (Math.sin(2 * Math.PI * 852 * t) + Math.sin(2 * Math.PI * 1209 * t)) : amplitude * Math.sin(2 * Math.PI * 440 * t);
    view.setInt16(i * 2, Math.round(value), true);
  }
  return out;
}
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
};
/** The phone's 20 ms uplink frames. */
const frames = (bytes: Uint8Array) => Array.from({length: Math.ceil(bytes.byteLength / 640)}, (_, n) => bytes.slice(n * 640, n * 640 + 640));
/** True if any stretch of `bytes` holds a key: every 410-sample window, stepped by 10 samples. */
function anyKey(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = Float64Array.from({length: bytes.byteLength / 2}, (_, i) => view.getInt16(i * 2, true));
  for (let at = 0; at + 410 <= samples.length; at += 10) if (dtmfKeyOf(samples.subarray(at, at + 410)) !== null) return true;
  return false;
}
/** Short presses of 7 (40, 70 and 120 ms) between stretches of hum: what a caller dialing mid-conversation sends. */
const dialed = join([sound(null, 200), sound("7", 40), sound(null, 100), sound("7", 70), sound(null, 130), sound("7", 120), sound(null, 300)]);

const action = {ref:"test", name:"companion_0", label:"Test action", requirePin:true};
const silence = new Uint8Array(410 * 4 * 2);
const request = (id: string, fields: object = {}) => ({
  toolCall:{functionCalls:[{id, name:action.name, ...fields}]},
});
const cancel = {toolCallCancellation:{ids:["test"]}};

function setup(handset: boolean, requirePin = true, ready = true) {
  let finish!: (value: {status:string; output?:string}) => void;
  const invoke = vi.fn(() => new Promise<{status:string; output?:string}>(resolve => { finish = resolve; }));
  const send = vi.fn();
  const clear = vi.fn();
  const abortApproval = vi.fn();
  const confirm = vi.fn(async (_prompt: {request:string}, _active: () => boolean) => ready);
  const env = {COMPANIONS:{getByName: () => ({invoke})}} as unknown as Env;
  const calls = new CallActions(env, "gemini", [{...action,requirePin}], {
    current: () => true, send, clear, confirm, ...(handset ? {abortApproval} : {}),
  });
  return {calls, invoke, send, clear, abortApproval, confirm, deny: () => finish({status:"denied"}), complete: () => finish({status:"ok",output:"complete"})};
}

describe("computer action lifecycle", () => {
  it("ends handset approval on cancellation and blocks all trailing audio and digits", async () => {
    const {calls, invoke, abortApproval, confirm} = setup(true);
    calls.event(request("test"));
    const active = confirm.mock.calls[0]![1];
    expect(active()).toBe(true);
    calls.event(cancel);
    await Promise.resolve();
    expect(active()).toBe(false);
    expect(calls.muted).toBe(true);
    expect(abortApproval).toHaveBeenCalledOnce();
    for (let n=0;n<10;n++) {
      expect(calls.audio(silence)).toEqual([]);
      calls.digit("1");
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("fails closed on an unplayable prompt", async () => {
    const {calls, abortApproval} = setup(true,true,false);
    calls.event(request("test"));
    await expect.poll(() => abortApproval.mock.calls.length).toBe(1);
    expect(calls.audio(silence)).toEqual([]);
    expect(calls.audio(silence)).toEqual([]);
  });

  it("clears the browser panel without executing after cancellation", async () => {
    const {calls, invoke, clear, confirm} = setup(false);
    calls.event(request("test"));
    calls.event(cancel);
    await calls.submit(confirm.mock.calls[0]![0].request,"12345");
    expect(clear).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    expect(calls.muted).toBe(false);
  });

  for (const protectedAction of [true,false]) {
    it("preserves exactly one dispatched result after cancellation, PIN " + protectedAction, async () => {
      const {calls, invoke, send, abortApproval, complete} = setup(true,protectedAction);
      calls.event(request("test"));
      await new Promise(resolve => setTimeout(resolve,1));
      if (protectedAction) for (const digit of "01234") calls.digit(digit);
      expect(invoke).toHaveBeenCalledOnce();
      calls.event(cancel);
      calls.event(request("test"));
      expect(calls.muted).toBe(true);
      complete();
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(JSON.stringify(send.mock.calls)).toContain("complete");
      expect(invoke).toHaveBeenCalledOnce();
      expect(abortApproval).not.toHaveBeenCalled();
      expect(calls.audio(silence)).toEqual([]);
      // Audio flows again once the request is over: at once, or a frame late with touch tones scrubbed on a PIN call.
      if (protectedAction) expect(calls.audio(silence)).toEqual([]);
      expect(calls.audio(silence)).toEqual([silence]);
      calls.close();
    });
  }

  it("does not request another PIN after cancellation during verification", async () => {
    const {calls, confirm, send, deny} = setup(true);
    calls.event(request("test"));
    await new Promise(resolve => setTimeout(resolve,1));
    for (const digit of "01234") calls.digit(digit);
    calls.event(cancel);
    deny();
    await expect.poll(() => send.mock.calls.length).toBe(1);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.muted).toBe(false);
    calls.close();
  });

  it.each(["cancelled", "incomplete", "missing", "timeout", "close", "completed"])("handles xAI speech ending with %s", async status => {
    vi.useFakeTimers({toFake:["Date", "setTimeout", "clearTimeout"]});
    try {
      const confirm = vi.fn(async () => true);
      const invoke = vi.fn(async () => ({status:"ok"}));
      const send = vi.fn();
      const abortApproval = vi.fn();
      const calls = new CallActions({COMPANIONS:{getByName: () => ({invoke})}} as unknown as Env, "xai", [action],
        {current: () => true, send, clear: vi.fn(), confirm, abortApproval});
      calls.event({type:"response.created", response:{id:"r"}});
      calls.event({type:"response.function_call_arguments.done", response_id:"r", call_id:"x", name:action.name});
      calls.event({type:"response.done", response:{id:"other", status:"completed"}});
      await vi.advanceTimersByTimeAsync(14999);
      expect(confirm).not.toHaveBeenCalled();
      if (status === "close") calls.close();
      else if (status === "timeout") await vi.advanceTimersByTimeAsync(1);
      else calls.event({type:"response.done", response:status === "missing" ? undefined : {id:"r", status}});
      calls.event({type:"response.done", response:{id:"r", status:"completed"}});
      await vi.advanceTimersByTimeAsync(1);
      for (const digit of "01234") calls.digit(digit);
      await vi.advanceTimersByTimeAsync(1);
      const ok = status === "completed";
      expect(confirm).toHaveBeenCalledTimes(ok ? 1 : 0);
      expect(invoke).toHaveBeenCalledTimes(ok ? 1 : 0);
      expect(abortApproval).toHaveBeenCalledTimes(ok || status === "close" ? 0 : 1);
      if (ok) expect(send).toHaveBeenLastCalledWith({type:"response.create"});
      else expect(calls.audio(silence)).toEqual([]);
      calls.close();
    } finally { vi.useRealTimers(); }
  });

  it("expires 45 seconds after readiness and ignores a key held through readiness", async () => {
    vi.useFakeTimers({toFake:["Date", "setTimeout", "clearTimeout"]});
    try {
      const {calls, confirm, invoke, abortApproval} = setup(true);
      confirm.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(true), 5000)));
      calls.event(request("test"));
      await vi.advanceTimersByTimeAsync(4999);
      calls.audio(sound("7", 30));
      await vi.advanceTimersByTimeAsync(1);
      calls.audio(sound("7", 100));
      for (const digit of "0123") calls.digit(digit);
      expect(invoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(44999);
      expect(abortApproval).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(abortApproval).toHaveBeenCalledOnce();
      calls.digit("4");
      expect(calls.audio(silence)).toEqual([]);
      expect(invoke).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("waits out the full retry tone even with immediate credit", async () => {
    vi.useFakeTimers({toFake:["Date", "setTimeout", "clearTimeout"]});
    try {
      const ready = vi.fn();
      const result = waitForPinPlayback(() => 0, () => true, 1100).then(ready);
      await vi.advanceTimersByTimeAsync(1099);
      expect(ready).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(ready).toHaveBeenCalledWith(true);
    } finally { vi.useRealTimers(); }
  });

  it.each(["healthy", "stalled", "cap"])("bounds a %s handset drain", async mode => {
    vi.useFakeTimers({toFake:["Date", "setTimeout", "clearTimeout"]});
    try {
      const start = Date.now();
      const remaining = () => mode === "stalled" ? 1 : Math.max(0, (mode === "cap" ? 10 : 2) - Math.floor((Date.now() - start) / 20000));
      const done = vi.fn();
      const result = waitForPinPlayback(remaining, () => true).then(done);
      const deadline = mode === "healthy" ? 40800 : mode === "cap" ? 120000 : 30000;
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(done).toHaveBeenCalledWith(mode === "healthy");
    } finally { vi.useRealTimers(); }
  });

  it("lets xAI finish asking for the PIN in its own voice before the phone takes over", async () => {
    const send = vi.fn();
    const confirm = vi.fn(async () => true);
    const calls = new CallActions({} as Env, "xai", [action], {current: () => true, send, clear: vi.fn(), confirm});
    calls.event({type:"response.created"});
    calls.event({type:"response.function_call_arguments.done", call_id:"x1", name:action.name, arguments:"{}"});
    // The rest of the reply plays; the caller's audio and digits still go nowhere near the model.
    expect(calls.modelMuted).toBe(false);
    expect(calls.muted).toBe(true);
    expect(calls.audio(silence)).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 1));
    expect(confirm).not.toHaveBeenCalled();
    calls.event({type:"response.done", response:{status:"completed", output:[]}});
    await expect.poll(() => confirm.mock.calls.length).toBe(1);
    expect(calls.modelMuted).toBe(true);
    expect(send).not.toHaveBeenCalled();
    calls.close();
  });

  it("holds model audio from the call on for OpenAI and Gemini, whose replies are already over", () => {
    const openai = new CallActions({} as Env, "openai", [action], {current: () => true, send: vi.fn(), clear: vi.fn(), confirm: async () => true});
    openai.event({type:"response.created"});
    expect(openai.modelMuted).toBe(false);
    openai.event({type:"response.done", response:{status:"completed", output:[{type:"function_call", call_id:"o1", name:action.name, arguments:"{}"}]}});
    expect(openai.modelMuted).toBe(true);
    const {calls} = setup(true);
    calls.event(request("test"));
    expect(calls.modelMuted).toBe(true);
    openai.close();
    calls.close();
  });

  it("answers each overflow ID once across both xAI event types without reopening the budget", () => {
    const send = vi.fn();
    const calls = new CallActions({} as Env, "xai", [action], {
      current: () => true, send, clear: vi.fn(), confirm: async () => true,
    });
    for (let i = 0; i < 80; i++) {
      const item = {type:"function_call", call_id:String(i), name:action.name, arguments:i < 32 ? '{"bad":1}' : "{}"};
      calls.event({...item, type:"response.function_call_arguments.done"});
      calls.event({type:"response.done", response:{status:"completed", output:[item]}});
    }
    expect(send.mock.calls.filter(([m]) => m.item)).toHaveLength(80);
    expect(send.mock.calls.filter(([m]) => m.type === "response.create")).toHaveLength(80);
    expect(calls.muted).toBe(false);
  });

  it("omits Gemini parameters and denies invalid arguments and requests beyond the ID limit", () => {
    expect(declarations([action],true)).toEqual({tools:[{functionDeclarations:[{name:action.name,description:action.label + " (needs the caller's PIN)"}]}]});
    expect(declarations([{...action,requirePin:false}],true)).toEqual({tools:[{functionDeclarations:[{name:action.name,description:action.label}]}]});
    const {calls, send, invoke} = setup(false,false);
    const bad = [{args:null},{args:[]},{args:{value:1}},{arguments:"{"},{args:{},arguments:"{}"}];
    for(let i=0;i<32;i++) calls.event(request(String(i),bad[i % bad.length]!));
    calls.event(request("overflow"));
    calls.event(request("overflow"));
    calls.event(request("0"));
    expect(send).toHaveBeenCalledTimes(33);
    expect(invoke).not.toHaveBeenCalled();
    calls.close();
  });

  it("tells the model to speak first, then call, and never to handle PIN digits, in words that suit phone and browser", () => {
    const speak = actionInstruction(true).indexOf("first tell the caller briefly in your own words that you need their PIN");
    const call = actionInstruction(true).indexOf("Then call the function in that same turn");
    expect(speak).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(speak);
    expect(actionInstruction(true)).toContain("in one turn, in this order");
    expect(actionInstruction(true)).toContain("Only mention the PIN in the turn where you call the function.");
    expect(actionInstruction(true)).toContain("Never ask the caller to say a PIN aloud");
    expect(actionInstruction(true)).toContain("never speak, repeat or guess PIN digits");
    expect(actionInstruction(true)).toContain("dial the five digits on the keypad after the tone and never say the PIN aloud");
    expect(actionInstruction(false)).toContain("on-screen approval panel");
    expect(actionInstruction(false)).not.toMatch(/tone|keypad|handset|phone|dial/i);
  });
});

describe("touch tones on calls with computer actions", () => {
  function scrubbing(requirePin: boolean) {
    const refuse = vi.fn();
    const send = vi.fn();
    const calls = new CallActions({} as Env, "gemini", [{...action, requirePin}], {
      current: () => true, send, clear: vi.fn(), confirm: async () => true, abortApproval: vi.fn(), refuse,
    });
    const pass = (bytes: Uint8Array) => join(frames(bytes).flatMap(f => calls.audio(f)));
    return {calls, refuse, send, pass};
  }

  it.each([80, 160, 320])("zeros the actual tone samples at arbitrary offsets in %i-sample frames", size => {
    for (let offset = 0; offset < 320; offset++) {
      const tone = sound("7", 80, offset % 2 ? 50 : 6000);
      const start = 960 + offset;
      const input = join([new Uint8Array(start * 2), tone, sound(null, 180)]);
      const scrub = new TouchToneScrubber();
      const output: Uint8Array[] = [];
      for (let i = 0; i < input.length; i += size * 2) output.push(...scrub.push(input.subarray(i, i + size * 2)));
      const pcm = join(output);
      expect(pcm.length).toBeGreaterThan(start * 2 + tone.length);
      expect(pcm.subarray(start * 2, start * 2 + tone.length).some(Boolean)).toBe(false);
    }
  });

  it("redacts a detuned key mixed with a voice-like harmonic signal across changing frame sizes", () => {
    const samples = new Int16Array(7000);
    for (let i = 0; i < samples.length; i++) {
      const phase = i * 2 * Math.PI / RATE;
      samples[i] = 900 * Math.sin(180 * phase) + 600 * Math.sin(360 * phase) +
        (i >= 2003 && i < 3283 ? 5000 * (Math.sin(859 * phase) + Math.sin(1199 * phase)) : 0);
    }
    const input = new Uint8Array(samples.buffer);
    const scrub = new TouchToneScrubber();
    const output: Uint8Array[] = [];
    for (let i = 0, n = 0; i < input.length; n++) {
      const end = i + [160, 320, 640][n % 3]!;
      output.push(...scrub.push(input.subarray(i, end)));
      i = end;
    }
    const pcm = join(output);
    expect(pcm.length).toBeGreaterThan(3283 * 2);
    expect(pcm.subarray(2003 * 2, 3283 * 2).some(Boolean)).toBe(false);
    expect(pcm.subarray(0, 800)).toEqual(input.subarray(0, 800));
  });

  it("blanks touch tones when the model asked for a PIN but no request is open, and refuses each press", () => {
    const {calls, refuse, pass} = scrubbing(true);
    const out = pass(dialed);
    // Three frames held for lookahead, with no key left anywhere in it.
    expect(out.byteLength).toBe(dialed.byteLength - 3 * 640);
    expect(anyKey(dialed)).toBe(true);
    expect(anyKey(out)).toBe(false);
    expect(new DtmfListener().push(out)).toEqual([]);
    // The hum around the keys passes untouched apart from the blanked frames.
    expect(out.subarray(0, 6 * 640)).toEqual(dialed.subarray(0, 6 * 640));
    expect(out.subarray(-640)).toEqual(dialed.subarray(-4 * 640, -3 * 640));
    // The 40 ms tap is too short to count as a press (but is still blanked); the other two are refused.
    expect(refuse).toHaveBeenCalledTimes(2);
    calls.close();
  });

  it("blanks touch tones after a call denied up front or cancelled, as with no call at all", async () => {
    const {calls, refuse, send, pass} = scrubbing(true);
    // A call with arguments is denied before any request opens (the env is never touched).
    calls.event(request("bad", {args: {amount: 5}}));
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.stringify(send.mock.calls[0])).toContain("denied");
    expect(calls.muted).toBe(false);
    expect(anyKey(pass(dialed))).toBe(false);
    expect(refuse).toHaveBeenCalledTimes(2);
    calls.close();
  });

  it("drops caller audio, tones included, while a request is open, and scrubs again once it is over", async () => {
    const {calls, pass} = scrubbing(true);
    calls.event(request("test"));
    expect(pass(dialed).byteLength).toBe(0);
    calls.event({toolCallCancellation: {ids: ["test"]}});
    // A handset ends the call on cancellation: nothing passes afterwards either.
    expect(pass(dialed).byteLength).toBe(0);
  });

  it("leaves touch tones alone on a call whose actions need no PIN", () => {
    const {calls, refuse, pass} = scrubbing(false);
    const out = pass(dialed);
    expect(out).toEqual(dialed);
    expect(refuse).not.toHaveBeenCalled();
    calls.digit("7");
    expect(refuse).not.toHaveBeenCalled();
    calls.close();
  });

  it("refuses rotary digits with no request open on a PIN call", () => {
    const {calls, refuse} = scrubbing(true);
    calls.digit("4");
    expect(refuse).toHaveBeenCalledOnce();
    calls.close();
    calls.digit("4");
    expect(refuse).toHaveBeenCalledOnce();
  });
});

describe("wrong PINs", () => {
  it("returns denied to the model after the third wrong PIN, asking for it twice more first", async () => {
    const invoke = vi.fn(async () => ({status: "denied"}));
    const send = vi.fn();
    const confirm = vi.fn(async (_request: {attempts: number}) => true);
    const calls = new CallActions({COMPANIONS: {getByName: () => ({invoke})}} as unknown as Env, "gemini", [action], {
      current: () => true, send, clear: vi.fn(), confirm, abortApproval: vi.fn(),
    });
    calls.event(request("test"));
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect.poll(() => confirm.mock.calls.length).toBe(attempt);
      await new Promise(resolve => setTimeout(resolve, 1));
      expect(confirm.mock.calls.at(-1)![0]).toMatchObject({attempts: attempt - 1});
      for (const digit of "99999") calls.digit(digit);
    }
    await expect.poll(() => send.mock.calls.length).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(send.mock.calls[0])).toContain("denied");
    expect(JSON.stringify(send.mock.calls)).not.toContain("99999");
    expect(calls.muted).toBe(false);
    calls.close();
  });

  it("locks protected requests across the household after five failed checks", async () => {
    const room = workerEnv.COMPANIONS.getByName("lockout-test");
    expect(await room.setPin("01467")).toBe(true);
    const results = [];
    for (let n = 0; n < 5; n++) results.push((await room.invoke("x.y", "Test", "99999")).status);
    expect(results).toEqual(["denied", "denied", "denied", "denied", "locked"]);
    // Even the right PIN is refused until the lock ends; a new PIN set by an operator clears it.
    expect((await room.invoke("x.y", "Test", "01467")).status).toBe("locked");
    expect(await room.setPin("01467")).toBe(true);
    expect((await room.invoke("x.y", "Test", "01467")).status).toBe("unavailable");
  });
});

describe("an action's own PIN", () => {
  const device = "d".repeat(32);
  const own = device + "." + "a".repeat(32);
  const other = device + "." + "b".repeat(32);

  // A paired, connected computer offering two protected actions, with the household PIN 01467.
  async function room(name: string) {
    const stub = workerEnv.COMPANIONS.getByName(name);
    await runInDurableObject(stub, async (instance: CompanionRoom, state) => {
      state.storage.kv.put("device:" + device, {name: "Desk", hash: "x"});
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], [device]);
      pair[1].serializeAttachment({servers: 1, failed: 0, tools: 2, actions: [
        {id: "a".repeat(32), label: "Open garage", requirePin: true}, {id: "b".repeat(32), label: "Read sample", requirePin: true},
        {id: "c".repeat(32), label: "Any caller", requirePin: false}]});
      expect(await instance.setPin("01467")).toBe(true);
    });
    return stub;
  }
  // Verification only: the action itself is never sent anywhere in these tests.
  const check = async (stub: ReturnType<typeof room> extends Promise<infer T> ? T : never, ref: string, pin: string) =>
    runInDurableObject(stub, (instance: CompanionRoom) => (instance as unknown as {verifyPin(p: string, r: string): Promise<{status: string}>}).verifyPin(pin, ref).then(r => r.status));

  it("accepts the action's own PIN and refuses the household PIN for it; other actions keep the household PIN", async () => {
    const stub = await room("own-pin");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    expect(await check(stub, own, "24680")).toBe("verified");
    expect(await check(stub, own, "01467")).toBe("denied");
    expect(await check(stub, other, "01467")).toBe("verified");
    expect(await check(stub, other, "24680")).toBe("denied");
    // Replacing the household PIN leaves the action's own PIN as it was.
    expect(await stub.setPin("13579")).toBe(true);
    expect(await check(stub, own, "24680")).toBe("verified");
    expect(await check(stub, other, "13579")).toBe("verified");
    // Clearing it returns the action to the household PIN.
    expect(await stub.setActionPin(own, null)).toBe("ok");
    expect(await check(stub, own, "13579")).toBe("verified");
    expect(await check(stub, own, "24680")).toBe("denied");
  });

  it("rejects household collisions in either direction, including concurrent updates", async () => {
    const stub = await room("own-pin-collision");
    expect(await stub.setActionPin(own, "01467")).toBe("invalid_pin");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    expect(await stub.setActionPin(other, "24680")).toBe("ok");
    expect(await stub.setPin("24680")).toBe(false);
    expect(await stub.setActionPin(other, null)).toBe("ok");
    expect(await check(stub, other, "01467")).toBe("verified");
    const [changed, result] = await Promise.all([stub.setPin("12345"), stub.setActionPin(own, "12345")]);
    expect([changed, result]).toEqual(changed ? [true, "invalid_pin"] : [false, "ok"]);
    expect(await check(stub, own, changed ? "24680" : "12345")).toBe("verified");
  });

  it("allows replacement at capacity and frees a slot on clear", async () => {
    const stub = await room("own-pin-capacity");
    await runInDurableObject(stub, (_: CompanionRoom, state) => {
      for (let i = 0; i < 31; i++) state.storage.kv.put("action-pin:" + device + "." + String(i).padStart(32, "0"), new ArrayBuffer(32));
    });
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    expect(await stub.setActionPin(other, "24680")).toBe("full");
    expect(await stub.setActionPin(own, "12345")).toBe("ok");
    expect(await stub.setActionPin(own, null)).toBe("ok");
    expect(await stub.setActionPin(other, "24680")).toBe("ok");
  });

  it.each(["install", "replace", "clear", "household"])("discards stale verification during %s", async change => {
    const stub = await room("own-pin-race-" + change);
    const hadOwn = change === "replace" || change === "clear";
    if (hadOwn) expect(await stub.setActionPin(own, "24680")).toBe("ok");
    await runInDurableObject(stub, async (instance: CompanionRoom, state) => {
      const verify = crypto.subtle.verify.bind(crypto.subtle);
      const spy = vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args);
        if (change === "household") expect(await instance.setPin("12345")).toBe(true);
        else expect(await instance.setActionPin(own, change === "clear" ? null : "12345")).toBe("ok");
        return valid;
      });
      const send = vi.spyOn(state.getWebSockets(device)[0]!, "send");
      try {
        expect(await instance.invoke(own, "Open garage", hadOwn ? "24680" : "01467")).toEqual({status:"unavailable"});
        expect(spy).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); send.mockRestore(); }
    });
  });

  it("keeps failures across unrelated successes and unavailable actions until the lock expires", async () => {
    const stub = await room("own-pin-interleaved");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    for (let i = 0; i < 4; i++) {
      expect(await check(stub, own, "99999")).toBe("denied");
      await runInDurableObject(stub, async (instance: CompanionRoom, state) => {
        const socket = state.getWebSockets(device)[0]!;
        const send = vi.spyOn(socket, "send").mockImplementationOnce(data => {
          const {request} = JSON.parse(String(data));
          instance.webSocketMessage(socket, JSON.stringify({type:"result", request, output:"done"}));
        });
        try {
          expect((await instance.invoke(other, "Read sample", "01467")).status).toBe("ok");
        } finally { send.mockRestore(); }
      });
      expect((await stub.invoke(own, "Changed label", "24680")).status).toBe("unavailable");
    }
    expect(await check(stub, own, "99999")).toBe("locked");
    await runInDurableObject(stub, async (instance: CompanionRoom, state) => {
      const until = state.storage.kv.get<{until:number}>("attempts")!.until;
      const time = vi.spyOn(Date, "now").mockReturnValue(until - 1);
      try {
        expect((await instance.invoke(other, "Changed label", "01467")).status).toBe("locked");
        time.mockReturnValue(until);
        expect((await instance.invoke(other, "Changed label", "01467")).status).toBe("unavailable");
        expect((await instance.invoke(own, "Open garage", "99999")).status).toBe("denied");
      } finally { time.mockRestore(); }
    });
  });

  it("ages individual failures out of the rolling window", async () => {
    const stub = await room("own-pin-rolling");
    await runInDurableObject(stub, async (instance: CompanionRoom) => {
      const start = Date.now();
      const time = vi.spyOn(Date, "now").mockReturnValue(start);
      const miss = async () => (await instance.invoke(own, "Open garage", "99999")).status;
      try {
        expect(await miss()).toBe("denied");
        time.mockReturnValue(start + 1);
        for (let i = 0; i < 3; i++) expect(await miss()).toBe("denied");
        time.mockReturnValue(start + 900_000);
        expect(await miss()).toBe("denied");
        expect(await miss()).toBe("locked");
      } finally { time.mockRestore(); }
    });
  });

  it("counts wrong PINs on both paths toward the one household lockout", async () => {
    const stub = await room("own-pin-lockout");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    const results = [];
    for (const [ref, pin] of [[own, "01467"], [other, "24680"], [own, "99999"], [other, "99999"], [own, "11111"]] as const) results.push(await check(stub, ref, pin));
    expect(results).toEqual(["denied", "denied", "denied", "denied", "locked"]);
    expect(await check(stub, own, "24680")).toBe("locked");
    expect(await check(stub, other, "01467")).toBe("locked");
    // Setting an action PIN is not a way out of the lockout.
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    expect(await check(stub, own, "24680")).toBe("locked");
  });

  it("goes through invoke: the household PIN is denied for an action with its own PIN", async () => {
    const stub = await room("own-pin-invoke");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    expect((await stub.invoke(own, "Open garage", "01467")).status).toBe("denied");
  });

  it("stores only an HMAC, only for an offered protected action, and drops the computer's PINs on unpairing", async () => {
    const stub = await room("own-pin-store");
    expect(await stub.setActionPin(own, "1234")).toBe("invalid_pin");
    expect(await stub.setActionPin(own, "123456")).toBe("invalid_pin");
    expect(await stub.setActionPin(device + "." + "c".repeat(32), "24680")).toBe("unavailable");
    expect(await stub.setActionPin(device + "." + "e".repeat(32), "24680")).toBe("unavailable");
    expect(await stub.setActionPin("f".repeat(32) + "." + "a".repeat(32), "24680")).toBe("unavailable");
    expect(await stub.setActionPin(own, "24680")).toBe("ok");
    const stored = await runInDurableObject(stub, (_: CompanionRoom, state) => Array.from(state.storage.kv.list({prefix: "action-pin:"})));
    expect(stored.map(([key]) => key)).toEqual(["action-pin:" + own]);
    expect(stored[0]![1]).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(stored[0]![1] as ArrayBuffer)).not.toContain("24680");
    const listed = JSON.stringify(await stub.listDevices());
    expect(listed).toContain("\"hasOwnPin\":true");
    expect(listed).not.toContain("24680");
    await stub.revoke(device);
    expect(await runInDurableObject(stub, (_: CompanionRoom, state) => Array.from(state.storage.kv.list({prefix: "action-pin:"})).length)).toBe(0);
  });

  it("needs the household PIN first", async () => {
    const stub = workerEnv.COMPANIONS.getByName("own-pin-no-household");
    await runInDurableObject(stub, (_: CompanionRoom, state) => { state.storage.kv.put("device:" + device, {name: "Desk", hash: "x"}); });
    expect(await stub.setActionPin(own, "24680")).toBe("no_household_pin");
  });
});
