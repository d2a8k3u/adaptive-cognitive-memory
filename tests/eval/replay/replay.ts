import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DB_FILENAME } from "../../../src/cfg";
import type { Db } from "../../../src/db/database";
import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import { testEmbedDeadlineMs, testModelCacheDir } from "../../../vitest.config";
import { extractEngine } from "../../baseline-engine";
import { REPO_ROOT } from "../provenance";
import { comparePasses, matchRecorded, neverShownAtStart, noiseEffect } from "./compare";
import { prepareOutput, requireCachedModel } from "./config";
import { type Engine, type LocationCache, loadEngine, newLocationCache } from "./engine";
import { grouped, readHistory, type StoreHistory, snapshotEnd } from "./history";
import { drawMoments, openSheet, probes, readSheet, renderSheet, scoreLabels } from "./labels";
import { olderUserRules, storeMeasures } from "./measures";
import type {
  ArmSource,
  MemoryWrite,
  RecordedLine,
  ReplayConfig,
  ReplayEvent,
  ReplayWindow,
  SessionCoverage,
  SessionSelection,
  TranscriptStats,
} from "./model";
import { applyRepairs, parseRepairs, type Repair, type RepairCount } from "./repairs";
import { type EventCount, renderReport } from "./report";
import {
  clearLeftovers,
  createWorkFolder,
  joinRecorded,
  type PassInput,
  type PassResult,
  runPass,
} from "./run";
import { collectEvents, readTranscriptRows, selectSessions, sessionCoverage } from "./transcripts";
import {
  type AnchorEvidence,
  anchorEvidence,
  readTriggers,
  rowsKept,
  type TriggerSummary,
} from "./triggers";

interface Build {
  readonly name: string;
  readonly distDir: string;
}

interface Arm extends Build {
  readonly engine: Engine;
}

interface Snapshot {
  readonly db: Db;
  readonly sha256: string;
}

export interface ReplayRun {
  readonly workDir: string;
  readonly snapshot: Snapshot;
  readonly log: Log;
  elapsedSeconds(): number;
}

interface Past {
  readonly events: readonly ReplayEvent[];
  readonly recorded: readonly RecordedLine[];
  readonly writes: readonly MemoryWrite[];
  readonly stats: TranscriptStats;
  readonly transcriptSessions: ReadonlySet<string>;
  readonly replayed: ReadonlySet<string>;
  readonly skipped: SessionSelection["skipped"];
  readonly coverage: SessionCoverage;
  readonly unknownToStore: number;
}

interface RepairsFile {
  readonly sha256: string;
  readonly repairs: readonly Repair[];
}

type VaryingPassInput = Pick<PassInput, "mode" | "beforePass" | "beforeEvent" | "afterPass">;

type SharedPassInput = Omit<PassInput, "engine" | "distDir" | keyof VaryingPassInput>;

interface Passes {
  readonly oldRecorded: PassResult;
  readonly oldFree: PassResult;
  readonly newFree: PassResult;
  readonly searched: ReadonlyMap<string, readonly string[]>;
  readonly repairs: RepairCount | undefined;
  readonly triggers: TriggerSummary | undefined;
  readonly anchors: readonly AnchorEvidence[] | undefined;
}

interface PassPlan {
  readonly drawsSheet: boolean;
  readonly repairs: readonly Repair[] | undefined;
  readonly noisiest: readonly string[];
}

interface Results {
  readonly report: string;
  readonly digest: string;
  readonly sessions: readonly string[];
}

export type Log = (line: string) => void;

const BUILD_CACHE = join(REPO_ROOT, "node_modules", ".cache", "adaptive-cognitive-memory");
export const OLD_BUILD_FOLDER = "replay-old";
export const NEW_BUILD_FOLDER = "replay-new";
const INPUT_FOLDER = "input";
const REPORT_FILE = "report.md";
const MANIFEST_FILE = "manifest.json";
const SEARCH_LIMIT = 10;
const NEW_MEMORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MS_PER_SECOND = 1000;
const BYTES_PER_KILOBYTE = 1024;
const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;

function openSnapshot(store: string, workDir: string): Snapshot {
  const folder = join(workDir, INPUT_FOLDER);
  mkdirSync(folder, { mode: OWNER_ONLY_DIR_MODE });
  const copy = join(folder, DB_FILENAME);
  copyFileSync(store, copy);
  chmodSync(copy, OWNER_ONLY_FILE_MODE);
  return {
    sha256: createHash("sha256").update(readFileSync(copy)).digest("hex"),
    db: new Database(copy, { readonly: true }),
  };
}

