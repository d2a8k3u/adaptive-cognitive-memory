import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { anchorDigest } from "../src/breadth";
import { type Config, loadConfig } from "../src/cfg";
import { type OpenedDb, openDatabase } from "../src/db/database";
import { recordInjections } from "../src/db/injections";
import { recordVerdicts } from "../src/db/verdicts";
import { embedPassage, modelCached } from "../src/embeddings";
import { resolveProjectId } from "../src/ids";
import { estimateTokens } from "../src/inject";
import { TRIGGER_MUTE_MIN_JUDGED_SESSIONS } from "../src/lifecycle";
import {
  acquireDownloadLock,
  downloadLockPath,
  readDownloadFailure,
  readDownloadLock,
} from "../src/modeldownload";
import { testModelCacheDir, testModelEnv } from "../vitest.config";

const CHILD_KILL_MS = 25_000;
const UNREACHABLE_MODEL_HOST = "http://127.0.0.1:9/";
const DOWNLOAD_SETTLE_MS = 20_000;
const DAY_MS = 86_400_000;
const FEEDBACK_TOOL_NAME = "mcp__plugin_adaptive-cognitive-memory_memory__memory_feedback";
const RECEIPT_TOOL_NAMES = [
  "mcp__plugin_adaptive-cognitive-memory_memory__memory_store",
  "mcp__plugin_adaptive-cognitive-memory_memory__memory_update",
] as const;
const POST_TOOL_MATCHER =
  "Bash|mcp__plugin_adaptive-cognitive-memory_memory__memory_(feedback|store|update)|mcp__memory__memory_(feedback|store|update)";
const ROUTING_LINE =
  "Native auto memory is also on: store durable lessons with mcp__plugin_adaptive-cognitive-memory_memory__memory_store, not in the auto-memory MEMORY.md.";

interface HookResult {
  code: number;
  stdout: string;
  stderr: string;
}

type HookFields = Readonly<Record<string, unknown>>;

interface HostEvents {
  readonly sessionStart: HookFields;
  readonly prompt: (prompt: string) => HookFields;
  readonly bash: (command: string) => HookFields;
  readonly stop: HookFields;
}

interface HostShape {
  readonly host: string;
  readonly env: Record<string, string>;
  readonly stdin: (sessionId: string) => HookFields;
  readonly events: HostEvents;
  readonly sessionStartContext: (result: HookResult) => string;
}

const CLAUDE_EVENTS: HostEvents = {
  sessionStart: { hook_event_name: "SessionStart" },
  prompt: (prompt) => ({ hook_event_name: "UserPromptSubmit", prompt }),
  bash: (command) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  }),
  stop: { hook_event_name: "Stop", stop_hook_active: false },
};

const HOST_SHAPES: readonly HostShape[] = [
  {
    host: "Claude",
    env: {},
    stdin: () => ({}),
    events: CLAUDE_EVENTS,
    sessionStartContext: (result) => injectedContext(result, "SessionStart"),
  },
  {
    host: "Codex",
    env: { PLUGIN_ROOT: process.cwd(), CLAUDE_PLUGIN_ROOT: process.cwd() },
    stdin: (sessionId) => ({
      session_id: sessionId,
      transcript_path: null,
      model: "gpt-5-codex",
      permission_mode: "default",
    }),
    events: CLAUDE_EVENTS,
    sessionStartContext: (result) => injectedContext(result, "SessionStart"),
  },
  {
    host: "OpenCode",
    env: { ACM_HOST: "opencode" },
    stdin: (sessionId) => ({ session_id: sessionId }),
    events: {
      sessionStart: { hook_event_name: "chat.message", prompt: "", session_start: true },
      prompt: (prompt) => ({ hook_event_name: "chat.message", prompt, session_start: false }),
      bash: (command) => ({
        hook_event_name: "tool.execute.after",
        tool: "bash",
        args: { command },
        exit: 0,
        output: "",
      }),
      stop: { hook_event_name: "session.idle", stop_hook_active: false },
    },
    sessionStartContext: (result) => opencodeContexts(result).join("\n"),
  },
];

interface SeededMemory {
  id: string;
  projectId: string;
  scope: "project" | "user";
  type: "semantic" | "episodic" | "procedural" | "pattern";
  title: string;
  abstract: string;
  content: string;
  importance: number;
  vector?: boolean;
  kind?: "constraint" | "preference" | "fact" | "procedure" | "belief";
  anchors?: readonly string[];
}

function hookEntryPath(): string {
  const entry = join(process.cwd(), "dist", "hooks.js");
  if (!existsSync(entry)) {
    throw new Error("dist/hooks.js missing — run npm run build before the hooks suite");
  }
  return entry;
}

function refuseNetworkDownload(env: NodeJS.ProcessEnv): void {
  const offline =
    env.ACM_MODEL_CACHE_DIR === testModelCacheDir ||
    env.CLAUDE_PLUGIN_OPTION_DOWNLOAD_MODEL === "false" ||
    env.ACM_MODEL_REMOTE_HOST === UNREACHABLE_MODEL_HOST;
  if (!offline) {
    throw new Error(
      "this hook env could download the embedding model over the network: use the cached test model, set CLAUDE_PLUGIN_OPTION_DOWNLOAD_MODEL=false or point ACM_MODEL_REMOTE_HOST at UNREACHABLE_MODEL_HOST",
    );
  }
}

function spawnHook(env: NodeJS.ProcessEnv, stdinText: string): Promise<HookResult> {
  refuseNetworkDownload(env);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookEntryPath()], { env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_KILL_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText);
  });
}

function freshEnv(overrides: Record<string, string> = {}): {
  env: NodeJS.ProcessEnv;
  config: Config;
} {
  const dataDir = mkdtempSync(join(tmpdir(), "acm-hooks-"));
  const env: NodeJS.ProcessEnv = {
    CLAUDE_PLUGIN_DATA: dataDir,
    ACM_DATA_DIR: dataDir,
    CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "acm-hooks-claude-")),
    ...testModelEnv,
    ...overrides,
  };
  return { env, config: loadConfig(env) };
}

function injectedContext(result: HookResult, event: string): string {
  const output: unknown = result.stdout === "" ? undefined : JSON.parse(result.stdout);
  expect(output).toEqual({
    hookSpecificOutput: { hookEventName: event, additionalContext: expect.any(String) },
  });
  return (output as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
    .additionalContext;
}

function opencodeContexts(result: HookResult): string[] {
  const output: unknown = result.stdout === "" ? undefined : JSON.parse(result.stdout);
  expect(output).toEqual({ context: expect.any(Array) });
  return (output as { context: string[] }).context;
}

async function seedMemories(config: Config, rows: readonly SeededMemory[]): Promise<void> {
  const opened: OpenedDb = openDatabase(config);
  try {
    const insert = opened.db.prepare(
      `INSERT INTO memories (id, type, kind, anchors, scope, project_id, title, abstract, content, importance, superseded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '2026-10-13T00:00:00.000Z', '2026-10-13T00:00:00.000Z')`,
    );
    for (const row of rows) {
      insert.run(
        row.id,
        row.type,
        row.kind ?? "fact",
        JSON.stringify(row.anchors ?? []),
        row.scope,
        row.projectId,
        row.title,
        row.abstract,
        row.content,
        row.importance,
      );
    }
    const embeddable = rows.filter((row) => row.vector);
    if (embeddable.length > 0) {
      const vectors = await embedPassage(
        embeddable.map((row) => `${row.title} ${row.abstract}`),
        testModelCacheDir,
      );
      const insertVector = opened.db.prepare(
        "INSERT INTO memories_vec (memory_id, embedding, type, scope, project_id, state) VALUES (?, ?, ?, ?, ?, 'active')",
      );
      embeddable.forEach((row, index) => {
        insertVector.run(
          row.id,
          JSON.stringify(Array.from(vectors[index]!)),
          row.type,
          row.scope,
          row.projectId,
        );
      });
    }
  } finally {
    opened.db.close();
  }
}

interface SignalRow {
  kind: string;
  detail: string;
  closedBy: string | null;
}

function sessionSignals(config: Config, sessionId: string): SignalRow[] {
  const opened = openDatabase(config);
  try {
    return opened.db
      .prepare(
        "SELECT kind, detail, closed_by AS closedBy FROM session_signals WHERE session_id = ? ORDER BY id",
      )
      .all(sessionId) as SignalRow[];
  } finally {
    opened.db.close();
  }
}

function failedHeads(config: Config): string[] {
  const opened = openDatabase(config);
  try {
    return opened.db.prepare("SELECT head FROM command_failures").pluck().all() as string[];
  } finally {
    opened.db.close();
  }
}

interface RecallEventRow {
  sessionId: string | null;
  event: string;
  injected: number;
}

function recallEvents(config: Config): RecallEventRow[] {
  const opened = openDatabase(config);
  try {
    return opened.db
      .prepare("SELECT session_id AS sessionId, event, injected FROM recall_events ORDER BY id")
      .all() as RecallEventRow[];
  } finally {
    opened.db.close();
  }
}

interface RecordedDigests {
  event: string;
  digests: string[] | null;
}

function recordedDigests(config: Config): RecordedDigests[] {
  const opened = openDatabase(config);
  try {
    const rows = opened.db
      .prepare("SELECT event, anchor_digests AS stored FROM recall_events ORDER BY id")
      .all() as { event: string; stored: string | null }[];
    return rows.map(({ event, stored }) => ({
      event,
      digests: stored === null ? null : (JSON.parse(stored) as string[]),
    }));
  } finally {
    opened.db.close();
  }
}

interface ShownLine {
  event: string;
  memoryId: string;
  anchor: string | null;
}

function shownLines(config: Config): ShownLine[] {
  const opened = openDatabase(config);
  try {
    return opened.db
      .prepare("SELECT event, memory_id AS memoryId, anchor FROM injections ORDER BY rowid")
      .all() as ShownLine[];
  } finally {
    opened.db.close();
  }
}

const CWD = realpathSync(mkdtempSync(join(tmpdir(), "acm-hooks-project-")));
const PROJECT_ID = resolveProjectId(CWD);

function promptEvent(sessionId: string, prompt: string): string {
  return JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    cwd: CWD,
    session_id: sessionId,
    prompt,
  });
}

