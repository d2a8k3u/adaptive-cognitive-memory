import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonRecord } from "../narrow";
import type { BashResult, SessionFacts, TranscriptRow } from "./model";
import {
  type CollectedTranscripts,
  collectEvents,
  readTranscriptRows,
  selectSessions,
  sessionCoverage,
} from "./transcripts";

const WINDOW = { from: "2026-12-10T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" };
const PROJECT = "/synthetic/project";
const STORE_TOOL = "mcp__plugin_adaptive-cognitive-memory_memory__memory_store";
const UPDATE_TOOL = "mcp__plugin_adaptive-cognitive-memory_memory__memory_update";
const OUR_COMMAND = 'node "$CLAUDE_PLUGIN_ROOT/dist/hooks.js"';
const FIRST_ID = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const SECOND_ID = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const QUOTED_ID = "01JCCCCCCCCCCCCCCCCCCCCCCC";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function clock(time: string): string {
  return `2026-12-12T${time}.000Z`;
}

function row(type: string, time: string, fields: JsonRecord = {}): JsonRecord {
  return {
    type,
    sessionId: "s1",
    timestamp: time.includes("T") ? time : clock(time),
    uuid: `${type}-${time}`,
    cwd: PROJECT,
    gitBranch: "feat/x",
    isSidechain: false,
    ...fields,
  };
}

function prompt(time: string, content: unknown, fields: JsonRecord = {}): JsonRecord {
  return row("user", time, { message: { content }, promptId: `prompt-${time}`, ...fields });
}

function call(
  time: string,
  id: string,
  name: string,
  input: JsonRecord,
  fields: JsonRecord = {},
): JsonRecord {
  return row("assistant", time, {
    message: { content: [{ type: "tool_use", id, name, input }] },
    ...fields,
  });
}

function result(
  time: string,
  id: string,
  content: unknown,
  isError: boolean,
  fields: JsonRecord = {},
): JsonRecord {
  return row("user", time, {
    message: {
      content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }],
    },
    ...fields,
  });
}

function start(time: string, attachment: JsonRecord = {}, fields: JsonRecord = {}): JsonRecord {
  return row("attachment", time, {
    attachment: {
      type: "hook_success",
      hookEvent: "SessionStart",
      hookName: "SessionStart:startup",
      command: OUR_COMMAND,
      stdout: "",
      toolUseID: `start-${time}`,
      ...attachment,
    },
    ...fields,
  });
}

function memoryLine(id: string, abstract = "Synthetic rule"): string {
  return `- ${abstract} (valid from 2026-11-01 · project · ${id})`;
}

interface MemoryFile {
  readonly rows: readonly (JsonRecord | undefined)[];
  readonly subagent?: boolean;
}

async function* rowsOf(files: readonly MemoryFile[]): AsyncGenerator<TranscriptRow> {
  for (const [file, { rows, subagent = false }] of files.entries()) {
    for (const content of rows) {
      yield { file, subagent, row: content };
    }
  }
}

function collect(...rows: readonly JsonRecord[]): Promise<CollectedTranscripts> {
  return collectEvents(rowsOf([{ rows }]), WINDOW);
}

function writeTranscripts(
  files: Readonly<Record<string, readonly (JsonRecord | string)[]>>,
): string {
  const root = mkdtempSync(join(tmpdir(), "acm-replay-transcripts-"));
  roots.push(root);
  for (const [name, lines] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""),
    );
  }
  return root;
}

async function readAll(root: string): Promise<TranscriptRow[]> {
  const rows: TranscriptRow[] = [];
  for await (const item of readTranscriptRows([root], WINDOW.from)) {
    rows.push(item);
  }
  return rows;
}

