import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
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
import { afterEach, describe, expect, it } from "vitest";
import { DB_FILENAME } from "../../../src/cfg";
import type { OpenedDb } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import { recordInjections, recordReceipt } from "../../../src/db/injections";
import { resolveProjectId } from "../../../src/ids";
import type { FeedbackVerdict } from "../../../src/lifecycle";
import type { MemoryKind } from "../../../src/policy";
import type { JsonRecord } from "../narrow";
import { REPO_ROOT, RESULTS_DIR } from "../provenance";
import { copyBuildWithoutTriggers } from "./build-fixture";
import { replayConfig } from "./config";
import type { ReplayConfig } from "./model";
import { runReplay } from "./replay";
import { addMemory, openFixtureStore } from "./store-fixture";

const MARKER = "zzprivate";
const DEPLOY = `${MARKER} deploy`;
const MIGRATE = `${MARKER} migrate`;
const NOISY_SESSIONS = Array.from({ length: 11 }, (_, index) => ({
  id: `m${index}`,
  minute: `10:${index + 10}`,
}));
const FROM = "2026-12-10T00:00:00.000Z";
const SESSION = "s1";
const OUR_HOOK = 'node "$CLAUDE_PLUGIN_ROOT/dist/hooks.js"';
const DIST = { kind: "dist", dir: join(REPO_ROOT, "dist") } as const;
const REAL_OUTPUT = join(RESULTS_DIR, "replay");
const UNREADABLE = 0o000;

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function clock(time: string): string {
  return `2026-12-14T${time}.000Z`;
}

function row(type: string, time: string, fields: JsonRecord): JsonRecord {
  return {
    type,
    sessionId: SESSION,
    timestamp: clock(time),
    uuid: `${type}-${time}`,
    isSidechain: false,
    ...fields,
  };
}

function start(time: string): JsonRecord {
  return row("attachment", time, {
    attachment: {
      type: "hook_success",
      hookEvent: "SessionStart",
      hookName: "SessionStart:startup",
      command: OUR_HOOK,
      stdout: "",
      toolUseID: `start-${time}`,
    },
  });
}

function prompt(time: string, content: string): JsonRecord {
  return row("user", time, { message: { content }, promptId: `prompt-${time}` });
}

function bash(time: string, command: string): JsonRecord {
  return row("assistant", time, {
    message: {
      content: [{ type: "tool_use", id: `call-${time}`, name: "Bash", input: { command } }],
    },
  });
}

function failure(time: string, callTime: string): JsonRecord {
  return row("user", time, {
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: `call-${callTime}`,
          is_error: true,
          content: `Exit code 1\n${MARKER} is not reachable`,
        },
      ],
    },
  });
}

interface Fixture {
  readonly config: ReplayConfig;
  readonly outputDir: string;
  readonly transcripts: string;
  readonly deployMemory: string;
  append(...rows: readonly (JsonRecord | string)[]): void;
  addSession(sessionId: string, ...rows: readonly JsonRecord[]): void;
}

function recordRecall(
  { db }: OpenedDb,
  sessionId: string,
  event: RecallEventName,
  time: string,
): void {
  db.prepare("INSERT INTO recall_events (session_id, event, at, injected) VALUES (?, ?, ?, 1)").run(
    sessionId,
    event,
    time,
  );
}

function judgeUseless({ db }: OpenedDb, sessionId: string, memoryId: string, time: string): void {
  db.prepare(
    "INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, 'not_applicable', ?)",
  ).run(sessionId, memoryId, clock(time));
}

function addNoisySessions(run: Fixture): void {
  for (const { id, minute } of NOISY_SESSIONS) {
    run.addSession(id, bash(`${minute}:00`, MIGRATE));
  }
}