function stopEvent(sessionId: string, stopHookActive: boolean): string {
  return JSON.stringify({
    hook_event_name: "Stop",
    cwd: CWD,
    session_id: sessionId,
    stop_hook_active: stopHookActive,
    last_assistant_message: "Done.",
  });
}

function bashEvent(
  sessionId: string,
  command: string,
  outcome: "passed" | "failed" | "interrupted",
): string {
  const base = {
    cwd: CWD,
    session_id: sessionId,
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "toolu_capture",
  };
  if (outcome === "passed") {
    return JSON.stringify({
      ...base,
      hook_event_name: "PostToolUse",
      tool_response: { stdout: "4 passed", stderr: "", interrupted: false },
    });
  }
  return JSON.stringify({
    ...base,
    hook_event_name: "PostToolUseFailure",
    error: "Exit code 1\n1 failed",
    is_interrupt: outcome === "interrupted",
  });
}

describe("hooks continuous capture", () => {
  async function resolveFailingCommand(env: NodeJS.ProcessEnv, sessionId: string): Promise<void> {
    await spawnHook(env, bashEvent(sessionId, "pytest -q", "failed"));
    await spawnHook(env, bashEvent(sessionId, "pytest -q", "passed"));
  }

  it("opens one resolution signal when a command that failed passes later in the session", async () => {
    const { env, config } = freshEnv();
    const command = "pytest -q tests/test_refunds.py";

    const runs = [
      await spawnHook(env, bashEvent("session-fix", command, "failed")),
      await spawnHook(env, bashEvent("session-fix", command, "passed")),
      await spawnHook(env, bashEvent("session-fix", command, "passed")),
      await spawnHook(env, bashEvent("session-other", command, "passed")),
    ];

    for (const run of runs) {
      expect(run).toEqual({ code: 0, stdout: "", stderr: "" });
    }
    expect(sessionSignals(config, "session-fix")).toEqual([
      { kind: "resolution", detail: "pytest", closedBy: null },
    ]);
    expect(sessionSignals(config, "session-other")).toEqual([]);
  });

  it("opens a command's resolution once per session, however often it fails and passes again", async () => {
    const { env, config } = freshEnv();
    const command = "npx vitest run tests/refunds.test.ts";

    for (const outcome of ["failed", "passed", "failed", "passed"] as const) {
      await spawnHook(env, bashEvent("session-cycles", command, outcome));
    }

    expect(sessionSignals(config, "session-cycles")).toEqual([
      { kind: "resolution", detail: "vitest run tests/refunds.test.ts", closedBy: null },
    ]);
  });

  it("does not count a background launch as a pass", async () => {
    const { env, config } = freshEnv();
    const command = "npm run build";
    const backgroundLaunch = JSON.stringify({
      hook_event_name: "PostToolUse",
      cwd: CWD,
      session_id: "session-background",
      tool_name: "Bash",
      tool_input: { command, run_in_background: true },
      tool_use_id: "toolu_background",
      tool_response: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1" },
    });

    await spawnHook(env, bashEvent("session-background", command, "failed"));
    await spawnHook(env, backgroundLaunch);
    const afterLaunch = sessionSignals(config, "session-background");
    await spawnHook(env, bashEvent("session-background", command, "passed"));

    expect(afterLaunch).toEqual([]);
    expect(sessionSignals(config, "session-background")).toEqual([
      { kind: "resolution", detail: "npm run build", closedBy: null },
    ]);
  });

  it("does not count a command the user interrupted as a failure", async () => {
    const { env, config } = freshEnv();

    await spawnHook(env, bashEvent("session-interrupt", "npm test", "interrupted"));
    await spawnHook(env, bashEvent("session-interrupt", "npm test", "passed"));

    expect(sessionSignals(config, "session-interrupt")).toEqual([]);
  });

  it("names a loop by the command inside it", async () => {
    const { env, config } = freshEnv();
    const loop = "for run in 1 2; do npm test; done";

    await spawnHook(env, bashEvent("session-loop", loop, "failed"));
    await spawnHook(env, bashEvent("session-loop", loop, "passed"));

    expect(sessionSignals(config, "session-loop")).toEqual([
      { kind: "resolution", detail: "npm test", closedBy: null },
    ]);
  });

  it("opens a moment for a failure without any output", async () => {
    const { env, config } = freshEnv();
    const silentFailure = JSON.stringify({
      hook_event_name: "PostToolUseFailure",
      cwd: CWD,
      session_id: "session-silent",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "toolu_silent",
      error: "Exit code 1",
      is_interrupt: false,
    });

    await spawnHook(env, silentFailure);
    await spawnHook(env, bashEvent("session-silent", "npm test", "passed"));

    expect(sessionSignals(config, "session-silent")).toEqual([
      { kind: "resolution", detail: "npm test", closedBy: null },
    ]);
  });

  it.each(["cd x", "for f in a b"])(
    "writes nothing for a command without a real command: %s",
    async (command) => {
      const { env, config } = freshEnv();

      const failed = await spawnHook(env, bashEvent("session-headless", command, "failed"));

      expect(failed).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(failedHeads(config)).toEqual([]);
      expect(sessionSignals(config, "session-headless")).toEqual([]);
    },
  );

  it("resolves a failed command only when it passes itself", async () => {
    const { env, config } = freshEnv();
    const sessionId = "session-other-loop";

    await spawnHook(env, bashEvent(sessionId, "for run in 1 2; do npm test; done", "failed"));
    await spawnHook(env, bashEvent(sessionId, "for run in 1 2; do npm run lint; done", "passed"));
    const afterOtherLoop = sessionSignals(config, sessionId);
    await spawnHook(env, bashEvent(sessionId, "npm test", "passed"));

    expect(afterOtherLoop).toEqual([]);
    expect(sessionSignals(config, sessionId)).toEqual([
      { kind: "resolution", detail: "npm test", closedBy: null },
    ]);
  });

  it("returns the checkpoint at the first ordinary stop only, never while a stop hook continues", async () => {
    const { env, config } = freshEnv();
    await resolveFailingCommand(env, "session-stop");

    const continuing = await spawnHook(env, stopEvent("session-stop", true));
    const first = await spawnHook(env, stopEvent("session-stop", false));
    const second = await spawnHook(env, stopEvent("session-stop", false));

    expect(continuing).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(first.stderr).toBe("");
    expect(injectedContext(first, "Stop")).toBe(
      "Memory checkpoint: you resolved a failing `pytest` — store the durable lesson under the memory rules with mcp__plugin_adaptive-cognitive-memory_memory__memory_store, or state that there is none, then finish. For a failed command, the lesson is what you expected, what happened, why, and the correct call for next time: put that command in anchors and add recall questions.",
    );
    expect(second).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(sessionSignals(config, "session-stop")).toEqual([
      { kind: "resolution", detail: "pytest", closedBy: "checkpoint" },
    ]);
  });

  it.each(RECEIPT_TOOL_NAMES)(
    "closes the open signals on a %s receipt so the stop stays silent",
    async (toolName) => {
      const { env, config } = freshEnv();
      await resolveFailingCommand(env, "session-stored");

      const receipt = await spawnHook(
        env,
        JSON.stringify({
          hook_event_name: "PostToolUse",
          cwd: CWD,
          session_id: "session-stored",
          tool_name: toolName,
          tool_input: { id: "01J8GZSQHOOKRECEIPT000AAAA", content: "Never mock the database." },
          tool_response: [{ type: "text", text: '{"id":"01J8GZSQHOOKRECEIPT000AAAA"}' }],
        }),
      );
      const stop = await spawnHook(env, stopEvent("session-stored", false));

      expect(receipt).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(stop).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(sessionSignals(config, "session-stored")).toEqual([
        { kind: "resolution", detail: "pytest", closedBy: "receipt" },
      ]);
    },
  );
});

