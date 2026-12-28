import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/cfg";
import { type OpenedDb, openDatabase } from "../src/db/database";
import type { TriggerEvent } from "../src/db/events";
import { recordInjections } from "../src/db/injections";
import {
  deleteMemory,
  type MemoryEnv,
  type StoreInput,
  store,
  updateMemory,
} from "../src/db/memories";
import { settleTriggers } from "../src/db/triggers";
import { recordVerdicts } from "../src/db/verdicts";
import { type ToolTarget, targetLookup } from "../src/keys";
import { type FeedbackVerdict, triggerIsNoise } from "../src/lifecycle";
import type { MemoryKind } from "../src/policy";
import { toolCandidates } from "../src/search";

const PROJECT = "proj-triggers";
const PROJECT_DIR = "/work/shop";
const CREATED_AT = "2026-10-01T00:00:00.000Z";
const MEMORY = "mem-trigger";
const VUE = ".vue";
const LEGACY = "src/legacy/";
const VUE_FILE = "src/x.vue";
const LEGACY_VUE_FILE = "src/legacy/a.vue";
const JUST_BELOW_THRESHOLD = 9;
const THRESHOLD = 10;
const MINUTES_PER_SESSION = 10;

const STORED: StoreInput = {
  title: "state rule",
  content: "Keep shared state in a store.",
  type: "procedural",
  kind: "constraint",
  conflictKey: "frontend.state",
  cardinality: "single",
  valueText: "shared state in a store",
  keywords: "",
  anchors: [VUE],
  questions: ["Where does shared state live?"],
  scope: "project",
};

type MemoryChange = (env: MemoryEnv, id: string) => Promise<unknown>;

const openedDbs: OpenedDb[] = [];

interface Line {
  readonly session: number;
  readonly minute: number;
  readonly anchor?: string;
  readonly event?: TriggerEvent;
  readonly memoryId?: string;
}

interface Judgement {
  readonly session: number;
  readonly minute: number;
  readonly verdict: FeedbackVerdict;
  readonly memoryId?: string;
}

interface StoredMute {
  readonly memoryId: string;
  readonly anchor: string;
  readonly judgedSessions: number;
  readonly usedSessions: number;
}

function openStore(): OpenedDb {
  const dataDir = mkdtempSync(join(tmpdir(), "acm-triggers-"));
  const opened = openDatabase(loadConfig({ CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir }));
  openedDbs.push(opened);
  return opened;
}

function seedMemory(
  opened: OpenedDb,
  anchors: readonly string[],
  { id = MEMORY, kind = "constraint" }: { id?: string; kind?: MemoryKind } = {},
): void {
  opened.db
    .prepare(
      `INSERT INTO memories (id, type, kind, scope, project_id, title, abstract, content, anchors,
         created_at, updated_at)
       VALUES (?, 'procedural', ?, 'project', ?, ?, 'abstract', 'content', ?, ?, ?)`,
    )
    .run(id, kind, PROJECT, `title ${id}`, JSON.stringify(anchors), CREATED_AT, CREATED_AT);
}

function at(minute: number): string {
  return new Date(Date.UTC(2026, 9, 14, 0, minute)).toISOString();
}

function show(opened: OpenedDb, line: Line): void {
  const { session, minute, anchor, event = "PreToolUse", memoryId = MEMORY } = line;
  recordInjections(opened, {
    sessionId: `session-${session}`,
    event,
    at: at(minute),
    memoryIds: [memoryId],
    anchors: anchor === undefined ? undefined : new Map([[memoryId, anchor]]),
  });
}

function judge(opened: OpenedDb, judgement: Judgement): void {
  const { session, minute, verdict, memoryId = MEMORY } = judgement;
  recordVerdicts(opened, {
    sessionId: `session-${session}`,
    verdicts: { used: [], wrong: [], not_applicable: [], [verdict]: [memoryId] },
    at: at(minute),
  });
}

function sessionRange(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => first + index);
}

function minuteOf(session: number): number {
  return session * MINUTES_PER_SESSION;
}

function judgeUseless(
  opened: OpenedDb,
  sessions: readonly number[],
  line: Omit<Line, "session" | "minute">,
): void {
  for (const session of sessions) {
    const minute = minuteOf(session);
    show(opened, { ...line, session, minute });
    judge(opened, {
      session,
      minute: minute + 1,
      verdict: "not_applicable",
      memoryId: line.memoryId,
    });
  }
}

