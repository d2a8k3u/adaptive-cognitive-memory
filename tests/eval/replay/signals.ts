import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { signalDetail } from "../../../src/capture";
import type { loadConfig } from "../../../src/cfg";
import type { Db, OpenedDb, openDatabase } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import type { recordCommandFailure, resolveCommand } from "../../../src/db/signals";
import { failureSignature } from "../../../src/failure";
import { type HostInput, stringField } from "../../../src/hosts/request";
import type { hostRequest } from "../../../src/hosts/translate";
import type { commandHead } from "../../../src/keys";
import { armEnv, functionsOf } from "./engine";
import { readHistory } from "./history";
import type { BashResult, ReplayConfig, ReplayWindow } from "./model";
import {
  buildOf,
  inReplayRun,
  type Log,
  NEW_BUILD_FOLDER,
  OLD_BUILD_FOLDER,
  publish,
  type ReplayRun,
  windowOf,
} from "./replay";
import { errorClass } from "./run";
import { renderSignalReport } from "./signals-report";
import { byTimeThenKey, collectEvents, readTranscriptRows } from "./transcripts";

export interface SignalArm {
  readonly distDir: string;
  readonly hostRequest: typeof hostRequest;
  readonly commandHead: typeof commandHead;
  readonly signalDetail: typeof signalDetail;
  readonly openDatabase: typeof openDatabase;
  readonly loadConfig: typeof loadConfig;
  readonly recordCommandFailure: typeof recordCommandFailure;
  readonly resolveCommand: typeof resolveCommand;
}

export interface CheckpointMoment {
  readonly sessionId: string;
  readonly passKey: string;
  readonly failureKey: string;
  readonly head: string;
}

export interface SignalRun {
  readonly moments: readonly CheckpointMoment[];
  readonly heads: ReadonlyMap<string, string>;
}

export type FailureClass =
  | "error terms"
  | "other exit, no terms"
  | "exit 1 with output"
  | "exit 1 without output";

export type MomentGroup =
  | "same name, same pass"
  | "renamed, same pass"
  | "no real command"
  | "failed command resolved at another pass"
  | "failed and passed were different commands"
  | "unexplained";

export interface BuildCounts {
  readonly old: number;
  readonly new: number;
}

export interface SignalComparison {
  readonly moments: BuildCounts;
  readonly groups: Readonly<Record<MomentGroup, number>>;
  readonly onlyNew: number;
  readonly classes: Readonly<Record<FailureClass, BuildCounts>>;
  readonly failuresWithoutHead: BuildCounts;
  readonly failuresNamedByShellToken: BuildCounts;
}

interface CommandEnd {
  readonly head: string;
  readonly outcome: "passed" | "failed";
  readonly interrupted: boolean;
}

interface Explanation {
  readonly group: MomentGroup;
  readonly match?: CheckpointMoment;
}

const SIGNAL_REPORT_FILE = "signals.md";
const FAILED_COMMAND_EVENT: RecallEventName = "PostToolUseFailure";
const OWNER_ONLY_DIR_MODE = 0o700;
const SHELL_TOKENS: ReadonlySet<string> = new Set([
  "done",
  "fi",
  "esac",
  "}",
  ")",
  "for",
  "select",
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "(",
  "case",
  "function",
]);

export function loadSignalArm(distDir: string): SignalArm {
  const armFunction = functionsOf(distDir);
  return {
    distDir,
    hostRequest: armFunction("hosts/translate.js", "hostRequest"),
    commandHead: armFunction("keys.js", "commandHead"),
    signalDetail: armFunction("capture.js", "signalDetail"),
    openDatabase: armFunction("db/database.js", "openDatabase"),
    loadConfig: armFunction("cfg.js", "loadConfig"),
    recordCommandFailure: armFunction("db/signals.js", "recordCommandFailure"),
    resolveCommand: armFunction("db/signals.js", "resolveCommand"),
  };
}

export function openSignalStore(arm: SignalArm, folder: string): OpenedDb {
  const emptyHome = join(folder, "home");
  mkdirSync(folder, { mode: OWNER_ONLY_DIR_MODE });
  mkdirSync(emptyHome, { mode: OWNER_ONLY_DIR_MODE });
  return arm.openDatabase(
    arm.loadConfig(
      armEnv({ distDir: arm.distDir, dataDir: folder, emptyHome, projectDir: emptyHome }),
    ),
  );
}

function sessionAndHead(sessionId: string, head: string): string {
  return `${sessionId}|${head}`;
}

