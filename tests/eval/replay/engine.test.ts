import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../../src/ids";
import type { MemoryKind } from "../../../src/policy";
import { testModelEnv } from "../../../vitest.config";
import { alterFile, copyBuild } from "./build-fixture";
import { armEnv, type Engine, loadEngine, newLocationCache } from "./engine";

const DIST = join(process.cwd(), "dist");
const SEEDED_AT = "2026-10-13T00:00:00.000Z";
const EVENT_AT = "2026-12-14T09:12:00.000Z";
const DEPLOY = "zzreplay deploy";

const temporary: string[] = [];

function kept(dir: string): string {
  temporary.push(dir);
  return dir;
}

function tempDir(name: string): string {
  return kept(realpathSync(mkdtempSync(join(tmpdir(), `acm-replay-${name}-`))));
}

function repository(): string {
  const dir = tempDir("repository");
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  return dir;
}

function alteredBuild(file: string, from: string, to: string): string {
  const { root, distDir } = copyBuild();
  kept(root);
  alterFile(distDir, file, from, to);
  return distDir;
}

function buildWithoutTriggers(): string {
  const { root, distDir } = copyBuild();
  kept(root);
  renameSync(join(distDir, "db/triggers.js"), join(distDir, "db/anchor-mutes.js"));
  alterFile(distDir, "search.js", '"./db/triggers"', '"./db/anchor-mutes"');
  for (const file of ["db/verdicts.js", "db/memories.js"]) {
    alterFile(distDir, file, '"./triggers"', '"./anchor-mutes"');
  }
  return distDir;
}

interface Memory {
  readonly kind: MemoryKind;
  readonly abstract: string;
  readonly anchors?: readonly string[];
}

interface Arm {
  readonly engine: Engine;
  readonly env: NodeJS.ProcessEnv;
  readonly projectDir: string;
  remember(memory: Memory, projectDir?: string): string;
}

function arm(options: { distDir?: string; projectDir?: string } = {}): Arm {
  const { distDir = DIST, projectDir = tempDir("project") } = options;
  const engine = loadEngine(distDir, newLocationCache());
  const env = armEnv({
    distDir,
    dataDir: tempDir("data"),
    emptyHome: tempDir("home"),
    projectDir,
  });
  return {
    engine,
    env,
    projectDir,
    remember(memory, ownerDir = projectDir) {
      const id = newId();
      const { db } = engine.openStore(env);
      try {
        db.prepare(
          `INSERT INTO memories (id, type, kind, anchors, scope, project_id, title, abstract, content, importance, superseded_by, created_at, updated_at)
           VALUES (?, 'semantic', ?, ?, 'project', ?, 'title', ?, 'content', 0.7, NULL, ?, ?)`,
        ).run(
          id,
          memory.kind,
          JSON.stringify(memory.anchors ?? []),
          engine.projectIdOf(ownerDir),
          memory.abstract,
          SEEDED_AT,
          SEEDED_AT,
        );
      } finally {
        db.close();
      }
      return id;
    },
  };
}

function sessionStart(cwd: string, sessionId: string, branch?: string) {
  return {
    at: EVENT_AT,
    branch,
    input: { hook_event_name: "SessionStart", cwd, session_id: sessionId, source: "startup" },
  };
}

