import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_FILENAME } from "../../../src/cfg";
import type { Db } from "../../../src/db/database";
import { extractEngine } from "../../baseline-engine";
import type { JsonRecord } from "../narrow";
import { REPO_ROOT, RESULTS_DIR } from "../provenance";
import { replayConfig } from "./config";
import type { BashResult, ReplayConfig } from "./model";
import {
  compareSignals,
  loadSignalArm,
  openSignalStore,
  replaySignals,
  runSignalReplay,
  type SignalArm,
  type SignalComparison,
  type SignalRun,
} from "./signals";
import { openFixtureStore } from "./store-fixture";

const MARKER = "zzprivate";
const BUILD = `${MARKER} build`;
const TEST = `${MARKER} test`;
const OLD_COMMIT = "da9a3d462ba592af51183d6a663e583325308e3c";
const DIST = join(REPO_ROOT, "dist");
const BUILDS = join(
  REPO_ROOT,
  "node_modules",
  ".cache",
  "adaptive-cognitive-memory",
  "signals-test",
);

const temporary: string[] = [];
let builds: string;
let oldDist: string;

beforeAll(() => {
  mkdirSync(BUILDS, { recursive: true });
  builds = mkdtempSync(join(BUILDS, "run-"));
  oldDist = join(extractEngine(OLD_COMMIT, builds), "dist");
});