describe("hooks session-start", () => {
  it("injects top abstracts only, never memory bodies", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, [
      {
        id: "01J8GZSQHOOK0000000000AAAA",
        projectId: PROJECT_ID,
        scope: "project",
        type: "semantic",
        kind: "constraint",
        title: "deploys",
        abstract: "run deploys through the blue pipeline",
        content: "BODY-MARKER-7f3a the full deploy runbook with every step spelled out",
        importance: 0.9,
      },
      {
        id: "01J8GZSQHOOK0000000000BBBB",
        projectId: PROJECT_ID,
        scope: "user",
        type: "pattern",
        kind: "preference",
        title: "preference",
        abstract: "prefer trunk based development",
        content: "BODY-MARKER-9c21 the whole reasoning behind the preference",
        importance: 0.4,
      },
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const context = injectedContext(result, "SessionStart");
    expect(context).toContain("run deploys through the blue pipeline");
    expect(context).toContain("prefer trunk based development");
    expect(context).toContain("01J8GZSQ");
    expect(context).not.toContain("BODY-MARKER");
  });

  it("fills the budget from the session cap, not the default 10 rows", async () => {
    const { env, config } = freshEnv();
    const rows: SeededMemory[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push({
        id: `01J8GZSQHOOKSESS${String(i).padStart(4, "0")}AAAAA`,
        projectId: PROJECT_ID,
        scope: "user",
        type: "semantic",
        kind: "preference",
        title: `fact ${i}`,
        abstract: `compact fact ${i}`,
        content: "BODY-MARKER-5d11 unused body",
        importance: 0.5,
      });
    }
    await seedMemories(config, rows);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD }),
    );

    expect(result.code).toBe(0);
    expect(injectedContext(result, "SessionStart")).toContain("compact fact 39");
  });

  it("injects only the constraints and preferences visible to the project on startup", async () => {
    const { env, config } = freshEnv();
    const seeded = (id: string, kind: SeededMemory["kind"], projectId = PROJECT_ID) => ({
      id,
      projectId,
      scope: "project" as const,
      type: "semantic" as const,
      kind,
      title: `${kind} ${id}`,
      abstract: `startup ${kind} abstract`,
      content: "BODY-MARKER-2e85 body",
      importance: 0.5,
    });
    await seedMemories(config, [
      seeded("01J8GZSQHOOKPIN0CONSTRAINT", "constraint"),
      { ...seeded("01J8GZSQHOOKPIN0PREFERENCE", "preference"), scope: "user" },
      seeded("01J8GZSQHOOKPIN000000FACT", "fact"),
      seeded("01J8GZSQHOOKPIN0PROCEDURE", "procedure"),
      seeded("01J8GZSQHOOKPIN00FOREIGN", "constraint", "proj-someone-else"),
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: CWD }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const injected = (injectedContext(result, "SessionStart").match(/01J8GZSQHOOKPIN\w+/g) ?? [])
      .slice()
      .sort();
    expect(injected).toEqual(["01J8GZSQHOOKPIN0CONSTRAINT", "01J8GZSQHOOKPIN0PREFERENCE"]);
  });

  it.each(["compact", "resume"])(
    "re-injects the rows injected earlier in the session when it restarts from %s",
    async (source) => {
      const { env, config } = freshEnv();
      const fact = (id: string, abstract: string): SeededMemory => ({
        id,
        projectId: PROJECT_ID,
        scope: "project",
        type: "semantic",
        title: `restart fact ${id}`,
        abstract,
        content: "BODY-MARKER-0a61 body",
        importance: 0.5,
      });
      await seedMemories(config, [
        fact("01J8GZSQHOOKSOURCE0EARLIER", "the deploy freeze holds until friday"),
        fact("01J8GZSQHOOKSOURCE00UNSEEN", "the cache warms up on boot"),
      ]);
      const opened = openDatabase(config);
      try {
        opened.db
          .prepare(
            "INSERT INTO injections (session_id, memory_id, event, at) VALUES (?, ?, 'UserPromptSubmit', ?)",
          )
          .run("session-restart", "01J8GZSQHOOKSOURCE0EARLIER", "2026-10-14T09:00:00.000Z");
      } finally {
        opened.db.close();
      }

      const result = await spawnHook(
        env,
        JSON.stringify({
          hook_event_name: "SessionStart",
          source,
          cwd: CWD,
          session_id: "session-restart",
        }),
      );

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const context = injectedContext(result, "SessionStart");
      expect(context).toContain("01J8GZSQHOOKSOURCE0EARLIER");
      expect(context).not.toContain("01J8GZSQHOOKSOURCE00UNSEEN");
    },
  );
});

describe("hooks user-prompt-submit", () => {
  it("recalls matching abstracts within the 1200-token budget", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, [
      {
        id: "01J8GZSQHOOKPROMPT00000000AAAA",
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        title: "deploy steps",
        abstract: "blue green deploy needs the maintenance flag",
        content: "BODY-MARKER-2b44 full runbook body",
        importance: 0.7,
        vector: true,
      },
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: CWD,
        prompt: "how do we deploy blue green here",
      }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const context = injectedContext(result, "UserPromptSubmit");
    expect(context).toContain("blue green deploy needs the maintenance flag");
    expect(context).not.toContain("BODY-MARKER");
    expect(estimateTokens(context)).toBeLessThanOrEqual(1200);
  }, 30_000);

  it.each(["ok", "díky"])(
    "injects nothing for the one-word prompt %s",
    async (prompt) => {
      const { env, config } = freshEnv();
      await seedMemories(config, [
        {
          id: "01J8GZSQHOOKPROMPTACK00AAAA",
          projectId: PROJECT_ID,
          scope: "project",
          type: "semantic",
          title: "deploy steps",
          abstract: "blue green deploy needs the maintenance flag",
          content: "BODY-MARKER-2c51 full runbook body",
          importance: 0.9,
          vector: true,
        },
      ]);

      const result = await spawnHook(
        env,
        JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: CWD, prompt }),
      );

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("");
    },
    30_000,
  );

  it("stays silent on an empty prompt", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, [
      {
        id: "01J8GZSQHOOKPROMPT00000000BBBB",
        projectId: PROJECT_ID,
        scope: "project",
        type: "semantic",
        title: "anything",
        abstract: "whatever abstract exists",
        content: "BODY-MARKER-6e07 body",
        importance: 0.9,
        vector: true,
      },
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: CWD, prompt: "   " }),
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});

