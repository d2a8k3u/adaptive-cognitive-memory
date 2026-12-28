import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

export function extractEngine(commit: string, root: string): string {
  const probe = spawnSync("git", ["cat-file", "-e", commit], { cwd: process.cwd() });
  if (probe.error !== undefined) {
    throw probe.error;
  }
  if (probe.status !== 0) {
    throw new Error(
      `baseline commit ${commit} is missing from this clone: check out the full history (actions/checkout with fetch-depth: 0)`,
    );
  }
  const target = join(root, commit);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const archive = execFileSync(
    "git",
    ["archive", commit, "dist", ".claude-plugin", "package.json"],
    { cwd: process.cwd(), maxBuffer: ARCHIVE_MAX_BYTES },
  );
  execFileSync("tar", ["-x", "-C", target], { input: archive });
  return target;
}