afterAll(() => {
  rmSync(builds, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acm-replay-signals-")));
  temporary.push(root);
  return root;
}

function loop(command: string): string {
  return `for i in 1 2; do ${command}; done`;
}

function clock(time: string): string {
  return `2026-12-14T${time}.000Z`;
}

function bashResult(
  sessionId: string,
  time: string,
  input: JsonRecord,
  key = `${sessionId}-${time}`,
): BashResult {
  return {
    key,
    sessionId,
    at: clock(time),
    input: { session_id: sessionId, cwd: "/synthetic", tool_name: "Bash", ...input },
  };
}

function passed(sessionId: string, time: string, command: string, key?: string): BashResult {
  const input = { hook_event_name: "PostToolUse", tool_input: { command } };
  return bashResult(sessionId, time, input, key);
}

function failed(
  sessionId: string,
  time: string,
  command: string,
  error = "Exit code 1",
  key?: string,
): BashResult {
  const input = { hook_event_name: "PostToolUseFailure", tool_input: { command }, error };
  return bashResult(sessionId, time, input, key);
}

function replayedBy(arm: SignalArm, results: readonly BashResult[]): SignalRun {
  const store = openSignalStore(arm, join(tempRoot(), "store"));
  try {
    return replaySignals(arm, results, store);
  } finally {
    store.db.close();
  }
}

function compared(results: readonly BashResult[]): SignalComparison {
  return compareSignals(
    replayedBy(loadSignalArm(oldDist), results),
    replayedBy(loadSignalArm(DIST), results),
    results,
  );
}

describe("signal replay", () => {
  it("sorts every old moment into one group", () => {
    const comparison = compared([
      failed("same", "09:00:00", BUILD),
      passed("same", "09:01:00", BUILD),
      failed("renamed", "09:00:00", loop(BUILD)),
      passed("renamed", "09:01:00", loop(BUILD)),
      failed("no command", "09:00:00", loop(`cd ${MARKER}`)),
      passed("no command", "09:01:00", loop(`cd ${MARKER}`)),
      failed("later", "09:00:00", loop(BUILD)),
      passed("later", "09:01:00", loop(TEST)),
      passed("later", "09:02:00", BUILD),
      failed("different", "09:00:00", loop(BUILD)),
      passed("different", "09:01:00", loop(TEST)),
      failed("only new", "09:00:00", loop(BUILD)),
      passed("only new", "09:01:00", BUILD),
    ]);

    expect(comparison).toMatchObject({
      moments: { old: 5, new: 4 },
      groups: {
        "same name, same pass": 1,
        "renamed, same pass": 1,
        "no real command": 1,
        "failed command resolved at another pass": 1,
        "failed and passed were different commands": 1,
        unexplained: 0,
      },
      onlyNew: 1,
    });
  });

  it("calls a lost moment of one command unexplained", () => {
    const results = [failed("s1", "09:00:00", BUILD), passed("s1", "09:01:00", BUILD)];
    const heads = new Map(results.map(({ key }) => [key, BUILD]));
    const [failureKey, passKey] = ["s1-09:00:00", "s1-09:01:00"];
    const old = { moments: [{ sessionId: "s1", passKey, failureKey, head: BUILD }], heads };
    const otherSession = [{ sessionId: "s2", passKey: "p2", failureKey: "f2", head: BUILD }];

    const { groups } = compareSignals(old, { moments: otherSession, heads }, results);

    expect(Object.entries(groups).filter(([, count]) => count > 0)).toEqual([["unexplained", 1]]);
  });

  it("counts a moment under the class of its last failure", () => {
    const { classes } = compared([
      failed("terms", "09:00:00", BUILD),
      failed("terms", "09:01:00", BUILD, "Exit code 1\nTypeError: broken"),
      passed("terms", "09:02:00", BUILD),
      failed("other exit", "09:00:00", BUILD, "Exit code 1\nTypeError: broken"),
      failed("other exit", "09:01:00", BUILD, "Exit code 2\nbroken"),
      passed("other exit", "09:02:00", BUILD),
      failed("output", "09:00:00", BUILD, "Exit code 1\nbroken"),
      passed("output", "09:01:00", BUILD),
      failed("silent", "09:00:00", BUILD, "Exit code 1\n \n"),
      passed("silent", "09:01:00", BUILD),
    ]);

    expect(classes).toEqual({
      "error terms": { old: 1, new: 1 },
      "other exit, no terms": { old: 1, new: 1 },
      "exit 1 with output": { old: 1, new: 1 },
      "exit 1 without output": { old: 1, new: 1 },
    });
  });

  it("ignores a background launch and an interrupted failure", () => {
    const launch = {
      hook_event_name: "PostToolUse",
      tool_input: { command: BUILD, run_in_background: true },
    };
    const interrupted = failed("interrupted", "09:00:00", BUILD);
    const { moments } = replayedBy(loadSignalArm(DIST), [
      failed("background", "09:00:00", BUILD),
      bashResult("background", "09:01:00", launch),
      { ...interrupted, input: { ...interrupted.input, is_interrupt: true } },
      passed("interrupted", "09:01:00", BUILD),
      failed("control", "09:00:00", BUILD),
      passed("control", "09:01:00", BUILD),
    ]);

    expect(moments.map(({ sessionId }) => sessionId)).toEqual(["control"]);
  });

  it("orders results of the same time by key", () => {
    const results = [
      failed("s1", "09:00:00", BUILD, "Exit code 1", "a"),
      failed("s1", "09:00:00", BUILD, "Exit code 1", "b"),
      passed("s1", "09:00:00", BUILD, "c"),
      passed("s1", "09:00:00", BUILD, "d"),
    ];
    const arm = loadSignalArm(DIST);

    const run = replayedBy(arm, [...results].reverse());

    expect(run.moments).toEqual([{ sessionId: "s1", failureKey: "b", passKey: "c", head: BUILD }]);
    expect(replayedBy(arm, results)).toEqual(run);
  });

  it("counts failures without a head and named by a shell token", () => {
    const comparison = compared([
      failed("s1", "09:00:00", `cd ${MARKER}`),
      failed("s1", "09:01:00", loop(`cd ${MARKER}`)),
      failed("s1", "09:02:00", loop(BUILD)),
      failed("s1", "09:03:00", BUILD),
      passed("s1", "09:04:00", loop(TEST)),
    ]);

    expect(comparison).toMatchObject({
      failuresWithoutHead: { old: 1, new: 2 },
      failuresNamedByShellToken: { old: 2, new: 0 },
    });
  });

  it("names the result and the error class only when a build throws", () => {
    const arm: SignalArm = {
      ...loadSignalArm(DIST),
      commandHead: (toolInput) => {
        throw new TypeError(`cannot read ${JSON.stringify(toolInput)}`);
      },
    };

    const replay = () => replayedBy(arm, [failed("s1", "09:00:00", BUILD, "Exit code 1", "key-1")]);

    expect(replay).toThrow(new Error("the replay of result key-1 failed: TypeError"));
  });

  it("stops with the name of a missing function", () => {
    const dist = tempRoot();
    mkdirSync(join(dist, "hosts"));
    writeFileSync(join(dist, "hosts", "translate.js"), "exports.hostRequest = () => undefined;\n");

    expect(() => loadSignalArm(dist)).toThrow("does not have the function commandHead");
  });
});

interface Fixture {
  readonly config: ReplayConfig;
  readonly outputDir: string;
}

function seedWindow(db: Db): void {
  const recall = db.prepare(
    "INSERT INTO recall_events (session_id, event, at, injected) VALUES ('s1', 'PreToolUse', ?, 1)",
  );
  const signal = db.prepare(
    "INSERT INTO session_signals (session_id, kind, detail, opened_at) VALUES ('s1', ?, ?, ?)",
  );
  recall.run(clock("10:00:00"));
  signal.run("resolution", "before the window", "2026-12-09T23:59:59.999Z");
  signal.run("resolution", "in the window", clock("09:01:00"));
  signal.run("correction", "another kind", clock("09:01:00"));
  signal.run("resolution", "after the window", clock("10:00:01"));
}

function transcriptOf(projectDir: string): string {
  const row = (type: string, time: string, content: JsonRecord) =>
    JSON.stringify({
      type,
      sessionId: `${MARKER}-session`,
      timestamp: clock(time),
      uuid: `${type}-${time}`,
      cwd: projectDir,
      isSidechain: false,
      message: { content: [content] },
    });
  const bash = (time: string, endTime: string, command: string, error?: string) => [
    row("assistant", time, { type: "tool_use", id: time, name: "Bash", input: { command } }),
    row("user", endTime, {
      type: "tool_result",
      tool_use_id: time,
      is_error: error !== undefined,
      content: error ?? `${MARKER} output`,
    }),
  ];
  const lines = [
    ...bash("09:00:00", "09:00:01", loop(BUILD), `Exit code 1\n${MARKER} is not reachable`),
    ...bash("09:01:00", "09:01:01", loop(BUILD)),
    ...bash("09:02:00", "09:02:01", TEST, "Exit code 2\nTypeError: broken"),
    ...bash("09:03:00", "09:03:01", TEST),
  ];
  return `${lines.join("\n")}\n`;
}

function fixture(seed: (db: Db) => void = seedWindow): Fixture {
  const root = tempRoot();
  const storeDir = join(root, "copy");
  const transcripts = join(root, "profile", "projects");
  for (const dir of [storeDir, transcripts, RESULTS_DIR]) {
    mkdirSync(dir, { recursive: true });
  }
  const { db } = openFixtureStore(storeDir);
  try {
    seed(db);
  } finally {
    db.close();
  }
  writeFileSync(join(transcripts, "s1.jsonl"), transcriptOf(join(root, `${MARKER}-project`)));
  const parent = mkdtempSync(join(RESULTS_DIR, "signals-test-"));
  temporary.push(parent);
  return {
    config: {
      store: join(storeDir, DB_FILENAME),
      old: { kind: "dist", dir: oldDist },
      new: { kind: "dist", dir: DIST },
      transcripts: [transcripts],
      from: "2026-12-10T00:00:00.000Z",
    },
    outputDir: join(parent, "replay"),
  };
}

function buildThatOpensNoMoment(): string {
  const root = mkdtempSync(join(builds, "silent-"));
  cpSync(DIST, join(root, "dist"), { recursive: true });
  appendFileSync(join(root, "dist", "db", "signals.js"), "\nexports.resolveCommand = () => {};\n");
  return join(root, "dist");
}

function reportOf({ outputDir }: Fixture): string {
  return readFileSync(join(outputDir, "signals.md"), "utf8");
}

function cells(report: string, label: string): string[] {
  const line = report.split("\n").find((candidate) => candidate.startsWith(`| ${label} |`));
  return (line ?? "")
    .split("|")
    .slice(2, -1)
    .map((cell) => cell.trim());
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("signal replay run", () => {
  it("writes the same report twice", async () => {
    const run = fixture();
    const untouched = { "report.md": "recall report\n", "labels.md": "- [x] ticked\n" };
    mkdirSync(run.outputDir);
    for (const [name, content] of Object.entries(untouched)) {
      writeFileSync(join(run.outputDir, name), content);
    }

    await runSignalReplay(run.config, run.outputDir, () => {});
    const first = reportOf(run);
    await runSignalReplay(run.config, run.outputDir, () => {});

    expect(reportOf(run)).toBe(first);
    expect({
      passed: cells(first, "Passed commands"),
      failed: cells(first, "Failed commands"),
      recorded: cells(first, "Moments the store recorded in the window"),
      same: cells(first, "same name, same pass"),
      renamed: cells(first, "renamed, same pass"),
      sum: cells(first, "Sum, all moments of the old build"),
      terms: cells(first, "error terms"),
      output: cells(first, "exit 1 with output"),
      total: cells(first, "All moments"),
      onlyNew: cells(first, "Moments only the new build opens"),
      withoutHead: cells(first, "Failures without a command name"),
      shellToken: cells(first, "Failures named by a shell word"),
    }).toEqual({
      passed: ["2"],
      failed: ["2"],
      recorded: ["1"],
      same: ["1"],
      renamed: ["1"],
      sum: ["2"],
      terms: ["1", "1"],
      output: ["1", "1"],
      total: ["2", "2"],
      onlyNew: ["0"],
      withoutHead: ["0", "0"],
      shellToken: ["1", "0"],
    });
    expect(readdirSync(run.outputDir).sort()).toEqual(["labels.md", "report.md", "signals.md"]);
    for (const [name, content] of Object.entries(untouched)) {
      expect(readFileSync(join(run.outputDir, name), "utf8")).toBe(content);
    }
    expect(statSync(join(run.outputDir, "signals.md")).mode & 0o777).toBe(0o600);
  });

  it("never opens a store outside its work folder", async () => {
    const run = fixture();
    const live = join(tempRoot(), "live");
    mkdirSync(live);
    vi.stubEnv("HOME", live);
    vi.stubEnv("ACM_DATA_DIR", live);
    vi.stubEnv("ACM_DB_PATH", join(live, DB_FILENAME));
    const snapshot = sha256(run.config.store);

    await runSignalReplay(run.config, run.outputDir, () => {});

    expect(cells(reportOf(run), "All moments")).toEqual(["2", "2"]);
    expect(readdirSync(live)).toEqual([]);
    expect(sha256(run.config.store)).toBe(snapshot);
  });

  it("keeps commands out of report and console", async () => {
    const run = fixture();
    const consoles = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );

    await runSignalReplay(run.config, run.outputDir);

    const printed = consoles.flatMap((spy) => spy.mock.calls.flat()).join("\n");
    expect(printed).toContain("signals.md");
    expect(printed).not.toContain(MARKER);
    expect(reportOf(run)).not.toContain(MARKER);
  });

  it("writes the report and fails when a moment is unexplained", async () => {
    const run = fixture();
    const config: ReplayConfig = {
      ...run.config,
      old: { kind: "dist", dir: DIST },
      new: { kind: "dist", dir: buildThatOpensNoMoment() },
    };

    await expect(runSignalReplay(config, run.outputDir, () => {})).rejects.toThrow(
      "2 moments of the old build are unexplained",
    );

    expect(cells(reportOf(run), "unexplained")).toEqual(["2"]);
    expect(readdirSync(run.outputDir)).toEqual(["signals.md"]);
  });

  it("stops while another replay is running", async () => {
    const run = fixture();
    const running = `work-${process.ppid}`;
    mkdirSync(join(run.outputDir, running), { recursive: true });

    await expect(runSignalReplay(run.config, run.outputDir, () => {})).rejects.toThrow(
      "another replay is running",
    );

    expect(readdirSync(run.outputDir)).toEqual([running]);
  });

  it("stops when the snapshot starts no window", async () => {
    const run = fixture(() => {});

    await expect(runSignalReplay(run.config, run.outputDir, () => {})).rejects.toThrow(
      /REPLAY_STORE.*REPLAY_FROM/,
    );

    expect(readdirSync(run.outputDir)).toEqual([]);
  });

  it("refuses the live store before writing anything", async () => {
    const { config, outputDir } = fixture();
    const env = {
      HOME: join(dirname(config.store), "home"),
      ACM_DATA_DIR: dirname(config.store),
      REPLAY_STORE: config.store,
      REPLAY_OLD: "HEAD",
      REPLAY_TRANSCRIPTS: config.transcripts.join(":"),
    };

    await expect(async () => runSignalReplay(replayConfig(env), outputDir)).rejects.toThrow(
      "live store",
    );

    expect(existsSync(outputDir)).toBe(false);
  });
});
