import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DB_FILENAME } from "../../../src/cfg";
import type { OpenedDb } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import { recordInjections, recordReceipt } from "../../../src/db/injections";
import { SCHEMA_VERSION } from "../../../src/db/schema";
import { TRIGGER_MUTE_MIN_JUDGED_SESSIONS } from "../../../src/lifecycle";
import { type Engine, loadEngine, newLocationCache } from "./engine";
import { readHistory, type StoreHistory } from "./history";
import type { ReplayEvent, ShownLines } from "./model";
import { applyRepairs } from "./repairs";
import { clearLeftovers, createWorkFolder, joinRecorded, type PassInput, runPass } from "./run";
import { addMemory, openFixtureStore } from "./store-fixture";

const DIST = join(process.cwd(), "dist");
const FROM = "2026-12-10T00:00:00.000Z";
const BASE_MS = Date.parse("2026-12-14T09:00:00.000Z");
const DEPLOY = "zzreplay deploy";
const RELEASE = "zzreplay release";
const PRIVATE_TEXT = "words from a private prompt";
const NO_HISTORY: StoreHistory = {
  memories: [],
  transitions: [],
  injections: [],
  verdicts: [],
  receipts: [],
  recallEvents: [],
};

const engine = loadEngine(DIST, newLocationCache());
const temporary: string[] = [];

