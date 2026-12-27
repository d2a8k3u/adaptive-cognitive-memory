import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import { DB_FILENAME } from "../../../src/cfg";
import type { OpenedDb } from "../../../src/db/database";
import type { RecallEventName } from "../../../src/db/events";
import { fieldOf, stringField } from "../../../src/hosts/request";
import { armEnv, type Engine } from "./engine";
import {
  applyOp,
  grouped,
  type RecordedInjections,
  recordedInjections,
  removeInjections,
  rewind,
  type StoreHistory,
  type StoreOp,
  storeOps,
} from "./history";
import type { ArmLine, RecordedLine, ReplayEvent, ShownLines } from "./model";
import { byTimeThenKey } from "./transcripts";

export interface PassInput {
  readonly engine: Engine;
  readonly distDir: string;
  readonly storePath: string;
  readonly workDir: string;
  readonly history: StoreHistory;
  readonly events: readonly ReplayEvent[];
  readonly replayed: ReadonlySet<string>;
  readonly from: string;
  readonly mode: "recorded" | "free";
  readonly beforeEvent?: (event: ReplayEvent, store: OpenedDb) => Promise<void>;
}

export interface PassResult {
  readonly lines: ArmLine[];
  readonly failed: Readonly<Record<RecallEventName, number>>;
  readonly failedClasses: Readonly<Record<string, number>>;
}

interface JoinCandidate {
  readonly recorded: RecordedInjections;
  readonly event: ReplayEvent;
  readonly distanceMs: number;
}

interface FailedEvent {
  readonly event: RecallEventName;
  readonly className: string;
}

type FiredOutcome =
  | { readonly outcome: "shown"; readonly ids: readonly string[] }
  | { readonly outcome: "failed"; readonly className: string };

type EnvOfProject = (projectDir: string) => NodeJS.ProcessEnv;

const JOIN_DISTANCE_MAX_MS = 60_000;
const FAILED_EVENTS_MAX_PERCENT = 1;
const DEGRADED_CLASS = "Degraded";
const SCHEMA_TOO_NEW_CLASS = "SchemaTooNewError";
const SYSTEM_ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;
const WORK_FOLDER_PREFIX = "work-";
const PASS_FOLDER_PREFIX = "pass-";
const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;
const POSITIVE_INTEGER = /^[1-9]\d*$/;
const PID_MAX = 2 ** 31 - 1;

function sessionAndType(item: { readonly sessionId: string; readonly event: string }): string {
  return `${item.event}|${item.sessionId}`;
}

function closestFirst(left: JoinCandidate, right: JoinCandidate): number {
  if (left.distanceMs !== right.distanceMs) {
    return left.distanceMs - right.distanceMs;
  }
  if (left.recorded.at !== right.recorded.at) {
    return left.recorded.at < right.recorded.at ? -1 : 1;
  }
  return left.event.key < right.event.key ? -1 : 1;
}

function withinReach({ distanceMs }: JoinCandidate): boolean {
  return distanceMs <= JOIN_DISTANCE_MAX_MS;
}

function pairedOneToOne(
  candidates: readonly JoinCandidate[],
): Map<RecordedInjections, ReplayEvent> {
  const joined = new Map<RecordedInjections, ReplayEvent>();
  const taken = new Set<ReplayEvent>();
  for (const { recorded, event } of [...candidates].sort(closestFirst)) {
    if (!joined.has(recorded) && !taken.has(event)) {
      joined.set(recorded, event);
      taken.add(event);
    }
  }
  return joined;
}

function joinedByToolCall(
  recordedTimes: readonly RecordedInjections[],
  events: readonly ReplayEvent[],
  shown: readonly ShownLines[],
): Map<RecordedInjections, ReplayEvent> {
  const attachments = grouped(shown, sessionAndType);
  const calls = new Map(
    events
      .filter(({ toolUseId }) => toolUseId !== undefined)
      .map((event) => [`${sessionAndType(event)}|${event.toolUseId}`, event]),
  );
  return pairedOneToOne(
    recordedTimes.flatMap((recorded) =>
      (attachments.get(sessionAndType(recorded)) ?? [])
        .filter(({ memoryIds }) => recorded.memoryIds.every((id) => memoryIds.includes(id)))
        .flatMap((attachment) => {
          const event = calls.get(`${sessionAndType(attachment)}|${attachment.toolUseId}`);
          const distanceMs = Math.abs(Date.parse(attachment.at) - Date.parse(recorded.at));
          return event === undefined ? [] : [{ recorded, event, distanceMs }];
        })
        .filter(withinReach),
    ),
  );
}

