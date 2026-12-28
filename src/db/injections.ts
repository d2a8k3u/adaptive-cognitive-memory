import type { Db } from "./database";
import { refreshImportance } from "./lifecycle";
import type { StateStore } from "./transitions";

export interface InjectionRecord {
  readonly sessionId: string;
  readonly event: string;
  readonly at: string;
  readonly memoryIds: readonly string[];
  readonly anchors?: ReadonlyMap<string, string>;
}

export interface SessionMoment {
  readonly sessionId: string;
  readonly now: string;
}

export function sessionInjectedIds(db: Db, sessionId: string): Set<string> {
  const rows = db
    .prepare("SELECT DISTINCT memory_id AS id FROM injections WHERE session_id = ?")
    .all(sessionId) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

const SINCE_LATEST_START = `at >= COALESCE(
  (SELECT max(at) FROM injections WHERE session_id = @sessionId AND event = 'SessionStart'), '')`;

const NEWEST_TOOL_CALL_AT = `(SELECT at FROM recall_events
  WHERE session_id = @sessionId AND event = 'PreToolUse' ORDER BY id DESC LIMIT 1)`;

export function idsShownSinceStart(db: Db, { sessionId, now }: SessionMoment): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT memory_id AS id FROM injections
       WHERE session_id = @sessionId AND ${SINCE_LATEST_START}
         AND (event <> 'SessionStart' OR at = @now)`,
    )
    .all({ sessionId, now }) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

export function idsShownForFailure(db: Db, { sessionId, now }: SessionMoment): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT memory_id AS id FROM injections
       WHERE session_id = @sessionId AND (
         (event = 'PreToolUse' AND (at = @now OR at >= ${NEWEST_TOOL_CALL_AT}))
         OR (event = 'PostToolUseFailure' AND ${SINCE_LATEST_START}))`,
    )
    .all({ sessionId, now }) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

export function recentInjectionEventTimes(db: Db, limit: number): string[] {
  const rows = db
    .prepare("SELECT DISTINCT at, session_id, event FROM injections ORDER BY at DESC LIMIT ?")
    .all(limit) as { at: string }[];
  return rows.map((row) => row.at);
}

export function recordReceipt(store: StateStore, sessionId: string, at: string): void {
  const { db } = store;
  db.transaction(() => {
    const firstReceipt =
      db
        .prepare("INSERT OR IGNORE INTO receipt_sessions (session_id, first_at) VALUES (?, ?)")
        .run(sessionId, at).changes === 1;
    if (firstReceipt) {
      refreshImportance(db, [...sessionInjectedIds(db, sessionId)]);
    }
  }).immediate();
}

export function recordInjections(store: StateStore, record: InjectionRecord): void {
  const { db } = store;
  if (record.memoryIds.length === 0) {
    return;
  }
  const insert = db.prepare(
    "INSERT INTO injections (session_id, memory_id, event, at, anchor) VALUES (?, ?, ?, ?, ?)",
  );
  const countFirstInjection = db.prepare(
    "UPDATE memories SET injection_count = injection_count + 1, last_injected_at = ? WHERE id = ?",
  );
  const stampReinjection = db.prepare("UPDATE memories SET last_injected_at = ? WHERE id = ?");
  db.transaction(() => {
    const earlier = sessionInjectedIds(db, record.sessionId);
    const firstInSession = record.memoryIds.filter((memoryId) => !earlier.has(memoryId));
    for (const memoryId of record.memoryIds) {
      const anchor = record.anchors?.get(memoryId) ?? null;
      insert.run(record.sessionId, memoryId, record.event, record.at, anchor);
      const stamp = earlier.has(memoryId) ? stampReinjection : countFirstInjection;
      stamp.run(record.at, memoryId);
    }
    refreshImportance(db, firstInSession);
  }).immediate();
}
