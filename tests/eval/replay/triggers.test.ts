import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { anchorDigest } from "../../../src/breadth";
import { DB_FILENAME } from "../../../src/cfg";
import type { Db, OpenedDb } from "../../../src/db/database";
import { recordRecallEvent } from "../../../src/db/events";
import { recordInjections } from "../../../src/db/injections";
import { recordVerdicts } from "../../../src/db/verdicts";
import { alterFile, copyBuild } from "./build-fixture";
import { loadEngine, newLocationCache } from "./engine";
import { addMemory, LONG_AGO, openFixtureStore, revertToSchemaV9 } from "./store-fixture";
import { readTriggers, rowsKept, watchMutes } from "./triggers";

const DIST = join(process.cwd(), "dist");
const TOOL_CALLS = 1000;

const opened: OpenedDb[] = [];
const temporary: string[] = [];

function tempDir(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `acm-replay-${name}-`)));
  temporary.push(dir);
  return dir;
}

function newStore(): OpenedDb {
  const store = openFixtureStore(tempDir("triggers"));
  opened.push(store);
  return store;
}

afterEach(() => {
  for (const { db } of opened.splice(0)) {
    db.close();
  }
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mute(db: Db, memoryId: string, judgedSessions: number, usedSessions: number): void {
  db.prepare(
    `INSERT INTO muted_anchors (memory_id, event, anchor, muted_at, judged_sessions, used_sessions)
     VALUES (?, 'PreToolUse', 'git push', ?, ?, ?)`,
  ).run(memoryId, LONG_AGO, judgedSessions, usedSessions);
}

function recordToolCalls(db: Db, matches: Readonly<Record<string, number>>): void {
  db.transaction(() => {
    for (let call = 0; call < TOOL_CALLS; call += 1) {
      const matched = Object.keys(matches).filter((anchor) => call < (matches[anchor] ?? 0));
      recordRecallEvent(db, {
        sessionId: "s1",
        event: "PreToolUse",
        at: LONG_AGO,
        injected: 0,
        anchorDigests: matched.map(anchorDigest),
      });
    }
  })();
}

function v9Snapshot(): string {
  const dir = tempDir("v9");
  const store = openFixtureStore(dir);
  try {
    const ids = [addMemory(store), addMemory(store)];
    recordInjections(store, {
      sessionId: "s1",
      event: "SessionStart",
      at: LONG_AGO,
      memoryIds: ids,
    });
    recordVerdicts(store, {
      sessionId: "s1",
      verdicts: { used: ids.slice(0, 1), wrong: [], not_applicable: [] },
      at: LONG_AGO,
    });
    recordToolCalls(store.db, {});
    revertToSchemaV9(store);
  } finally {
    store.db.close();
  }
  return join(dir, DB_FILENAME);
}

function buildRetitlingAtOpen(): string {
  const { root, distDir } = copyBuild();
  temporary.push(root);
  alterFile(
    distDir,
    "db/database.js",
    "runMigrations(db);",
    `runMigrations(db); db.exec("UPDATE memories SET title = 'other' WHERE rowid = 1");`,
  );
  return distDir;
}

describe("rowsKept", () => {
  it.each([
    { name: "says yes for every table the new build only extends", build: () => DIST, kept: true },
    {
      name: "says no for the one table a build rewrites at open",
      build: buildRetitlingAtOpen,
      kept: false,
    },
  ])("$name", ({ build, kept }) => {
    const distDir = build();
    const workDir = tempDir("work");

    const rows = rowsKept(loadEngine(distDir, newLocationCache()), distDir, v9Snapshot(), workDir);

    expect(rows).toEqual([
      { table: "memories", rows: 2, unchanged: kept },
      { table: "verdicts", rows: 1, unchanged: true },
      { table: "injections", rows: 2, unchanged: true },
      { table: "recall_events", rows: TOOL_CALLS, unchanged: true },
    ]);
    expect(readdirSync(workDir)).toEqual([]);
  });
});

describe("trigger summary", () => {
  it("counts mutes that came and went", () => {
    const store = newStore();
    const { db } = store;
    const memoryId = addMemory(store);
    watchMutes(db);

    mute(db, memoryId, 10, 1);
    db.prepare("DELETE FROM muted_anchors").run();
    mute(db, memoryId, 12, 0);

    const { muted, mutesMade } = readTriggers(db);
    expect({ muted, mutesMade: [...mutesMade] }).toEqual({
      muted: [{ memoryId, event: "PreToolUse", judgedSessions: 12, usedSessions: 0 }],
      mutesMade: [[memoryId, 2]],
    });
  });

  it("counts stored anchors above the limit", () => {
    const store = newStore();
    addMemory(store, { anchors: ["git", "npm", "ls"] });
    addMemory(store, { anchors: ["git"] });
    addMemory(store, { anchors: ["npm"] });
    addMemory(store, { anchors: ["git"], state: "revoked" });
    recordToolCalls(store.db, { git: 51, npm: 50, ls: 60 });
    watchMutes(store.db);

    expect(readTriggers(store.db).broad).toEqual({ calls: TOOL_CALLS, anchors: 3, memories: 2 });
  });
});
