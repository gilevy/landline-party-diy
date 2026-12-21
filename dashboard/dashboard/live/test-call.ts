import { TEST_CALL_LIMIT_MS, type TestCallEndReason, type TestCallEvent, type TestCallHandle, type TestCallStart } from "../src/port/types";

/**
 * The browser side of "Try it" (GET /v0/test-call on this page's own Worker). Protocol, as the Worker speaks it
 * (worker/docs/GEMINI-LIVE.md, "Dashboard test call"):
 * - this page sends one text frame `{ type: "start", prompt, language, greetFirst, provider, voice }`, then binary frames of 16 kHz
 *   mono PCM16 little-endian, 50 ms each;
 * - the Worker sends binary frames of 24 kHz mono PCM16 (the agent's voice), and text frames `ready`,
 *   `interrupted` (stop what is playing), `words` and `ended`.
 * Nothing is stored: no audio or words are kept past this call, and nothing is written to browser storage.
 */

export const UPLINK_RATE = 16_000;
export const DOWNLINK_RATE = 24_000;
/** 50 ms of 16 kHz audio per frame. */
export const UPLINK_FRAME_SAMPLES = 800;
const WORKER_REASONS = new Set<TestCallEndReason>([
  "busy",
  "signed_out",
  "hung_up",
  "time_limit",
  "provider_error",
  "opt_in_required",
  "not_configured",
  "rate_limited",
  "bad_request",
]);

/**
 * Downsamples float samples at `inputRate` to 16 kHz PCM16, averaging the input samples under each output sample
 * (a box filter, enough for speech). Carries the remainder from one block to the next.
 */
export class Downsampler {
  private readonly ratio: number;
  private carry = new Float32Array(0);
  private position = 0;
  private pending: number[] = [];

  constructor(inputRate: number, private readonly outputRate = UPLINK_RATE) {
    this.ratio = inputRate / outputRate;
  }

  /** Adds one block and returns every whole frame of `UPLINK_FRAME_SAMPLES` now ready, as little-endian bytes. */
  push(input: Float32Array): ArrayBuffer[] {
    const buffer = new Float32Array(this.carry.length + input.length);
    buffer.set(this.carry, 0);
    buffer.set(input, this.carry.length);
    let position = this.position;
    while (position + this.ratio <= buffer.length) {
      const from = Math.floor(position);
      const to = Math.max(from + 1, Math.floor(position + this.ratio));
      let sum = 0;
      for (let index = from; index < to; index += 1) sum += buffer[index] ?? 0;
      this.pending.push(sum / (to - from));
      position += this.ratio;
    }
    const keep = Math.min(Math.floor(position), buffer.length);
    this.carry = buffer.slice(keep);
    this.position = position - keep;
    const frames: ArrayBuffer[] = [];
    while (this.pending.length >= UPLINK_FRAME_SAMPLES) {
      frames.push(toPcm16(this.pending.splice(0, UPLINK_FRAME_SAMPLES)));
    }
    return frames;
  }
}

/** Float samples in -1..1 to PCM16 little-endian. */
export function toPcm16(samples: ArrayLike<number>): ArrayBuffer {
  const out = new ArrayBuffer(samples.length * 2);
  const view = new DataView(out);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return out;
}

/** PCM16 little-endian to float samples. A trailing odd byte is ignored. */
export function fromPcm16(bytes: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(bytes);
  const out = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let index = 0; index < out.length; index += 1) out[index] = view.getInt16(index * 2, true) / 0x8000;
  return out;
}

/** The Worker's text frame, read. Unknown frames are null and ignored. */
export function readWorkerFrame(text: string): TestCallEvent | { type: "interrupted" } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const frame = parsed as Record<string, unknown>;
  if (frame.type === "approval" && typeof frame.request === "string" && typeof frame.label === "string" && typeof frame.attempts === "number") {
    return {type:"approval", request:frame.request, label:frame.label, attempts:frame.attempts};
  }
  if (frame.type === "approval_end" || frame.type === "actions_unavailable") return {type: frame.type};
  if (frame.type === "ready") return { type: "ready" };
  if (frame.type === "interrupted") return { type: "interrupted" };
  if (frame.type === "words" && (frame.who === "caller" || frame.who === "agent") && typeof frame.text === "string") {
    return { type: "words", who: frame.who, text: frame.text };
  }
  if (frame.type === "ended") {
    const reason = typeof frame.reason === "string" && WORKER_REASONS.has(frame.reason as TestCallEndReason) ? (frame.reason as TestCallEndReason) : "provider_error";
    return { type: "ended", reason };
  }
  return null;
}