describe("hooks pre-tool-use", () => {
  it("injects the procedure anchored on the command head within the 300-token budget", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, [
      {
        id: "01J8GZSQHOOKTOOL00000000AAAA",
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        kind: "procedure",
        anchors: ["pytest", "tests/conftest.py"],
        title: "test runner",
        abstract: "Run the suite with uv run pytest -q from the repository root",
        content: "BODY-MARKER-8f02 body of the test runbook",
        importance: 0.6,
      },
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: CWD,
        session_id: "session-pretool",
        tool_name: "Bash",
        tool_input: { command: "pytest -q tests/test_invoices.py -k refund --maxfail=1" },
      }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const context = injectedContext(result, "PreToolUse");
    expect(context).toContain("Run the suite with uv run pytest -q from the repository root");
    expect(context).not.toContain("BODY-MARKER");
    expect(estimateTokens(context)).toBeLessThanOrEqual(300);
  });

  describe("with two matches and a budget for one", () => {
    const olderOnExtension = "01J8GZSQHOOKCLOSEST000OLDER";
    const newerOnPath = "01J8GZSQHOOKCLOSEST001NEWER";
    const procedure = {
      projectId: PROJECT_ID,
      scope: "project",
      type: "procedural",
      kind: "procedure",
      title: "component rule",
      abstract:
        "run the component checks from the repository root before the edit and keep the generated types in step with the props",
      content: "body of the component rule",
      importance: 0.5,
    } as const;

    async function editBothMatch(): Promise<{ result: HookResult; config: Config }> {
      const { env, config } = freshEnv({ CLAUDE_PLUGIN_OPTION_PRETOOL_BUDGET_TOKENS: "100" });
      await seedMemories(config, [
        { ...procedure, id: olderOnExtension, anchors: [".vue"] },
        { ...procedure, id: newerOnPath, anchors: ["src/a/b.vue"] },
      ]);
      const result = await spawnHook(
        env,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: CWD,
          session_id: "session-closest",
          tool_name: "Edit",
          tool_input: { file_path: join(CWD, "src/a/b.vue") },
        }),
      );
      return { result, config };
    }

    it("shows the closest of two matches when the budget holds one", async () => {
      const { result } = await editBothMatch();

      const context = injectedContext(result, "PreToolUse");
      expect([olderOnExtension, newerOnPath].filter((id) => context.includes(id))).toEqual([
        newerOnPath,
      ]);
    });

    it("stores nothing for a match the budget cut", async () => {
      const { config } = await editBothMatch();

      expect(shownLines(config)).toEqual([
        { event: "PreToolUse", memoryId: newerOnPath, anchor: "src/a/b.vue" },
      ]);
    });
  });

  it("stores the closest matching anchor of a tool line", async () => {
    const { env, config } = freshEnv();
    const pushProcedure = "01J8GZSQHOOKANCHOR0000PUSH";
    await seedMemories(config, [
      {
        id: pushProcedure,
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        kind: "procedure",
        anchors: ["git", "git push"],
        title: "push rule",
        abstract: "rebase on the main branch before every push",
        content: "body of the push rule",
        importance: 0.5,
      },
    ]);

    await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: CWD,
        session_id: "session-anchor",
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
      }),
    );

    expect(shownLines(config)).toEqual([
      { event: "PreToolUse", memoryId: pushProcedure, anchor: "git push" },
    ]);
  });

  it("shows nothing and records no line for a muted trigger, which still fires on a failure", async () => {
    const { env, config } = freshEnv();
    const pushRule = "01J8GZSQHOOKMUTED0000PUSH0";
    await seedMemories(config, [
      {
        id: pushRule,
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        kind: "constraint",
        anchors: ["git push"],
        title: "push rule",
        abstract: "rebase on the main branch before every push",
        content: "body of the push rule",
        importance: 0.5,
      },
    ]);
    const opened = openDatabase(config);
    try {
      for (let session = 1; session < TRIGGER_MUTE_MIN_JUDGED_SESSIONS; session += 1) {
        const sessionId = `session-past-${session}`;
        recordInjections(opened, {
          sessionId,
          event: "PreToolUse",
          at: `2026-10-14T10:0${session}:00.000Z`,
          memoryIds: [pushRule],
          anchors: new Map([[pushRule, "git push"]]),
        });
        recordVerdicts(opened, {
          sessionId,
          verdicts: { used: [], wrong: [], not_applicable: [pushRule] },
          at: `2026-10-14T10:0${session}:30.000Z`,
        });
      }
    } finally {
      opened.db.close();
    }
    const push = (sessionId: string): string =>
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: CWD,
        session_id: sessionId,
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
      });

    const shown = await spawnHook(env, push("session-last-showing"));
    await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        cwd: CWD,
        session_id: "session-last-showing",
        tool_name: FEEDBACK_TOOL_NAME,
        tool_input: { not_applicable: [pushRule] },
        tool_response: { memories: [{ id: pushRule, state: "active" }] },
      }),
    );
    const linesBefore = shownLines(config).length;
    const muted = await spawnHook(env, push("session-muted"));

    expect(injectedContext(shown, "PreToolUse")).toContain("rebase on the main branch");
    expect(muted).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(shownLines(config)).toHaveLength(linesBefore);
    expect(recallEvents(config).filter((row) => row.sessionId === "session-muted")).toEqual([
      { sessionId: "session-muted", event: "PreToolUse", injected: 0 },
    ]);
    const failed = await spawnHook(env, bashEvent("session-muted", "git push origin", "failed"));
    expect(injectedContext(failed, "PostToolUseFailure")).toContain("rebase on the main branch");
  });
});

describe("hooks shown lines without a trigger", () => {
  it("stores no anchor for start and prompt lines", async () => {
    const { env, config } = freshEnv();
    const constraint = "01J8GZSQHOOKNOANCHOR0START";
    const procedure = "01J8GZSQHOOKNOANCHOR0PROMP";
    await seedMemories(config, [
      {
        id: constraint,
        projectId: PROJECT_ID,
        scope: "project",
        type: "semantic",
        kind: "constraint",
        anchors: ["git push"],
        title: "release branch",
        abstract: "release only from the main branch",
        content: "body of the release rule",
        importance: 0.5,
      },
      {
        id: procedure,
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        kind: "procedure",
        anchors: ["deploy"],
        title: "deploy steps",
        abstract: "blue green deploy needs the maintenance flag",
        content: "body of the deploy steps",
        importance: 0.7,
        vector: true,
      },
    ]);

    await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: CWD,
        session_id: "session-no-anchor",
      }),
    );
    await spawnHook(env, promptEvent("session-no-anchor", "how do we deploy blue green here"));

    expect(shownLines(config)).toEqual([
      { event: "SessionStart", memoryId: constraint, anchor: null },
      { event: "UserPromptSubmit", memoryId: procedure, anchor: null },
    ]);
  });
});

const RECALL_GATED_SEEDS: readonly SeededMemory[] = [
  {
    id: "01J8GZSQHOOKGATED0CONSTRNT",
    projectId: PROJECT_ID,
    scope: "project",
    type: "semantic",
    kind: "constraint",
    title: "release branch",
    abstract: "release only from the main branch",
    content: "BODY-MARKER-1c40 body",
    importance: 0.5,
  },
  {
    id: "01J8GZSQHOOKGATED0PROCEDUR",
    projectId: PROJECT_ID,
    scope: "project",
    type: "procedural",
    kind: "procedure",
    anchors: ["pytest"],
    title: "test runner",
    abstract: "run pytest with -q from the repository root",
    content: "BODY-MARKER-1c41 body",
    importance: 0.5,
  },
];

describe("hooks recall events", () => {
  it("records one event per recall hook run with the rows it injected, rejected prompts and session-less runs included", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, RECALL_GATED_SEEDS);

    for (const input of [
      {
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: CWD,
        session_id: "session-events",
      },
      { hook_event_name: "UserPromptSubmit", cwd: CWD, session_id: "session-events", prompt: "ok" },
      {
        hook_event_name: "PreToolUse",
        cwd: CWD,
        session_id: "session-events",
        tool_name: "Bash",
        tool_input: { command: "pytest -q" },
      },
      { hook_event_name: "PreToolUse", cwd: CWD, tool_name: "Bash", tool_input: { command: "ls" } },
    ]) {
      expect((await spawnHook(env, JSON.stringify(input))).stderr).toBe("");
    }

    expect(recallEvents(config)).toEqual([
      { sessionId: "session-events", event: "SessionStart", injected: 1 },
      { sessionId: "session-events", event: "UserPromptSubmit", injected: 0 },
      { sessionId: "session-events", event: "PreToolUse", injected: 1 },
      { sessionId: null, event: "PreToolUse", injected: 0 },
    ]);
  });

  it("records hashes for every tool call and no text", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, RECALL_GATED_SEEDS);
    const base = { cwd: CWD, session_id: "session-hashes" };
    const toolCall = (toolName: string, toolInput: HookFields) => ({
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: toolName,
      tool_input: toolInput,
    });

    for (const input of [
      { ...base, hook_event_name: "SessionStart", source: "startup" },
      { ...base, hook_event_name: "UserPromptSubmit", prompt: "ok" },
      toolCall("Bash", { command: "pytest -q tests/test_refund.py" }),
      toolCall("Bash", { command: "make build" }),
      toolCall("Read", { file_path: join(CWD, "src/billing/tax.ts") }),
      toolCall("Bash", {}),
    ]) {
      expect((await spawnHook(env, JSON.stringify(input))).stderr).toBe("");
    }
    await spawnHook(env, bashEvent("session-hashes", "pytest -q", "failed"));

    const recorded = recordedDigests(config);
    const hashed = (...anchors: readonly string[]) => anchors.map(anchorDigest);
    expect(recorded).toEqual([
      { event: "SessionStart", digests: null },
      { event: "UserPromptSubmit", digests: null },
      {
        event: "PreToolUse",
        digests: hashed("tests/test_refund.py", "tests/test_refund.py/", "pytest -q", "pytest"),
      },
      { event: "PreToolUse", digests: hashed("make build", "make") },
      {
        event: "PreToolUse",
        digests: hashed("src/billing/tax.ts", "tax.ts", "src/billing/", "src/", ".ts", "Read"),
      },
      { event: "PreToolUse", digests: [] },
      { event: "PostToolUseFailure", digests: null },
    ]);
    expect(
      recorded
        .flatMap(({ digests }) => digests ?? [])
        .filter((text) => !/^[0-9a-f]{12}$/.test(text)),
    ).toEqual([]);
  });

  it("prunes recall events to the newest 10,000 and drops session history older than 30 days at session start", async () => {
    const { env, config } = freshEnv();
    const longAgo = new Date(Date.now() - 60 * DAY_MS).toISOString();
    const opened = openDatabase(config);
    try {
      const insertEvent = opened.db.prepare(
        "INSERT INTO recall_events (session_id, event, at, injected) VALUES ('session-old', 'UserPromptSubmit', ?, 0)",
      );
      opened.db.transaction(() => {
        for (let index = 0; index < 10_000; index += 1) {
          insertEvent.run(longAgo);
        }
      })();
      const insertSignal = opened.db.prepare(
        "INSERT INTO session_signals (session_id, kind, detail, opened_at, closed_at, closed_by) VALUES ('session-old', 'remember', ?, ?, ?, ?)",
      );
      insertSignal.run("closed long ago", longAgo, longAgo, "checkpoint");
      insertSignal.run("still open", longAgo, null, null);
      opened.db
        .prepare(
          "INSERT INTO command_failures (session_id, head, failed_at) VALUES ('session-old', 'pytest', ?)",
        )
        .run(longAgo);
    } finally {
      opened.db.close();
    }

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD, session_id: "session-new" }),
    );

    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    const reopened = openDatabase(config);
    try {
      expect(
        reopened.db.prepare("SELECT count(*) AS n, min(id) AS oldest FROM recall_events").get(),
      ).toEqual({ n: 10_000, oldest: 2 });
      expect(
        reopened.db.prepare("SELECT session_id FROM recall_events ORDER BY id DESC LIMIT 1").get(),
      ).toEqual({ session_id: "session-new" });
      expect(reopened.db.prepare("SELECT detail FROM session_signals").all()).toEqual([
        { detail: "still open" },
      ]);
      expect(reopened.db.prepare("SELECT head FROM command_failures").all()).toEqual([]);
    } finally {
      reopened.db.close();
    }
  });
});