function commandEndOf(arm: SignalArm, input: HostInput): CommandEnd | undefined {
  const action = arm
    .hostRequest("claude", input)
    ?.actions.find((item) => item.kind === "command-passed" || item.kind === "command-failed");
  const head = action === undefined ? undefined : arm.commandHead(action.toolInput);
  if (action === undefined || head === undefined) {
    return undefined;
  }
  return {
    head: arm.signalDetail(head),
    outcome: action.kind === "command-passed" ? "passed" : "failed",
    interrupted: action.kind === "command-failed" && action.interrupted,
  };
}

function requiredFailure(lastFailures: ReadonlyMap<string, string>, name: string): string {
  const key = lastFailures.get(name);
  if (key === undefined) {
    throw new Error("a moment opened without a failure of its command");
  }
  return key;
}

export function replaySignals(
  arm: SignalArm,
  results: readonly BashResult[],
  { db }: OpenedDb,
): SignalRun {
  const newestSignal = db.prepare("SELECT coalesce(max(id), 0) FROM session_signals").pluck();
  const moments: CheckpointMoment[] = [];
  const heads = new Map<string, string>();
  const lastFailures = new Map<string, string>();
  let newestId = newestSignal.get();
  const replayResult = ({ key, sessionId, at, input }: BashResult) => {
    const end = commandEndOf(arm, input);
    if (end === undefined) {
      return;
    }
    const { head, outcome, interrupted } = end;
    const name = sessionAndHead(sessionId, head);
    heads.set(key, head);
    if (outcome === "failed") {
      if (!interrupted) {
        arm.recordCommandFailure(db, { sessionId, head, at });
        lastFailures.set(name, key);
      }
      return;
    }
    arm.resolveCommand(db, { sessionId, head, at });
    const idAfterPass = newestSignal.get();
    if (idAfterPass !== newestId) {
      newestId = idAfterPass;
      const failureKey = requiredFailure(lastFailures, name);
      moments.push({ sessionId, passKey: key, failureKey, head });
    }
  };
  for (const result of [...results].sort(byTimeThenKey)) {
    try {
      replayResult(result);
    } catch (error) {
      throw new Error(`the replay of result ${result.key} failed: ${errorClass(error)}`);
    }
  }
  return { moments, heads };
}

export function failureClass(error: string): FailureClass {
  const { exitCode, terms } = failureSignature(error);
  if (terms.length > 0) {
    return "error terms";
  }
  if (exitCode !== 1) {
    return "other exit, no terms";
  }
  const [, ...output] = error.split("\n");
  return output.join("\n").trim() === "" ? "exit 1 without output" : "exit 1 with output";
}

function explainedBy(moment: CheckpointMoment, fresh: SignalRun): Explanation {
  const samePass = fresh.moments.find(({ passKey }) => passKey === moment.passKey);
  if (samePass !== undefined) {
    const group = samePass.head === moment.head ? "same name, same pass" : "renamed, same pass";
    return { group, match: samePass };
  }
  const failedHead = fresh.heads.get(moment.failureKey);
  const passedHead = fresh.heads.get(moment.passKey);
  if (failedHead === undefined || passedHead === undefined) {
    return { group: "no real command" };
  }
  const moved = fresh.moments.find(
    ({ sessionId, head }) => sessionId === moment.sessionId && head === failedHead,
  );
  if (moved !== undefined) {
    return { group: "failed command resolved at another pass", match: moved };
  }
  return {
    group: failedHead === passedHead ? "unexplained" : "failed and passed were different commands",
  };
}

function countOf<T>(items: readonly T[], matches: (item: T) => boolean): number {
  return items.filter(matches).length;
}

function perBuild(old: SignalRun, fresh: SignalRun, count: (run: SignalRun) => number) {
  return { old: count(old), new: count(fresh) };
}

function namedByShellToken(head: string | undefined): boolean {
  return head !== undefined && SHELL_TOKENS.has(head.split(" ", 1)[0] ?? "");
}

