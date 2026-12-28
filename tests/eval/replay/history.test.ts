import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedDb } from "../../../src/db/database";
import { recordRecallEvent } from "../../../src/db/events";
import { claimFailureRecall } from "../../../src/db/failures";
import { recordFeedback } from "../../../src/db/feedback";
import { recordInjections, recordReceipt } from "../../../src/db/injections";
import { recordCommandFailure, resolveCommand } from "../../../src/db/signals";
import { recordVerdicts } from "../../../src/db/verdicts";
import {
  type FeedbackVerdict,
  type FeedbackVerdicts,
  TRIGGER_MUTE_MIN_JUDGED_SESSIONS,
} from "../../../src/lifecycle";
import { loadEngine, newLocationCache } from "./engine";
import {
  applyOp,
  readHistory,
  rewind,
  type StoreHistory,
  type StoreOp,
  snapshotEnd,
  storeOps,
} from "./history";
import {
  addMemory,
  addTransition,
  openFixtureStore,
  revertToSchemaV9,
  stateEverywhere,
} from "./store-fixture";

const DAY = "2026-12-14";
const FROM = "2026-12-10T00:00:00.000Z";
const BEFORE = "2026-12-09T10:00:00.000Z";
const FIRST = "2026-12-11T10:00:00.000Z";
const SECOND = "2026-12-12T10:00:00.000Z";
const THIRD = "2026-12-13T10:00:00.000Z";

const engine = loadEngine(join(process.cwd(), "dist"), newLocationCache());
const opened: { readonly dir: string; readonly store: OpenedDb }[] = [];

function newStore(): OpenedDb {
  const dir = mkdtempSync(join(tmpdir(), "acm-replay-history-"));
  const store = openFixtureStore(dir);
  opened.push({ dir, store });
  return store;
}