function bashCall(cwd: string, sessionId: string) {
  return {
    at: EVENT_AT,
    branch: undefined,
    input: {
      hook_event_name: "PreToolUse",
      cwd,
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: DEPLOY },
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  for (const dir of temporary) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("replay engine", () => {
  it("fires at the event's time", async () => {
    const { engine, env, projectDir, remember } = arm();
    const pinned = remember({ kind: "constraint", abstract: "never push to main" });

    const fired = await engine.fire(sessionStart(projectDir, "s1"), env);

    const { db } = engine.openStore(env);
    const injections = db.prepare("SELECT memory_id AS id, at FROM injections").all();
    db.close();
    expect({ fired, injections }).toEqual({
      fired: { ids: [pinned], degraded: false },
      injections: [{ id: pinned, at: EVENT_AT }],
    });
  });

  it("asks git once per directory", async () => {
    const projectDir = repository();
    const workDir = repository();
    const { engine, env, remember } = arm({ projectDir });
    const pinned = remember({ kind: "constraint", abstract: "never push to main" });
    const deploy = remember(
      { kind: "procedure", abstract: "export the token first", anchors: [DEPLOY] },
      workDir,
    );
    const shownIn = async (sessionId: string) => [
      (await engine.fire(sessionStart(projectDir, sessionId), env)).ids,
      (await engine.fire(bashCall(workDir, sessionId), env)).ids,
    ];
    const before = await shownIn("s1");

    for (const dir of [projectDir, workDir]) {
      renameSync(join(dir, ".git"), join(dir, "git-moved-away"));
    }

    expect({ before, after: await shownIn("s2") }).toEqual({
      before: [[pinned], [deploy]],
      after: [[pinned], [deploy]],
    });
  });

  it("uses the event's branch for tickets", async () => {
    const projectDir = repository();
    const { engine, env, remember } = arm({ projectDir });
    const ticket = remember({ kind: "fact", abstract: "rounding", anchors: ["ABC-12"] });

    const onTicket = await engine.fire(sessionStart(projectDir, "s1", "feat/ABC-12-x"), env);
    const unknownBranch = await engine.fire(sessionStart(projectDir, "s2"), env);

    expect([onTicket.ids, unknownBranch.ids]).toEqual([[ticket], []]);
  });

  it("runs the order of the build it was given", async () => {
    const shownBy = async (distDir: string) => {
      const { engine, env, projectDir, remember } = arm({ distDir });
      const stored = ["export the token first", "announce the deploy"].map((abstract) =>
        remember({ kind: "procedure", abstract, anchors: [DEPLOY] }),
      );
      const { ids } = await engine.fire(bashCall(projectDir, "s1"), env);
      return ids.map((id) => stored.indexOf(id));
    };
    const reversed = alteredBuild("gate.js", "a.id < b.id ? -1 : 1", "a.id < b.id ? 1 : -1");

    expect([await shownBy(DIST), await shownBy(reversed)]).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it.each([
    {
      name: "performRequest",
      file: "hooks.js",
      from: "async function performRequest(",
      to: "async function handleRequest(",
    },
    {
      name: "setVecState",
      file: "db/transitions.js",
      from: "exports.setVecState = setVecState;",
      to: "",
    },
    {
      name: "settleTriggers",
      file: "db/triggers.js",
      from: "exports.settleTriggers = settleTriggers;",
      to: "",
    },
  ])("names a function the build does not have: $name", ({ name, file, from, to }) => {
    const distDir = alteredBuild(file, from, to);

    expect(() => loadEngine(distDir, newLocationCache())).toThrow(
      new Error(`${distDir} does not have the function ${name}`),
    );
  });

  it("has no trigger writer for a build before schema 10", () => {
    const writerOf = (distDir: string) =>
      loadEngine(distDir, newLocationCache()).writers.settleTriggers;

    expect([typeof writerOf(DIST), writerOf(buildWithoutTriggers())]).toEqual([
      "function",
      undefined,
    ]);
  });

  it("does not count an id quoted inside an abstract", async () => {
    const { engine, env, projectDir, remember } = arm();
    const quoting = remember({
      kind: "constraint",
      abstract: `replaces the rule (valid from 2026-10-01 · project · ${newId()}) from last month`,
    });

    const { ids } = await engine.fire(sessionStart(projectDir, "s1"), env);

    expect(ids).toEqual([quoting]);
  });

  it("reports a degraded prompt", async () => {
    const { engine, env, projectDir } = arm();
    const emptyModels = tempDir("models");

    const fired = await engine.fire(
      {
        at: EVENT_AT,
        branch: undefined,
        input: {
          hook_event_name: "UserPromptSubmit",
          cwd: projectDir,
          session_id: "s1",
          prompt: "how do we deploy the service",
        },
      },
      { ...env, ACM_MODEL_CACHE_DIR: emptyModels },
    );

    expect({ fired, downloaded: readdirSync(emptyModels) }).toEqual({
      fired: { ids: [], degraded: true },
      downloaded: [],
    });
  });

  it("gives an arm only the listed environment", () => {
    vi.stubEnv("ACM_DB_PATH", "/live/memory.sqlite");

    const env = armEnv({
      distDir: "/build/dist",
      dataDir: "/data",
      emptyHome: "/home",
      projectDir: "/project",
    });

    const listed = {
      PATH: process.env.PATH,
      HOME: "/home",
      CLAUDE_CONFIG_DIR: "/home",
      CLAUDE_PLUGIN_ROOT: "/build",
      CLAUDE_PROJECT_DIR: "/project",
      ACM_DATA_DIR: "/data",
      CLAUDE_PLUGIN_OPTION_DOWNLOAD_MODEL: "false",
      ...testModelEnv,
    };
    expect(Object.keys(env).sort()).toEqual(Object.keys(listed).sort());
    expect(env).toEqual(listed);
  });
});
