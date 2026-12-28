import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { compileFunction, constants } from "node:vm";
import type { loadConfig } from "../../../src/cfg";
import type { OpenedDb, openDatabase } from "../../../src/db/database";
import type { recordInjections, recordReceipt } from "../../../src/db/injections";
import type { refreshImportance } from "../../../src/db/lifecycle";
import type { updateMemory } from "../../../src/db/memories";
import type { setVecState } from "../../../src/db/transitions";
import type { settleTriggers } from "../../../src/db/triggers";
import type { HostProfile, hostProfile } from "../../../src/host";
import type { HookReply } from "../../../src/hosts/output";
import { fieldOf, type HookRequest, type HostInput } from "../../../src/hosts/request";
import type { hostRequest } from "../../../src/hosts/translate";
import type {
  collectLocationFacts,
  LocationFacts,
  projectIdentity,
  Repository,
  repositoryOf,
} from "../../../src/ids";
import type { RecallOptions, RecallResult, recall } from "../../../src/search";
import { testModelEnv } from "../../../vitest.config";

export interface FiredEvent {
  readonly at: string;
  readonly branch: string | undefined;
  readonly input: HostInput;
}

export interface Fired {
  readonly ids: readonly string[];
  readonly degraded: boolean;
}

export interface LocationCache {
  readonly facts: Map<string, LocationFacts>;
  readonly repositories: Map<string, Repository | undefined>;
}

interface StoreWriters {
  readonly recordInjections: typeof recordInjections;
  readonly recordReceipt: typeof recordReceipt;
  readonly refreshImportance: typeof refreshImportance;
  readonly setVecState: typeof setVecState;
  readonly settleTriggers: typeof settleTriggers | undefined;
  readonly updateMemory: typeof updateMemory;
}

export interface Engine {
  fire(event: FiredEvent, env: NodeJS.ProcessEnv): Promise<Fired>;
  openStore(env: NodeJS.ProcessEnv): OpenedDb;
  readonly writers: StoreWriters;
  search(store: OpenedDb, options: RecallOptions): Promise<RecallResult>;
  projectIdOf(dir: string): string;
}

type AnyFunction = (...args: never[]) => unknown;

type PerformRequest = (
  request: HookRequest,
  profile: HostProfile,
  env: NodeJS.ProcessEnv,
) => Promise<readonly HookReply[]>;

interface LocationLookups {
  readonly collectLocationFacts: typeof collectLocationFacts;
  readonly projectIdentity: typeof projectIdentity;
  readonly repositoryOf: typeof repositoryOf;
}

interface Moment {
  readonly nowMs: number;
  readonly branch: string | undefined;
}

const HOOKS_FILE = "hooks.js";
const TRIGGERS_FILE = "db/triggers.js";
const IDS_MODULE = "./ids";
const DEGRADED_LINE_START = "memory degraded (";
const SHOWN_MEMORY_LINE =
  / \(valid from \d{4}-\d{2}-\d{2} · (?:project|user) · ([0-9A-HJKMNP-TV-Z]{26})\)$/u;

export function newLocationCache(): LocationCache {
  return { facts: new Map(), repositories: new Map() };
}

export function shownIds(context: string): readonly string[] {
  return context.split("\n").flatMap((line) => SHOWN_MEMORY_LINE.exec(line)?.[1] ?? []);
}

function reportsDegradation(context: string): boolean {
  return context.split("\n").some((line) => line.startsWith(DEGRADED_LINE_START));
}

export function armEnv(paths: {
  distDir: string;
  dataDir: string;
  emptyHome: string;
  projectDir: string;
}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: paths.emptyHome,
    CLAUDE_CONFIG_DIR: paths.emptyHome,
    CLAUDE_PLUGIN_ROOT: dirname(paths.distDir),
    CLAUDE_PROJECT_DIR: paths.projectDir,
    ACM_DATA_DIR: paths.dataDir,
    CLAUDE_PLUGIN_OPTION_DOWNLOAD_MODEL: "false",
    ...testModelEnv,
  };
}

function isFunction<F extends AnyFunction>(value: unknown): value is F {
  return typeof value === "function";
}

function requireFunction<F extends AnyFunction>(distDir: string, name: string, value: unknown): F {
  if (!isFunction<F>(value)) {
    throw new Error(`${distDir} does not have the function ${name}`);
  }
  return value;
}

export function functionsOf(
  distDir: string,
): <F extends AnyFunction>(file: string, name: string) => F {
  const buildRequire = createRequire(join(distDir, HOOKS_FILE));
  return <F extends AnyFunction>(file: string, name: string): F =>
    requireFunction(
      distDir,
      name,
      existsSync(join(distDir, file)) ? fieldOf(buildRequire(`./${file}`), name) : undefined,
    );
}