afterEach(() => {
  for (const { dir, store } of opened.splice(0)) {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function rewound(store: OpenedDb): (until: string) => void {
  const history = readHistory(store.db);
  const ops = storeOps(history, FROM);
  rewind(engine, store, history, FROM);
  return (until) => {
    while (ops[0] !== undefined && ops[0].at <= until) {
      applyOp(engine, store, ops.shift()!);
    }
  };
}

function inAllTables(state: string): string[] {
  return [state, state, state];
}

function onlyVerdict(verdict: FeedbackVerdict, id: string): FeedbackVerdicts {
  return { used: [], wrong: [], not_applicable: [], [verdict]: [id] };
}

function judge(
  store: OpenedDb,
  sessionId: string,
  verdict: FeedbackVerdict,
  id: string,
  at: string,
) {
  const verdicts = onlyVerdict(verdict, id);
  recordReceipt(store, sessionId, at);
  recordVerdicts(store, { sessionId, verdicts, at });
  recordFeedback(store, { verdicts, at });
}

function memoryRows({ db }: OpenedDb): unknown[] {
  return db
    .prepare(
      `SELECT id, state, used_count, wrong_count, injection_count, last_injected_at, importance
       FROM memories ORDER BY id`,
    )
    .all();
}

function historyRows({ db }: OpenedDb): unknown[] {
  return ["injections", "verdicts", "receipt_sessions"].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
  );
}

describe("store history", () => {
  it("hides a memory until it was created", () => {
    const store = newStore();
    const unchanged = addMemory(store, { createdAt: SECOND });
    const demotedLater = addMemory(store, { createdAt: SECOND, state: "hypothesis" });
    addTransition(store, {
      memoryId: demotedLater,
      fromState: "active",
      toState: "hypothesis",
      at: THIRD,
    });
    const states = () => [unchanged, demotedLater].map((id) => stateEverywhere(store, id));

    const playUntil = rewound(store);
    playUntil(FIRST);
    const unborn = states();
    playUntil(SECOND);

    expect({ unborn, born: states() }).toEqual({
      unborn: [inAllTables("revoked"), inAllTables("revoked")],
      born: [inAllTables("active"), inAllTables("active")],
    });
  });

  it("rebuilds a later demotion and revocation", () => {
    const store = newStore();
    const id = addMemory(store, { state: "revoked" });
    addTransition(store, { memoryId: id, fromState: "active", toState: "hypothesis", at: FIRST });
    addTransition(store, { memoryId: id, fromState: "hypothesis", toState: "active", at: SECOND });
    addTransition(store, { memoryId: id, fromState: "active", toState: "revoked", at: THIRD });

    const playUntil = rewound(store);
    const seen = [FROM, FIRST, SECOND, THIRD].map((at) => {
      playUntil(at);
      return stateEverywhere(store, id);
    });

    expect(seen).toEqual(["active", "hypothesis", "active", "revoked"].map(inAllTables));
  });

  it.each([{ storedFirst: "replaced" }, { storedFirst: "replacing" }])(
    "swaps two memories under one key at the same instant, $storedFirst stored first",
    ({ storedFirst }) => {
      const store = newStore();
      const addReplaced = () => addMemory(store, { conflictKey: "deploy.order", state: "revoked" });
      const early = storedFirst === "replaced" ? addReplaced() : undefined;
      const replacing = addMemory(store, { conflictKey: "deploy.order", createdAt: FIRST });
      const replaced = early ?? addReplaced();
      addTransition(store, {
        memoryId: replaced,
        fromState: "active",
        toState: "revoked",
        at: FIRST,
      });
      const states = () => [replaced, replacing].map((id) => stateEverywhere(store, id)[0]);

      const playUntil = rewound(store);
      const before = states();
      playUntil(FIRST);

      expect({ before, after: states() }).toEqual({
        before: ["active", "revoked"],
        after: ["revoked", "active"],
      });
    },
  );

  it("rewinds counters and importance", () => {
    const store = newStore();
    const shown = addMemory(store);
    const judged = addMemory(store);
    const inject = (sessionId: string, at: string) =>
      recordInjections(store, {
        sessionId,
        event: "SessionStart",
        at,
        memoryIds: [shown, judged],
      });
    inject("s1", BEFORE);
    judge(store, "s1", "used", judged, BEFORE);
    const past = { memories: memoryRows(store), history: historyRows(store) };
    inject("s1", FROM);
    inject("s2", FIRST);
    judge(store, "s2", "used", judged, FIRST);
    judge(store, "s2", "not_applicable", shown, SECOND);
    inject("s3", SECOND);
    judge(store, "s3", "wrong", judged, THIRD);
    const today = { memories: memoryRows(store), history: historyRows(store) };
    recordCommandFailure(store.db, { sessionId: "s0", head: "npm test", at: BEFORE });
    resolveCommand(store.db, { sessionId: "s0", head: "npm test", at: BEFORE });
    recordCommandFailure(store.db, { sessionId: "s0", head: "npm test", at: BEFORE });
    claimFailureRecall(store.db, { sessionId: "s0", head: "npm test", at: BEFORE });
    recordRecallEvent(store.db, {
      sessionId: "s0",
      event: "SessionStart",
      at: BEFORE,
      injected: 0,
    });

    const playUntil = rewound(store);
    const atFrom = { memories: memoryRows(store), history: historyRows(store) };
    const sideRows = [
      "failure_recalls",
      "command_failures",
      "session_signals",
      "recall_events",
    ].map((table) => store.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
    playUntil(THIRD);

    expect(atFrom).toEqual(past);
    expect(sideRows).toEqual([0, 0, 0, 0]);
    expect({ memories: memoryRows(store), history: historyRows(store) }).toEqual(today);
  });

  it("verdict op counts once and never demotes", () => {
    const store = newStore();
    const id = addMemory(store);
    const addVerdict = store.db.prepare(
      "INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, 'wrong', ?)",
    );
    for (const sessionId of ["s1", "s2", "s3", "s4"]) {
      addVerdict.run(sessionId, id, BEFORE);
    }
    addVerdict.run("s5", id, FIRST);
    store.db.prepare("UPDATE memories SET wrong_count = 5").run();
    const judged = () => ({
      verdicts: store.db.prepare("SELECT count(*) FROM verdicts").pluck().get(),
      memory: store.db.prepare("SELECT wrong_count AS wrong, state FROM memories").get(),
    });

    const playUntil = rewound(store);
    const before = judged();
    playUntil(FIRST);

    expect({ before, after: judged() }).toEqual({
      before: { verdicts: 4, memory: { wrong: 4, state: "active" } },
      after: { verdicts: 5, memory: { wrong: 5, state: "active" } },
    });
  });

  function judgeOp(session: number, memoryId: string, verdict: FeedbackVerdict): StoreOp {
    return {
      kind: "verdict",
      sessionId: `s${session}`,
      memoryId,
      verdict,
      at: `${DAY}T${10 + session}:30:00.000Z`,
    };
  }

  function showAtTrigger(store: OpenedDb, session: number, memoryId: string): void {
    recordInjections(store, {
      sessionId: `s${session}`,
      event: "PreToolUse",
      at: `${DAY}T${10 + session}:00:00.000Z`,
      memoryIds: [memoryId],
      anchors: new Map([[memoryId, "git push"]]),
    });
  }

  function mutedIds({ db }: OpenedDb): unknown[] {
    return db.prepare("SELECT memory_id FROM muted_anchors").pluck().all();
  }

  function mutedStore(): { store: OpenedDb; id: string; mutedBefore: unknown[] } {
    const store = newStore();
    const id = addMemory(store);
    let mutedBefore: unknown[] = [];
    for (let session = 1; session <= TRIGGER_MUTE_MIN_JUDGED_SESSIONS; session += 1) {
      mutedBefore = mutedIds(store);
      showAtTrigger(store, session, id);
      applyOp(engine, store, judgeOp(session, id, "not_applicable"));
    }
    return { store, id, mutedBefore };
  }

  it("settles triggers after a verdict", () => {
    const { store, id, mutedBefore } = mutedStore();

    expect({ mutedBefore, mutedAfter: mutedIds(store) }).toEqual({
      mutedBefore: [],
      mutedAfter: [id],
    });
  });

  it.each([
    { name: "returns nothing on a used verdict the pass never showed", shown: false },
    { name: "returns the triggers on a used verdict the pass showed", shown: true },
  ])("$name", ({ shown }) => {
    const { store, id } = mutedStore();
    const session = TRIGGER_MUTE_MIN_JUDGED_SESSIONS + 1;
    if (shown) {
      showAtTrigger(store, session, id);
    }

    applyOp(engine, store, judgeOp(session, id, "used"));

    const usedVerdicts = store.db
      .prepare("SELECT session_id FROM verdicts WHERE verdict = 'used'")
      .pluck()
      .all();
    expect({ muted: mutedIds(store), usedVerdicts }).toEqual({
      muted: shown ? [] : [id],
      usedVerdicts: [`s${session}`],
    });
  });

  it("starts without mutes", () => {
    const { store } = mutedStore();

    rewound(store);

    expect(mutedIds(store)).toEqual([]);
  });

  it("counts triggers from zero after a rewind", () => {
    const store = newStore();
    addMemory(store);
    store.db.prepare("UPDATE memories SET triggers_restarted_at = ?").run(THIRD);

    rewound(store);

    expect(store.db.prepare("SELECT triggers_restarted_at FROM memories").pluck().all()).toEqual([
      null,
    ]);
  });

  it("rewinds a store that has no table for mutes and no column for restarted triggers", () => {
    const store = newStore();
    const id = addMemory(store, { state: "revoked" });
    addTransition(store, { memoryId: id, fromState: "active", toState: "revoked", at: FIRST });
    revertToSchemaV9(store);

    rewound(store);

    expect(stateEverywhere(store, id)).toEqual(inAllTables("active"));
  });

  it.each<{ newest: string; rows: Partial<StoreHistory>; end: string | undefined }>([
    {
      newest: "injections",
      rows: {
        injections: [
          { sessionId: "s1", memoryId: "m1", event: "SessionStart", at: THIRD },
          { sessionId: "s1", memoryId: "m1", event: "SessionStart", at: FIRST },
        ],
        recallEvents: [{ sessionId: "s1", event: "SessionStart", at: SECOND }],
        verdicts: [{ sessionId: "s1", memoryId: "m1", verdict: "used", at: FIRST }],
      },
      end: THIRD,
    },
    {
      newest: "recall_events",
      rows: {
        injections: [{ sessionId: "s1", memoryId: "m1", event: "SessionStart", at: FIRST }],
        recallEvents: [{ sessionId: null, event: "SessionStart", at: THIRD }],
        verdicts: [{ sessionId: "s1", memoryId: "m1", verdict: "used", at: SECOND }],
      },
      end: THIRD,
    },
    {
      newest: "verdicts",
      rows: {
        injections: [{ sessionId: "s1", memoryId: "m1", event: "SessionStart", at: FIRST }],
        recallEvents: [{ sessionId: "s1", event: "SessionStart", at: SECOND }],
        verdicts: [{ sessionId: "s1", memoryId: "m1", verdict: "used", at: THIRD }],
      },
      end: THIRD,
    },
    {
      newest: "none",
      rows: { receipts: [{ sessionId: "s1", at: THIRD }] },
      end: undefined,
    },
  ])("ends the window with the newest recorded row: $newest", ({ rows, end }) => {
    const empty = readHistory(newStore().db);

    expect(snapshotEnd({ ...empty, ...rows })).toBe(end);
  });
});
