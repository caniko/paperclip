// Diagnostic only. Scope by DB and consult only after filtering the live queue
// for the Board reader. Never persist an exception message or stale authority.
import type { Db } from "@paperclipai/db";

const recentlyDeclined = new WeakMap<Db, Map<string, { reason: string; until: number }>>();

export function recordQueueRefusal(db: Db, runId: string, reason: string) {
  const rows = recentlyDeclined.get(db) ?? new Map();
  rows.delete(runId);
  if (rows.size >= 4096) rows.delete(rows.keys().next().value);
  rows.set(runId, { reason, until: Date.now() + 90_000 });
  recentlyDeclined.set(db, rows);
}

export function readQueueRefusal(db: Db, runId: string, now: number) {
  const row = recentlyDeclined.get(db)?.get(runId);
  return row && now < row.until ? row.reason : null;
}