export function testCallUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/v0/test-call`;
}

/** Starts one test call. Every change reaches `onEvent`, and `ended` comes exactly once, last. */
export function startBrowserTestCall(input: TestCallStart, onEvent: (event: TestCallEvent) => void): TestCallHandle {
  let ended = false;
  let ready = false;
  let approving = false;
  let socket: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let clock: ReturnType<typeof setInterval> | null = null;
  let startedAt = 0;
  let playAt = 0;
  const playing = new Set<AudioBufferSourceNode>();

  function stopPlayback() {
    for (const source of playing) {
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
    }
    playing.clear();
    playAt = 0;
  }

  function finish(reason: TestCallEndReason) {
    if (ended) return;
    ended = true;
    if (clock !== null) clearInterval(clock);
    stopPlayback();
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    void context?.close().catch(() => undefined);
    context = null;
    if (socket && socket.readyState <= WebSocket.OPEN) {
      try {
        socket.close(1000, "hang up");
      } catch {
        // Already closing.
      }
    }
    socket = null;
    onEvent({ type: "ended", reason });
  }

  function play(bytes: ArrayBuffer) {
    if (!context || ended) return;
    const samples = fromPcm16(bytes);
    if (samples.length === 0) return;
    const buffer = context.createBuffer(1, samples.length, DOWNLINK_RATE);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    // A short lead so pieces that arrive a little late still join up without a gap.
    playAt = Math.max(playAt, context.currentTime + 0.05);
    source.start(playAt);
    playAt += buffer.duration;
    playing.add(source);
    source.onended = () => playing.delete(source);
  }

  /**
   * Sets up the microphone and audio, then connects. The owner can hang up at any await below, which runs `finish`
   * (it stops the tracks and closes the context), so every await is followed by an `ended` check and nothing after
   * it touches a closed context.
   */
  async function begin() {
    onEvent({ type: "connecting" });
    let microphoneStream: MediaStream;
    try {
      microphoneStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (error) {
      const name = (error as { name?: unknown }).name;
      finish(name === "NotAllowedError" || name === "SecurityError" ? "microphone_denied" : "microphone_unavailable");
      return;
    }
    if (ended) {
      for (const track of microphoneStream.getTracks()) track.stop();
      return;
    }
    stream = microphoneStream;
    const audio = new AudioContext();
    context = audio;
    await audio.resume().catch(() => undefined);
    if (ended) return;
    const downsampler = new Downsampler(audio.sampleRate);
    const sendBlock = (block: Float32Array) => {
      if (!ready || approving || ended || !socket || socket.readyState !== WebSocket.OPEN) return;
      for (const frame of downsampler.push(block)) socket.send(frame);
    };
    const microphone = audio.createMediaStreamSource(microphoneStream);
    // The tap feeds a muted gain, so the owner does not hear themselves.
    const mute = audio.createGain();
    mute.gain.value = 0;
    mute.connect(audio.destination);
    let worklet = true;
    try {
      await audio.audioWorklet.addModule(new URL("./test-call-worklet.js", import.meta.url));
    } catch {
      worklet = false;
    }
    if (ended) return;
    if (worklet) {
      const tap = new AudioWorkletNode(audio, "yy-test-call-capture");
      tap.port.onmessage = (event: MessageEvent<Float32Array>) => sendBlock(event.data);
      microphone.connect(tap);
      tap.connect(mute);
    } else {
      // No AudioWorklet here (or it could not load): the older processor node does the same job on the page.
      const tap = audio.createScriptProcessor(4096, 1, 1);
      tap.onaudioprocess = (event) => sendBlock(event.inputBuffer.getChannelData(0));
      microphone.connect(tap);
      tap.connect(mute);
    }

    const ws = new WebSocket(testCallUrl(window.location));
    socket = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "start", prompt: input.prompt, language: input.language, greetFirst: input.greetFirst, provider: input.provider, voice: input.voice, companionActions: input.companionActions }));
      startedAt = Date.now();
      clock = setInterval(() => {
        const elapsedMs = Date.now() - startedAt;
        onEvent({ type: "tick", elapsedMs });
        // The Worker ends the call at the limit. If its word is lost, this page stops a little after.
        if (elapsedMs > TEST_CALL_LIMIT_MS + 5_000) finish("time_limit");
      }, 250);
    };
    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (ended) return;
      if (event.data instanceof ArrayBuffer) {
        if (ready) play(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      const frame = readWorkerFrame(event.data);
      if (!frame) return;
      if (frame.type === "approval") { approving = true; stopPlayback(); }
      if (frame.type === "approval_end") approving = false;
      if (frame.type === "ready") {
        ready = true;
        onEvent(frame);
      } else if (frame.type === "interrupted") stopPlayback();
      else if (frame.type === "ended") finish(frame.reason);
      else onEvent(frame);
    };
    ws.onclose = () => finish(startedAt === 0 ? "connect_failed" : ready ? "connection_lost" : "connect_failed");
    ws.onerror = () => {
      // The close that follows says how it ended.
    };
  }

  void begin().catch(() => finish("microphone_unavailable"));
  return {
    approve(request, pin) {
      if (approving && !ended && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:"approve", request, pin}));
    },
    hangUp() {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: "stop" }));
        } catch {
          // Closing anyway.
        }
      }
      finish("hung_up");
    },
  };
}