function joinedByTime(
  recordedTimes: readonly RecordedInjections[],
  events: readonly ReplayEvent[],
): Map<RecordedInjections, ReplayEvent> {
  const timed = events.map((event) => ({ event, atMs: Date.parse(event.at) }));
  const eventsOf = grouped(timed, ({ event }) => sessionAndType(event));
  return pairedOneToOne(
    recordedTimes.flatMap((recorded) => {
      const recordedMs = Date.parse(recorded.at);
      return (eventsOf.get(sessionAndType(recorded)) ?? [])
        .map(({ event, atMs }) => ({ recorded, event, distanceMs: Math.abs(atMs - recordedMs) }))
        .filter(withinReach);
    }),
  );
}

export function joinRecorded(
  events: readonly ReplayEvent[],
  history: StoreHistory,
  shown: readonly ShownLines[],
  from: string,
): { events: ReplayEvent[]; lines: RecordedLine[] } {
  const recordedTimes = recordedInjections(history, from);
  const byToolCall = joinedByToolCall(recordedTimes, events, shown);
  const taken = new Set(byToolCall.values());
  const byTime = joinedByTime(
    recordedTimes.filter((recorded) => !byToolCall.has(recorded)),
    events.filter((event) => !taken.has(event)),
  );
  const joined = new Map([...byToolCall, ...byTime]);
  const recordedAt = new Map([...joined].map(([{ at }, event]) => [event, at]));
  return {
    events: events
      .map((event) => ({ ...event, at: recordedAt.get(event) ?? event.at }))
      .sort(byTimeThenKey),
    lines: recordedTimes.flatMap((recorded) =>
      recorded.memoryIds.map((memoryId) => ({
        sessionId: recorded.sessionId,
        memoryId,
        event: recorded.event,
        at: recorded.at,
        eventKey: joined.get(recorded)?.key,
      })),
    ),
  };
}

function errorClassName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

export function errorClass(error: unknown): string {
  const className = errorClassName(error);
  const code = stringField(fieldOf(error, "code"));
  return code !== undefined && SYSTEM_ERROR_CODE.test(code) ? `${className} ${code}` : className;
}

function openArmStore(engine: Engine, env: NodeJS.ProcessEnv, distDir: string): OpenedDb {
  try {
    return engine.openStore(env);
  } catch (error) {
    if (errorClassName(error) === SCHEMA_TOO_NEW_CLASS) {
      throw new Error(
        `the store is newer than the build in ${distDir}: the snapshot must be older than the schema change`,
        { cause: error },
      );
    }
    throw error;
  }
}

function opsOfPass({ history, from, mode, replayed }: PassInput): StoreOp[] {
  const ops = storeOps(history, from);
  return mode === "recorded"
    ? ops
    : ops.filter((op) => op.kind !== "injections" || !replayed.has(op.sessionId));
}

function applyOpsBefore(
  time: string,
  engine: Engine,
  store: OpenedDb,
  ops: readonly StoreOp[],
  start: number,
): number {
  let end = start;
  while ((ops[end]?.at ?? time) < time) {
    end += 1;
  }
  if (end > start) {
    store.db
      .transaction(() => {
        for (const op of ops.slice(start, end)) {
          applyOp(engine, store, op);
        }
      })
      .immediate();
  }
  return end;
}

async function fireEvent(
  engine: Engine,
  event: ReplayEvent,
  env: NodeJS.ProcessEnv,
): Promise<FiredOutcome> {
  try {
    const { ids, degraded } = await engine.fire(event, env);
    return degraded ? { outcome: "failed", className: DEGRADED_CLASS } : { outcome: "shown", ids };
  } catch (error) {
    return { outcome: "failed", className: errorClass(error) };
  }
}

function countsByType(events: readonly { readonly event: RecallEventName }[]) {
  const counts: Record<RecallEventName, number> = {
    SessionStart: 0,
    UserPromptSubmit: 0,
    PreToolUse: 0,
    PostToolUseFailure: 0,
  };
  for (const { event } of events) {
    counts[event] += 1;
  }
  return counts;
}

