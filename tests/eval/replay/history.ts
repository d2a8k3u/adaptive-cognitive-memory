import type Database from "better-sqlite3";
import type { Db, OpenedDb } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import type { FeedbackVerdict } from "../../../src/lifecycle";
import type { MemoryState } from "../../../src/policy";
import type { Engine } from "./engine";

interface StoredMemory {
  readonly id: string;
  readonly createdAt: string;
  readonly state: MemoryState;
}

interface StoredTransition {
  readonly memoryId: string;
  readonly fromState: MemoryState;
  readonly toState: MemoryState;
  readonly at: string;
}

interface StoredInjection {
  readonly sessionId: string;
  readonly memoryId: string;
  readonly event: RecallEventName;
  readonly at: string;
}

interface StoredVerdict {
  readonly sessionId: string;
  readonly memoryId: string;
  readonly verdict: FeedbackVerdict;
  readonly at: string;
}

interface StoredReceipt {
  readonly sessionId: string;
  readonly at: string;
}

interface StoredRecallEvent {
  readonly sessionId: string | null;
  readonly event: RecallEventName;
  readonly at: string;
}

export interface StoreHistory {
  readonly memories: readonly StoredMemory[];
  readonly transitions: readonly StoredTransition[];
  readonly injections: readonly StoredInjection[];
  readonly verdicts: readonly StoredVerdict[];
  readonly receipts: readonly StoredReceipt[];
  readonly recallEvents: readonly StoredRecallEvent[];
}

export interface RecordedInjections {
  readonly sessionId: string;
  readonly event: RecallEventName;
  readonly at: string;
  readonly memoryIds: readonly string[];
}

interface StateOp {
  readonly kind: "state";
  readonly at: string;
  readonly memoryId: string;
  readonly state: MemoryState;
}

interface VerdictOp extends StoredVerdict {
  readonly kind: "verdict";
}

export type StoreOp =
  | StateOp
  | {
      readonly kind: "injections";
      readonly at: string;
      readonly sessionId: string;
      readonly event: string;
      readonly memoryIds: readonly string[];
    }
  | VerdictOp
  | { readonly kind: "receipt"; readonly at: string; readonly sessionId: string };

type Statement = Database.Statement<unknown[]>;

const UNBORN_STATE: MemoryState = "revoked";
const DATED_TABLES = [
  { table: "injections", time: "at" },
  { table: "verdicts", time: "at" },
  { table: "receipt_sessions", time: "first_at" },
] as const;
const SIDE_TABLES = [
  "failure_recalls",
  "command_failures",
  "session_signals",
  "recall_events",
] as const;
const MUTES_TABLE = "muted_anchors";
const TRIGGERS_RESTARTED_COLUMN = "triggers_restarted_at";
const COUNT_VERDICT_SQL: Readonly<Record<FeedbackVerdict, string | undefined>> = {
  used: "UPDATE memories SET used_count = used_count + 1 WHERE id = ?",
  wrong: "UPDATE memories SET wrong_count = wrong_count + 1 WHERE id = ?",
  not_applicable: undefined,
};

const preparedStatements = new WeakMap<Db, Map<string, Statement>>();

function prepared(db: Db, sql: string): Statement {
  const statements = preparedStatements.get(db) ?? new Map<string, Statement>();
  preparedStatements.set(db, statements);
  const statement = statements.get(sql) ?? db.prepare(sql);
  statements.set(sql, statement);
  return statement;
}

export function readHistory(db: Db): StoreHistory {
  const rows = <T>(sql: string) => db.prepare(sql).all() as T[];
  return {
    memories: rows<StoredMemory>(
      "SELECT id, created_at AS createdAt, state FROM memories ORDER BY rowid",
    ),
    transitions: rows<StoredTransition>(
      `SELECT memory_id AS memoryId, from_state AS fromState, to_state AS toState, at
       FROM transitions ORDER BY at, rowid`,
    ),
    injections: rows<StoredInjection>(
      `SELECT session_id AS sessionId, memory_id AS memoryId, event, at
       FROM injections ORDER BY at, rowid`,
    ),
    verdicts: rows<StoredVerdict>(
      `SELECT session_id AS sessionId, memory_id AS memoryId, verdict, at
       FROM verdicts ORDER BY at, rowid`,
    ),
    receipts: rows<StoredReceipt>(
      "SELECT session_id AS sessionId, first_at AS at FROM receipt_sessions ORDER BY at, rowid",
    ),
    recallEvents: rows<StoredRecallEvent>(
      "SELECT session_id AS sessionId, event, at FROM recall_events ORDER BY at, id",
    ),
  };
}