function seedStore(store: OpenedDb, projectId: string): { deployMemory: string } {
  const remember = (kind: MemoryKind, text: string, anchors: readonly string[] = []) => {
    const id = addMemory(store, { projectId, kind, anchors });
    store.db
      .prepare(
        "UPDATE memories SET title = @text, abstract = @text, content = @text WHERE id = @id",
      )
      .run({ id, text: `${MARKER} ${text}` });
    return id;
  };
  const judge = (memoryId: string, verdict: FeedbackVerdict) => {
    store.db
      .prepare("INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, ?, ?)")
      .run(SESSION, memoryId, verdict, clock("09:08:00"));
  };
  const startMemory = remember("constraint", "never skip the staging check");
  const deployMemory = remember("procedure", "export the token first", [DEPLOY]);
  recordReceipt(store, SESSION, clock("09:00:00"));
  recordInjections(store, {
    sessionId: SESSION,
    event: "SessionStart",
    at: clock("09:00:00"),
    memoryIds: [startMemory],
  });
  recordInjections(store, {
    sessionId: SESSION,
    event: "PreToolUse",
    at: clock("09:02:00"),
    memoryIds: [deployMemory],
  });
  judge(startMemory, "not_applicable");
  judge(deployMemory, "used");
  recordRecall(store, SESSION, "SessionStart", clock("09:00:00"));
  recordRecall(store, SESSION, "PreToolUse", clock("09:02:00"));
  recordRecall(store, SESSION, "PreToolUse", clock("09:10:00"));
  return { deployMemory };
}

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acm-replay-run-")));
  temporary.push(root);
  return root;
}

function newOutputDir(): string {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const parent = mkdtempSync(join(RESULTS_DIR, "replay-test-"));
  temporary.push(parent);
  return join(parent, "replay");
}

