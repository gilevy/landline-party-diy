import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useDashboard } from "@/load-context";
import type { CallLogEntry, DashboardPort, DashboardSnapshot, KitRow } from "@/port/types";
import { dayLabel, formatTime, kindLabel, outcomeLabel } from "./call-log";
import { clock } from "./call-player";

/** How many calls the home page lists, newest first, across every phone. */
export const RECENT_CALLS_SHOWN = 6;

/** The least time between two reads of the call logs while the home page stays open. */
export const RECENT_CALLS_REFRESH_MS = 30_000;

/** Most call-log pages read for one phone to count today's calls. Past this, the count shows "N+". */
export const TODAY_PAGE_LIMIT = 10;

export interface RecentCall extends CallLogEntry {
  kitId: string;
  phoneName: string;
}

/** What the home page knows about calls: `null` when this dashboard cannot list calls at all. */
export type RecentCallsState =
  | null
  | { status: "loading" }
  | {
      status: "ready";
      /** Newest first, across every phone whose log could be read. */
      calls: RecentCall[];
      /** Phones whose call log could not be read. Their calls are missing from everything above. */
      failedKitIds: Set<string>;
      todayCount: number;
      /** True when a phone had more of today's calls than the pages read. The count is then a minimum. */
      todayCapped: boolean;
    };

export function startOfToday(now = Date.now()): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

type KitCalls = { ok: true; calls: CallLogEntry[]; capped: boolean } | { ok: false };

/** One phone's calls: the first page, then more pages only while they still reach into today. */
async function readKitCalls(listCallLog: NonNullable<DashboardPort["listCallLog"]>, kitId: string, today: number): Promise<KitCalls> {
  const calls: CallLogEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < TODAY_PAGE_LIMIT; page += 1) {
    let result;
    try {
      result = await listCallLog(kitId, cursor);
    } catch {
      return { ok: false };
    }
    // A later page that fails still leaves the earlier pages; the count is then a minimum.
    if (!result.ok) return page === 0 ? { ok: false } : { ok: true, calls, capped: true };
    calls.push(...result.calls);
    cursor = result.nextCursor;
    const oldest = result.calls.at(-1);
    if (cursor === null || !oldest || oldest.startedAt < today) return { ok: true, calls, capped: false };
  }
  return { ok: true, calls, capped: true };
}

/**
 * The newest calls across every phone, for the home page. It reads each phone's call log (the read the phone pages
 * already use) when the page opens and when the list of phones changes. It reads again when the dashboard itself
 * re-reads (the live entry's poller), at most once every 30 seconds, so a call that just ended shows up.
 * A phone whose log cannot be read is reported as failed, never as a phone with no calls.
 */