function lookedUpOnce<T>(known: Map<string, T>, dir: string, lookUp: (dir: string) => T): T {
  if (!known.has(dir)) {
    known.set(dir, lookUp(dir));
  }
  return known.get(dir) as T;
}

function cachedLookups(lookups: LocationLookups, locations: LocationCache): LocationLookups {
  return {
    collectLocationFacts: (dir) => lookedUpOnce(locations.facts, dir, lookups.collectLocationFacts),
    projectIdentity: lookups.projectIdentity,
    repositoryOf: (dir) => lookedUpOnce(locations.repositories, dir, lookups.repositoryOf),
  };
}

function clockReading(nowMs: () => number): DateConstructor {
  return new Proxy(Date, {
    construct: (target, args) =>
      args.length === 0 ? new target(nowMs()) : Reflect.construct(target, args),
    get: (target, property) => (property === "now" ? nowMs : Reflect.get(target, property)),
  });
}

function loadPerformRequest(
  distDir: string,
  hookRequire: (id: string) => unknown,
  date: DateConstructor,
): PerformRequest {
  const filename = join(distDir, HOOKS_FILE);
  const load = compileFunction(
    `${readFileSync(filename, "utf8")}\nreturn typeof performRequest === "undefined" ? undefined : performRequest;`,
    ["exports", "require", "module", "__filename", "__dirname", "Date"],
    { filename, importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
  );
  const module = { exports: {} };
  const neverMain = Object.assign(hookRequire, { main: undefined });
  const performRequest: unknown = load(module.exports, neverMain, module, filename, distDir, date);
  return requireFunction(distDir, "performRequest", performRequest);
}

export function loadEngine(distDir: string, locations: LocationCache): Engine {
  const armRequire = createRequire(join(distDir, HOOKS_FILE));
  const armFunction = functionsOf(distDir);

  const openArmDatabase: typeof openDatabase = armFunction("db/database.js", "openDatabase");
  const loadArmConfig: typeof loadConfig = armFunction("cfg.js", "loadConfig");
  const armRecall: typeof recall = armFunction("search.js", "recall");
  const armHostRequest: typeof hostRequest = armFunction("hosts/translate.js", "hostRequest");
  const armHostProfile: typeof hostProfile = armFunction("host.js", "hostProfile");
  const writers: StoreWriters = {
    recordInjections: armFunction("db/injections.js", "recordInjections"),
    recordReceipt: armFunction("db/injections.js", "recordReceipt"),
    refreshImportance: armFunction("db/lifecycle.js", "refreshImportance"),
    setVecState: armFunction("db/transitions.js", "setVecState"),
    settleTriggers: existsSync(join(distDir, TRIGGERS_FILE))
      ? armFunction<typeof settleTriggers>(TRIGGERS_FILE, "settleTriggers")
      : undefined,
    updateMemory: armFunction("db/memories.js", "updateMemory"),
  };
  const lookups = cachedLookups(
    {
      collectLocationFacts: armFunction("ids.js", "collectLocationFacts"),
      projectIdentity: armFunction("ids.js", "projectIdentity"),
      repositoryOf: armFunction("ids.js", "repositoryOf"),
    },
    locations,
  );
  const projectIdOf = (dir: string) => lookups.projectIdentity(lookups.collectLocationFacts(dir));

  let moment: Moment = { nowMs: 0, branch: undefined };
  const replayedIds = {
    ...armRequire(IDS_MODULE),
    ...lookups,
    collectLocationFacts: (dir: string): LocationFacts => ({
      ...lookups.collectLocationFacts(dir),
      branch: moment.branch,
    }),
    resolveProjectId: projectIdOf,
  };
  const performRequest = loadPerformRequest(
    distDir,
    (id) => (id === IDS_MODULE ? replayedIds : armRequire(id)),
    clockReading(() => moment.nowMs),
  );

  return {
    async fire(event, env) {
      const request = armHostRequest("claude", event.input);
      if (request === undefined) {
        return { ids: [], degraded: false };
      }
      moment = { nowMs: Date.parse(event.at), branch: event.branch };
      const replies = await performRequest(request, armHostProfile("claude"), env);
      return {
        ids: replies.flatMap((reply) => shownIds(reply.context)),
        degraded: replies.some((reply) => reportsDegradation(reply.context)),
      };
    },
    openStore: (env) => openArmDatabase(loadArmConfig(env)),
    writers,
    search: (store, options) => armRecall(store, options),
    projectIdOf,
  };
}