export function snapshotEnd(history: StoreHistory): string | undefined {
  return [history.injections, history.recallEvents, history.verdicts]
    .flat()
    .reduce<string | undefined>(
      (newest, { at }) => (newest === undefined || at > newest ? at : newest),
      undefined,
    );
}

export function recordedInjections(history: StoreHistory, from: string): RecordedInjections[] {
  const recorded = new Map<string, RecordedInjections & { readonly memoryIds: string[] }>();
  for (const { sessionId, event, at, memoryId } of history.injections) {
    if (at < from) {
      continue;
    }
    const key = `${at}|${event}|${sessionId}`;
    const known = recorded.get(key);
    if (known === undefined) {
      recorded.set(key, { sessionId, event, at, memoryIds: [memoryId] });
    } else {
      known.memoryIds.push(memoryId);
    }
  }
  return [...recorded.values()];
}

export function grouped<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const known = groups.get(key);
    if (known === undefined) {
      groups.set(key, [item]);
    } else {
      known.push(item);
    }
  }
  return groups;
}

function transitionsByMemory(history: StoreHistory): Map<string, StoredTransition[]> {
  return grouped(history.transitions, ({ memoryId }) => memoryId);
}

function stateBefore(
  time: string,
  memory: StoredMemory,
  transitions: readonly StoredTransition[],
): MemoryState {
  if (memory.createdAt >= time) {
    return UNBORN_STATE;
  }
  return transitions.find(({ at }) => at >= time)?.fromState ?? memory.state;
}

function memoryStateOps(
  memory: StoredMemory,
  transitions: readonly StoredTransition[],
  from: string,
): StateOp[] {
  const stateSince = new Map<string, MemoryState>();
  if (memory.createdAt >= from) {
    stateSince.set(memory.createdAt, transitions[0]?.fromState ?? memory.state);
  }
  for (const { at, toState } of transitions) {
    if (at >= from) {
      stateSince.set(at, toState);
    }
  }
  return [...stateSince].map(([at, state]) => ({ kind: "state", at, memoryId: memory.id, state }));
}

function rankWithinInstant(op: StoreOp): number {
  if (op.kind !== "state") {
    return 2;
  }
  return op.state === "active" ? 1 : 0;
}

function byTimeThenRank(left: StoreOp, right: StoreOp): number {
  if (left.at !== right.at) {
    return left.at < right.at ? -1 : 1;
  }
  return rankWithinInstant(left) - rankWithinInstant(right);
}

export function storeOps(history: StoreHistory, from: string): StoreOp[] {
  const transitions = transitionsByMemory(history);
  const ops: StoreOp[] = [
    ...history.memories.flatMap((memory) =>
      memoryStateOps(memory, transitions.get(memory.id) ?? [], from),
    ),
    ...recordedInjections(history, from).map(
      (recorded): StoreOp => ({ kind: "injections", ...recorded }),
    ),
    ...history.receipts
      .filter(({ at }) => at >= from)
      .map((receipt): StoreOp => ({ kind: "receipt", ...receipt })),
    ...history.verdicts
      .filter(({ at }) => at >= from)
      .map((verdict): StoreOp => ({ kind: "verdict", ...verdict })),
  ];
  return ops.sort(byTimeThenRank);
}

function setState(engine: Engine, store: OpenedDb, id: string, state: MemoryState): void {
  prepared(store.db, "UPDATE memories SET state = ? WHERE id = ?").run(state, id);
  engine.writers.setVecState(store, id, state);
}

function rewindStates(engine: Engine, store: OpenedDb, history: StoreHistory, from: string): void {
  const transitions = transitionsByMemory(history);
  const currentState = store.db.prepare("SELECT state FROM memories WHERE id = ?").pluck();
  const changed = history.memories
    .map((memory) => ({
      id: memory.id,
      state: stateBefore(from, memory, transitions.get(memory.id) ?? []),
    }))
    .filter(({ id, state }) => currentState.get(id) !== state);
  const entersActive = ({ state }: { readonly state: MemoryState }) => state === "active";
  for (const { id, state } of [
    ...changed.filter((change) => !entersActive(change)),
    ...changed.filter(entersActive),
  ]) {
    setState(engine, store, id, state);
  }
}