export function useRecentCalls(kits: KitRow[]): RecentCallsState {
  const { port, load } = useDashboard();
  const canList = typeof port.listCallLog === "function";
  const lastRead = useRef(0);
  /** The read still waiting on the Worker, or 0. A refresh then waits for it instead of throwing it away. */
  const reading = useRef(0);
  const readCount = useRef(0);
  const kitKey = kits.map((kit) => `${kit.kitId}:${kit.displayName}`).join("|");
  const [state, setState] = useState<RecentCallsState>(canList ? { status: "loading" } : null);
  const [tick, setTick] = useState(0);

  // A fresh snapshot is the dashboard's own refresh. Follow it, but not more often than every 30 seconds.
  useEffect(() => {
    if (!canList || load.status !== "ready" || lastRead.current === 0 || reading.current !== 0) return;
    if (Date.now() - lastRead.current >= RECENT_CALLS_REFRESH_MS) setTick((value) => value + 1);
  }, [canList, load]);

  useEffect(() => {
    const listCallLog = port.listCallLog?.bind(port);
    if (!listCallLog) {
      setState(null);
      return;
    }
    let alive = true;
    lastRead.current = Date.now();
    readCount.current += 1;
    const read = readCount.current;
    reading.current = read;
    const today = startOfToday();
    void Promise.all(kits.map(async (kit) => ({ kit, result: await readKitCalls(listCallLog, kit.kitId, today) }))).then((reads) => {
      if (reading.current === read) reading.current = 0;
      if (!alive) return;
      const calls: RecentCall[] = [];
      const failedKitIds = new Set<string>();
      let todayCapped = false;
      for (const { kit, result } of reads) {
        if (!result.ok) {
          failedKitIds.add(kit.kitId);
          continue;
        }
        if (result.capped) todayCapped = true;
        for (const call of result.calls) calls.push({ ...call, kitId: kit.kitId, phoneName: kit.displayName });
      }
      calls.sort((a, b) => b.startedAt - a.startedAt);
      const todayCount = calls.filter((call) => call.startedAt >= today).length;
      setState({ status: "ready", calls, failedKitIds, todayCount, todayCapped });
    });
    return () => {
      alive = false;
    };
    // kitKey stands for `kits`: a new array with the same phones does not read again. `tick` follows the dashboard's refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kitKey, port, tick]);

  return state;
}

/** The row of numbers at the top of the home page. */
export function StatTiles({ snapshot, online, calls }: { snapshot: DashboardSnapshot; online: number; calls: RecentCallsState }) {
  const total = snapshot.kits.length;
  const recording = snapshot.kits.filter((kit) => kit.capture?.enabled === true).length;
  const ai = snapshot.kits.filter((kit) => kit.ai?.optedIn === true).length;
  const failed = calls?.status === "ready" ? calls.failedKitIds.size : 0;
  const allFailed = calls?.status === "ready" && total > 0 && failed === total;
  const callsTile =
    calls === null
      ? { value: "—", note: "Not available here" }
      : calls.status === "loading"
        ? { value: "—", note: "Loading…" }
        : allFailed
          ? { value: "—", note: "Couldn't load calls" }
          : {
              value: `${calls.todayCount}${calls.todayCapped || failed > 0 ? "+" : ""}`,
              note:
                failed > 0
                  ? `Missing ${failed} ${failed === 1 ? "phone" : "phones"} that couldn't load`
                  : "Across all phones",
            };
  const tiles: { label: string; value: string; note: string }[] = [
    { label: "Phones online", value: `${online} of ${total}`, note: online === total ? "All connected" : `${total - online} not connected` },
    { label: "Calls today", ...callsTile },
    { label: "Recording on", value: `${recording} of ${total}`, note: "Phones that keep calls" },
    { label: "AI calls on", value: `${ai} of ${total}`, note: "Phones that can talk to an AI" },
  ];
  return (
    <section className="stat-tiles" aria-label="At a glance">
      {tiles.map((tile) => (
        <div key={tile.label} className="stat-tile">
          <p className="stat-label">{tile.label}</p>
          <p className="stat-value">{tile.value}</p>
          <p className="stat-note">{tile.note}</p>
        </div>
      ))}
    </section>
  );
}

/** The newest calls across every phone. Each row opens that phone's call log. */
export function RecentCalls({ calls, kits }: { calls: RecentCallsState; kits: KitRow[] }) {
  if (calls === null) return null;
  const failedNames =
    calls.status === "ready" ? kits.filter((kit) => calls.failedKitIds.has(kit.kitId)).map((kit) => kit.displayName) : [];
  const shown = calls.status === "ready" ? calls.calls.slice(0, RECENT_CALLS_SHOWN) : [];
  return (
    <section className="panel recent-calls" aria-labelledby="recent-calls-title">
      <div className="panel-head">
        <h2 id="recent-calls-title">Recent calls</h2>
      </div>
      {calls.status === "loading" ? (
        <p className="panel-empty" role="status">
          Loading calls…
        </p>
      ) : (
        <>
          {failedNames.length > 0 ? (
            <p className="panel-warning" role="status">
              Couldn&apos;t load calls for {failedNames.join(", ")}. Open the phone to try again.
            </p>
          ) : null}
          {shown.length === 0 ? (
            failedNames.length === kits.length ? null : (
              <p className="panel-empty">No calls yet. Calls show up here after someone uses a phone.</p>
            )
          ) : (
            <ul className="recent-list">
              {shown.map((call) => (
                <li key={`${call.kitId}:${call.callId}`}>
                  <Link className="recent-row" to={`/phones/${call.kitId}`}>
                    <span className="recent-when">
                      <strong>{formatTime(call.startedAt)}</strong>
                      <span>{dayLabel(call.startedAt)}</span>
                    </span>
                    <span className="recent-phone">{call.phoneName}</span>
                    <span className="recent-what">
                      {outcomeLabel(call.outcome)} · {kindLabel(call.kind)}
                    </span>
                    <span className="recent-length">{call.durationMs === null ? "—" : clock(call.durationMs / 1000)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
