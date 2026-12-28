import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../../src/cfg";
import { type Db, openDatabase } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import type { FeedbackVerdict } from "../../../src/lifecycle";
import type { MemoryKind, MemoryScope } from "../../../src/policy";
import { isCutAbstract, type MeasureInput, olderUserRules, storeMeasures } from "./measures";

const NEW_SINCE = "2026-11-27T00:00:00.000Z";
const JUST_BEFORE_NEW_SINCE = "2026-11-26T23:59:59.999Z";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const CUT_ABSTRACT = "a".repeat(195);

const INPUT: MeasureInput = {
  writes: [],
  transcriptSessions: new Set(),
  window: { from: "2026-12-10T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" },
  newSince: NEW_SINCE,
};

let dataDir: string;
let db: Db;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "acm-measures-"));
  db = openDatabase(loadConfig({ CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir })).db;
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

interface MemorySeed {
  readonly abstract?: string;
  readonly questions?: string;
  readonly state?: "active" | "revoked";
  readonly createdAt?: string;
  readonly kind?: MemoryKind;
  readonly scope?: MemoryScope;
}

function memory(id: string, seed: MemorySeed = {}): void {
  const createdAt = seed.createdAt ?? LONG_AGO;
  db.prepare(
    `INSERT INTO memories (id, type, kind, scope, project_id, title, abstract, content, questions,
       state, valid_from, created_at, updated_at)
     VALUES (?, 'semantic', ?, ?, 'project', 'title', ?, 'content', ?, ?, ?, ?, ?)`,
  ).run(
    id,
    seed.kind ?? "fact",
    seed.scope ?? "project",
    seed.abstract ?? "Whole.",
    seed.questions ?? '["asked?"]',
    seed.state ?? "active",
    createdAt,
    createdAt,
    createdAt,
  );
}

function shown(sessionId: string, memoryId: string, event: RecallEventName, time: string): void {
  db.prepare("INSERT INTO injections (session_id, memory_id, event, at) VALUES (?, ?, ?, ?)").run(
    sessionId,
    memoryId,
    event,
    `2026-12-12T${time}.000Z`,
  );
}

function judged(
  sessionId: string,
  memoryId: string,
  verdict: FeedbackVerdict,
  time = "20:00:00",
): void {
  db.prepare("INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, ?, ?)").run(
    sessionId,
    memoryId,
    verdict,
    `2026-12-12T${time}.000Z`,
  );
}

function closedSignal(
  sessionId: string,
  closedAt: string,
  closedBy: "checkpoint" | "receipt" = "checkpoint",
): void {
  db.prepare(
    `INSERT INTO session_signals (session_id, kind, detail, opened_at, closed_at, closed_by)
     VALUES (?, 'correction', 'detail', ?, ?, ?)`,
  ).run(sessionId, closedAt, closedAt, closedBy);
}

