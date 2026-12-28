import { spawnSync } from "node:child_process";
import {
  type BigIntStats,
  chmodSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { claudeConfigDir } from "../../../src/automemory";
import { DB_FILENAME, DEFAULT_DATA_DIR_SEGMENTS, loadConfig } from "../../../src/cfg";
import { observedModelSetup } from "../../../src/modeldownload";
import { REPO_ROOT } from "../provenance";
import type { ArmSource, ReplayConfig } from "./model";

const STORE_ENV = "REPLAY_STORE";
const OLD_ENV = "REPLAY_OLD";
const NEW_ENV = "REPLAY_NEW";
const TRANSCRIPTS_ENV = "REPLAY_TRANSCRIPTS";
const FROM_ENV = "REPLAY_FROM";
export const REPAIRS_ENV = "REPLAY_REPAIRS";
const DEFAULT_FROM = "2026-12-10T00:00:00.000Z";
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const OWNER_ONLY_DIR_MODE = 0o700;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function windowStart(env: NodeJS.ProcessEnv): string {
  const value = env[FROM_ENV] || DEFAULT_FROM;
  const startMs = ISO_INSTANT.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(startMs)) {
    throw new Error(`${FROM_ENV} must be an ISO time such as ${DEFAULT_FROM}`);
  }
  return new Date(startMs).toISOString();
}

function existingStats(path: string): BigIntStats | undefined {
  return statSync(path, { bigint: true, throwIfNoEntry: false });
}

function transcriptFolders(value: string): string[] {
  const folders = value.split(delimiter).filter((folder) => folder !== "");
  if (folders.length === 0) {
    throw new Error(`${TRANSCRIPTS_ENV} is required`);
  }
  folders.forEach((folder, index) => {
    if (existingStats(folder)?.isDirectory() !== true) {
      throw new Error(
        `${TRANSCRIPTS_ENV} entry ${index + 1} of ${folders.length} is not an existing folder`,
      );
    }
  });
  return folders;
}

function regularFile(name: string, path: string): string {
  if (existingStats(path)?.isFile() !== true) {
    throw new Error(`${name} is not a regular file`);
  }
  return realpathSync(path);
}

function withParents(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...withParents(parent)];
}

function identities(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    const stats = existingStats(path);
    return stats === undefined ? [] : [`${stats.dev}:${stats.ino}`];
  });
}

function pluginDataFolders(profile: string): string[] {
  const root = join(profile, "plugins", "data");
  if (existingStats(root)?.isDirectory() !== true) {
    return [];
  }
  return [root, ...readdirSync(root).map((plugin) => join(root, plugin))];
}

function livePlaces(env: NodeJS.ProcessEnv, transcripts: readonly string[]): string[] {
  const { dataDir, dbPath } = loadConfig(env);
  const profiles = [
    claudeConfigDir(env),
    ...transcripts.flatMap((folder) => [dirname(folder), dirname(realpathSync(folder))]),
  ];
  const dataFolders = [
    dataDir,
    join(env.HOME ?? homedir(), ...DEFAULT_DATA_DIR_SEGMENTS),
    ...(env.CLAUDE_PLUGIN_DATA ? [env.CLAUDE_PLUGIN_DATA] : []),
    ...profiles.flatMap(pluginDataFolders),
  ];
  return [dbPath, ...dataFolders, ...dataFolders.map((folder) => join(folder, DB_FILENAME))];
}

function refuseLiveStore(store: string, places: readonly string[]): void {
  const live = new Set(identities(places));
  if (identities(withParents(store)).some((identity) => live.has(identity))) {
    throw new Error(`${STORE_ENV} is a live store or lies in a live data folder; name a copy`);
  }
}

function refusePendingWal(store: string): void {
  const wal = existingStats(`${store}-wal`);
  if (wal !== undefined && wal.size > 0n) {
    throw new Error(`${STORE_ENV} has a non-empty -wal file beside it; name a finished copy`);
  }
}

function git(args: readonly string[]): { status: number | null; output: string } {
  const { status, stdout, error } = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  if (error !== undefined) {
    throw error;
  }
  return { status, output: stdout.trim() };
}

function commitOf(name: string, ref: string): ArmSource {
  if (ref.startsWith("-")) {
    throw new Error(`${name} must not start with a dash`);
  }
  const { status, output } = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (status !== 0) {
    throw new Error(`${name} names no commit in this repository`);
  }
  return { kind: "commit", sha: output };
}

export function replayConfig(env: NodeJS.ProcessEnv): ReplayConfig {
  const transcriptsValue = required(env, TRANSCRIPTS_ENV);
  const storeValue = required(env, STORE_ENV);
  const oldRef = required(env, OLD_ENV);
  const newRef = env[NEW_ENV];
  const repairs = env[REPAIRS_ENV];
  const from = windowStart(env);
  const transcripts = transcriptFolders(transcriptsValue);
  const store = regularFile(STORE_ENV, storeValue);
  refuseLiveStore(store, livePlaces(env, transcripts));
  refusePendingWal(store);
  return {
    store,
    old: commitOf(OLD_ENV, oldRef),
    new: newRef ? commitOf(NEW_ENV, newRef) : { kind: "dist", dir: join(REPO_ROOT, "dist") },
    transcripts: [...new Set(transcripts.map((folder) => realpathSync(folder)))],
    from,
    ...(repairs ? { repairs: regularFile(REPAIRS_ENV, repairs) } : {}),
  };
}

export function requireCachedModel(modelCacheDir: string): void {
  const setup = observedModelSetup(
    { dataDir: modelCacheDir, modelCacheDir, autoDownloadModel: false },
    Date.now(),
  );
  if (setup !== "ready") {
    throw new Error("the embedding model is not cached: run npm test once, its setup fetches it");
  }
}

export function prepareOutput(outputDir: string): void {
  if (git(["check-ignore", "-q", "--", outputDir]).status !== 0) {
    throw new Error("the replay output folder is not ignored by git");
  }
  mkdirSync(outputDir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  chmodSync(outputDir, OWNER_ONLY_DIR_MODE);
}
