import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BuildCopy {
  readonly root: string;
  readonly distDir: string;
}

const BUILDS = join(
  process.cwd(),
  "node_modules",
  ".cache",
  "adaptive-cognitive-memory",
  "replay-build-test",
);

export function copyBuild(): BuildCopy {
  mkdirSync(BUILDS, { recursive: true });
  const root = mkdtempSync(join(BUILDS, "build-"));
  for (const part of ["dist", ".claude-plugin", "package.json"]) {
    cpSync(join(process.cwd(), part), join(root, part), { recursive: true });
  }
  return { root, distDir: join(root, "dist") };
}

export function alterFile(distDir: string, file: string, from: string, to: string): void {
  const path = join(distDir, file);
  const source = readFileSync(path, "utf8");
  if (!source.includes(from)) {
    throw new Error(`${file} no longer contains: ${from}`);
  }
  writeFileSync(path, source.replace(from, to));
}

export function copyBuildWithoutTriggers(): BuildCopy {
  const build = copyBuild();
  const { distDir } = build;
  renameSync(join(distDir, "db/triggers.js"), join(distDir, "db/anchor-mutes.js"));
  alterFile(distDir, "search.js", '"./db/triggers"', '"./db/anchor-mutes"');
  for (const file of ["db/verdicts.js", "db/memories.js"]) {
    alterFile(distDir, file, '"./triggers"', '"./anchor-mutes"');
  }
  return build;
}