export function windowOf(from: string, history: StoreHistory): ReplayWindow {
  const to = snapshotEnd(history);
  if (to === undefined) {
    throw new Error("REPLAY_STORE holds no recall at all, so REPLAY_FROM starts no window");
  }
  if (to < from) {
    throw new Error(`REPLAY_STORE ends at ${to}, before REPLAY_FROM ${from}`);
  }
  return { from, to };
}

function buildDigest(distDir: string): string {
  const files = readdirSync(distDir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".js"))
    .sort();
  const hash = createHash("sha256");
  for (const path of files) {
    const content = readFileSync(join(distDir, path));
    hash.update(`${path}\n${content.length}\n`).update(content);
  }
  return hash.digest("hex");
}

export function buildOf(source: ArmSource, cacheFolder: string): Build {
  return source.kind === "dist"
    ? { name: buildDigest(source.dir), distDir: source.dir }
    : {
        name: source.sha,
        distDir: join(extractEngine(source.sha, join(BUILD_CACHE, cacheFolder)), "dist"),
      };
}

function buildArm(source: ArmSource, cacheFolder: string, locations: LocationCache): Arm {
  const build = buildOf(source, cacheFolder);
  return { ...build, engine: loadEngine(build.distDir, locations) };
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function storeSessions(history: StoreHistory, { from }: ReplayWindow): ReadonlySet<string> {
  return new Set(
    [history.injections, history.recallEvents, history.verdicts]
      .flat()
      .flatMap(({ sessionId, at }) => (sessionId !== null && at >= from ? [sessionId] : [])),
  );
}

function readRepairs(path: string): RepairsFile {
  const content = readFileSync(path);
  return {
    sha256: createHash("sha256").update(content).digest("hex"),
    repairs: parseRepairs(content.toString("utf8")),
  };
}

function inputDigest(
  storeSha256: string,
  events: readonly ReplayEvent[],
  { facts, repositories }: LocationCache,
  repairsSha256: string | undefined,
): string {
  const locations = [
    ...[...facts].map(([dir, { realpath, gitCommonDir, dubiousRepository }]) =>
      JSON.stringify(["facts", dir, realpath, gitCommonDir, dubiousRepository]),
    ),
    ...[...repositories].map(([dir, repository]) =>
      JSON.stringify(["repository", dir, repository?.root, repository?.projectId]),
    ),
  ].sort();
  const hash = createHash("sha256").update(`${storeSha256}\n`);
  for (const { key, at, projectDir, branch, input } of events) {
    hash.update(`${JSON.stringify([key, at, projectDir, branch, input])}\n`);
  }
  for (const location of locations) {
    hash.update(`${location}\n`);
  }
  if (repairsSha256 !== undefined) {
    hash.update(`repairs ${repairsSha256}\n`);
  }
  return hash.digest("hex");
}

function eventCounts(
  events: readonly ReplayEvent[],
  { recallEvents }: StoreHistory,
  keptSince: string | undefined,
): EventCount[] {
  const kept = ({ at }: { readonly at: string }) => keptSince !== undefined && at >= keptSince;
  return RECALL_EVENT_NAMES.map((event) => {
    const ofType = (item: { readonly event: RecallEventName }) => item.event === event;
    const replayed = events.filter(ofType);
    return {
      event,
      replayed: replayed.length,
      replayedSinceKept: replayed.filter(kept).length,
      recordedSinceKept: recallEvents.filter(ofType).filter(kept).length,
    };
  });
}

function searchBeforeEvent(
  { engine }: Arm,
  events: readonly ReplayEvent[],
  found: Map<string, readonly string[]>,
): NonNullable<PassInput["beforeEvent"]> {
  const queries = probes(events);
  return async ({ key, projectDir }, store) => {
    const query = queries.get(key);
    if (query === undefined) {
      return;
    }
    const { rows, degraded } = await engine.search(store, {
      projectId: engine.projectIdOf(projectDir),
      modelCacheDir: testModelCacheDir,
      embedDeadlineMs: testEmbedDeadlineMs,
      query,
      limit: SEARCH_LIMIT,
    });
    if (degraded !== undefined) {
      const reasons = Object.keys(degraded).join(", ");
      throw new Error(`the search for label moment ${key} ran degraded: ${reasons}`);
    }
    found.set(
      key,
      rows.map(({ id }) => id),
    );
  };
}

function afterPassWithTriggers(
  { engine }: Arm,
  read: (db: Db) => void,
): Pick<PassInput, "afterPass"> {
  return engine.writers.settleTriggers === undefined ? {} : { afterPass: ({ db }) => read(db) };
}

function abstractsOf(db: Db): ReadonlyMap<string, string> {
  const rows = db.prepare("SELECT id, abstract FROM memories").all() as {
    id: string;
    abstract: string;
  }[];
  return new Map(rows.map(({ id, abstract }) => [id, abstract]));
}

function countsText(counts: Readonly<Record<string, number>>): string {
  return Object.entries(counts)
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
}

function passText({ lines, failed, failedClasses }: PassResult): string {
  const classes = countsText(failedClasses);
  return `${lines.length} lines, failed: ${countsText(failed)}${classes === "" ? "" : ` (${classes})`}`;
}

async function readPast(
  config: ReplayConfig,
  history: StoreHistory,
  window: ReplayWindow,
  log: Log,
): Promise<Past> {
  const collected = await collectEvents(
    readTranscriptRows(config.transcripts, config.from),
    window,
  );
  const transcriptSessions = new Set(collected.sessions.map(({ id }) => id));
  const { replayed, skipped } = selectSessions(collected.sessions, window.from, isDirectory);
  const coverage = sessionCoverage(storeSessions(history, window), transcriptSessions);
  const unknownToStore = [...replayed].filter((id) => coverage.unknownToStore.has(id)).length;
  log(
    `sessions of the store: ${coverage.found} with a transcript, ${coverage.withoutTranscript} without`,
  );
  log(
    `sessions replayed: ${replayed.size}, unknown to the store: ${unknownToStore}, skipped: ${countsText(skipped)}`,
  );
  if (replayed.size === 0) {
    throw new Error("REPLAY_TRANSCRIPTS holds no session that can be replayed in the window");
  }

  const joined = joinRecorded(collected.events, history, collected.shown, window.from);
  return {
    events: joined.events.filter(({ sessionId }) => replayed.has(sessionId)),
    recorded: joined.lines,
    writes: collected.stores,
    stats: collected.stats,
    transcriptSessions,
    replayed,
    skipped,
    coverage,
    unknownToStore,
  };
}

async function runPasses(
  oldArm: Arm,
  newArm: Arm,
  shared: SharedPassInput,
  { drawsSheet, repairs, noisiest }: PassPlan,
  log: Log,
): Promise<Passes> {
  const passOf = async (name: string, { engine, distDir }: Arm, varying: VaryingPassInput) => {
    const result = await runPass({ ...shared, engine, distDir, ...varying });
    log(`${name}: ${passText(result)}`);
    return result;
  };
  const searched = new Map<string, readonly string[]>();
  let repairCount: RepairCount | undefined;
  let triggers: TriggerSummary | undefined;
  let anchors: readonly AnchorEvidence[] | undefined;
  return {
    oldRecorded: await passOf("old build on the recorded context", oldArm, { mode: "recorded" }),
    oldFree: await passOf("old build", oldArm, {
      mode: "free",
      ...(drawsSheet ? { beforeEvent: searchBeforeEvent(oldArm, shared.events, searched) } : {}),
      ...afterPassWithTriggers(oldArm, (db) => {
        anchors = anchorEvidence(db, noisiest);
      }),
    }),
    newFree: await passOf("new build", newArm, {
      mode: "free",
      ...(repairs === undefined
        ? {}
        : {
            beforePass: async (store) => {
              repairCount = await applyRepairs(newArm.engine, store, repairs);
              const { applied, notInStore } = repairCount;
              log(`repairs applied: ${applied}, not in the store copy: ${notInStore}`);
            },
          }),
      ...afterPassWithTriggers(newArm, (db) => {
        triggers = readTriggers(db);
      }),
    }),
    searched,
    repairs: repairCount,
    triggers,
    anchors,
  };
}

async function replay(
  config: ReplayConfig,
  outputDir: string,
  { workDir, snapshot: { db, sha256 }, log }: ReplayRun,
): Promise<Results> {
  const repairsFile = config.repairs === undefined ? undefined : readRepairs(config.repairs);
  const history = readHistory(db);
  const window = windowOf(config.from, history);
  log(`window ${window.from} to ${window.to}`);
  const knownSheet = readSheet(outputDir);
  const locations = newLocationCache();
  const oldArm = buildArm(config.old, OLD_BUILD_FOLDER, locations);
  const newArm = buildArm(config.new, NEW_BUILD_FOLDER, locations);
  log(`builds: old ${oldArm.name}, new ${newArm.name}`);

  const past = await readPast(config, history, window, log);
  const { events, replayed, coverage } = past;
  for (const { projectDir } of events) {
    oldArm.engine.projectIdOf(projectDir);
  }
  const measures = storeMeasures(db, {
    writes: past.writes,
    transcriptSessions: past.transcriptSessions,
    window,
    newSince: new Date(Date.parse(window.to) - NEW_MEMORY_AGE_MS).toISOString(),
  });
  const { noisiest } = measures.toolCallNoise;
  log(`replaying ${events.length} events`);
  const { oldRecorded, oldFree, newFree, searched, repairs, triggers, anchors } = await runPasses(
    oldArm,
    newArm,
    { storePath: config.store, workDir, history, events, replayed, from: window.from },
    { drawsSheet: knownSheet === undefined, repairs: repairsFile?.repairs, noisiest },
    log,
  );

  const eventsByKey = new Map(events.map((event) => [event.key, event]));
  const shown = new Map(
    [...grouped(oldFree.lines, ({ key }) => key)].map(([key, lines]) => [
      key,
      lines.map(({ memoryId }) => memoryId),
    ]),
  );
  const { draw, labels } =
    knownSheet ??
    openSheet(outputDir, () => {
      const drawn = drawMoments(events, shown, searched);
      return { draw: drawn, sheet: renderSheet(drawn, eventsByKey, abstractsOf(db)) };
    });
  log(`label sheet: ${draw.moments.length} moments, ${labels.length} judged`);

  const digest = inputDigest(sha256, events, locations, repairsFile?.sha256);
  const oldestRecallEvent = history.recallEvents[0]?.at;
  const keptSince =
    oldestRecallEvent !== undefined && oldestRecallEvent < window.from
      ? window.from
      : oldestRecallEvent;
  const subagentEvents = new Set(events.filter(({ sidechain }) => sidechain).map(({ key }) => key));
  const userRules = olderUserRules(db, window.from);
  const report = renderReport({
    input: { storeSha256: sha256, digest, oldArm: oldArm.name, newArm: newArm.name, window },
    sessions: {
      replayed: replayed.size,
      skipped: past.skipped,
      withoutTranscript: coverage.withoutTranscript,
      unknownToStore: past.unknownToStore,
    },
    events: { keptSince, counts: eventCounts(events, history, keptSince) },
    matchRates: matchRecorded(oldRecorded.lines, past.recorded, events, coverage.unknownToStore),
    comparisons: comparePasses(oldFree.lines, newFree.lines, history.verdicts, subagentEvents),
    startCoverage: {
      rules: userRules.length,
      neverShownOld: neverShownAtStart(userRules, oldFree.lines),
      neverShownNew: neverShownAtStart(userRules, newFree.lines),
    },
    labels: {
      moments: draw.moments.length,
      silent: draw.moments.filter(({ key }) => !shown.has(key)).length,
      passedOver: draw.passedOver,
      old: scoreLabels(labels, eventsByKey, oldFree.lines),
      new: scoreLabels(labels, eventsByKey, newFree.lines),
    },
    measures,
    transcripts: past.stats,
    failed: { old: oldFree.failed, new: newFree.failed },
    triggers,
    keptRows: rowsKept(newArm.engine, newArm.distDir, config.store, workDir),
    repairs,
    noise: noiseEffect(noisiest, oldFree.lines, newFree.lines, history.verdicts),
    anchors,
  });
  return { report, digest, sessions: [...replayed].sort() };
}

export function publish(
  files: Readonly<Record<string, string>>,
  workDir: string,
  outputDir: string,
): void {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(workDir, name), content, { flag: "wx", mode: OWNER_ONLY_FILE_MODE });
  }
  for (const name of Object.keys(files)) {
    renameSync(join(workDir, name), join(outputDir, name));
  }
}