function rewindVerdictCounters(db: Db, from: string): void {
  const later = (verdict: FeedbackVerdict) =>
    `(SELECT count(*) FROM verdicts v
      WHERE v.memory_id = memories.id AND v.at >= @from AND v.verdict = '${verdict}')`;
  db.prepare(
    `UPDATE memories SET used_count = used_count - ${later("used")},
       wrong_count = wrong_count - ${later("wrong")}`,
  ).run({ from });
}

export function refreshInjectionCounters(
  engine: Engine,
  { db }: OpenedDb,
  ids: readonly string[],
): void {
  const refresh = prepared(
    db,
    `UPDATE memories SET
       injection_count = (SELECT count(DISTINCT i.session_id) FROM injections i
                          WHERE i.memory_id = memories.id),
       last_injected_at = (SELECT max(i.at) FROM injections i WHERE i.memory_id = memories.id)
     WHERE id = ?`,
  );
  for (const id of ids) {
    refresh.run(id);
  }
  engine.writers.refreshImportance(db, ids);
}

export function removeInjections(
  engine: Engine,
  store: OpenedDb,
  moment: { readonly sessionId: string; readonly at: string },
): void {
  const removed = prepared(
    store.db,
    "DELETE FROM injections WHERE session_id = ? AND at = ? RETURNING memory_id AS id",
  ).all(moment.sessionId, moment.at) as { id: string }[];
  if (removed.length > 0) {
    refreshInjectionCounters(
      engine,
      store,
      removed.map(({ id }) => id),
    );
  }
}

function hasTable(db: Db, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

function hasColumn(db: Db, table: string, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, name) !== undefined
  );
}

export function rewind(engine: Engine, store: OpenedDb, history: StoreHistory, from: string): void {
  const { db } = store;
  db.transaction(() => {
    rewindVerdictCounters(db, from);
    for (const { table, time } of DATED_TABLES) {
      db.prepare(`DELETE FROM ${table} WHERE ${time} >= ?`).run(from);
    }
    const sideTables = hasTable(db, MUTES_TABLE) ? [...SIDE_TABLES, MUTES_TABLE] : SIDE_TABLES;
    for (const table of sideTables) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    if (hasColumn(db, "memories", TRIGGERS_RESTARTED_COLUMN)) {
      db.prepare(`UPDATE memories SET ${TRIGGERS_RESTARTED_COLUMN} = NULL`).run();
    }
    rewindStates(engine, store, history, from);
    refreshInjectionCounters(
      engine,
      store,
      history.memories.map(({ id }) => id),
    );
  }).immediate();
}

function wasShown(db: Db, { sessionId, memoryId }: VerdictOp): boolean {
  return (
    prepared(db, "SELECT 1 FROM injections WHERE session_id = ? AND memory_id = ? LIMIT 1").get(
      sessionId,
      memoryId,
    ) !== undefined
  );
}

function settleVerdict(engine: Engine, db: Db, op: VerdictOp): void {
  const { settleTriggers } = engine.writers;
  if (settleTriggers === undefined || (op.verdict === "used" && !wasShown(db, op))) {
    return;
  }
  const verdicts = { used: [], wrong: [], not_applicable: [], [op.verdict]: [op.memoryId] };
  settleTriggers(db, { sessionId: op.sessionId, verdicts, at: op.at });
}

export function applyOp(engine: Engine, store: OpenedDb, op: StoreOp): void {
  const { db } = store;
  switch (op.kind) {
    case "state":
      setState(engine, store, op.memoryId, op.state);
      return;
    case "injections":
      engine.writers.recordInjections(store, op);
      return;
    case "receipt":
      engine.writers.recordReceipt(store, op.sessionId, op.at);
      return;
    case "verdict": {
      prepared(
        db,
        "INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, ?, ?)",
      ).run(op.sessionId, op.memoryId, op.verdict, op.at);
      const countVerdict = COUNT_VERDICT_SQL[op.verdict];
      if (countVerdict !== undefined) {
        prepared(db, countVerdict).run(op.memoryId);
      }
      engine.writers.refreshImportance(db, [op.memoryId]);
      settleVerdict(engine, db, op);
    }
  }
}