describe("hooks auto memory routing", () => {
  it.each([
    { source: "startup", autoMemoryEnabled: undefined, routed: true },
    { source: "compact", autoMemoryEnabled: undefined, routed: true },
    { source: "resume", autoMemoryEnabled: undefined, routed: false },
    { source: "startup", autoMemoryEnabled: false, routed: false },
  ])(
    "routes durable lessons to memory_store on $source with autoMemoryEnabled $autoMemoryEnabled: $routed",
    async ({ source, autoMemoryEnabled, routed }) => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), "acm-hooks-routing-")));
      if (autoMemoryEnabled !== undefined) {
        mkdirSync(join(project, ".claude"));
        writeFileSync(
          join(project, ".claude", "settings.json"),
          JSON.stringify({ autoMemoryEnabled }),
        );
      }
      const { env } = freshEnv();

      const result = await spawnHook(
        env,
        JSON.stringify({ hook_event_name: "SessionStart", source, cwd: project }),
      );

      expect(result.stderr).toBe("");
      expect(result.stdout === "" ? "" : injectedContext(result, "SessionStart")).toBe(
        routed ? ROUTING_LINE : "",
      );
    },
  );
});

describe("hooks recall switch", () => {
  it("injects no memories for a project whose recall is off, while the routing line stays", async () => {
    const { env, config } = freshEnv();
    await seedMemories(config, RECALL_GATED_SEEDS);
    const opened = openDatabase(config);
    try {
      opened.db
        .prepare(
          "INSERT INTO project_settings (project_id, recall_enabled, updated_at) VALUES (?, 0, '2026-10-14T00:00:00.000Z')",
        )
        .run(PROJECT_ID);
    } finally {
      opened.db.close();
    }

    const sessionStart = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: CWD }),
    );
    const preTool = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: CWD,
        tool_name: "Bash",
        tool_input: { command: "pytest -q" },
      }),
    );
    const prompt = await spawnHook(
      env,
      promptEvent("session-switch", "how do we release the billing service with pytest"),
    );

    expect(sessionStart.stderr).toBe("");
    expect(injectedContext(sessionStart, "SessionStart")).toBe(ROUTING_LINE);
    expect(preTool).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(prompt).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(recallEvents(config)).toEqual([]);
  }, 30_000);
});

describe("hooks session dedup", () => {
  it("does not re-inject a memory into the session that already received it", async () => {
    const { env, config } = freshEnv();
    const memoryId = "01J8GZSQHOOKDEDUP0000000AAAA";
    await seedMemories(config, [
      {
        id: memoryId,
        projectId: PROJECT_ID,
        scope: "project",
        type: "procedural",
        kind: "procedure",
        title: "deploy steps",
        abstract: "blue green deploy needs the maintenance flag",
        content: "BODY-MARKER-7d10 full runbook body",
        importance: 0.7,
        vector: true,
      },
    ]);
    const promptIn = (sessionId: string) =>
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: CWD,
        session_id: sessionId,
        prompt: "blue green deploy needs the maintenance flag",
      });

    const first = await spawnHook(env, promptIn("session-one"));
    const second = await spawnHook(env, promptIn("session-one"));
    const otherSession = await spawnHook(env, promptIn("session-two"));

    expect(injectedContext(first, "UserPromptSubmit")).toContain(memoryId);
    expect(second.code).toBe(0);
    expect(second.stderr).toBe("");
    expect(second.stdout).toBe("");
    expect(injectedContext(otherSession, "UserPromptSubmit")).toContain(memoryId);
  }, 60_000);

  it("offers a memory again once a later session start left it out of the context", async () => {
    const { env, config } = freshEnv();
    const droppedId = "01J8GZSQHOOKDEDUP0000000CCCC";
    const carriedId = "01J8GZSQHOOKDEDUP0000000DDDD";
    const procedure = (id: string, abstract: string): SeededMemory => ({
      id,
      projectId: PROJECT_ID,
      scope: "project",
      type: "procedural",
      kind: "procedure",
      title: "deploy steps",
      abstract,
      content: "BODY-MARKER-7d12 full runbook body",
      importance: 0.7,
      vector: id === droppedId,
    });
    await seedMemories(config, [
      procedure(droppedId, "blue green deploy needs the maintenance flag"),
      procedure(carriedId, "rollbacks restore the previous image tag"),
    ]);
    const opened = openDatabase(config);
    try {
      const inject = opened.db.prepare(
        "INSERT INTO injections (session_id, memory_id, event, at) VALUES ('session-four', ?, ?, ?)",
      );
      inject.run(droppedId, "UserPromptSubmit", "2026-10-13T09:00:00.000Z");
      inject.run(carriedId, "SessionStart", "2026-10-13T09:30:00.000Z");
    } finally {
      opened.db.close();
    }

    const prompt = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: CWD,
        session_id: "session-four",
        prompt: "blue green deploy needs the maintenance flag",
      }),
    );

    expect(prompt.stderr).toBe("");
    expect(injectedContext(prompt, "UserPromptSubmit")).toContain(droppedId);
  }, 60_000);

  describe("after a session start", () => {
    const MEMORY_ID = "01J8GZSQHOOKDEDUP0000000BBBB";
    const ABSTRACT = "blue green deploy needs the maintenance flag";
    const START: HookFields = { hook_event_name: "SessionStart", source: "startup" };
    const COMPACT_START: HookFields = { hook_event_name: "SessionStart", source: "compact" };
    const MATCHING_PROMPT: HookFields = { hook_event_name: "UserPromptSubmit", prompt: ABSTRACT };
    const READ_TAX: HookFields = {
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: join(CWD, "billing", "tax.py") },
    };
    const RUN_TESTS: HookFields = {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    };
    const MISSING_FILE_FAILURE: HookFields = {
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "node server.js" },
      tool_use_id: "toolu_dedup",
      error: "Exit code 1\nError: ENOENT: no such file or directory, open 'settings.json'",
      is_interrupt: false,
    };

    async function showings(
      seeded: Pick<SeededMemory, "kind" | "anchors" | "vector">,
      events: readonly HookFields[],
    ): Promise<{ shown: boolean[]; stderr: string }> {
      const { env, config } = freshEnv();
      await seedMemories(config, [
        {
          id: MEMORY_ID,
          projectId: PROJECT_ID,
          scope: "project",
          type: "procedural",
          title: "deploy steps",
          abstract: ABSTRACT,
          content: "BODY-MARKER-7d11 full runbook body",
          importance: 0.7,
          ...seeded,
        },
      ]);
      const results: HookResult[] = [];
      for (const event of events) {
        results.push(
          await spawnHook(env, JSON.stringify({ cwd: CWD, session_id: "session-three", ...event })),
        );
      }
      return {
        shown: results.map(({ stdout }) => stdout.includes(MEMORY_ID)),
        stderr: results.map(({ stderr }) => stderr).join(""),
      };
    }

    it.each([
      { kind: "constraint", atFirstStart: true },
      { kind: "procedure", atFirstStart: false },
    ] as const)(
      "shows a $kind at session start and once more at its first matching prompt",
      async ({ kind, atFirstStart }) => {
        const result = await showings({ kind, vector: true }, [
          START,
          MATCHING_PROMPT,
          MATCHING_PROMPT,
          COMPACT_START,
          MATCHING_PROMPT,
        ]);

        expect(result).toEqual({ shown: [atFirstStart, true, false, true, true], stderr: "" });
      },
      60_000,
    );

    it.each([
      { call: "Read of an anchored file", anchor: "billing/tax.py", event: READ_TAX },
      { call: "anchored Bash command", anchor: "npm test", event: RUN_TESTS },
    ])(
      "shows a constraint from session start again at the first matching tool call: $call",
      async ({ anchor, event }) => {
        const result = await showings({ kind: "constraint", anchors: [anchor] }, [
          START,
          event,
          event,
        ]);

        expect(result).toEqual({ shown: [true, true, false], stderr: "" });
      },
      60_000,
    );

    it("spends the one repeat across prompts and tool calls", async () => {
      const result = await showings(
        { kind: "constraint", anchors: ["billing/tax.py"], vector: true },
        [START, READ_TAX, MATCHING_PROMPT],
      );

      expect(result).toEqual({ shown: [true, true, false], stderr: "" });
    }, 60_000);

    it("shows a line from session start again with a failure that names its error", async () => {
      const result = await showings({ kind: "constraint", anchors: ["ENOENT"] }, [
        START,
        MISSING_FILE_FAILURE,
      ]);

      expect(result).toEqual({ shown: [true, true], stderr: "" });
    }, 60_000);
  });
});