function fixture(
  seed: (store: OpenedDb, projectId: string) => { deployMemory: string } = seedStore,
): Fixture {
  const root = tempRoot();
  const projectDir = join(root, `${MARKER}-project`);
  const storeDir = join(root, "copy");
  const transcripts = join(root, "profile", "projects");
  for (const dir of [projectDir, storeDir, transcripts]) {
    mkdirSync(dir, { recursive: true });
  }
  const store = openFixtureStore(storeDir);
  let seeded: { deployMemory: string };
  try {
    seeded = seed(store, resolveProjectId(projectDir));
  } finally {
    store.db.close();
  }
  const write = (sessionId: string, rows: readonly (JsonRecord | string)[]) => {
    const lines = rows.map((line) =>
      typeof line === "string"
        ? line
        : JSON.stringify({ cwd: projectDir, gitBranch: `feat/${MARKER}`, ...line, sessionId }),
    );
    appendFileSync(join(transcripts, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
  };
  write(SESSION, [
    start("09:00:00"),
    prompt("09:01:00", `${MARKER} please ship the release`),
    bash("09:02:00", DEPLOY),
    failure("09:03:00", "09:02:00"),
    `{"type":"user","message":"${MARKER} damaged`,
    bash("09:04:00", `${MARKER} status`),
  ]);
  return {
    config: {
      store: join(storeDir, DB_FILENAME),
      old: DIST,
      new: DIST,
      transcripts: [transcripts],
      from: FROM,
    },
    outputDir: newOutputDir(),
    transcripts,
    deployMemory: seeded.deployMemory,
    append: (...rows) => write(SESSION, rows),
    addSession: (sessionId, ...rows) => write(sessionId, rows),
  };
}

async function replayed({ config, outputDir }: Fixture): Promise<string[]> {
  const lines: string[] = [];
  await runReplay(config, outputDir, (line) => lines.push(line));
  return lines;
}

function output({ outputDir }: Fixture, name: string): string {
  return readFileSync(join(outputDir, name), "utf8");
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function folderState(dir: string): unknown {
  return existsSync(dir)
    ? readdirSync(dir)
        .sort()
        .map((name) => [name, statSync(join(dir, name)).mtimeMs])
    : undefined;
}

function cells(report: string, label: string): string[] {
  const line = report.split("\n").find((candidate) => candidate.startsWith(`| ${label} |`));
  return (line ?? "")
    .split("|")
    .slice(2, -1)
    .map((cell) => cell.trim());
}

function leftWorkFolders(outputDir: string): string[] {
  return readdirSync(outputDir).filter((name) => name.startsWith("work-"));
}

describe("replay run", () => {
  it("writes the same report twice", async () => {
    const run = fixture();
    const storeBefore = sha256(run.config.store);
    const realBefore = folderState(REAL_OUTPUT);

    await replayed(run);
    const first = output(run, "report.md");
    await replayed(run);

    expect(output(run, "report.md")).toBe(first);
    expect(cells(first, "Store, sha256")).toEqual([`\`${storeBefore}\``]);
    expect(sha256(run.config.store)).toBe(storeBefore);
    expect(folderState(REAL_OUTPUT)).toEqual(realBefore);
  });

  it("writes the same report when only the first run searches a project", async () => {
    const run = fixture();
    const root = tempRoot();
    const [project, repository] = [join(root, "project"), join(root, "repository")];
    mkdirSync(project);
    execFileSync("git", ["init", "-q", repository]);
    run.addSession("s2", row("assistant", "09:05:00", { cwd: project, message: { content: [] } }), {
      ...bash("09:06:00", DEPLOY),
      cwd: repository,
    });

    await replayed(run);
    const first = output(run, "report.md");
    await replayed(run);

    expect(output(run, "report.md")).toBe(first);
  });

  it("loses nothing when both arms are the same build", async () => {
    const run = fixture((store, projectId) => {
      const seeded = seedStore(store, projectId);
      const userRule = addMemory(store, { projectId, kind: "constraint" });
      store.db.prepare("UPDATE memories SET scope = 'user' WHERE id = ?").run(userRule);
      return seeded;
    });

    await replayed(run);

    const report = output(run, "report.md");
    expect({
      usedKept: cells(report, "Used, kept"),
      usedLost: cells(report, "Used, lost"),
      notApplicableKept: cells(report, "Not applicable, kept"),
      notApplicableGone: cells(report, "Not applicable, gone"),
    }).toEqual({
      usedKept: ["0", "0", "1", "0"],
      usedLost: ["0", "0", "0", "0"],
      notApplicableKept: ["1", "0", "0", "0"],
      notApplicableGone: ["0", "0", "0", "0"],
    });
    const oneBuildOnly = report
      .split("\n")
      .filter((line) => /, only in the \w+ build \|/.test(line));
    expect(oneBuildOnly).toHaveLength(8);
    expect(oneBuildOnly.filter((line) => !line.endsWith("| 0 | 0 | 0 | 0 |"))).toEqual([]);
    expect(cells(report, "User rules never shown at a session start")).toEqual([
      "0 of 1",
      "0 of 1",
    ]);
  });

  it("reports a trigger both builds mute, the same way twice", async () => {
    let noisy = "";
    const run = fixture((store, projectId) => {
      const seeded = seedStore(store, projectId);
      noisy = addMemory(store, { projectId, kind: "procedure", anchors: [MIGRATE] });
      for (const { id, minute } of NOISY_SESSIONS.slice(0, -1)) {
        judgeUseless(store, id, noisy, `${minute}:30`);
      }
      recordRecall(store, SESSION, "PreToolUse", clock("10:40:00"));
      return seeded;
    });
    addNoisySessions(run);

    await replayed(run);
    const report = output(run, "report.md");
    await replayed(run);

    expect(output(run, "report.md")).toBe(report);
    expect(report).not.toContain(MARKER);
    expect({
      lines: cells(report, "PreToolUse").slice(0, 2),
      muted: cells(report, `\`${noisy}\``),
      lost: cells(report, "Not applicable, gone"),
      memories: cells(report, "memories"),
      anchors: cells(report, "Stored anchors above 5 of 100 tool calls"),
    }).toEqual({
      lines: ["11", "11"],
      muted: ["PreToolUse", "10", "0"],
      lost: ["0", "0", "0", "0"],
      memories: ["3", "yes"],
      anchors: ["not measured, fewer than 1000 tool calls recorded"],
    });
  });

  it("says so when the old build stores no matched anchor", async () => {
    const { root, distDir } = copyBuildWithoutTriggers();
    temporary.push(root);
    const run = fixture();

    await replayed({ ...run, config: { ...run.config, old: { kind: "dist", dir: distDir } } });

    expect(output(run, "report.md")).toContain(
      "Anchors of the noisiest memories: not measured, the old build stores no matched anchor.",
    );
  });

  it("counts repeats in a subagent apart from one in the main session", async () => {
    const inMain = `${MARKER} migrate`;
    const inSubagent = [`${MARKER} audit`, `${MARKER} lint`] as const;
    const run = fixture((store, projectId) => {
      const seeded = seedStore(store, projectId);
      for (const command of [inMain, ...inSubagent]) {
        addMemory(store, { projectId, kind: "constraint", anchors: [command] });
      }
      return seeded;
    });
    run.append(
      bash("09:05:00", inMain),
      { ...bash("09:06:00", inSubagent[0]), isSidechain: true },
      { ...bash("09:07:00", inSubagent[1]), isSidechain: true },
    );

    await replayed(run);

    expect(cells(output(run, "report.md"), "PreToolUse")).toEqual(["4", "4", "3", "3", "2", "2"]);
  });

  it("matches recorded lines on the recorded context, not on what the replay showed before", async () => {
    const run = fixture();
    run.append(bash("09:01:30", DEPLOY));

    await replayed(run);

    const report = output(run, "report.md");
    expect(cells(report, "PreToolUse | from the window start")).toEqual([
      "from the window start",
      "100.0% (1/1)",
      "1",
      "0",
    ]);
  });

  it("keeps private text in the sheet only", async () => {
    const run = fixture();

    const lines = await replayed(run);

    const files = readdirSync(run.outputDir).sort();
    const withMarker = files.filter((name) => output(run, name).includes(MARKER));
    expect(files).toEqual(["labels-draw.json", "labels.md", "manifest.json", "report.md"]);
    expect(withMarker).toEqual(["labels.md"]);
    const report = output(run, "report.md");
    for (const table of [
      "Lines by their own event",
      "Events with a line",
      "Start coverage",
      "Trigger check",
      "Rows kept by the schema change",
      "Paired",
    ]) {
      expect(report).toContain(`\n| ${table} |`);
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(MARKER);
    expect(files.map((name) => statSync(join(run.outputDir, name)).mode & 0o777)).toEqual(
      files.map(() => 0o600),
    );
    expect(statSync(run.outputDir).mode & 0o777).toBe(0o700);
  });

  it("scores a ticked sheet and leaves it as it is", async () => {
    const run = fixture();
    await replayed(run);
    const box = `- [ ] ${run.deployMemory}`;
    const ticked = output(run, "labels.md")
      .split(/^(?=## )/m)
      .map((moment) =>
        moment.includes("] tool call · 2026-12-14 09:02")
          ? moment.replace(box, box.replace("[ ]", "[x]"))
          : moment,
      )
      .join("");
    expect(ticked).toContain("- [x] ");
    writeFileSync(join(run.outputDir, "labels.md"), ticked);

    await replayed(run);

    expect(output(run, "labels.md")).toBe(ticked);
    const report = output(run, "report.md");
    expect([cells(report, "Old")[0], cells(report, "New")[0]]).toEqual([
      expect.stringContaining("0.0% (0/1)"),
      expect.stringContaining("0.0% (0/1)"),
    ]);
  });

  it("keeps the old report when a run fails", async () => {
    const run = fixture();
    await replayed(run);
    const before = output(run, "report.md");
    appendFileSync(join(run.outputDir, "labels.md"), `## 99 [${MARKER}]\n`);
    run.append(bash("09:05:00", DEPLOY));

    const error = await replayed(run).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(String(error)).toMatch(/labels\.md line \d+: this heading does not name a drawn moment/);
    expect(String(error)).not.toContain(MARKER);
    expect(output(run, "report.md")).toBe(before);
    expect(leftWorkFolders(run.outputDir)).toEqual([]);
  });

  it("changes the digest with the input", async () => {
    const run = fixture((store, projectId) => {
      recordRecall(store, "codex-session", "UserPromptSubmit", clock("08:00:00"));
      return seedStore(store, projectId);
    });
    await replayed(run);
    const before = output(run, "report.md");

    run.append(bash("09:05:00", `${MARKER} status again`));
    await replayed(run);

    const after = output(run, "report.md");
    const digests = [before, after].flatMap((report) =>
      cells(report, "Digest of the replayed input"),
    );
    expect(new Set(digests).size).toBe(2);
    expect(cells(after, "In the store without a transcript")).toEqual(["1"]);
    expect(JSON.parse(output(run, "manifest.json"))).toMatchObject({ sessions: [SESSION] });
  });

  it("writes the same report while transcripts grow", async () => {
    const run = fixture();
    await replayed(run);
    const before = output(run, "report.md");

    run.append(bash("09:30:00", DEPLOY), `{"type":"user","message":"${MARKER} damaged`);
    run.addSession("s2", start("09:31:00"), bash("09:32:00", DEPLOY));
    await replayed(run);

    expect(output(run, "report.md")).toBe(before);
  });

  it("stops when no session can be replayed, before it draws a sheet", async () => {
    const run = fixture();
    rmSync(join(run.transcripts, `${SESSION}.jsonl`));

    await expect(replayed(run)).rejects.toThrow("REPLAY_TRANSCRIPTS");

    expect(readdirSync(run.outputDir)).toEqual([]);
  });
});

describe("replay with a repairs file", () => {
  function withRepairs(run: Fixture, repairs: readonly JsonRecord[]): Fixture {
    const path = join(dirname(run.config.store), "repairs.json");
    writeFileSync(path, JSON.stringify(repairs));
    return { ...run, config: { ...run.config, repairs: path } };
  }

  function openRepair(id: string, fields: JsonRecord): JsonRecord {
    return { id, batch: 1, basis: clock("08:00:00"), decision: "open", ...fields };
  }

  it("applies the file to the new build only", async () => {
    const run = fixture();
    await replayed(run);
    const without = output(run, "report.md");
    const absent = "01HZZZZZZZZZZZZZZZZZZZZZZ1";

    const lines = await replayed(
      withRepairs(run, [
        openRepair(run.deployMemory, { anchors: [`${MARKER} elsewhere`] }),
        openRepair(absent, { anchors: [`${MARKER} elsewhere`] }),
      ]),
    );

    const report = output(run, "report.md");
    expect(cells(without, "Used, lost")).toEqual(["0", "0", "0", "0"]);
    expect(cells(report, "Used, lost")).toEqual(["0", "0", "1", "0"]);
    const oldLines = (text: string) =>
      ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUseFailure"].map(
        (event) => cells(text, event)[0],
      );
    expect(oldLines(report)).toEqual(oldLines(without));
    expect(lines).toContainEqual(
      expect.stringMatching(/ s · repairs applied: 1, not in the store copy: 1$/),
    );
  });

  it("writes the same report twice with a repairs file", async () => {
    const run = fixture();
    const digest = () => cells(output(run, "report.md"), "Digest of the replayed input")[0];
    const proposing = (question: string) =>
      withRepairs(run, [openRepair(run.deployMemory, { questions: [question] })]);
    await replayed(run);
    const withoutFile = digest();

    await replayed(proposing("How do I log in?"));
    const first = output(run, "report.md");
    const withFile = digest();
    await replayed(proposing("How do I log in?"));
    const second = output(run, "report.md");
    await replayed(proposing("Which token do I need?"));

    expect(second).toBe(first);
    expect(new Set([withoutFile, withFile, digest()]).size).toBe(3);
  });

  it("keeps repair text out of report, manifest and log", async () => {
    const run = fixture();

    const lines = await replayed(
      withRepairs(run, [
        openRepair(run.deployMemory, {
          reason: `${MARKER} reason`,
          abstract: `${MARKER} log in first.`,
          anchors: [`${MARKER} deploy`],
          questions: [`Where is ${MARKER}?`],
        }),
      ]),
    );

    const written = [output(run, "report.md"), output(run, "manifest.json"), ...lines].join("\n");
    expect(written).toContain("repairs applied: 1, not in the store copy: 0");
    expect(written).not.toContain(MARKER);
  });

  it("counts what a repair changes for a noisy memory", async () => {
    let noisy = "";
    const run = fixture((store, projectId) => {
      const seeded = seedStore(store, projectId);
      noisy = addMemory(store, { projectId, kind: "procedure", anchors: [MIGRATE] });
      for (const { id, minute } of NOISY_SESSIONS) {
        recordInjections(store, {
          sessionId: id,
          event: "PreToolUse",
          at: clock(`${minute}:00`),
          memoryIds: [noisy],
        });
        judgeUseless(store, id, noisy, "10:30:00");
      }
      recordRecall(store, SESSION, "PreToolUse", clock("10:40:00"));
      return seeded;
    });
    addNoisySessions(run);
    run.append(bash("10:35:00", `${MARKER} status`));
    const repaired = withRepairs(run, [openRepair(noisy, { anchors: [`${MARKER} elsewhere`] })]);

    await replayed(repaired);
    const report = output(run, "report.md");
    await replayed(repaired);

    expect(output(run, "report.md")).toBe(report);
    expect(report).not.toContain(MARKER);
    expect(cells(report, "Repairs applied")).toEqual(["1"]);
    expect(report).toContain(`\n| \`${noisy}\` | 11 | 0 | 0 | 0 | 11 | 0 |\n`);
    expect(report).toContain("100.0% (11/11) in the old build, none judged in the new build.");
    expect(report).toContain(`\n| \`${noisy}\` | 1 | PreToolUse | 11 | 0 |\n`);
  });

  it("stops on a bad repairs file before a build is loaded", async () => {
    const run = withRepairs(fixture(), [openRepair(MARKER, {})]);
    const lines: string[] = [];

    await expect(runReplay(run.config, run.outputDir, (line) => lines.push(line))).rejects.toThrow(
      new Error("REPLAY_REPAIRS entry 1: id is missing or not usable"),
    );

    expect(lines.filter((line) => line.includes("builds: "))).toEqual([]);
    expect(readdirSync(run.outputDir)).toEqual([]);
  });
});

describe("replay stops before a transcript is opened", () => {
  it.each([
    { name: "is empty", seed: () => {} },
    {
      name: "ends before the window",
      seed: (store: OpenedDb) =>
        recordRecall(store, SESSION, "PreToolUse", "2026-12-09T23:59:59.999Z"),
    },
  ])("stops when the snapshot has no window: it $name", async ({ seed }) => {
    const run = fixture((store) => {
      seed(store);
      return { deployMemory: "" };
    });
    chmodSync(join(run.transcripts, `${SESSION}.jsonl`), UNREADABLE);

    await expect(replayed(run)).rejects.toThrow(/REPLAY_STORE.*REPLAY_FROM/);

    expect(readdirSync(run.outputDir)).toEqual([]);
  });

  it("refuses the live store before reading anything", async () => {
    const { config, outputDir, transcripts } = fixture();
    const env = {
      HOME: join(dirname(config.store), "home"),
      ACM_DATA_DIR: dirname(config.store),
      REPLAY_STORE: config.store,
      REPLAY_OLD: "HEAD",
      REPLAY_TRANSCRIPTS: transcripts,
    };

    await expect(async () => runReplay(replayConfig(env), outputDir)).rejects.toThrow("live store");

    expect(existsSync(outputDir)).toBe(false);
  });
});