function tempDir(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `acm-replay-${name}-`)));
  temporary.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function at(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

function replayEvent(
  key: string,
  offsetMs: number,
  fields: Partial<ReplayEvent> = {},
): ReplayEvent {
  return {
    key,
    event: "PreToolUse",
    sessionId: "s1",
    at: at(offsetMs),
    projectDir: "/project",
    branch: undefined,
    sidechain: false,
    toolUseId: undefined,
    typed: false,
    input: {},
    ...fields,
  };
}

function attachment(toolUseId: string, offsetMs: number, memoryId: string): ShownLines {
  return {
    sessionId: "s1",
    event: "PreToolUse",
    toolUseId,
    at: at(offsetMs),
    memoryIds: [memoryId],
  };
}

describe("join of recorded lines", () => {
  interface JoinCase {
    readonly name: string;
    readonly event?: RecallEventName;
    readonly events: readonly ReplayEvent[];
    readonly shown?: readonly ShownLines[];
    readonly recorded: readonly number[];
    readonly joined: readonly (string | undefined)[];
  }

  const failure = { event: "PostToolUseFailure" } as const;

  it.each<JoinCase>([
    {
      name: "tool-call id beats a nearer call and takes its event",
      events: [
        replayEvent("own", -5000, { toolUseId: "t-own" }),
        replayEvent("near", -50, { toolUseId: "t-near" }),
      ],
      shown: [attachment("t-own", 10, "m2")],
      recorded: [-4990, 0],
      joined: ["near", "own"],
    },
    {
      name: "attachment with other memory ids does not count",
      events: [
        replayEvent("own", -5000, { toolUseId: "t-own" }),
        replayEvent("near", -50, { toolUseId: "t-near" }),
      ],
      shown: [attachment("t-own", 10, "m9")],
      recorded: [0],
      joined: ["near"],
    },
    {
      name: "attachment more than 60 s away does not count",
      events: [
        replayEvent("own", -5000, { toolUseId: "t-own" }),
        replayEvent("near", -50, { toolUseId: "t-near" }),
      ],
      shown: [attachment("t-own", 60_001, "m1")],
      recorded: [0],
      joined: ["near"],
    },
    {
      name: "start row 200 ms after the recorded time",
      event: "SessionStart",
      events: [replayEvent("start", 200, { event: "SessionStart" })],
      recorded: [0],
      joined: ["start"],
    },
    {
      name: "failure row 24 ms after, not the one 30 s before",
      ...failure,
      events: [replayEvent("older", -30_000, failure), replayEvent("later", 24, failure)],
      recorded: [0],
      joined: ["later"],
    },
    {
      name: "closer time gets the event, the other its next free one",
      events: [replayEvent("between", 90), replayEvent("free", 20_000)],
      recorded: [0, 100],
      joined: ["free", "between"],
    },
    {
      name: "closer time gets the event, nothing is left for the other",
      events: [replayEvent("between", 90)],
      recorded: [0, 100],
      joined: [undefined, "between"],
    },
    {
      name: "60 s before",
      events: [replayEvent("edge", -60_000)],
      recorded: [0],
      joined: ["edge"],
    },
    {
      name: "60 s after",
      events: [replayEvent("edge", 60_000)],
      recorded: [0],
      joined: ["edge"],
    },
    {
      name: "more than 60 s before",
      events: [replayEvent("edge", -60_001)],
      recorded: [0],
      joined: [undefined],
    },
    {
      name: "more than 60 s after",
      events: [replayEvent("edge", 60_001)],
      recorded: [0],
      joined: [undefined],
    },
    {
      name: "equal distance: the earlier recorded time",
      events: [replayEvent("middle", 100)],
      recorded: [200, 0],
      joined: [undefined, "middle"],
    },
    {
      name: "equal distance: the smaller event key",
      events: [replayEvent("b", -100), replayEvent("a", 100)],
      recorded: [0],
      joined: ["a"],
    },
    {
      name: "never another session or type",
      events: [
        replayEvent("other-session", 0, { sessionId: "s2" }),
        replayEvent("other-type", 0, failure),
      ],
      recorded: [0],
      joined: [undefined],
    },
  ])(
    "joins by tool-call id, then by nearest time: $name",
    ({ event = "PreToolUse", events, shown = [], recorded, joined }) => {
      const injections = recorded.map((offsetMs, index) => ({
        sessionId: "s1",
        memoryId: `m${index + 1}`,
        event,
        at: at(offsetMs),
      }));

      const { lines } = joinRecorded(events, { ...NO_HISTORY, injections }, shown, FROM);

      expect(lines).toEqual(
        injections.map((injection, index) => ({ ...injection, eventKey: joined[index] })),
      );
    },
  );

  it("moves a joined event to its recorded time", () => {
    const events = [replayEvent("a", 0), replayEvent("b", 100), replayEvent("c", 100)];
    const injections = [
      { sessionId: "s1", memoryId: "m1", event: "PreToolUse", at: "2026-12-09T23:59:59.999Z" },
      { sessionId: "s1", memoryId: "m1", event: "PreToolUse", at: at(40) },
      { sessionId: "s1", memoryId: "m2", event: "PreToolUse", at: at(40) },
      { sessionId: "s1", memoryId: "m1", event: "PreToolUse", at: at(150) },
    ] as const;

    const joined = joinRecorded(events, { ...NO_HISTORY, injections }, [], FROM);

    expect(joined.events.map(({ key, at: time }) => [key, time])).toEqual([
      ["a", at(40)],
      ["c", at(100)],
      ["b", at(150)],
    ]);
    expect(joined.lines.map(({ memoryId, eventKey }) => [memoryId, eventKey])).toEqual([
      ["m1", "a"],
      ["m2", "a"],
      ["m1", "b"],
    ]);
  });
});

interface Snapshot {
  readonly storePath: string;
  readonly workDir: string;
  readonly projectDir: string;
  readonly projectId: string;
}

function snapshotStore(seed: (store: OpenedDb, projectId: string) => void = () => {}): Snapshot & {
  readonly history: StoreHistory;
} {
  const storeDir = tempDir("store");
  const projectDir = tempDir("project");
  const projectId = engine.projectIdOf(projectDir);
  const store = openFixtureStore(storeDir);
  try {
    seed(store, projectId);
    return {
      storePath: join(storeDir, DB_FILENAME),
      workDir: tempDir("work"),
      projectDir,
      projectId,
      history: readHistory(store.db),
    };
  } finally {
    store.db.close();
  }
}

function passInput(
  snapshot: ReturnType<typeof snapshotStore>,
  events: readonly ReplayEvent[],
  overrides: Partial<PassInput> = {},
): PassInput {
  return {
    engine,
    distDir: DIST,
    storePath: snapshot.storePath,
    workDir: snapshot.workDir,
    history: snapshot.history,
    events,
    replayed: new Set(["s1"]),
    from: FROM,
    mode: "recorded",
    ...overrides,
  };
}

function hookEvent(
  key: string,
  offsetMs: number,
  projectDir: string,
  hook: { readonly command: string } | { readonly source: string },
  sessionId = "s1",
): ReplayEvent {
  const event = "source" in hook ? "SessionStart" : "PreToolUse";
  return replayEvent(key, offsetMs, {
    event,
    sessionId,
    projectDir,
    input: {
      hook_event_name: event,
      session_id: sessionId,
      cwd: projectDir,
      ...("source" in hook ? hook : { tool_name: "Bash", tool_input: hook }),
    },
  });
}

function firing(fire: Engine["fire"]): Engine {
  return { ...engine, fire };
}

function repeated(count: number, event: RecallEventName): ReplayEvent[] {
  return Array.from({ length: count }, (_, index) =>
    replayEvent(`${event}-${index}`, index, { event }),
  );
}

describe("replay pass", () => {
  it("fires the event before a store change of the same time", async () => {
    const created: string[] = [];
    const snapshot = snapshotStore((store, projectId) => {
      for (const offsetMs of [-1, 0]) {
        created.push(addMemory(store, { projectId, kind: "constraint", createdAt: at(offsetMs) }));
      }
    });
    const start = hookEvent("start", 0, snapshot.projectDir, { source: "startup" });

    const { lines } = await runPass(passInput(snapshot, [start]));

    expect(lines).toEqual([
      {
        key: "start",
        event: "SessionStart",
        sessionId: "s1",
        memoryId: created[0],
        at: at(0),
        contextStart: at(0),
      },
    ]);
  });

  it.each([
    {
      name: "recorded mode leaves only recorded rows",
      mode: "recorded",
      shownAfterwards: ["arm"],
      kept: [
        ["s1", "recorded"],
        ["s2", "recorded"],
      ],
      armMemory: { count: 0, last: null, importance: 0.5 },
    },
    {
      name: "free mode drops recorded rows of replayed sessions only",
      mode: "free",
      shownAfterwards: ["recorded"],
      kept: [
        ["s1", "arm"],
        ["s1", "recorded"],
        ["s2", "recorded"],
      ],
      armMemory: { count: 1, last: at(0), importance: 1 / 3 },
    },
  ] as const)("$name", async ({ mode, shownAfterwards, kept, armMemory }) => {
    const ids = { arm: "", recorded: "" };
    const snapshot = snapshotStore((store, projectId) => {
      const remember = (anchors: readonly string[]) =>
        addMemory(store, { projectId, kind: "procedure", anchors });
      ids.arm = remember([DEPLOY, RELEASE]);
      ids.recorded = remember([RELEASE]);
      recordReceipt(store, "s1", at(-1000));
      for (const sessionId of ["s1", "s2"]) {
        recordInjections(store, {
          sessionId,
          event: "PreToolUse",
          at: at(0),
          memoryIds: [ids.recorded],
        });
      }
    });
    const { projectDir } = snapshot;
    let left: unknown;

    const { lines } = await runPass(
      passInput(
        snapshot,
        [
          hookEvent("deploy", 0, projectDir, { command: DEPLOY }),
          hookEvent("other session", 0, projectDir, { command: DEPLOY }, "s2"),
          hookEvent("release", 1000, projectDir, { command: RELEASE }),
          hookEvent("last", 2000, projectDir, { command: "zzreplay nothing" }),
        ],
        {
          mode,
          beforeEvent: async ({ key }, { db }) => {
            if (key === "last") {
              left = {
                kept: db
                  .prepare(
                    "SELECT session_id, memory_id FROM injections ORDER BY session_id, memory_id",
                  )
                  .raw()
                  .all(),
                armMemory: db
                  .prepare(
                    `SELECT injection_count AS count, last_injected_at AS last, importance
                     FROM memories WHERE id = ?`,
                  )
                  .get(ids.arm),
              };
            }
          },
        },
      ),
    );

    expect(lines.map(({ key, memoryId }) => [key, memoryId])).toEqual([
      ["deploy", ids.arm],
      ...shownAfterwards.map((name) => ["release", ids[name]]),
    ]);
    expect(left).toEqual({
      kept: kept.map(([sessionId, name]) => [sessionId, ids[name]]),
      armMemory,
    });
  });

  it("sets contextStart to the last start of the session", async () => {
    const start = { event: "SessionStart" } as const;
    const events = [
      replayEvent("before", 0),
      replayEvent("first start", 1000, start),
      replayEvent("after first", 2000),
      replayEvent("other start", 3000, { ...start, sessionId: "s2" }),
      replayEvent("still first", 4000),
      replayEvent("second start", 5000, start),
      replayEvent("after second", 6000),
    ];

    const { lines } = await runPass(
      passInput(snapshotStore(), events, {
        replayed: new Set(["s1", "s2"]),
        engine: firing(async () => ({ ids: ["m1"], degraded: false })),
      }),
    );

    expect(lines.map(({ key, contextStart }) => [key, contextStart])).toEqual([
      ["before", ""],
      ["first start", at(1000)],
      ["after first", at(1000)],
      ["other start", at(3000)],
      ["still first", at(1000)],
      ["second start", at(5000)],
      ["after second", at(5000)],
    ]);
  });

  it("lets the runtime release closed databases between two events", async () => {
    const releasedBefore: boolean[] = [];
    let released = false;
    const releasing = firing(async () => {
      releasedBefore.push(released);
      setImmediate(() => {
        released = true;
      });
      return { ids: [], degraded: false };
    });

    await runPass(passInput(snapshotStore(), repeated(2, "PreToolUse"), { engine: releasing }));

    expect(releasedBefore).toEqual([false, true]);
  });

  it("stops when more than 1% of one event type fails", async () => {
    const events = [...repeated(100, "PreToolUse"), ...repeated(2, "UserPromptSubmit")];
    const failing = firing(async ({ input }) => {
      if (input.hook_event_name === "UserPromptSubmit") {
        throw new TypeError(PRIVATE_TEXT);
      }
      return { ids: [], degraded: false };
    });

    await expect(
      runPass(
        passInput(
          snapshotStore(),
          events.map((event) => ({ ...event, input: { hook_event_name: event.event } })),
          { engine: failing },
        ),
      ),
    ).rejects.toThrow(
      new Error("1 of 2 UserPromptSubmit events failed, more than 1%: TypeError 1"),
    );
  });

  it("goes on while 1% of one event type fails", async () => {
    let fired = 0;
    const failingTwice = firing(async () => {
      fired += 1;
      if (fired === 1) {
        throw new TypeError(PRIVATE_TEXT);
      }
      return { ids: [`m${fired}`], degraded: fired === 2 };
    });

    const { lines, failed, failedClasses } = await runPass(
      passInput(snapshotStore(), repeated(200, "PreToolUse"), { engine: failingTwice }),
    );

    expect({ shown: lines.length, first: lines[0]?.memoryId, failed, failedClasses }).toEqual({
      shown: 198,
      first: "m3",
      failed: { SessionStart: 0, UserPromptSubmit: 0, PreToolUse: 2, PostToolUseFailure: 0 },
      failedClasses: { TypeError: 1, Degraded: 1 },
    });
  });

  it("counts failures by class and system code", async () => {
    const codes = ["ENOENT", PRIVATE_TEXT];
    const failing = firing(async () => {
      const code = codes.shift();
      if (code !== undefined) {
        throw Object.assign(new Error(PRIVATE_TEXT), { code });
      }
      return { ids: [], degraded: false };
    });

    const { failedClasses } = await runPass(
      passInput(snapshotStore(), repeated(200, "PreToolUse"), { engine: failing }),
    );

    expect(failedClasses).toEqual({ "Error ENOENT": 1, Error: 1 });
  });

  it("removes the copy after a failure", async () => {
    const snapshot = snapshotStore();
    chmodSync(snapshot.storePath, 0o644);
    let seen: unknown;
    const observing = firing(async (_event, env) => {
      const dataDir = env.ACM_DATA_DIR ?? "";
      seen = {
        inside: dirname(dataDir) === snapshot.workDir,
        folderMode: statSync(dataDir).mode & 0o777,
        copyMode: statSync(join(dataDir, DB_FILENAME)).mode & 0o777,
      };
      throw new TypeError(PRIVATE_TEXT);
    });

    const pass = runPass(passInput(snapshot, repeated(1, "PreToolUse"), { engine: observing }));

    await expect(pass).rejects.toThrow("1 of 1 PreToolUse events failed");
    expect(seen).toEqual({ inside: true, folderMode: 0o700, copyMode: 0o600 });
    expect(readdirSync(snapshot.workDir)).toEqual([]);
  });

  it("runs beforePass before the rewind", async () => {
    const snapshot = snapshotStore((store, projectId) => {
      addMemory(store, { projectId });
    });
    const triggerState = ({ db }: OpenedDb) => ({
      restarted: db.prepare("SELECT triggers_restarted_at FROM memories").pluck().all(),
      muted: db.prepare("SELECT anchor FROM muted_anchors").pluck().all(),
    });
    const seen: unknown[] = [];

    await runPass(
      passInput(snapshot, repeated(1, "PreToolUse"), {
        engine: firing(async () => ({ ids: [], degraded: false })),
        beforePass: async (store) => {
          store.db.prepare("UPDATE memories SET triggers_restarted_at = ?").run(at(0));
          store.db
            .prepare(
              `INSERT INTO muted_anchors (memory_id, event, anchor, muted_at, judged_sessions, used_sessions)
               SELECT id, 'PreToolUse', ?, ?, 10, 0 FROM memories`,
            )
            .run(DEPLOY, at(0));
          seen.push(triggerState(store));
        },
        beforeEvent: async (_event, store) => {
          seen.push(triggerState(store));
        },
      }),
    );

    expect(seen).toEqual([
      { restarted: [at(0)], muted: [DEPLOY] },
      { restarted: [null], muted: [] },
    ]);
  });

  it("removes the copy when beforePass fails", async () => {
    const snapshot = snapshotStore();

    const pass = runPass(
      passInput(snapshot, [], {
        beforePass: async () => {
          throw new TypeError(PRIVATE_TEXT);
        },
      }),
    );

    await expect(pass).rejects.toThrow(new TypeError(PRIVATE_TEXT));
    expect(readdirSync(snapshot.workDir)).toEqual([]);
  });

  it("mutes a repaired memory", async () => {
    const sessions = Array.from({ length: TRIGGER_MUTE_MIN_JUDGED_SESSIONS }, (_, index) => ({
      sessionId: `s${index}`,
      firedMs: index * 60_000,
    }));
    const narrower = `${DEPLOY} staging`;
    let noisy = "";
    const snapshot = snapshotStore((store, projectId) => {
      noisy = addMemory(store, { projectId, kind: "procedure", anchors: [DEPLOY] });
      const judge = store.db.prepare(
        `INSERT INTO verdicts (session_id, memory_id, verdict, at)
         VALUES (?, ?, 'not_applicable', ?)`,
      );
      for (const { sessionId, firedMs } of sessions) {
        judge.run(sessionId, noisy, at(firedMs + 1000));
      }
    });
    const events = [...sessions, { sessionId: "last", firedMs: sessions.length * 60_000 }].map(
      ({ sessionId, firedMs }) =>
        hookEvent(sessionId, firedMs, snapshot.projectDir, { command: narrower }, sessionId),
    );
    let muted: unknown;

    await runPass(
      passInput(snapshot, events, {
        mode: "free",
        replayed: new Set(events.map(({ sessionId }) => sessionId)),
        beforePass: async (store) => {
          await applyRepairs(engine, store, [
            { id: noisy, batch: 1, basis: at(0), decision: "open", anchors: [narrower] },
          ]);
        },
        afterPass: ({ db }) => {
          muted = db.prepare("SELECT memory_id, anchor FROM muted_anchors").raw().all();
        },
      }),
    );

    expect(muted).toEqual([[noisy, narrower]]);
  });

  it("reads the store after the last event", async () => {
    let remembered = "";
    const snapshot = snapshotStore((store, projectId) => {
      remembered = addMemory(store, { projectId, kind: "procedure", anchors: [DEPLOY] });
    });
    const events = [hookEvent("deploy", 0, snapshot.projectDir, { command: DEPLOY })];
    let left: unknown;

    await runPass(
      passInput(snapshot, events, {
        mode: "free",
        afterPass: ({ db }) => {
          left = db.prepare("SELECT memory_id FROM injections").pluck().all();
        },
      }),
    );

    expect(left).toEqual([remembered]);
    expect(readdirSync(snapshot.workDir)).toEqual([]);
  });

  it("removes the copy when reading the store afterwards fails", async () => {
    const snapshot = snapshotStore();

    const pass = runPass(
      passInput(snapshot, [], {
        afterPass: () => {
          throw new TypeError(PRIVATE_TEXT);
        },
      }),
    );

    await expect(pass).rejects.toThrow(new TypeError(PRIVATE_TEXT));
    expect(readdirSync(snapshot.workDir)).toEqual([]);
  });

  it.each([
    { name: "a build that mutes", settleTriggers: engine.writers.settleTriggers, watched: 1 },
    { name: "a build that mutes nothing", settleTriggers: undefined, watched: 0 },
  ])("watches the mutes of $name", async ({ settleTriggers, watched }) => {
    let triggers: unknown;

    await runPass(
      passInput(snapshotStore(), [], {
        engine: { ...engine, writers: { ...engine.writers, settleTriggers } },
        afterPass: ({ db }) => {
          triggers = db
            .prepare("SELECT count(*) FROM temp.sqlite_schema WHERE type = 'trigger'")
            .pluck()
            .get();
        },
      }),
    );

    expect(triggers).toBe(watched);
  });

  it("says so when the store is newer than the build", async () => {
    const snapshot = snapshotStore(({ db }) => {
      db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
        String(SCHEMA_VERSION + 1),
      );
    });

    await expect(runPass(passInput(snapshot, []))).rejects.toThrow(
      "the snapshot must be older than the schema change",
    );
    expect(readdirSync(snapshot.workDir)).toEqual([]);
  });
});