describe("readTranscriptRows", () => {
  it("reads every transcript file one after another and marks subagent files", async () => {
    const root = writeTranscripts({
      "p/s1.jsonl": [{ n: 1 }, { n: 2 }],
      "p/s1/subagents/a1.jsonl": [{ n: 3 }],
      "p/notes.txt": ["not a transcript"],
    });
    expect(await readAll(root)).toEqual([
      { file: 0, subagent: false, row: { n: 1 } },
      { file: 0, subagent: false, row: { n: 2 } },
      { file: 1, subagent: true, row: { n: 3 } },
    ]);
  });

  it("skips a file last changed before the window", async () => {
    const root = writeTranscripts({ "old.jsonl": [{ n: 1 }], "edge.jsonl": [{ n: 2 }] });
    const startSeconds = Date.parse(WINDOW.from) / 1000;
    utimesSync(join(root, "old.jsonl"), startSeconds, startSeconds - 1);
    utimesSync(join(root, "edge.jsonl"), startSeconds, startSeconds);
    expect((await readAll(root)).map((item) => item.row)).toEqual([{ n: 2 }]);
  });

  it("keeps a row whole when its text holds a Unicode line separator or spans read chunks", async () => {
    const text = `before\u2028after${"é".repeat(1_500_000)}`;
    const root = writeTranscripts({ "s1.jsonl": [{ text }, { n: 2 }] });
    expect((await readAll(root)).map((item) => item.row)).toEqual([{ text }, { n: 2 }]);
  });
});

