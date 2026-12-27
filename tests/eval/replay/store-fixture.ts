import { EMBED_DIM } from "../../../src/cfg";
import { type OpenedDb, openDatabase } from "../../../src/db/database";
import { newId } from "../../../src/ids";
import type { MemoryKind, MemoryState } from "../../../src/policy";
import { testModelCacheDir } from "../../../vitest.config";
import { seedConfig } from "../../fixtures/seed";

export const LONG_AGO = "2026-10-13T00:00:00.000Z";

export interface FixtureMemory {
  readonly projectId?: string;
  readonly kind?: MemoryKind;
  readonly state?: MemoryState;
  readonly createdAt?: string;
  readonly anchors?: readonly string[];
  readonly conflictKey?: string;
}

export interface FixtureTransition {
  readonly memoryId: string;
  readonly fromState: MemoryState;
  readonly toState: MemoryState;
  readonly at: string;
}

export function openFixtureStore(dataDir: string): OpenedDb {
  return openDatabase(seedConfig(dataDir, testModelCacheDir));
}

export function addMemory({ db }: OpenedDb, memory: FixtureMemory = {}): string {
  const id = newId();
  const {
    projectId = "project",
    kind = "fact",
    state = "active",
    createdAt = LONG_AGO,
    anchors = [],
    conflictKey = "",
  } = memory;
  db.prepare(
    `INSERT INTO memories (id, type, kind, state, anchors, conflict_key, cardinality, scope, project_id, title, abstract, content, created_at, updated_at)
     VALUES (?, 'semantic', ?, ?, ?, ?, ?, 'project', ?, 'title', 'export the token first', 'content', ?, ?)`,
  ).run(
    id,
    kind,
    state,
    JSON.stringify(anchors),
    conflictKey,
    conflictKey === "" ? "multi" : "single",
    projectId,
    createdAt,
    createdAt,
  );
  const embedding = Buffer.from(new Float32Array(EMBED_DIM).fill(1).buffer);
  db.prepare(
    `INSERT INTO memories_vec (memory_id, embedding, type, scope, project_id, state)
     VALUES (?, ?, 'semantic', 'project', ?, ?)`,
  ).run(id, embedding, projectId, state);
  db.prepare(
    `INSERT INTO questions_vec (question_id, embedding, memory_id, scope, project_id, state)
     VALUES (?, ?, ?, 'project', ?, ?)`,
  ).run(`${id}:0`, embedding, id, projectId, state);
  return id;
}

export function revertToSchemaV9({ db }: OpenedDb): void {
  db.exec(`
    DROP TABLE muted_anchors;
    DROP INDEX verdicts_memory_session;
    ALTER TABLE injections DROP COLUMN anchor;
    ALTER TABLE recall_events DROP COLUMN anchor_digests;
    ALTER TABLE memories DROP COLUMN triggers_restarted_at;
    UPDATE meta SET value = '9' WHERE key = 'schema_version';
  `);
}

export function addTransition({ db }: OpenedDb, transition: FixtureTransition): void {
  db.prepare(
    `INSERT INTO transitions (memory_id, from_state, to_state, reason, evidence, at)
     VALUES (@memoryId, @fromState, @toState, 'reason', 'evidence', @at)`,
  ).run(transition);
}

export function stateEverywhere({ db }: OpenedDb, id: string): string[] {
  return db
    .prepare(
      `SELECT state FROM memories WHERE id = @id
       UNION ALL SELECT state FROM memories_vec WHERE memory_id = @id
       UNION ALL SELECT state FROM questions_vec WHERE memory_id = @id`,
    )
    .pluck()
    .all({ id }) as string[];
}
