import type { CallDetailResult, CallLogEntry, CallSummary, DashboardPort, ReadResult } from "@/port/types";

/**
 * Preview only (`?yyCalls=1`): a few made-up calls on the first phone, so the sample preview can show the call log
 * with recorded and unrecorded rows, the player and a transcript. Nothing here is a real call, a real person or real
 * audio: the transcript lines are invented and the audio is silence made in the browser. Downloads and deletes are
 * refused, since the sample stores nothing.
 */
export function withSampleCalls<T extends DashboardPort>(adapter: T): DashboardPort {
  const now = Date.now();
  const minute = 60_000;
  const day = 24 * 60 * minute;
  const at = (daysBack: number, hour: number, min: number) => {
    const date = new Date(now - daysBack * day);
    date.setHours(hour, min, 0, 0);
    return date.getTime();
  };
  const call = (n: number, startedAt: number, seconds: number, rest: Partial<CallLogEntry>): CallLogEntry => ({
    callId: `call_${String(n).repeat(32)}`,
    startedAt,
    endedAt: startedAt + seconds * 1000,
    durationMs: seconds * 1000,
    direction: "out",
    kind: "ai",
    otherParty: "AI",
    outcome: "answered",
    recording: false,
    notSaved: false,
    ...rest,
  });
  const log: CallLogEntry[] = [
    call(1, at(0, 12, 14), 94, { recording: true }),
    call(2, at(0, 12, 1), 85, { recording: true }),
    call(3, at(0, 11, 40), 30, { kind: "in_network", direction: "in", otherParty: "Front Room", outcome: "missed" }),
    call(4, at(1, 16, 50), 178, { recording: true }),
    call(5, at(2, 16, 27), 34, {}),
    call(6, at(2, 9, 5), 12, { notSaved: true }),
  ];
  const recordings: CallSummary[] = log
    .filter((item) => item.recording)
    .map((item) => ({ callId: item.callId, startedAt: item.startedAt, durationMs: item.durationMs, expiresAt: item.endedAt + 30 * day }));
  const lines = [
    { speaker: "agent" as const, text: "Hello, this is the sample desk. How is your evening going?", startMs: 1_000 },
    { speaker: "caller" as const, text: "Pretty good, thanks.", startMs: 11_000 },
    { speaker: "agent" as const, text: "Out of ten, where does tonight land?", startMs: 12_000 },
    { speaker: "caller" as const, text: "An eight.", startMs: 17_000 },
    { speaker: "agent" as const, text: "Noted. What was the best part?", startMs: 18_000 },
  ];
  let silence: string | null = null;
  const firstKit = async (result: ReadResult): Promise<ReadResult> => {
    if (!result.ok) return result;
    const kits = result.snapshot.kits.map((kit, n) => (n === 0 ? { ...kit, capture: { enabled: true, storesCalls: true } } : kit));
    return { ...result, snapshot: { ...result.snapshot, kits } };
  };
  const wrapper: DashboardPort = Object.create(adapter);
  return Object.assign(wrapper, {
    read: async (options?: { keepShownDraft?: boolean }) => firstKit(await adapter.read(options)),
    listCallLog: async (kitId: string) => {
      const result = await adapter.read();
      const first = result.ok ? result.snapshot.kits[0]?.kitId : undefined;
      return { ok: true as const, calls: kitId === first ? log : [], nextCursor: null };
    },
    listCalls: async (kitId: string) => {
      const result = await adapter.read();
      const first = result.ok ? result.snapshot.kits[0]?.kitId : undefined;
      return { ok: true as const, recording: true, calls: kitId === first ? recordings : [] };
    },
    readCall: async (callId: string): Promise<CallDetailResult> => {
      const found = recordings.find((item) => item.callId === callId);
      if (!found) return { ok: false, gone: true, message: "Nothing to play in this sample." };
      return { ok: true, call: { ...found, transcript: { turns: lines, truncated: false, source: "post_call" } } };
    },
    readCallWaveform: async () => ({
      ok: true as const,
      bars: Array.from({ length: 100 }, (_, n) => 30 + Math.round(Math.abs(Math.sin(n * 0.7)) * 60)),
    }),
    callAudioUrl: () => {
      silence ??= URL.createObjectURL(silentWav(2));
      return silence;
    },
    downloadCall: async () => ({ ok: false as const, message: "The sample has no files to download." }),
    downloadCalls: async () => ({ ok: false as const, message: "The sample has no files to download." }),
    deleteCall: async () => ({ ok: false as const, message: "The sample keeps its made-up calls. Nothing was deleted." }),
  });
}

/** `seconds` of 8 kHz mono silence as a WAV file. */
function silentWav(seconds: number): Blob {
  const samples = 8000 * seconds;
  const view = new DataView(new ArrayBuffer(44 + samples));
  const text = (offset: number, value: string) => [...value].forEach((char, n) => view.setUint8(offset + n, char.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, "data");
  view.setUint32(40, samples, true);
  for (let n = 0; n < samples; n += 1) view.setUint8(44 + n, 128);
  return new Blob([view.buffer], { type: "audio/wav" });
}