function countsByClass(failures: readonly FailedEvent[]): Record<string, number> {
  return Object.fromEntries(
    [...grouped(failures, ({ className }) => className)].map(([className, failed]) => [
      className,
      failed.length,
    ]),
  );
}

function stopAboveFailureLimit(
  failures: readonly FailedEvent[],
  type: RecallEventName,
  total: number,
): void {
  const ofType = failures.filter(({ event }) => event === type);
  if (ofType.length * 100 <= total * FAILED_EVENTS_MAX_PERCENT) {
    return;
  }
  const classes = Object.entries(countsByClass(ofType))
    .map(([className, count]) => `${className} ${count}`)
    .join(", ");
  throw new Error(
    `${ofType.length} of ${total} ${type} events failed, more than ${FAILED_EVENTS_MAX_PERCENT}%: ${classes}`,
  );
}

async function replayOnCopy(
  input: PassInput,
  store: OpenedDb,
  envOf: EnvOfProject,
): Promise<PassResult> {
  const { engine, mode, beforeEvent } = input;
  const events = input.events.filter(({ sessionId }) => input.replayed.has(sessionId));
  const totals = countsByType(events);
  const ops = opsOfPass(input);
  const lines: ArmLine[] = [];
  const failures: FailedEvent[] = [];
  const contextStarts = new Map<string, string>();
  let nextOp = 0;
  rewind(engine, store, input.history, input.from);
  for (const event of events) {
    const { key, event: type, sessionId, at } = event;
    nextOp = applyOpsBefore(at, engine, store, ops, nextOp);
    if (type === "SessionStart") {
      contextStarts.set(sessionId, at);
    }
    await eventLoopTurn();
    await beforeEvent?.(event, store);
    const fired = await fireEvent(engine, event, envOf(event.projectDir));
    if (mode === "recorded") {
      removeInjections(engine, store, event);
    }
    if (fired.outcome === "failed") {
      failures.push({ event: type, className: fired.className });
      stopAboveFailureLimit(failures, type, totals[type]);
      continue;
    }
    const contextStart = contextStarts.get(sessionId) ?? "";
    for (const memoryId of fired.ids) {
      lines.push({ key, event: type, sessionId, memoryId, at, contextStart });
    }
  }
  return { lines, failed: countsByType(failures), failedClasses: countsByClass(failures) };
}

export async function runPass(input: PassInput): Promise<PassResult> {
  const { engine, distDir, storePath, workDir } = input;
  const passDir = mkdtempSync(join(workDir, PASS_FOLDER_PREFIX));
  try {
    const emptyHome = join(passDir, "home");
    mkdirSync(emptyHome, { mode: OWNER_ONLY_DIR_MODE });
    const copy = join(passDir, DB_FILENAME);
    copyFileSync(storePath, copy);
    chmodSync(copy, OWNER_ONLY_FILE_MODE);
    const envOf: EnvOfProject = (projectDir) =>
      armEnv({ distDir, dataDir: passDir, emptyHome, projectDir });
    const store = openArmStore(engine, envOf(emptyHome), distDir);
    try {
      return await replayOnCopy(input, store, envOf);
    } finally {
      store.db.close();
    }
  } finally {
    rmSync(passDir, { recursive: true, force: true });
  }
}

export function createWorkFolder(outputDir: string): string {
  const folder = join(outputDir, `${WORK_FOLDER_PREFIX}${process.pid}`);
  mkdirSync(folder, { mode: OWNER_ONLY_DIR_MODE });
  return folder;
}

function pidOf(folderName: string): number | undefined {
  const digits = folderName.slice(WORK_FOLDER_PREFIX.length);
  const pid = POSITIVE_INTEGER.test(digits) ? Number(digits) : undefined;
  return pid !== undefined && pid <= PID_MAX ? pid : undefined;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    throw error;
  }
}

export function clearLeftovers(outputDir: string): void {
  const folders = readdirSync(outputDir)
    .filter((name) => name.startsWith(WORK_FOLDER_PREFIX))
    .map((name) => ({ path: join(outputDir, name), pid: pidOf(name) }));
  for (const { path, pid } of folders) {
    if (pid === undefined) {
      throw new Error(`not a work folder of a replay, remove it by hand: ${path}`);
    }
    if (isRunning(pid)) {
      throw new Error(`another replay is running: ${path}`);
    }
    rmSync(path, { recursive: true, force: true });
  }
}