function matchedAnchor(
  opened: OpenedDb,
  target: ToolTarget,
  event: TriggerEvent = "PreToolUse",
): string | undefined {
  const lookup = targetLookup(target, PROJECT_DIR);
  if (lookup === undefined) {
    throw new Error("the target has no lookup");
  }
  const [candidate] = toolCandidates(opened.db, {
    event,
    projectId: PROJECT,
    lookup,
    keywordSignal: false,
    now: at(0),
  });
  return candidate?.match?.anchor;
}

function mutes(opened: OpenedDb): StoredMute[] {
  return opened.db
    .prepare(
      `SELECT memory_id AS memoryId, anchor, judged_sessions AS judgedSessions,
         used_sessions AS usedSessions
       FROM muted_anchors ORDER BY memory_id, anchor`,
    )
    .all() as StoredMute[];
}

function memoryEnv(opened: OpenedDb): MemoryEnv {
  return {
    db: opened.db,
    vecLoaded: opened.vecLoaded,
    modelCacheDir: mkdtempSync(join(tmpdir(), "acm-triggers-no-model-")),
  };
}

async function storedMemory(env: MemoryEnv): Promise<string> {
  const outcome = await store(env, STORED, PROJECT);
  if (outcome.outcome !== "written") {
    throw new Error(`store failed: ${JSON.stringify(outcome)}`);
  }
  return outcome.result.id;
}

function edit(path: string): ToolTarget {
  return { kind: "files", tool: "Edit", paths: [join(PROJECT_DIR, path)] };
}

function command(text: string): ToolTarget {
  return { kind: "command", toolInput: { command: text } };
}

afterEach(() => {
  vi.useRealTimers();
  for (const opened of openedDbs) {
    opened.db.close();
  }
  openedDbs.length = 0;
});

describe("triggerIsNoise", () => {
  it.each([
    { judgedSessions: 9, usedSessions: 0, noise: false },
    { judgedSessions: 10, usedSessions: 0, noise: true },
    { judgedSessions: 10, usedSessions: 1, noise: true },
    { judgedSessions: 10, usedSessions: 2, noise: false },
    { judgedSessions: 0, usedSessions: 0, noise: false },
  ])(
    "used in $usedSessions of $judgedSessions judged sessions → $noise",
    ({ noise, ...evidence }) => {
      expect(triggerIsNoise(evidence)).toBe(noise);
    },
  );
});

describe("muting a trigger", () => {
  it("mutes one anchor and leaves the memory's other anchor", () => {
    const opened = openStore();
    seedMemory(opened, [VUE, LEGACY]);

    judgeUseless(opened, sessionRange(1, THRESHOLD), { anchor: VUE });

    expect({
      vue: matchedAnchor(opened, edit(VUE_FILE)),
      legacy: matchedAnchor(opened, edit(LEGACY_VUE_FILE)),
    }).toEqual({ vue: undefined, legacy: LEGACY });
  });

  it("keeps a failure trigger live when the tool trigger is muted", () => {
    const opened = openStore();
    seedMemory(opened, ["git push"]);

    judgeUseless(opened, sessionRange(1, THRESHOLD), { anchor: "git push" });

    expect({
      tool: matchedAnchor(opened, command("git push origin"), "PreToolUse"),
      failure: matchedAnchor(opened, command("git push origin"), "PostToolUseFailure"),
    }).toEqual({ tool: undefined, failure: "git push" });
  });

  it("counts only a verdict given after the line", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);
    judge(opened, { session: 1, minute: minuteOf(1), verdict: "not_applicable" });
    show(opened, { session: 1, minute: minuteOf(1) + 1, anchor: VUE });

    judgeUseless(opened, sessionRange(2, JUST_BELOW_THRESHOLD), { anchor: VUE });

    expect(matchedAnchor(opened, edit(VUE_FILE))).toBe(VUE);
  });

  it("counts a session once", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);

    judgeUseless(opened, sessionRange(1, JUST_BELOW_THRESHOLD), { anchor: VUE });
    show(opened, { session: 9, minute: minuteOf(9) + 2, anchor: VUE });
    judge(opened, { session: 9, minute: minuteOf(9) + 3, verdict: "not_applicable" });

    expect(matchedAnchor(opened, edit(VUE_FILE))).toBe(VUE);
  });

  it("never counts a line without an anchor", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);

    judgeUseless(opened, sessionRange(1, THRESHOLD), {});
    judgeUseless(opened, [THRESHOLD + 1], { anchor: VUE });

    expect(matchedAnchor(opened, edit(VUE_FILE))).toBe(VUE);
  });

  it("mutes a constraint like any kind", () => {
    const opened = openStore();
    const kinds: readonly MemoryKind[] = ["constraint", "procedure"];

    for (const kind of kinds) {
      seedMemory(opened, [VUE], { id: kind, kind });
      judgeUseless(opened, sessionRange(1, THRESHOLD), { anchor: VUE, memoryId: kind });
    }

    expect(mutes(opened).map((mute) => mute.memoryId)).toEqual(kinds);
  });

  it("mutes on a wrong verdict as on a not applicable one", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);
    judgeUseless(opened, sessionRange(1, JUST_BELOW_THRESHOLD), { anchor: VUE });

    show(opened, { session: THRESHOLD, minute: minuteOf(THRESHOLD), anchor: VUE });
    judge(opened, { session: THRESHOLD, minute: minuteOf(THRESHOLD) + 1, verdict: "wrong" });

    expect(mutes(opened)).toEqual([
      { memoryId: MEMORY, anchor: VUE, judgedSessions: THRESHOLD, usedSessions: 0 },
    ]);
  });

  it("drops the mutes of a deleted memory", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);
    judgeUseless(opened, sessionRange(1, THRESHOLD), { anchor: VUE });
    const before = mutes(opened).length;

    deleteMemory(memoryEnv(opened), MEMORY);

    expect({ before, after: mutes(opened) }).toEqual({ before: 1, after: [] });
  });
});