export function compareSignals(
  old: SignalRun,
  fresh: SignalRun,
  results: readonly BashResult[],
): SignalComparison {
  const failures = results.filter(({ input }) => input.hook_event_name === FAILED_COMMAND_EVENT);
  const classes = new Map(
    failures.map(({ key, input }) => [key, failureClass(stringField(input.error) ?? "")]),
  );
  const explanations = old.moments.map((moment) => explainedBy(moment, fresh));
  const inGroup = (group: MomentGroup) => countOf(explanations, (item) => item.group === group);
  const ofClass = (failure: FailureClass) =>
    perBuild(old, fresh, ({ moments }) =>
      countOf(moments, ({ failureKey }) => classes.get(failureKey) === failure),
    );
  const matched = new Set(explanations.map(({ match }) => match));
  return {
    moments: perBuild(old, fresh, ({ moments }) => moments.length),
    groups: {
      "same name, same pass": inGroup("same name, same pass"),
      "renamed, same pass": inGroup("renamed, same pass"),
      "no real command": inGroup("no real command"),
      "failed command resolved at another pass": inGroup("failed command resolved at another pass"),
      "failed and passed were different commands": inGroup(
        "failed and passed were different commands",
      ),
      unexplained: inGroup("unexplained"),
    },
    onlyNew: countOf(fresh.moments, (moment) => !matched.has(moment)),
    classes: {
      "error terms": ofClass("error terms"),
      "other exit, no terms": ofClass("other exit, no terms"),
      "exit 1 with output": ofClass("exit 1 with output"),
      "exit 1 without output": ofClass("exit 1 without output"),
    },
    failuresWithoutHead: perBuild(old, fresh, ({ heads }) =>
      countOf(failures, ({ key }) => !heads.has(key)),
    ),
    failuresNamedByShellToken: perBuild(old, fresh, ({ heads }) =>
      countOf(failures, ({ key }) => namedByShellToken(heads.get(key))),
    ),
  };
}

function replayedInOwnStore(
  arm: SignalArm,
  results: readonly BashResult[],
  folder: string,
): SignalRun {
  const store = openSignalStore(arm, folder);
  try {
    return replaySignals(arm, results, store);
  } finally {
    store.db.close();
  }
}

function recordedMoments(db: Db, { from, to }: ReplayWindow): number {
  return db
    .prepare(
      "SELECT count(*) FROM session_signals WHERE kind = 'resolution' AND opened_at BETWEEN ? AND ?",
    )
    .pluck()
    .get(from, to) as number;
}

async function readResults(
  { transcripts, from }: ReplayConfig,
  window: ReplayWindow,
): Promise<{ readonly passed: readonly BashResult[]; readonly failed: readonly BashResult[] }> {
  const passed: BashResult[] = [];
  const { events } = await collectEvents(readTranscriptRows(transcripts, from), window, (result) =>
    passed.push(result),
  );
  return { passed, failed: events.filter(({ event }) => event === FAILED_COMMAND_EVENT) };
}

async function compareBuilds(
  config: ReplayConfig,
  outputDir: string,
  { workDir, snapshot: { db }, log }: ReplayRun,
): Promise<SignalComparison> {
  const window = windowOf(config.from, readHistory(db));
  log(`window ${window.from} to ${window.to}`);
  const oldBuild = buildOf(config.old, OLD_BUILD_FOLDER);
  const newBuild = buildOf(config.new, NEW_BUILD_FOLDER);
  const oldArm = loadSignalArm(oldBuild.distDir);
  const newArm = loadSignalArm(newBuild.distDir);
  log(`builds: old ${oldBuild.name}, new ${newBuild.name}`);

  const { passed, failed } = await readResults(config, window);
  log(`replaying ${passed.length} passed and ${failed.length} failed commands`);
  const results = [...passed, ...failed];
  const old = replayedInOwnStore(oldArm, results, join(workDir, "signals-old"));
  const fresh = replayedInOwnStore(newArm, results, join(workDir, "signals-new"));
  const comparison = compareSignals(old, fresh, results);
  log(`moments: old ${comparison.moments.old}, new ${comparison.moments.new}`);

  const report = renderSignalReport({
    window,
    oldBuild: oldBuild.name,
    newBuild: newBuild.name,
    passed: passed.length,
    failed: failed.length,
    recordedMoments: recordedMoments(db, window),
    comparison,
  });
  publish({ [SIGNAL_REPORT_FILE]: report }, workDir, outputDir);
  log(`${SIGNAL_REPORT_FILE} written`);
  return comparison;
}

export async function runSignalReplay(
  config: ReplayConfig,
  outputDir: string,
  log: Log = console.log,
): Promise<void> {
  const { groups } = await inReplayRun(config, outputDir, log, (run) =>
    compareBuilds(config, outputDir, run),
  );
  if (groups.unexplained > 0) {
    throw new Error(
      `${groups.unexplained} moments of the old build are unexplained, see ${SIGNAL_REPORT_FILE}`,
    );
  }
}