describe("hooks feedback receipt", () => {
  it("records the call's verdicts silently and demotes on the explicit evidence", async () => {
    const { env, config } = freshEnv();
    const memoryId = "01J8GZSQHOOKRECEIPT000AAAA";
    await seedMemories(config, [
      {
        id: memoryId,
        projectId: PROJECT_ID,
        scope: "project",
        type: "pattern",
        kind: "fact",
        title: "release freeze",
        abstract: "no deploys on fridays",
        content: "BODY-MARKER-1c40 body",
        importance: 0.5,
      },
    ]);
    const opened = openDatabase(config);
    try {
      const judged = opened.db.prepare(
        "INSERT INTO verdicts (session_id, memory_id, verdict, at) VALUES (?, ?, 'not_applicable', ?)",
      );
      for (let session = 1; session <= 4; session += 1) {
        judged.run(`session-receipt-${session}`, memoryId, `2026-10-14T10:0${session}:00.000Z`);
      }
    } finally {
      opened.db.close();
    }

    const result = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        cwd: CWD,
        session_id: "session-receipt-5",
        tool_name: FEEDBACK_TOOL_NAME,
        tool_input: { not_applicable: [memoryId] },
        tool_response: { memories: [{ id: memoryId, state: "active" }] },
      }),
    );

    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    const reopened = openDatabase(config);
    try {
      expect(reopened.db.prepare("SELECT state FROM memories WHERE id = ?").get(memoryId)).toEqual({
        state: "hypothesis",
      });
    } finally {
      reopened.db.close();
    }
  });
});

describe("hooks project identity", () => {
  const repo = { root: "", nested: "", outside: "" };

  beforeAll(() => {
    repo.root = realpathSync(mkdtempSync(join(tmpdir(), "acm-hooks-repo-")));
    repo.nested = join(repo.root, "src", "app");
    mkdirSync(repo.nested, { recursive: true });
    execFileSync("git", ["init", "-q", repo.root], { stdio: "ignore" });
    repo.outside = realpathSync(mkdtempSync(join(tmpdir(), "acm-hooks-outside-")));
  });

  it.each([
    { name: "a nested directory named as the project dir", cwd: "nested", projectDir: "nested" },
    { name: "a project dir that differs from the event cwd", cwd: "outside", projectDir: "root" },
    { name: "an empty project dir, falling back to the event cwd", cwd: "nested", projectDir: "" },
  ] as const)("injects repository root memories for $name", async ({ cwd, projectDir }) => {
    const projectDirPath = projectDir === "" ? "" : repo[projectDir];
    const { env, config } = freshEnv({
      PATH: process.env.PATH ?? "",
      CLAUDE_PROJECT_DIR: projectDirPath,
    });
    const memoryId = "01J8GZSQHOOKIDENTITY000AAAA";
    await seedMemories(config, [
      {
        id: memoryId,
        projectId: resolveProjectId(repo.root),
        scope: "project",
        type: "semantic",
        kind: "constraint",
        title: "repository fact",
        abstract: "the repository root owns this release checklist",
        content: "BODY-MARKER-5e19 body",
        importance: 0.9,
      },
    ]);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: repo[cwd] }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(injectedContext(result, "SessionStart")).toContain(memoryId);
  });
});

