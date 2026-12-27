import { chmodSync, copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DB_FILENAME } from "../../../src/cfg";
import type { OpenedDb } from "../../../src/db/database";
import { armEnv, type Engine } from "./engine";

export interface StoreCopy {
  readonly path: string;
  readonly emptyHome: string;
  envOf(projectDir: string): NodeJS.ProcessEnv;
}

const PASS_FOLDER_PREFIX = "pass-";
const SCHEMA_TOO_NEW_CLASS = "SchemaTooNewError";
const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_FILE_MODE = 0o600;

export function createPassFolder(workDir: string): string {
  return mkdtempSync(join(workDir, PASS_FOLDER_PREFIX));
}

export function copyStore(storePath: string, passDir: string, distDir: string): StoreCopy {
  const emptyHome = join(passDir, "home");
  mkdirSync(emptyHome, { mode: OWNER_ONLY_DIR_MODE });
  const path = join(passDir, DB_FILENAME);
  copyFileSync(storePath, path);
  chmodSync(path, OWNER_ONLY_FILE_MODE);
  return {
    path,
    emptyHome,
    envOf: (projectDir) => armEnv({ distDir, dataDir: passDir, emptyHome, projectDir }),
  };
}

export function openArmStore(engine: Engine, copy: StoreCopy, distDir: string): OpenedDb {
  try {
    return engine.openStore(copy.envOf(copy.emptyHome));
  } catch (error) {
    if (error instanceof Error && error.constructor.name === SCHEMA_TOO_NEW_CLASS) {
      throw new Error(
        `the store is newer than the build in ${distDir}: the snapshot must be older than the schema change`,
        { cause: error },
      );
    }
    throw error;
  }
}
