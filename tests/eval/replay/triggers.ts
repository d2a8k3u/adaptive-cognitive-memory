import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import Database from "better-sqlite3";
import { broadAnchorFaults } from "../../../src/authoring";
import { STORED_ANCHOR_LIST } from "../../../src/db/anchors";
import type { Db } from "../../../src/db/database";
import { type TriggerEvent, toolCallUsage } from "../../../src/db/events";
import { copyStore, createPassFolder, openArmStore } from "./copy";
import type { Engine } from "./engine";
import { grouped } from "./history";

export interface MutedTrigger {
  readonly memoryId: string;
  readonly event: TriggerEvent;
  readonly judgedSessions: number;
  readonly usedSessions: number;
}

export interface TriggerSummary {
  readonly muted: readonly MutedTrigger[];
  readonly mutesMade: ReadonlyMap<string, number>;
  readonly broad: {
    readonly calls: number;
    readonly anchors: number;
    readonly memories: readonly string[];
  };
}

export interface AnchorEvidence {
  readonly memoryId: string;
  readonly position: number;
  readonly event: TriggerEvent;
  readonly judgedSessions: number;
  readonly usedSessions: number;
}

export interface KeptRows {
  readonly table: string;
  readonly rows: number;
  readonly unchanged: boolean;
}

interface TableContent {
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: number;
  readonly sha256: string;
}

interface StoredAnchor {
  readonly memoryId: string;
  readonly anchor: string;
}

interface MuteCount {
  readonly memoryId: string;
  readonly mutes: number;
}

const KEPT_TABLES = ["memories", "verdicts", "injections", "recall_events"] as const;
const WATCH_MUTES_DDL = `
  CREATE TEMP TABLE mutes_made (memory_id TEXT NOT NULL);
  CREATE TEMP TRIGGER watch_mutes AFTER INSERT ON main.muted_anchors BEGIN
    INSERT INTO mutes_made (memory_id) VALUES (new.memory_id);
  END;`;

export function watchMutes(db: Db): void {
  db.exec(WATCH_MUTES_DDL);
}

function broadAnchors(db: Db): TriggerSummary["broad"] {
  const stored = db
    .prepare(
      `SELECT m.id AS memoryId, anchor.value AS anchor
       FROM memories m, json_each(${STORED_ANCHOR_LIST}) AS anchor
       WHERE m.state = 'active' ORDER BY m.id`,
    )
    .all() as StoredAnchor[];
  const usage = toolCallUsage(db, [...new Set(stored.map(({ anchor }) => anchor))]);
  const broadPerMemory = [...grouped(stored, ({ memoryId }) => memoryId)]
    .map(([memoryId, anchors]) => ({
      memoryId,
      broad: broadAnchorFaults(
        anchors.map(({ anchor }) => anchor),
        usage,
      ).length,
    }))
    .filter(({ broad }) => broad > 0);
  return {
    calls: usage.calls,
    anchors: broadPerMemory.reduce((sum, { broad }) => sum + broad, 0),
    memories: broadPerMemory.map(({ memoryId }) => memoryId),
  };
}

export function anchorEvidence(db: Db, ids: readonly string[]): readonly AnchorEvidence[] {
  return db
    .prepare(
      `WITH judged AS (
         SELECT i.memory_id, i.event, i.anchor, max(v.verdict = 'used') AS used
         FROM injections i
         JOIN verdicts v
           ON v.memory_id = i.memory_id AND v.session_id = i.session_id AND v.at >= i.at
         WHERE i.memory_id IN (${ids.map(() => "?").join(", ")}) AND i.anchor IS NOT NULL
         GROUP BY i.memory_id, i.event, i.anchor, i.session_id)
       SELECT m.id AS memoryId, listed.key + 1 AS position, judged.event,
         count(*) AS judgedSessions, sum(judged.used) AS usedSessions
       FROM judged
       JOIN memories m ON m.id = judged.memory_id
       JOIN json_each(${STORED_ANCHOR_LIST}) AS listed ON listed.value = judged.anchor
       GROUP BY m.id, listed.key, judged.event`,
    )
    .all(...ids) as AnchorEvidence[];
}

export function readTriggers(db: Db): TriggerSummary {
  const muted = db
    .prepare(
      `SELECT memory_id AS memoryId, event, judged_sessions AS judgedSessions,
         used_sessions AS usedSessions
       FROM muted_anchors`,
    )
    .all() as MutedTrigger[];
  const mutesMade = db
    .prepare("SELECT memory_id AS memoryId, count(*) AS mutes FROM mutes_made GROUP BY memory_id")
    .all() as MuteCount[];
  return {
    muted,
    mutesMade: new Map(mutesMade.map(({ memoryId, mutes }) => [memoryId, mutes])),
    broad: broadAnchors(db),
  };
}

function columnsOf(db: Db, table: string): readonly string[] {
  return db.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table) as string[];
}

function contentOf(db: Db, table: string, columns: readonly string[]): TableContent {
  const hash = createHash("sha256");
  let rows = 0;
  const stored = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY rowid`).raw();
  for (const row of stored.iterate()) {
    hash.update(`${JSON.stringify(row)}\n`);
    rows += 1;
  }
  return { table, columns, rows, sha256: hash.digest("hex") };
}

function storedContent(storePath: string): readonly TableContent[] {
  const db = new Database(storePath, { readonly: true });
  try {
    return KEPT_TABLES.map((table) => contentOf(db, table, columnsOf(db, table)));
  } finally {
    db.close();
  }
}

export function rowsKept(
  engine: Engine,
  distDir: string,
  storePath: string,
  workDir: string,
): readonly KeptRows[] {
  const passDir = createPassFolder(workDir);
  try {
    const copy = copyStore(storePath, passDir, distDir);
    const before = storedContent(copy.path);
    const { db } = openArmStore(engine, copy, distDir);
    try {
      return before.map(({ table, columns, rows, sha256 }) => ({
        table,
        rows,
        unchanged: contentOf(db, table, columns).sha256 === sha256,
      }));
    } finally {
      db.close();
    }
  } finally {
    rmSync(passDir, { recursive: true, force: true });
  }
}
