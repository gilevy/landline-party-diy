import type { CallDownloadResult, CallListResult, CallLogEntry, CallLogResult, CallSummary, DashboardPort, DashboardSnapshot, KitRow } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { snapshotPort } from "./support";

export const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 17, 16, 12);

export async function sampleSnapshot(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

/** One call log row: an answered AI call by default, with no recording. */
export function entry(overrides: Partial<CallLogEntry> = {}): CallLogEntry {
  return {
    callId: "call_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    startedAt: Date.UTC(2026, 10, 18, 15, 4),
    endedAt: Date.UTC(2026, 10, 18, 15, 6),
    durationMs: 125_000,
    direction: "out",
    kind: "ai",
    otherParty: "AI",
    outcome: "answered",
    recording: false,
    ...overrides,
  };
}

/** `count` recorded calls, an hour apart, newest first: the stored recordings and the matching call log rows. */
export function summaries(count: number): CallSummary[] {
  return Array.from({ length: count }, (_, n) => ({
    callId: `call_${String(n).padStart(4, "0")}`,
    startedAt: START - n * 60 * 60 * 1000,
    durationMs: 160_000,
    expiresAt: START + 30 * DAY,
  }));
}

export function logFor(recordings: CallSummary[]): CallLogEntry[] {
  return recordings.map((call) =>
    entry({ callId: call.callId, startedAt: call.startedAt, endedAt: call.startedAt + (call.durationMs ?? 0), durationMs: call.durationMs, recording: true }),
  );
}

/**
 * A port whose first phone has the given recording switch, the given call log, and the given stored recordings.
 * With no `log`, the log is one row per recording. `recording` false is a Worker that reports the switch off and
 * lists no recordings.
 */
export async function phonePort(
  capture: KitRow["capture"],
  recordings: CallSummary[],
  options: { recording?: boolean; log?: CallLogEntry[] } = {},
) {
  const recording = options.recording ?? true;
  const log = options.log ?? logFor(recordings);
  const snapshot = await sampleSnapshot();
  const asked = { list: [] as string[], log: [] as { kitId: string; cursor: string | null | undefined }[], one: [] as string[], many: [] as string[][] };
  const released: string[] = [];
  const zip = (name: string): CallDownloadResult => ({ ok: true, file: new Blob(["PK"], { type: "application/zip" }), filename: name });
  const port = {
    ...snapshotPort({ ...snapshot, kits: snapshot.kits.map((kit, n) => (n === 0 ? { ...kit, capture } : kit)) }),
    ...(capture ? { setCapture: async () => ({ ok: true as const, enabled: capture.enabled, message: "Saved." }) } : {}),
    listCallLog: async (kitId: string, cursor?: string | null): Promise<CallLogResult> => {
      asked.log.push({ kitId, cursor });
      return { ok: true, calls: log, nextCursor: null };
    },
    listCalls: async (kitId: string): Promise<CallListResult> => {
      asked.list.push(kitId);
      return { ok: true, recording, calls: recording ? recordings : [] };
    },
    downloadCall: async (callId: string) => {
      asked.one.push(callId);
      return zip(`${callId}.zip`);
    },
    downloadCalls: async (callIds: string[]) => {
      asked.many.push(callIds);
      return zip("recordings-2026-11-17.zip");
    },
    releaseDownload: (url: string) => {
      released.push(url);
    },
  } satisfies DashboardPort;
  const kitId = snapshot.kits[0]!.kitId;
  return { port: port as DashboardPort & typeof port, asked, released, kitId, path: `/phones/${kitId}` };
}