describe("storeMeasures", () => {
  it("counts verdicts under the first event of a pair and takes the newest verdict", () => {
    memory("a");
    memory("b");
    shown("s1", "a", "UserPromptSubmit", "11:00:00");
    shown("s1", "a", "PreToolUse", "10:00:00");
    judged("s1", "a", "used", "13:00:00");
    judged("s1", "a", "not_applicable", "12:00:00");
    shown("s2", "a", "PreToolUse", "10:00:00");
    judged("s2", "a", "not_applicable");
    shown("s2", "b", "PreToolUse", "10:00:00");
    judged("s2", "b", "wrong");
    shown("s3", "b", "PreToolUse", "10:00:00");

    expect(storeMeasures(db, INPUT).firstEvents).toEqual([
      { event: "SessionStart", pairs: 0, used: 0, notApplicable: 0, wrong: 0 },
      { event: "UserPromptSubmit", pairs: 0, used: 0, notApplicable: 0, wrong: 0 },
      { event: "PreToolUse", pairs: 4, used: 1, notApplicable: 1, wrong: 1 },
      { event: "PostToolUseFailure", pairs: 0, used: 0, notApplicable: 0, wrong: 0 },
    ]);
  });

  it("counts cut abstracts and missing questions of active memories, all and new ones", () => {
    memory("old, cut, no questions", { abstract: CUT_ABSTRACT, questions: "[]" });
    memory("old, one character short of a cut", { abstract: CUT_ABSTRACT.slice(1) });
    for (const closing of [".", "!", "?", ")", "`"]) {
      memory(`old, closed by ${closing}`, { abstract: `${CUT_ABSTRACT.slice(1)}${closing}` });
    }
    memory("just too old", { abstract: CUT_ABSTRACT, createdAt: JUST_BEFORE_NEW_SINCE });
    memory("new, cut", { abstract: CUT_ABSTRACT, createdAt: NEW_SINCE });
    memory("new, no questions", { questions: "[]", createdAt: NEW_SINCE });
    memory("new, revoked", {
      abstract: CUT_ABSTRACT,
      questions: "[]",
      state: "revoked",
      createdAt: NEW_SINCE,
    });

    const measures = storeMeasures(db, INPUT);

    expect(measures.activeMemories).toEqual({ memories: 10, cutAbstract: 3, withoutQuestions: 2 });
    expect(measures.newMemories).toEqual({ memories: 2, cutAbstract: 1, withoutQuestions: 1 });
    expect(measures.newSince).toBe(NEW_SINCE);
  });

  it.each([
    { name: "194 characters", abstract: "a".repeat(194), cut: false },
    { name: "195 characters", abstract: CUT_ABSTRACT, cut: true },
    { name: "200 characters", abstract: "a".repeat(200), cut: true },
    ...[".", "!", "?", ")", "`"].map((closing) => ({
      name: `closed by ${closing}`,
      abstract: `${CUT_ABSTRACT.slice(1)}${closing}`,
      cut: false,
    })),
    { name: "194 code points with an emoji", abstract: `🚀${"a".repeat(193)}`, cut: false },
    { name: "195 code points with an emoji", abstract: `🚀${"a".repeat(194)}`, cut: true },
  ])("calls the same abstracts cut in SQL and in code: $name", ({ abstract, cut }) => {
    memory("judged", { abstract });

    expect({
      sql: storeMeasures(db, INPUT).activeMemories.cutAbstract,
      code: isCutAbstract(abstract),
    }).toEqual({ sql: cut ? 1 : 0, code: cut });
  });

  it("sums not applicable verdicts before tool calls for the 20 noisiest memories and for all", () => {
    const noisy = Array.from({ length: 20 }, (_, index) => `noisy-${10 + index}`);
    for (const id of noisy) {
      memory(id);
      for (const sessionId of ["s1", "s2"]) {
        shown(sessionId, id, "PreToolUse", "10:00:00");
        judged(sessionId, id, "not_applicable");
      }
    }
    memory("a quieter one");
    shown("s1", "a quieter one", "PreToolUse", "10:00:00");
    judged("s1", "a quieter one", "not_applicable");
    memory("first shown at a start");
    for (const sessionId of ["s1", "s2", "s3"]) {
      shown(sessionId, "first shown at a start", "SessionStart", "09:00:00");
      shown(sessionId, "first shown at a start", "PreToolUse", "10:00:00");
      judged(sessionId, "first shown at a start", "not_applicable");
    }

    expect(storeMeasures(db, INPUT).toolCallNoise).toEqual({
      noisiest: noisy,
      fromNoisiest: 40,
      notApplicable: 41,
    });
  });

  it("leaves a memory without a not applicable verdict out of the noisiest", () => {
    memory("used");
    shown("s1", "used", "PreToolUse", "10:00:00");
    judged("s1", "used", "used");
    memory("noisy");
    shown("s1", "noisy", "PreToolUse", "10:00:00");
    judged("s1", "noisy", "not_applicable");

    expect(storeMeasures(db, INPUT).toolCallNoise).toEqual({
      noisiest: ["noisy"],
      fromNoisiest: 1,
      notApplicable: 1,
    });
  });

  it("counts each checkpoint once and as followed by a memory created within 15 minutes", () => {
    closedSignal("s1", "2026-12-01T10:00:00.000Z");
    closedSignal("s1", "2026-12-01T10:00:00.000Z");
    memory("in time", { createdAt: "2026-12-01T10:14:59.000Z" });
    closedSignal("s1", "2026-12-01T12:00:00.000Z");
    memory("too late", { createdAt: "2026-12-01T12:15:01.000Z" });
    closedSignal("s1", "2026-12-01T14:00:00.000Z");
    memory("too early", { createdAt: "2026-12-01T13:59:59.000Z" });
    closedSignal("s1", "2026-12-01T16:00:00.000Z", "receipt");
    memory("after a receipt", { createdAt: "2026-12-01T16:01:00.000Z" });

    expect(storeMeasures(db, INPUT).checkpointsInStore).toEqual({ checkpoints: 3, followed: 1 });
  });

  it("finds a store in the same session within 15 minutes after a checkpoint of the window", () => {
    const { from, to } = INPUT.window;
    closedSignal("in time", "2026-12-12T10:00:00.000Z");
    closedSignal("too late", "2026-12-12T10:00:00.000Z");
    closedSignal("too early", "2026-12-12T10:00:00.000Z");
    closedSignal("other session", "2026-12-12T10:00:00.000Z");
    closedSignal("window edges", from);
    closedSignal("window edges", to);
    closedSignal("outside", "2026-12-09T23:59:59.999Z");
    closedSignal("outside", "2026-12-20T00:00:00.001Z");
    closedSignal("no transcript", "2026-12-12T10:00:00.000Z");

    const measures = storeMeasures(db, {
      ...INPUT,
      transcriptSessions: new Set([
        "in time",
        "too late",
        "too early",
        "other session",
        "window edges",
        "outside",
      ]),
      writes: [
        { sessionId: "in time", at: "2026-12-12T10:14:59.000Z" },
        { sessionId: "too late", at: "2026-12-12T10:15:01.000Z" },
        { sessionId: "too early", at: "2026-12-12T09:59:59.000Z" },
        { sessionId: "no transcript", at: "2026-12-12T10:01:00.000Z" },
      ],
    });

    expect(measures.checkpointsInTranscripts).toEqual({ checkpoints: 6, followed: 1 });
  });
});

describe("olderUserRules", () => {
  it("lists active user rules created before the window", () => {
    const userRule = { kind: "constraint", scope: "user" } as const;
    memory("constraint", userRule);
    memory("preference", {
      ...userRule,
      kind: "preference",
      createdAt: "2026-12-09T23:59:59.999Z",
    });
    memory("created at the boundary", { ...userRule, createdAt: INPUT.window.from });
    memory("project rule", { ...userRule, scope: "project" });
    memory("user fact", { ...userRule, kind: "fact" });
    memory("revoked rule", { ...userRule, state: "revoked" });

    expect(olderUserRules(db, INPUT.window.from)).toEqual(["constraint", "preference"]);
  });
});