describe("collectEvents", () => {
  it("maps every event type", async () => {
    const { events } = await collect(
      start("08:00:00", { hookName: "SessionStart:resume" }, { gitBranch: "" }),
      prompt("08:00:01", [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ]),
      call("08:00:02", "call-1", "Bash", {
        command: "npm run build",
        description: "dropped",
        run_in_background: true,
      }),
      call("08:00:03", "call-2", "Write", { file_path: "/a.ts", content: "dropped" }),
      call("08:00:04", "call-3", "Edit", { file_path: "/b.ts", old_string: "dropped" }),
      call("08:00:05", "call-4", "Read", { file_path: "/c.ts" }, { cwd: "/synthetic/other" }),
      call("08:00:06", "call-5", "Grep", { pattern: "dropped" }),
      result("08:00:07", "call-1", "Exit code 2\nboom", true, {
        executedInput: { command: "rtk npm run build", description: "dropped" },
        isSidechain: true,
      }),
      call("08:00:08", "call-6", "Bash", { command: "sleep 9" }),
      result("08:00:09", "call-6", [{ type: "text", text: "Exit code 137\nstopped" }], true, {
        toolUseResult: { interrupted: true },
      }),
    );
    const base = { sessionId: "s1", projectDir: PROJECT, branch: "feat/x", sidechain: false };
    const input = { session_id: "s1", cwd: PROJECT };
    expect(events.map(({ key: _key, ...event }) => event)).toEqual([
      {
        ...base,
        event: "SessionStart",
        at: clock("08:00:00"),
        branch: undefined,
        toolUseId: "start-08:00:00",
        typed: false,
        input: { ...input, hook_event_name: "SessionStart", source: "resume" },
      },
      {
        ...base,
        event: "UserPromptSubmit",
        at: clock("08:00:01"),
        toolUseId: undefined,
        typed: true,
        input: { ...input, hook_event_name: "UserPromptSubmit", prompt: "first\nsecond" },
      },
      ...[
        {
          at: "08:00:02",
          id: "call-1",
          tool: "Bash",
          kept: { command: "npm run build", run_in_background: true },
        },
        { at: "08:00:03", id: "call-2", tool: "Write", kept: { file_path: "/a.ts" } },
        { at: "08:00:04", id: "call-3", tool: "Edit", kept: { file_path: "/b.ts" } },
        {
          at: "08:00:05",
          id: "call-4",
          tool: "Read",
          kept: { file_path: "/c.ts" },
          cwd: "/synthetic/other",
        },
      ].map(({ at, id, tool, kept, cwd = PROJECT }) => ({
        ...base,
        event: "PreToolUse",
        at: clock(at),
        toolUseId: id,
        typed: false,
        input: {
          ...input,
          cwd,
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: kept,
        },
      })),
      {
        ...base,
        event: "PostToolUseFailure",
        at: clock("08:00:07"),
        sidechain: true,
        toolUseId: "call-1",
        typed: false,
        input: {
          ...input,
          hook_event_name: "PostToolUseFailure",
          tool_name: "Bash",
          tool_input: { command: "rtk npm run build" },
          error: "Exit code 2\nboom",
          is_interrupt: false,
        },
      },
      {
        ...base,
        event: "PreToolUse",
        at: clock("08:00:08"),
        toolUseId: "call-6",
        typed: false,
        input: {
          ...input,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "sleep 9" },
        },
      },
      {
        ...base,
        event: "PostToolUseFailure",
        at: clock("08:00:09"),
        toolUseId: "call-6",
        typed: false,
        input: {
          ...input,
          hook_event_name: "PostToolUseFailure",
          tool_name: "Bash",
          tool_input: { command: "sleep 9" },
          error: "Exit code 137\nstopped",
          is_interrupt: true,
        },
      },
    ]);
  });

  it("keeps the called command when the executed input names none", async () => {
    const { events } = await collect(
      call("08:00:00", "call-1", "Bash", { command: "npm run build" }),
      result("08:00:01", "call-1", "Exit code 2\nboom", true, { executedInput: { sources: [] } }),
    );
    expect(events.map(({ event, input }) => [event, input.tool_input])).toEqual([
      ["PreToolUse", { command: "npm run build" }],
      ["PostToolUseFailure", { command: "npm run build" }],
    ]);
  });

  it("gives every event a stable key and counts a repeated row once", async () => {
    const bash = call("08:00:00", "call-1", "Bash", { command: "ls" });
    const { events } = await collect(bash, bash);
    expect(events.map((event) => event.key)).toEqual([
      createHash("sha256").update("s1|PreToolUse|call-1").digest("hex").slice(0, 12),
    ]);
  });

  it("counts a prompt without promptId, and two rows of one promptId once", async () => {
    const { events } = await collect(
      prompt("08:00:00", "no id", { promptId: undefined }),
      prompt("08:00:01", "no id either", { promptId: undefined }),
      prompt("08:00:02", "same prompt", { promptId: "p1" }),
      prompt("08:00:03", "same prompt, second row", { promptId: "p1" }),
    );
    expect(events.map((event) => event.input.prompt)).toEqual([
      "no id",
      "no id either",
      "same prompt",
    ]);
  });

  it.each<[string, JsonRecord]>([
    ["a meta row", prompt("08:00:00", "text", { isMeta: true })],
    ["a compact summary", prompt("08:00:00", "text", { isCompactSummary: true })],
    ["a prompt without text", prompt("08:00:00", [{ type: "image" }])],
    ["a subagent prompt", prompt("08:00:00", "text", { isSidechain: true })],
    [
      "a tool result with text beside it",
      prompt("08:00:00", [
        { type: "tool_result", tool_use_id: "call-0", content: "done" },
        { type: "text", text: "text" },
      ]),
    ],
  ])("makes no prompt of %s", async (_kind, content) => {
    const { events } = await collect(content, prompt("09:00:00", "kept"));
    expect(events.map((event) => event.input.prompt)).toEqual(["kept"]);
  });

  it("makes no prompt of a row in a subagent file", async () => {
    const files = [
      { rows: [prompt("08:00:00", "text")], subagent: true },
      { rows: [prompt("09:00:00", "kept")] },
    ];
    const { events } = await collectEvents(rowsOf(files), WINDOW);
    expect(events.map((event) => event.input.prompt)).toEqual(["kept"]);
  });

  it("takes one start from two attachments", async () => {
    const memoryBlock = `<memory>\n${memoryLine(FIRST_ID)}\n</memory>`;
    const { events, shown } = await collect(
      start("08:00:00", { toolUseID: "run-1" }),
      start("08:00:01", {
        type: "hook_additional_context",
        toolUseID: "context-1",
        command: undefined,
        content: [memoryBlock],
      }),
      start("08:01:00", { command: "$CLAUDE_PLUGIN_ROOT/hooks/greet.sh", stdout: "hello" }),
      start("08:02:00", { command: "command hook 3", stdout: memoryBlock, toolUseID: "run-2" }),
    );
    expect(events.map((event) => event.toolUseId)).toEqual(["run-1", "run-2"]);
    expect(shown.map((lines) => lines.toolUseId)).toEqual(["run-2"]);
  });

  it("ignores a failure without an exit code, and a failure of another tool", async () => {
    const { events } = await collect(
      call("08:00:00", "call-1", "Bash", { command: "rm x" }),
      result("08:00:01", "call-1", "Permission to use Bash has been denied.", true),
      call("08:00:02", "call-2", "Read", { file_path: "/a.ts" }),
      result("08:00:03", "call-2", "Exit code 1", true),
      call("08:00:04", "call-3", "Bash", { command: "cat log" }),
      result("08:00:05", "call-3", "Exit code 1 is what the log says", false),
    );
    expect(events.map((event) => event.event)).toEqual(["PreToolUse", "PreToolUse", "PreToolUse"]);
  });

  it("reports a passed command once, with its background flag", async () => {
    const launch = { command: "npm run dev", run_in_background: true };
    const passed = result("08:00:01", "call-1", "private-marker", false, {
      executedInput: { command: "rtk npm test", description: "dropped" },
    });
    const late = "2026-12-20T00:00:00.001Z";
    const results: BashResult[] = [];
    await collectEvents(
      rowsOf([
        {
          rows: [
            call("08:00:00", "call-1", "Bash", { command: "npm test" }),
            passed,
            passed,
            call("08:00:02", "call-2", "Bash", launch),
            result("08:00:03", "call-2", "started", false),
            call("08:00:04", "call-3", "Bash", { command: "ls" }),
            result("08:00:05", "call-3", "Exit code 1\nboom", true),
            call("08:00:06", "call-4", "Bash", { command: "ls" }),
            result("08:00:07", "call-4", "", false, { toolUseResult: { interrupted: true } }),
            call("08:00:08", "call-5", "Read", { file_path: "/a.ts" }),
            result("08:00:09", "call-5", "text", false),
            call("08:00:10", "call-6", "Bash", { command: "ls" }),
            result(late, "call-6", "ok", false),
          ],
        },
      ]),
      WINDOW,
      (item) => results.push(item),
    );
    const input = {
      hook_event_name: "PostToolUse",
      session_id: "s1",
      cwd: PROJECT,
      tool_name: "Bash",
    };
    const keyOf = (id: string) =>
      createHash("sha256").update(`s1|PostToolUse|${id}`).digest("hex").slice(0, 12);
    expect(results).toEqual([
      {
        key: keyOf("call-1"),
        sessionId: "s1",
        at: clock("08:00:01"),
        input: { ...input, tool_input: { command: "rtk npm test" } },
      },
      {
        key: keyOf("call-2"),
        sessionId: "s1",
        at: clock("08:00:03"),
        input: { ...input, tool_input: launch },
      },
    ]);
  });

  it("returns the same without the callback", async () => {
    const files = [
      {
        rows: [
          prompt("08:00:00", "text"),
          call("08:00:01", "call-1", "Bash", { command: "npm test" }),
          result("08:00:02", "call-1", "ok", false),
          call("08:00:03", "call-2", "Bash", { command: "npm test" }),
          result("08:00:04", "call-2", "Exit code 1\nboom", true),
          call("08:00:05", "call-3", STORE_TOOL, {}),
          result("08:00:06", "call-3", "stored", false),
        ],
      },
    ];
    const withCallback = await collectEvents(rowsOf(files), WINDOW, () => {});
    expect(withCallback.events).toHaveLength(4);
    expect(await collectEvents(rowsOf(files), WINDOW)).toEqual(withCallback);
  });

  it("counts damaged and unknown rows and goes on without their text", async () => {
    const root = writeTranscripts({
      "s1.jsonl": [
        prompt("08:00:00", "before"),
        '{"type":"user","message":"private-marker',
        { type: "summary", summary: "private-marker" },
        row("user", "08:00:01", { sessionId: undefined, message: { content: "private-marker" } }),
        prompt("08:00:02", "private-marker", { cwd: undefined }),
        prompt("08:00:03", "after"),
      ],
    });
    const collected = await collectEvents(readTranscriptRows([root], WINDOW.from), WINDOW);
    expect(collected.events.map((event) => event.input.prompt)).toEqual(["before", "after"]);
    expect(collected.stats).toEqual({ damagedRows: 1, unknownRows: 3 });
    expect(JSON.stringify(collected)).not.toContain("private-marker");
  });

  it("collects memory writes that succeeded", async () => {
    const { stores } = await collect(
      call("08:00:00", "call-1", STORE_TOOL, { title: "a" }),
      result("08:00:01", "call-1", "stored", false),
      call("08:00:02", "call-2", UPDATE_TOOL, { id: FIRST_ID }),
      result("08:00:03", "call-2", "updated", false),
      call("08:00:04", "call-3", STORE_TOOL, { title: "b" }),
      result("08:00:05", "call-3", "rejected", true),
      call("08:00:06", "call-4", "Bash", { command: "ls" }),
      result("08:00:07", "call-4", "ok", false),
    );
    expect(stores).toEqual([
      { sessionId: "s1", at: clock("08:00:01") },
      { sessionId: "s1", at: clock("08:00:03") },
    ]);
  });

  it("collects the memory ids shown at a tool call once per call", async () => {
    const context = [
      "<memory>",
      memoryLine(FIRST_ID, `Quotes (valid from 2026-11-01 · project · ${QUOTED_ID}) inside`),
      memoryLine(SECOND_ID),
      "</memory>",
    ].join("\n");
    const attachment = {
      hookEvent: "PreToolUse",
      hookName: "PreToolUse:Bash",
      toolUseID: "call-1",
    };
    const { shown, events } = await collect(
      start("08:00:00", {
        ...attachment,
        stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: context } }),
      }),
      start("08:00:01", { ...attachment, type: "hook_additional_context", content: [context] }),
      start("08:00:02", { ...attachment, toolUseID: "call-2", stdout: "nothing recalled" }),
    );
    expect(shown).toEqual([
      {
        sessionId: "s1",
        event: "PreToolUse",
        toolUseId: "call-1",
        at: clock("08:00:00"),
        memoryIds: [FIRST_ID, SECOND_ID],
      },
    ]);
    expect(events).toEqual([]);
  });

  it("sorts events by time, then key", async () => {
    const { events } = await collect(
      call("08:00:05", "call-9", "Bash", { command: "late" }),
      call("08:00:01", "call-1", "Bash", { command: "a" }),
      call("08:00:01", "call-2", "Bash", { command: "b" }),
      call("08:00:01", "call-3", "Bash", { command: "c" }),
    );
    const order = events.map((event) => `${event.at}|${event.key}`);
    expect(order).toEqual([...order].sort());
    expect(events.at(-1)?.toolUseId).toBe("call-9");
  });

  it("takes session facts from every row up to the window end", async () => {
    const { sessions, events } = await collectEvents(
      rowsOf([
        {
          rows: [
            prompt("2026-12-09T23:00:00.000Z", "too early", { cwd: "/synthetic/first" }),
            prompt("08:00:00", "kept"),
            prompt("2026-12-09T23:00:00.000Z", "too early", { sessionId: "only-before" }),
          ],
        },
        { rows: [prompt("08:00:00", "x", { sessionId: "only-sub" })], subagent: true },
      ]),
      WINDOW,
    );
    expect(sessions).toEqual([
      {
        id: "s1",
        projectDir: "/synthetic/first",
        firstAt: "2026-12-09T23:00:00.000Z",
        hasMainTranscript: true,
      },
      {
        id: "only-sub",
        projectDir: undefined,
        firstAt: clock("08:00:00"),
        hasMainTranscript: false,
      },
    ]);
    expect(events.map((event) => event.projectDir)).toEqual(["/synthetic/first"]);
  });

  it("ignores everything after the end of the window", async () => {
    const late = "2026-12-20T00:00:00.001Z";
    const known = [
      prompt(WINDOW.from, "at the start"),
      "damaged before a kept row",
      { type: "summary" },
      call("08:00:00", "call-1", STORE_TOOL, {}),
      result("08:00:01", "call-1", "stored", false),
    ];
    const last = prompt(WINDOW.to, "at the end");
    const before = writeTranscripts({ "s1.jsonl": [...known, last] });
    const after = writeTranscripts({
      "a-new.jsonl": [prompt(late, "new session", { sessionId: "s2" }), "damaged"],
      "s1.jsonl": [
        ...known,
        call(late, "call-2", "Bash", { command: "ls" }),
        last,
        call(late, "call-3", STORE_TOOL, {}),
        result(late, "call-3", "stored", false),
        start(late, { hookEvent: "PreToolUse", stdout: memoryLine(FIRST_ID) }),
        row("user", late, { sessionId: undefined }),
        { type: "summary" },
        "damaged last line",
      ],
    });
    const expected = await collectEvents(readTranscriptRows([before], WINDOW.from), WINDOW);
    expect(expected.events.map((event) => event.input.prompt)).toEqual([
      "at the start",
      "at the end",
    ]);
    expect(expected.stats).toEqual({ damagedRows: 1, unknownRows: 1 });
    expect(await collectEvents(readTranscriptRows([after], WINDOW.from), WINDOW)).toEqual(expected);
  });

  it("counts no undated row once a file has passed the end of the window", async () => {
    const late = "2026-12-20T00:00:00.001Z";
    const { stats } = await collect(
      prompt("08:00:00", "kept"),
      { type: "summary" },
      row("attachment", late),
      { type: "summary" },
      row("attachment", "08:00:01"),
    );
    expect(stats).toEqual({ damagedRows: 0, unknownRows: 0 });
  });

  it.each([
    ["system", false],
    ["sdk", false],
    ["typed", true],
    ["queued", true],
    ["suggestion_accepted", true],
    [undefined, true],
  ])("marks a prompt from source %s as typed: %s", async (promptSource, typed) => {
    const { events } = await collect(prompt("08:00:00", "text", { promptSource }));
    expect(events.map((event) => event.typed)).toEqual([typed]);
  });
});

