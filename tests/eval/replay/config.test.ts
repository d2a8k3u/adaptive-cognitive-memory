import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_FILENAME, DEFAULT_DATA_DIR_SEGMENTS } from "../../../src/cfg";
import { REPO_ROOT, RESULTS_DIR } from "../provenance";
import { prepareOutput, replayConfig, requireCachedModel } from "./config";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

const HEAD_SHA = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
}).trim();
const PERMISSION_BITS = 0o777;
const LIVE_STORE = /REPLAY_STORE .*live store/;

const created: string[] = [];

function track(dir: string): string {
  created.push(dir);
  return dir;
}

afterEach(() => {
  vi.mocked(spawnSync).mockClear();
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  return track(realpathSync(mkdtempSync(join(tmpdir(), "acm-replay-config-"))));
}

function write(path: string, content = "synthetic"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

interface Setup {
  readonly root: string;
  readonly profile: string;
  readonly env: NodeJS.ProcessEnv;
}

function setup(): Setup {
  const root = tempRoot();
  const profile = join(root, "profile");
  const transcripts = join(profile, "projects");
  mkdirSync(transcripts, { recursive: true });
  return {
    root,
    profile,
    env: {
      HOME: join(root, "home"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      ACM_DATA_DIR: join(root, "Live"),
      REPLAY_STORE: write(join(root, "copy", "snapshot.sqlite")),
      REPLAY_OLD: "HEAD",
      REPLAY_TRANSCRIPTS: transcripts,
    },
  };
}

function freshOutputDir(): string {
  mkdirSync(RESULTS_DIR, { recursive: true });
  return track(mkdtempSync(join(RESULTS_DIR, "replay-test-")));
}

function permissions(dir: string): number {
  return statSync(dir).mode & PERMISSION_BITS;
}

const probeDir = mkdtempSync(join(tmpdir(), "acm-replay-case-"));
const caseSensitiveVolume = !existsSync(
  join(dirname(probeDir), probeDir.slice(dirname(probeDir).length + 1).toUpperCase()),
);
rmSync(probeDir, { recursive: true });

describe("replayConfig", () => {
  it("reads the required settings and fills in the defaults", () => {
    const { env } = setup();
    expect(replayConfig(env)).toEqual({
      store: env.REPLAY_STORE,
      old: { kind: "commit", sha: HEAD_SHA },
      new: { kind: "dist", dir: join(REPO_ROOT, "dist") },
      transcripts: [env.REPLAY_TRANSCRIPTS],
      from: "2026-12-10T00:00:00.000Z",
    });
  });

  it("takes the new arm and the window start from the environment", () => {
    const { env } = setup();
    const config = replayConfig({
      ...env,
      REPLAY_NEW: HEAD_SHA.slice(0, 12),
      REPLAY_FROM: "2026-12-20T06:00:00Z",
    });
    expect(config.new).toEqual({ kind: "commit", sha: HEAD_SHA });
    expect(config.from).toBe("2026-12-20T06:00:00.000Z");
  });

  it.each(["REPLAY_TRANSCRIPTS", "REPLAY_STORE", "REPLAY_OLD"])("stops without %s", (name) => {
    const { env } = setup();
    expect(() => replayConfig({ ...env, [name]: undefined })).toThrow(`${name} is required`);
  });

  it.each([
    ["REPLAY_OLD", "no-such-ref"],
    ["REPLAY_NEW", "no-such-ref"],
    ["REPLAY_FROM", "10 December"],
    ["REPLAY_FROM", "2026-13-45T00:00:00.000Z"],
    ["REPLAY_TRANSCRIPTS", "/no/such/folder"],
  ])("refuses an unusable %s: %s", (name, value) => {
    const { env } = setup();
    expect(() => replayConfig({ ...env, [name]: value })).toThrow(name);
  });

  it("refuses a ref that git would read as an option, without calling git", () => {
    const { env } = setup();
    expect(() => replayConfig({ ...env, REPLAY_OLD: "--all" })).toThrow("REPLAY_OLD");
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each<[string, (setup: Setup) => NodeJS.ProcessEnv]>([
    [
      "inside ACM_DATA_DIR",
      ({ root }) => ({ REPLAY_STORE: write(join(root, "Live", "backups", "copy.sqlite")) }),
    ],
    [
      "inside the default data folder while ACM_DATA_DIR names another",
      ({ root }) => ({
        REPLAY_STORE: write(join(root, "home", ...DEFAULT_DATA_DIR_SEGMENTS, DB_FILENAME)),
      }),
    ],
    [
      "through a symlink",
      ({ root }) => {
        const link = join(root, "copy", "link.sqlite");
        symlinkSync(write(join(root, "Live", DB_FILENAME)), link);
        return { REPLAY_STORE: link };
      },
    ],
    [
      "through a hard link to ACM_DB_PATH",
      ({ root }) => {
        const live = write(join(root, "elsewhere", "live.sqlite"));
        const link = join(root, "copy", "hard.sqlite");
        linkSync(live, link);
        return { ACM_DB_PATH: live, REPLAY_STORE: link };
      },
    ],
    [
      "through a hard link to the store of an installed plugin",
      ({ root, profile }) => {
        const link = join(root, "copy", "hard.sqlite");
        linkSync(write(join(profile, "plugins", "data", "memory", DB_FILENAME)), link);
        return { REPLAY_STORE: link };
      },
    ],
    [
      "inside CLAUDE_PLUGIN_DATA",
      ({ root }) => ({
        CLAUDE_PLUGIN_DATA: join(root, "plugin-data"),
        REPLAY_STORE: write(join(root, "plugin-data", DB_FILENAME)),
      }),
    ],
    [
      "inside plugins/data of the Claude settings folder",
      ({ root }) => ({
        REPLAY_STORE: write(join(root, "claude", "plugins", "data", "memory", DB_FILENAME)),
      }),
    ],
    [
      "inside plugins/data beside a transcript folder",
      ({ profile }) => ({
        REPLAY_STORE: write(join(profile, "plugins", "data", "memory", DB_FILENAME)),
      }),
    ],
    [
      "inside plugins/data beside the target of a symlinked transcript folder",
      ({ root, profile }) => {
        const alias = join(root, "alias");
        symlinkSync(join(profile, "projects"), alias);
        return {
          REPLAY_TRANSCRIPTS: alias,
          REPLAY_STORE: write(join(profile, "plugins", "data", "memory", DB_FILENAME)),
        };
      },
    ],
    [
      "inside plugins/data beside a symlinked transcript folder",
      ({ root, profile }) => {
        const other = join(root, "other-profile");
        mkdirSync(other);
        symlinkSync(join(profile, "projects"), join(other, "projects"));
        return {
          REPLAY_TRANSCRIPTS: join(other, "projects"),
          REPLAY_STORE: write(join(other, "plugins", "data", "memory", DB_FILENAME)),
        };
      },
    ],
  ])("refuses a live store %s", (_place, arrange) => {
    const prepared = setup();
    const env = { ...prepared.env, ...arrange(prepared) };
    chmodSync(env.REPLAY_STORE ?? "", 0);
    expect(() => replayConfig(env)).toThrow(LIVE_STORE);
  });

  it.skipIf(caseSensitiveVolume)("refuses a live store in another letter case", () => {
    const { root, env } = setup();
    write(join(root, "Live", DB_FILENAME));
    const store = join(root, "lIVE", DB_FILENAME.toUpperCase());
    expect(() => replayConfig({ ...env, REPLAY_STORE: store })).toThrow(LIVE_STORE);
  });

  it("refuses a store with a non-empty -wal, also behind a symlink", () => {
    const { root, env } = setup();
    const link = join(root, "link.sqlite");
    symlinkSync(env.REPLAY_STORE ?? "", link);
    write(`${env.REPLAY_STORE}-wal`, "");
    expect(replayConfig({ ...env, REPLAY_STORE: link }).store).toBe(env.REPLAY_STORE);
    write(`${env.REPLAY_STORE}-wal`, "pending");
    expect(() => replayConfig({ ...env, REPLAY_STORE: link })).toThrow(/REPLAY_STORE .*-wal/);
  });

  it.each([
    ["a folder", "copy"],
    ["nothing", "missing.sqlite"],
  ])("refuses a store path that names %s", (_kind, name) => {
    const { root, env } = setup();
    expect(() => replayConfig({ ...env, REPLAY_STORE: join(root, name) })).toThrow(
      "REPLAY_STORE is not a regular file",
    );
  });

  it("takes a repairs file", () => {
    const { root, env } = setup();
    const file = write(join(root, "repairs.json"), "[]");
    const link = join(root, "link.json");
    symlinkSync(file, link);
    expect(replayConfig({ ...env, REPLAY_REPAIRS: link }).repairs).toBe(file);
    expect(replayConfig({ ...env, REPLAY_REPAIRS: "" })).not.toHaveProperty("repairs");
  });

  it.each([
    ["a folder", "copy"],
    ["nothing", "missing.json"],
  ])("refuses a repairs path that names %s", (_kind, name) => {
    const { root, env } = setup();
    expect(() => replayConfig({ ...env, REPLAY_REPAIRS: join(root, name) })).toThrow(
      new Error("REPLAY_REPAIRS is not a regular file"),
    );
  });

  it("reads a folder named twice once", () => {
    const { root, env } = setup();
    const alias = join(root, "alias");
    symlinkSync(env.REPLAY_TRANSCRIPTS ?? "", alias);
    const config = replayConfig({
      ...env,
      REPLAY_TRANSCRIPTS: `${env.REPLAY_TRANSCRIPTS}:${alias}`,
    });
    expect(config.transcripts).toEqual([env.REPLAY_TRANSCRIPTS]);
  });
});

describe("prepareOutput", () => {
  it("closes an existing open folder", () => {
    const dir = freshOutputDir();
    chmodSync(dir, 0o755);
    prepareOutput(dir);
    expect(permissions(dir)).toBe(0o700);
  });

  it("creates a missing folder closed", () => {
    const dir = join(freshOutputDir(), "nested");
    prepareOutput(dir);
    expect(permissions(dir)).toBe(0o700);
  });

  it.each([
    ["inside the repository", REPO_ROOT],
    ["outside the repository", tmpdir()],
  ])("stops at a folder %s that git does not ignore, without creating it", (_place, parent) => {
    const dir = track(join(parent, `replay-not-ignored-${process.pid}`));
    expect(() => prepareOutput(dir)).toThrow("not ignored by git");
    expect(existsSync(dir)).toBe(false);
  });
});

describe("requireCachedModel", () => {
  it("stops on an empty model cache and leaves it empty", () => {
    const cache = tempRoot();
    expect(() => requireCachedModel(cache)).toThrow("run npm test once");
    expect(readdirSync(cache)).toEqual([]);
  });
});
