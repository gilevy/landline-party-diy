/**
 * Host rule for outstanding ping nonces. A rate_limited reply names one nonce and retires only that nonce.
 * A lost pong or lost refusal expires on a bounded timer. Neither path needs a physical hook-down.
 * This is protocol boundedness, not a ring or recording policy.
 */
export const PING_NONCE_LIMIT = 8;
export const PING_REPLY_TTL_MS = 2_000;

export interface OutstandingPing {
  nonce: string;
  connectionId: string;
  socketEpoch: number;
  serverEpoch: number;
  sentAt: number;
}

export interface PingTable {
  pending: OutstandingPing[];
  mediaSeq: number;
  sessionId: string | null;
  closedGeneration: number;
}

export interface PingReply {
  kind: "pong" | "rate_limited" | "error";
  nonce: string;
  connectionId: string;
  socketEpoch: number;
  serverEpoch: number;
}

export function emptyPingTable(): PingTable {
  return { pending: [], mediaSeq: 0, sessionId: null, closedGeneration: 0 };
}

export function expirePings(table: PingTable, now: number): PingTable {
  return {
    ...table,
    pending: table.pending.filter((item) => now - item.sentAt < PING_REPLY_TTL_MS),
  };
}

/** Returns the same table when the bounded table is full. It does not clear the call or other nonces. */
export function trackPing(table: PingTable, ping: OutstandingPing, now: number): { accepted: boolean; table: PingTable } {
  const current = expirePings(table, now);
  if (current.pending.length >= PING_NONCE_LIMIT) return { accepted: false, table: current };
  return { accepted: true, table: { ...current, pending: [...current.pending, ping] } };
}

/** A matching pong, rate_limited, or error retires only that nonce. A duplicate or stale reply changes nothing. */
export function retirePing(table: PingTable, reply: PingReply): { retired: boolean; table: PingTable } {
  const index = table.pending.findIndex(
    (item) =>
      item.nonce === reply.nonce &&
      item.connectionId === reply.connectionId &&
      item.socketEpoch === reply.socketEpoch &&
      item.serverEpoch === reply.serverEpoch,
  );
  if (index < 0) return { retired: false, table: { ...table, pending: table.pending.slice() } };
  const pending = table.pending.slice();
  pending.splice(index, 1);
  return { retired: true, table: { ...table, pending } };
}