describe("cost of a mute", () => {
  it("asks for mutes once and only on a match", () => {
    const opened = openStore();
    for (const id of ["mem-a", "mem-b", "mem-c", "mem-d", "mem-e"]) {
      seedMemory(opened, [VUE], { id });
    }
    const statementsFor = (path: string): number => {
      const prepare = vi.spyOn(opened.db, "prepare");
      matchedAnchor(opened, edit(path));
      const statements = prepare.mock.calls.length;
      prepare.mockRestore();
      return statements;
    };

    expect({ noMatch: statementsFor("src/x.ts"), fiveMatches: statementsFor(VUE_FILE) }).toEqual({
      noMatch: 1,
      fiveMatches: 3,
    });
  });

  it("reads verdicts through the session index", () => {
    const opened = openStore();
    const prepare = vi.spyOn(opened.db, "prepare");
    settleTriggers(opened.db, {
      sessionId: "session-1",
      verdicts: { used: [], wrong: [], not_applicable: [MEMORY] },
      at: at(0),
    });
    const evidenceQuery = prepare.mock.calls
      .map(([sql]) => sql)
      .find((sql) => sql.includes("verdicts"));
    prepare.mockRestore();

    const plan = opened.db
      .prepare(`EXPLAIN QUERY PLAN ${evidenceQuery}`)
      .all("session-1", MEMORY)
      .map((step) => (step as { detail: string }).detail);

    expect(plan).toEqual(
      expect.arrayContaining([
        expect.stringContaining("SEARCH i USING INDEX injections_memory"),
        expect.stringContaining("SEARCH v USING INDEX verdicts_memory_session"),
      ]),
    );
    expect(plan.filter((detail) => detail.startsWith("SCAN"))).toEqual(["SCAN s", "SCAN judged"]);
  });
});

describe("restarting triggers on an edit", () => {
  async function editedAfterMute(change: MemoryChange): Promise<{ opened: OpenedDb; id: string }> {
    const opened = openStore();
    const env = memoryEnv(opened);
    const id = await storedMemory(env);
    judgeUseless(opened, sessionRange(1, THRESHOLD), { anchor: VUE, memoryId: id });
    expect(matchedAnchor(opened, edit(VUE_FILE))).toBeUndefined();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at(minuteOf(THRESHOLD) + 5)) });
    await change(env, id);
    return { opened, id };
  }

  it.each<{ edited: string; change: MemoryChange }>([
    { edited: "title", change: (env, id) => updateMemory(env, id, { title: "vue rule" }) },
    { edited: "abstract", change: (env, id) => updateMemory(env, id, { abstract: "use pinia" }) },
    { edited: "content", change: (env, id) => updateMemory(env, id, { content: "Use pinia." }) },
    { edited: "anchors", change: (env, id) => updateMemory(env, id, { anchors: [VUE, "a.ts"] }) },
    {
      edited: "UPDATE resolution",
      change: (env, id) =>
        store(env, { ...STORED, resolution: { action: "UPDATE", target: id } }, PROJECT),
    },
  ])("starts from zero after an edit of $edited", async ({ change }) => {
    const { opened, id } = await editedAfterMute(change);

    const afterEdit = matchedAnchor(opened, edit(VUE_FILE));
    judgeUseless(opened, sessionRange(THRESHOLD + 1, JUST_BELOW_THRESHOLD), {
      anchor: VUE,
      memoryId: id,
    });
    const afterNine = matchedAnchor(opened, edit(VUE_FILE));
    judgeUseless(opened, [2 * THRESHOLD], { anchor: VUE, memoryId: id });

    expect({ afterEdit, afterNine, afterTen: matchedAnchor(opened, edit(VUE_FILE)) }).toEqual({
      afterEdit: VUE,
      afterNine: VUE,
      afterTen: undefined,
    });
  });

  it.each<{ edited: string; change: MemoryChange }>([
    { edited: "questions", change: (env, id) => updateMemory(env, id, { questions: ["Which?"] }) },
    { edited: "keywords", change: (env, id) => updateMemory(env, id, { keywords: "pinia" }) },
  ])("stays muted when only $edited change", async ({ change }) => {
    const { opened } = await editedAfterMute(change);

    expect(matchedAnchor(opened, edit(VUE_FILE))).toBeUndefined();
  });
});