describe("selectSessions", () => {
  it("keeps old and unlocated sessions out and counts each once", () => {
    const usable: SessionFacts = {
      id: "usable",
      projectDir: PROJECT,
      firstAt: WINDOW.from,
      hasMainTranscript: true,
    };
    const old = "2026-12-09T23:59:59.999Z";
    const sessions: SessionFacts[] = [
      usable,
      { ...usable, id: "old and gone", firstAt: old, projectDir: "/gone" },
      { ...usable, id: "gone", projectDir: "/gone" },
      { ...usable, id: "no folder", projectDir: undefined },
      { ...usable, id: "only subagents", hasMainTranscript: false, firstAt: old },
    ];
    expect(selectSessions(sessions, WINDOW.from, (dir) => dir === PROJECT)).toEqual({
      replayed: new Set(["usable"]),
      skipped: {
        "no main transcript": 1,
        "starts before the window": 1,
        "project directory gone": 2,
      },
    });
  });
});

describe("sessionCoverage", () => {
  it("separates store sessions without a transcript from sessions the store never saw", () => {
    expect(sessionCoverage(new Set(["a", "b", "c"]), new Set(["b", "c", "d"]))).toEqual({
      found: 2,
      withoutTranscript: 1,
      unknownToStore: new Set(["d"]),
    });
  });
});