export async function inReplayRun<T>(
  config: ReplayConfig,
  outputDir: string,
  log: Log,
  work: (run: ReplayRun) => Promise<T>,
): Promise<T> {
  const startedMs = performance.now();
  const elapsedSeconds = () => Math.round((performance.now() - startedMs) / MS_PER_SECOND);
  prepareOutput(outputDir);
  clearLeftovers(outputDir);
  const workDir = createWorkFolder(outputDir);
  try {
    const snapshot = openSnapshot(config.store, workDir);
    try {
      return await work({
        workDir,
        snapshot,
        log: (line) => log(`${elapsedSeconds()} s · ${line}`),
        elapsedSeconds,
      });
    } finally {
      snapshot.db.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function runReplay(
  config: ReplayConfig,
  outputDir: string,
  log: Log = console.log,
): Promise<void> {
  requireCachedModel(testModelCacheDir);
  await inReplayRun(config, outputDir, log, async (run) => {
    const { report, digest, sessions } = await replay(config, outputDir, run);
    const manifest = {
      digest,
      sessions,
      runSeconds: run.elapsedSeconds(),
      peakRssBytes: process.resourceUsage().maxRSS * BYTES_PER_KILOBYTE,
    };
    publish(
      { [MANIFEST_FILE]: `${JSON.stringify(manifest, null, 2)}\n`, [REPORT_FILE]: report },
      run.workDir,
      outputDir,
    );
    run.log(`report written, digest ${digest}`);
  });
}