describe("returning a trigger on a used verdict", () => {
  it("returns every muted anchor on a used verdict and mutes again on the next useless showing", () => {
    const opened = openStore();
    seedMemory(opened, [VUE, "git push"]);
    for (const session of sessionRange(1, THRESHOLD)) {
      show(opened, { session, minute: minuteOf(session), anchor: VUE });
      show(opened, { session, minute: minuteOf(session) + 1, anchor: "git push" });
      judge(opened, { session, minute: minuteOf(session) + 2, verdict: "not_applicable" });
    }
    const muted = mutes(opened).map((mute) => mute.anchor);

    judge(opened, { session: THRESHOLD, minute: minuteOf(THRESHOLD) + 3, verdict: "used" });
    const afterUsed = mutes(opened);
    judgeUseless(opened, [THRESHOLD + 1], { anchor: VUE });

    expect({ muted, afterUsed, afterNextShowing: mutes(opened) }).toEqual({
      muted: [VUE, "git push"],
      afterUsed: [],
      afterNextShowing: [{ memoryId: MEMORY, anchor: VUE, judgedSessions: 11, usedSessions: 1 }],
    });
  });

  it("stays live when a parallel session judges an older line", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);
    judgeUseless(opened, sessionRange(1, JUST_BELOW_THRESHOLD), { anchor: VUE });
    const [first, second] = [10, 11];
    show(opened, { session: first, minute: 100, anchor: VUE });
    show(opened, { session: second, minute: 101, anchor: VUE });

    judge(opened, { session: first, minute: 102, verdict: "not_applicable" });
    const afterUseless = matchedAnchor(opened, edit(VUE_FILE));
    judge(opened, { session: first, minute: 103, verdict: "used" });
    judge(opened, { session: second, minute: 104, verdict: "not_applicable" });
    const afterOlderLine = matchedAnchor(opened, edit(VUE_FILE));
    show(opened, { session: second, minute: 105, anchor: VUE });
    judge(opened, { session: second, minute: 106, verdict: "not_applicable" });

    expect({
      afterUseless,
      afterOlderLine,
      afterNewLine: matchedAnchor(opened, edit(VUE_FILE)),
    }).toEqual({ afterUseless: undefined, afterOlderLine: VUE, afterNewLine: undefined });
  });

  it("stays live after not applicable, used, not applicable in one session", () => {
    const opened = openStore();
    seedMemory(opened, [VUE]);
    judgeUseless(opened, sessionRange(1, JUST_BELOW_THRESHOLD), { anchor: VUE });
    const session = THRESHOLD;
    show(opened, { session, minute: 100, anchor: VUE });

    judge(opened, { session, minute: 101, verdict: "not_applicable" });
    judge(opened, { session, minute: 102, verdict: "used" });
    judge(opened, { session, minute: 103, verdict: "not_applicable" });
    const afterOlderLine = matchedAnchor(opened, edit(VUE_FILE));
    show(opened, { session, minute: 104, anchor: VUE });
    judge(opened, { session, minute: 105, verdict: "not_applicable" });

    expect({ afterOlderLine, afterNewLine: matchedAnchor(opened, edit(VUE_FILE)) }).toEqual({
      afterOlderLine: VUE,
      afterNewLine: undefined,
    });
  });
});