describe("work folder", () => {
  function leftover(outputDir: string, name: string): string {
    const folder = join(outputDir, name);
    mkdirSync(join(folder, "pass-1"), { recursive: true });
    writeFileSync(join(folder, "pass-1", DB_FILENAME), "copy");
    return folder;
  }

  it("clears a leftover of a dead run", () => {
    const outputDir = tempDir("output");
    const { pid } = spawnSync(process.execPath, ["--version"]);
    leftover(outputDir, `work-${pid}`);
    writeFileSync(join(outputDir, "labels.md"), "sheet");

    clearLeftovers(outputDir);

    expect(readdirSync(outputDir)).toEqual(["labels.md"]);
  });

  it("refuses a running one", () => {
    const outputDir = tempDir("output");
    const folder = createWorkFolder(outputDir);

    expect(() => clearLeftovers(outputDir)).toThrow(
      new Error(`another replay is running: ${folder}`),
    );
    expect({
      left: readdirSync(outputDir),
      name: basename(folder),
      mode: statSync(folder).mode & 0o777,
    }).toEqual({
      left: [`work-${process.pid}`],
      name: `work-${process.pid}`,
      mode: 0o700,
    });
  });

  it("refuses a running one of another user", () => {
    const outputDir = tempDir("output");
    const folder = leftover(outputDir, "work-1");

    expect(() => clearLeftovers(outputDir)).toThrow(
      new Error(`another replay is running: ${folder}`),
    );
    expect(readdirSync(outputDir)).toEqual(["work-1"]);
  });

  it.each(["work-abc", "work-0", "work-4294967297"])("keeps and names %s", (name) => {
    const outputDir = tempDir("output");
    const folder = leftover(outputDir, name);

    expect(() => clearLeftovers(outputDir)).toThrow(
      new Error(`not a work folder of a replay, remove it by hand: ${folder}`),
    );
    expect(readdirSync(outputDir)).toEqual([name]);
  });
});