describe("recall from a session opened above the repositories", () => {
  const workspace = { parent: "", repo: "", notes: "" };
  const REPO_FILE_MEMORY = "01J8GZSQHOOKREPOFILE000AAAA";
  const REPO_COMMAND_MEMORY = "01J8GZSQHOOKREPOCMD0000AAAA";
  const REPO_FAILURE_MEMORY = "01J8GZSQHOOKREPOFAIL000AAAA";
  const REPO_PROMPT_MEMORY = "01J8GZSQHOOKREPOPROMPT0AAAA";
  const PARENT_FILE_MEMORY = "01J8GZSQHOOKPARENTFILE00AAA";
  const WORKSPACE_MEMORIES = [
    REPO_FILE_MEMORY,
    REPO_COMMAND_MEMORY,
    REPO_FAILURE_MEMORY,
    REPO_PROMPT_MEMORY,
    PARENT_FILE_MEMORY,
  ];

  beforeAll(() => {
    workspace.parent = realpathSync(mkdtempSync(join(tmpdir(), "acm-hooks-workspace-")));
    workspace.repo = join(workspace.parent, "back-end");
    workspace.notes = join(workspace.parent, "notes");
    mkdirSync(join(workspace.repo, "app"), { recursive: true });
    mkdirSync(workspace.notes);
    execFileSync("git", ["init", "-q", workspace.repo], { stdio: "ignore" });
  });

  function procedure(id: string, projectId: string, anchor: string): SeededMemory {
    return {
      id,
      projectId,
      scope: "project",
      type: "procedural",
      kind: "procedure",
      title: `procedure ${anchor}`,
      abstract: `step anchored on ${anchor}`,
      content: "BODY-MARKER-7c21 body",
      importance: 0.5,
      anchors: [anchor],
    };
  }

  it.each([
    {
      name: "an Edit inside the repository recalls the repository's memory by its repository-relative path",
      event: () => ({
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: join(workspace.repo, "app", "tasks.py") },
        cwd: workspace.parent,
      }),
      injected: [REPO_FILE_MEMORY],
    },
    {
      name: "a Bash command run from inside the repository recalls the repository's memory",
      event: () => ({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "pytest -q" },
        cwd: workspace.repo,
      }),
      injected: [REPO_COMMAND_MEMORY],
    },
    {
      name: "the same command run from the session directory recalls nothing of the repository",
      event: () => ({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "pytest -q" },
        cwd: workspace.parent,
      }),
      injected: [],
    },
    {
      name: "an Edit outside any repository recalls the session directory's memory",
      event: () => ({
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: join(workspace.notes, "plan.md") },
        cwd: workspace.parent,
      }),
      injected: [PARENT_FILE_MEMORY],
    },
    {
      name: "a command failing inside the repository recalls the repository's memory anchored on its error",
      event: () => ({
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_input: { command: "node server.js" },
        tool_use_id: "toolu_workspace",
        error: "Exit code 1\nError: Cannot find module 'express'",
        is_interrupt: false,
        cwd: workspace.repo,
      }),
      injected: [REPO_FAILURE_MEMORY],
    },
    {
      name: "a prompt typed while the working directory is inside the repository recalls the repository's memory",
      event: () => ({
        hook_event_name: "UserPromptSubmit",
        prompt: "how do we deploy blue green here",
        cwd: workspace.repo,
      }),
      injected: [REPO_PROMPT_MEMORY],
    },
  ])(
    "$name",
    async ({ event, injected }) => {
      const { env, config } = freshEnv({
        PATH: process.env.PATH ?? "",
        CLAUDE_PROJECT_DIR: workspace.parent,
      });
      const repoProject = resolveProjectId(workspace.repo);
      await seedMemories(config, [
        procedure(REPO_FILE_MEMORY, repoProject, "app/tasks.py"),
        procedure(REPO_COMMAND_MEMORY, repoProject, "pytest"),
        procedure(REPO_FAILURE_MEMORY, repoProject, "express"),
        {
          id: REPO_PROMPT_MEMORY,
          projectId: repoProject,
          scope: "project",
          type: "procedural",
          title: "deploy steps",
          abstract: "blue green deploy needs the maintenance flag",
          content: "BODY-MARKER-7c22 full runbook body",
          importance: 0.7,
          vector: true,
        },
        procedure(PARENT_FILE_MEMORY, resolveProjectId(workspace.parent), "notes/plan.md"),
      ]);
      const input = event();

      const result = await spawnHook(env, JSON.stringify({ session_id: "workspace", ...input }));

      const context = result.stdout === "" ? "" : injectedContext(result, input.hook_event_name);
      expect({
        code: result.code,
        stderr: result.stderr,
        injected: WORKSPACE_MEMORIES.filter((id) => context.includes(id)),
      }).toEqual({ code: 0, stderr: "", injected });
    },
    30_000,
  );

  it("spends one git process on a command run from the session directory", async () => {
    const calls = join(mkdtempSync(join(tmpdir(), "acm-hooks-git-calls-")), "calls");
    const bin = mkdtempSync(join(tmpdir(), "acm-hooks-git-bin-"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\necho call >> '${calls}'\nexec '${realGit}' "$@"\n`,
      {
        mode: 0o755,
      },
    );
    const { env } = freshEnv({
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      CLAUDE_PROJECT_DIR: workspace.parent,
    });

    const result = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "workspace",
        tool_name: "Bash",
        tool_input: { command: "ls" },
        cwd: workspace.parent,
      }),
    );

    expect({
      code: result.code,
      gitProcesses: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").length - 1 : 0,
    }).toEqual({ code: 0, gitProcesses: 1 });
  });
});

describe("hooks budgets", () => {
  it("trims a large session-start injection to the 1200-token budget", async () => {
    const { env, config } = freshEnv();
    const rows: SeededMemory[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push({
        id: `01J8GZSQHOOKBUDG${String(i).padStart(4, "0")}AAAAA`,
        projectId: PROJECT_ID,
        scope: "user",
        type: "pattern",
        kind: "preference",
        title: `budget ${i}`,
        abstract: `${"long abstract ".repeat(14)}${i}`,
        content: "BODY-MARKER-4a90 unused body",
        importance: 0.5,
      });
    }
    await seedMemories(config, rows);

    const result = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD }),
    );

    expect(result.code).toBe(0);
    const context = injectedContext(result, "SessionStart");
    expect(context.split("\n").length).toBeLessThan(rows.length);
    expect(estimateTokens(context)).toBeLessThanOrEqual(1200);
  });
});

describe("hooks empty database (AC-13)", () => {
  it("exits 0 with zero output on every recall event", async () => {
    const { env } = freshEnv();

    const sessionStart = await spawnHook(
      env,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD }),
    );
    const promptSubmit = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: CWD,
        prompt: "anything at all",
      }),
    );
    const preTool = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: CWD,
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    );

    for (const result of [sessionStart, promptSubmit, preTool]) {
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    }
  }, 30_000);
});

describe("hooks internal error contract", () => {
  it("exits 0 with no stdout and one class-only stderr line when the db cannot open", async () => {
    const { env, config } = freshEnv();
    writeFileSync(join(config.dataDir, "blocker"), "not a directory");
    const blockedEnv: NodeJS.ProcessEnv = {
      ...env,
      ACM_DB_PATH: join(config.dataDir, "blocker", "memory.sqlite"),
    };

    const result = await spawnHook(
      blockedEnv,
      JSON.stringify({ hook_event_name: "SessionStart", cwd: CWD }),
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    const stderrLines = result.stderr.split("\n").filter((line) => line !== "");
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toBe("memory hook SessionStart failed: SqliteError — no injection");
  });

  it("exits 0 with no stdout and one class-only stderr line when ACM_HOST names no host", async () => {
    const { env } = freshEnv({ ACM_HOST: "cursor" });

    const result = await spawnHook(
      env,
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: CWD,
        session_id: "session-host",
      }),
    );

    expect(result).toEqual({
      code: 0,
      stdout: "",
      stderr: "memory hook unknown failed: InvalidHostError — no injection\n",
    });
  });
});

describe("hooks storage outage", () => {
  const dlopenFailure = join(process.cwd(), "tests", "fixtures", "dlopen-fail.cjs");
  const missingDependency = join(process.cwd(), "tests", "fixtures", "missing-dependency.cjs");

  function newerSchemaEnv(): NodeJS.ProcessEnv {
    const { env, config } = freshEnv();
    openDatabase(config).db.close();
    const opened = openDatabase(config);
    try {
      opened.db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    } finally {
      opened.db.close();
    }
    return env;
  }

  it.each([
    {
      name: "a native module that fails to load at session start",
      env: () => ({ ...freshEnv().env, NODE_OPTIONS: `--require ${dlopenFailure}` }),
      event: "SessionStart",
      notice: [/better-sqlite3 failed to load/, /NODE_MODULE_VERSION 115/, /Fix: run npm rebuild/],
    },
    {
      name: "npm dependencies that were never installed at session start",
      env: () => ({ ...freshEnv().env, NODE_OPTIONS: `--require ${missingDependency}` }),
      event: "SessionStart",
      notice: [
        /npm dependencies are not installed \(missing better-sqlite3\)/,
        /npm ci --ignore-scripts in /,
      ],
    },
    {
      name: "npm dependencies that were never installed on a prompt",
      env: () => ({ ...freshEnv().env, NODE_OPTIONS: `--require ${missingDependency}` }),
      event: "UserPromptSubmit",
      notice: [],
    },
    {
      name: "a native module that fails to load on a prompt",
      env: () => ({ ...freshEnv().env, NODE_OPTIONS: `--require ${dlopenFailure}` }),
      event: "UserPromptSubmit",
      notice: [],
    },
    {
      name: "a database written by a newer schema at session start",
      env: newerSchemaEnv,
      event: "SessionStart",
      notice: [/database schema 99/, /Fix: update the plugin/],
    },
  ])("exits 0 on $name, telling only session start", async ({ env, event, notice }) => {
    const result = await spawnHook(
      env(),
      JSON.stringify({
        hook_event_name: event,
        source: "startup",
        cwd: CWD,
        session_id: "session-outage",
        prompt: "how do we deploy the billing service",
      }),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    if (notice.length === 0) {
      expect(result.stdout).toBe("");
      return;
    }
    const output = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(output)).toEqual(["systemMessage"]);
    for (const pattern of notice) {
      expect(output.systemMessage).toMatch(pattern);
    }
  });
});

describe("hooks model download", () => {
  const countModelInit = join(process.cwd(), "tests", "fixtures", "count-model-init.cjs");
  const downloadingNotice =
    /adaptive-cognitive-memory is downloading its embedding model \(one time, about 120 MB\); prompt recall starts when it finishes/;

  function missingModelEnv(): { env: NodeJS.ProcessEnv; config: Config } {
    return freshEnv({
      ACM_MODEL_CACHE_DIR: mkdtempSync(join(tmpdir(), "acm-hooks-no-model-")),
      ACM_MODEL_REMOTE_HOST: UNREACHABLE_MODEL_HOST,
      NODE_OPTIONS: `--require ${countModelInit}`,
    });
  }

  function startMarker(): string {
    return join(mkdtempSync(join(tmpdir(), "acm-hooks-model-init-")), "started");
  }

  function startedRuns(marker: string): number {
    return existsSync(marker)
      ? readFileSync(marker, "utf8")
          .split("\n")
          .filter((line) => line !== "").length
      : 0;
  }

  function sessionStart(env: NodeJS.ProcessEnv, marker: string): Promise<HookResult> {
    return spawnHook(
      { ...env, ACM_MODEL_INIT_MARKER: marker },
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: CWD,
        session_id: "session-model-download",
      }),
    );
  }

  function systemMessage(result: HookResult): unknown {
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    return (JSON.parse(result.stdout) as { systemMessage?: unknown }).systemMessage;
  }

  async function downloadSettled(config: Config): Promise<void> {
    await vi.waitFor(
      () => {
        expect(readDownloadFailure(config.dataDir)).toBeDefined();
        expect(readDownloadLock(config.dataDir)).toBeUndefined();
      },
      { timeout: DOWNLOAD_SETTLE_MS, interval: 50 },
    );
  }

  it("starts one background download at session start and none on a prompt, telling the user", async () => {
    const { env, config } = missingModelEnv();
    const promptMarker = startMarker();
    const sessionMarker = startMarker();

    const prompt = await spawnHook(
      { ...env, ACM_MODEL_INIT_MARKER: promptMarker },
      promptEvent("session-model-download", "how do we deploy the billing service"),
    );
    const started = await sessionStart(env, sessionMarker);
    await downloadSettled(config);

    expect(prompt.code).toBe(0);
    expect(prompt.stdout).not.toContain("systemMessage");
    expect(systemMessage(started)).toMatch(downloadingNotice);
    expect([startedRuns(promptMarker), startedRuns(sessionMarker)]).toEqual([0, 1]);
    expect(modelCached(config.modelCacheDir)).toBe(false);

    const retried = await sessionStart(env, startMarker());

    expect(systemMessage(retried)).toMatch(
      /last embedding model download failed \(fetch failed.*\); retrying in the background \(one time, about 120 MB\)/,
    );
  }, 60_000);

  it("starts no download while one is running or when automatic download is off, and says why", async () => {
    const { env, config } = missingModelEnv();
    const whileLocked = startMarker();
    const whileOff = startMarker();
    const afterwards = startMarker();

    acquireDownloadLock(config.dataDir, new Date());
    const locked = await sessionStart(env, whileLocked);
    rmSync(downloadLockPath(config.dataDir));
    const off = await sessionStart(
      { ...env, CLAUDE_PLUGIN_OPTION_DOWNLOAD_MODEL: "false" },
      whileOff,
    );
    const resumed = await sessionStart(env, afterwards);
    await downloadSettled(config);

    expect(systemMessage(locked)).toMatch(downloadingNotice);
    expect(systemMessage(off)).toMatch(/automatic download is off.*\/memory-doctor/);
    expect(systemMessage(resumed)).toMatch(downloadingNotice);
    expect([whileLocked, whileOff, afterwards].map(startedRuns)).toEqual([0, 0, 1]);
  }, 60_000);
});

describe.each(HOST_SHAPES)("hooks defensive stdin ($host shape)", ({ env: hostEnv, events }) => {
  it.each([
    {
      name: "unparseable json reports one syntaxerror line",
      stdinText: "not json {",
      stdout: "",
      stderrPattern: /^memory hook unknown failed: SyntaxError — no injection$/,
    },
    {
      name: "null stdin reports one typeerror line",
      stdinText: "null",
      stdout: "",
      stderrPattern: /^memory hook unknown failed: TypeError — no injection$/,
    },
    {
      name: "empty stdin is a silent no-op",
      stdinText: "",
      stdout: "",
      stderrPattern: null,
    },
    {
      name: "unknown event is a silent no-op",
      stdinText: JSON.stringify({ hook_event_name: "Notification", cwd: CWD }),
      stdout: "",
      stderrPattern: null,
    },
    {
      name: "pre-compact has no context channel and stays silent",
      stdinText: JSON.stringify({ hook_event_name: "PreCompact", trigger: "auto", cwd: CWD }),
      stdout: "",
      stderrPattern: null,
    },
    {
      name: "missing cwd is a silent no-op",
      stdinText: JSON.stringify(events.sessionStart),
      stdout: "",
      stderrPattern: null,
    },
  ])("$name", async ({ stdinText, stdout, stderrPattern }) => {
    const dataDir = join(mkdtempSync(join(tmpdir(), "acm-hooks-")), "never-created");
    const { env } = freshEnv({ ...hostEnv, CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir });

    const result = await spawnHook(env, stdinText);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(stdout);
    if (stderrPattern === null) {
      expect(result.stderr).toBe("");
    } else {
      expect(result.stderr.trimEnd()).toMatch(stderrPattern);
    }
    expect(existsSync(dataDir)).toBe(false);
  });

  it("does no work and creates no data dir for a session hook without a session id", async () => {
    const dataDir = join(mkdtempSync(join(tmpdir(), "acm-hooks-")), "never-created");
    const { env } = freshEnv({ ...hostEnv, CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir });

    const result = await spawnHook(env, JSON.stringify({ ...events.stop, cwd: CWD }));

    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(existsSync(dataDir)).toBe(false);
  });
});

describe.each(HOST_SHAPES)(
  "hooks offline run (0 LLM, $host shape)",
  ({ env: hostEnv, stdin, events, sessionStartContext }) => {
    it("serves every event without a single fetch attempt", async () => {
      const { env, config } = freshEnv(hostEnv);
      await seedMemories(config, [
        {
          id: "01J8GZSQHOOKOFFLINE0000000AAAA",
          projectId: PROJECT_ID,
          scope: "project",
          type: "procedural",
          kind: "constraint",
          anchors: ["zzqnet"],
          title: "offline fact",
          abstract: "bash offline zzqnet drill works without any network",
          content: "BODY-MARKER-3d77 body",
          importance: 0.8,
          vector: true,
        },
      ]);
      const scratch = mkdtempSync(join(tmpdir(), "acm-hooks-net-"));
      const markerPath = join(scratch, "net-marker");
      const noNetModule = join(scratch, "no-net.cjs");
      writeFileSync(
        noNetModule,
        [
          'const fs = require("node:fs");',
          "globalThis.fetch = function fetchStub() {",
          '  fs.writeFileSync(process.env.ACM_NET_MARKER, "fetch attempted");',
          '  throw new Error("network attempted");',
          "};",
        ].join("\n"),
      );
      const offlineEnv: NodeJS.ProcessEnv = {
        ...env,
        NODE_OPTIONS: `--require ${noNetModule}`,
        ACM_NET_MARKER: markerPath,
      };

      const sessionStart = await spawnHook(
        offlineEnv,
        JSON.stringify({ ...stdin("offline-start"), ...events.sessionStart, cwd: CWD }),
      );
      const promptSubmit = await spawnHook(
        offlineEnv,
        JSON.stringify({
          ...stdin("offline-prompt"),
          ...events.prompt("offline zzqnet drill"),
          cwd: CWD,
        }),
      );
      const preTool = await spawnHook(
        offlineEnv,
        JSON.stringify({
          ...stdin("offline-pre-tool"),
          ...events.bash("zzqnet drill --offline"),
          cwd: CWD,
        }),
      );

      expect(sessionStart.code).toBe(0);
      expect(sessionStartContext(sessionStart)).toContain(
        "offline zzqnet drill works without any network",
      );
      expect(promptSubmit.code).toBe(0);
      expect(promptSubmit.stdout).not.toBe("");
      expect(preTool.code).toBe(0);
      expect(preTool.stdout).not.toBe("");
      expect(existsSync(markerPath)).toBe(false);
    }, 60_000);
  },
);

describe("hooks import graph", () => {
  it("keeps search and embeddings out of the hooks static require graph", () => {
    const content = readFileSync(hookEntryPath(), "utf8");

    expect(/require\(\s*['"]\.\/(?:search|embeddings)\.js['"]\)/.test(content)).toBe(false);
    expect(/import\(\s*['"]\.\/search\.js['"]\)/.test(content)).toBe(true);
    expect(content).not.toContain("transformers");
  });
});

describe("hooks.json contract", () => {
  it("registers the recall, receipt and capture events on the plugin hook entry with their matchers", () => {
    const config = JSON.parse(readFileSync(join(process.cwd(), "hooks", "hooks.json"), "utf8")) as {
      hooks: Record<
        string,
        { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]
      >;
    };

    expect(Object.keys(config.hooks).sort()).toEqual([
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "SessionStart",
      "Stop",
      "UserPromptSubmit",
    ]);
    for (const group of config.hooks.PreToolUse ?? []) {
      expect(group.matcher).toBe("Bash|Edit|Write|Read");
    }
    expect(config.hooks.PostToolUse?.map((group) => group.matcher)).toEqual([POST_TOOL_MATCHER]);
    expect(config.hooks.PostToolUseFailure?.map((group) => group.matcher)).toEqual(["Bash"]);
    for (const event of ["SessionStart", "Stop"]) {
      for (const group of config.hooks[event] ?? []) {
        expect(group.matcher, event).toBeUndefined();
      }
    }
    for (const groups of Object.values(config.hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks) {
          expect(hook.type).toBe("command");
          expect(hook.command).toBe('node "$CLAUDE_PLUGIN_ROOT/dist/hooks.js"');
          expect(hook.timeout).toBeGreaterThanOrEqual(5);
        }
      }
    }
  });
});
