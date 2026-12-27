import { createHash } from "node:crypto";
import { createReadStream, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import { fieldOf, type HostInput, stringField } from "../../../src/hosts/request";
import { hostToolName } from "../../../src/toolnames";
import { isRecord, type JsonRecord, parseJsonObject } from "../narrow";
import type {
  BashResult,
  MemoryWrite,
  ReplayEvent,
  ReplayWindow,
  SessionCoverage,
  SessionFacts,
  SessionSelection,
  ShownLines,
  SkipReason,
  TranscriptRow,
  TranscriptStats,
} from "./model";

const TRANSCRIPT_EXTENSION = ".jsonl";
const SUBAGENT_FOLDER = "subagents";
const READ_CHUNK_BYTES = 1024 * 1024;
const KEY_HEX_CHARS = 12;
const BASH_TOOL = "Bash";
const RECALL_TOOLS: ReadonlySet<string> = new Set([BASH_TOOL, "Read", "Edit", "Write"]);
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  hostToolName("claude", "memory_store"),
  hostToolName("claude", "memory_update"),
]);
const KEPT_INPUT_FIELDS = ["command", "file_path", "run_in_background"] as const;
const UNTYPED_PROMPT_SOURCES: ReadonlySet<unknown> = new Set(["system", "sdk"]);
const HOOK_RUN = "hook_success";
const HOOK_CONTEXT = "hook_additional_context";
const OUR_HOOK_SCRIPT = "$CLAUDE_PLUGIN_ROOT/dist/hooks.js";
const MEMORY_BLOCK_OPEN = "<memory>";
const START_HOOK_NAME = /^SessionStart:(.+)$/;
const EXIT_CODE_START = /^Exit code \d+/;
const MEMORY_LINE_END = /\(valid from \d{4}-\d{2}-\d{2} · [^·\n]+ · ([0-9A-HJKMNP-TV-Z]{26})\)$/gm;

export interface CollectedTranscripts {
  readonly events: ReplayEvent[];
  readonly stores: MemoryWrite[];
  readonly shown: ShownLines[];
  readonly sessions: SessionFacts[];
  readonly stats: TranscriptStats;
}

interface DatedRow {
  readonly row: JsonRecord;
  readonly sessionId: string;
  readonly at: string;
  readonly cwd: string;
  readonly rowId: string;
  readonly sidechain: boolean;
}

interface TimedRow {
  readonly row: JsonRecord;
  readonly at: string;
  readonly subagent: boolean;
}

interface RowCounters {
  damagedRows: number;
  unknownRows: number;
}

interface SessionProgress extends SessionFacts {
  readonly inWindow: boolean;
}

interface OpenCall {
  readonly tool: string;
  readonly input: JsonRecord;
}

type OnPassedCommand = (result: BashResult) => void;

interface Collected {
  readonly events: Map<string, ReplayEvent>;
  readonly calls: Map<string, OpenCall | undefined>;
  readonly stores: MemoryWrite[];
  readonly shown: Map<string, ShownLines>;
  readonly onPassedCommand: OnPassedCommand | undefined;
}

function transcriptFiles(root: string, fromMs: number): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(TRANSCRIPT_EXTENSION))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => statSync(path).mtimeMs >= fromMs)
    .sort();
}

async function* linesOf(path: string): AsyncGenerator<string> {
  const chunks: AsyncIterable<string> = createReadStream(path, {
    encoding: "utf8",
    highWaterMark: READ_CHUNK_BYTES,
  });
  let unfinished = "";
  for await (const chunk of chunks) {
    const lines = (unfinished + chunk).split("\n");
    unfinished = lines.pop() ?? "";
    yield* lines;
  }
  yield unfinished;
}

export async function* readTranscriptRows(
  roots: readonly string[],
  from: string,
): AsyncIterable<TranscriptRow> {
  const files = roots.flatMap((root) =>
    transcriptFiles(root, Date.parse(from)).map((path) => ({
      path,
      subagent: relative(root, path).split(sep).includes(SUBAGENT_FOLDER),
    })),
  );
  for (const [file, { path, subagent }] of files.entries()) {
    for await (const line of linesOf(path)) {
      if (line.trim() !== "") {
        yield { file, subagent, row: parseJsonObject(line) };
      }
    }
  }
}

function rowTime(row: JsonRecord): string | undefined {
  const timeMs = Date.parse(stringField(row.timestamp) ?? "");
  return Number.isNaN(timeMs) ? undefined : new Date(timeMs).toISOString();
}

function withRow(
  known: SessionProgress | undefined,
  id: string,
  { row, at, subagent }: TimedRow,
  inWindow: boolean,
): SessionProgress {
  return {
    id,
    projectDir: known?.projectDir ?? (subagent ? undefined : stringField(row.cwd)),
    firstAt: known === undefined || at < known.firstAt ? at : known.firstAt,
    hasMainTranscript: !subagent || known?.hasMainTranscript === true,
    inWindow: inWindow || known?.inWindow === true,
  };
}

function hookResult(
  { sessionId, at, cwd }: DatedRow,
  event: string,
  sourceId: string,
  input: HostInput,
): BashResult {
  return {
    key: createHash("sha256")
      .update(`${sessionId}|${event}|${sourceId}`)
      .digest("hex")
      .slice(0, KEY_HEX_CHARS),
    sessionId,
    at,
    input: { hook_event_name: event, session_id: sessionId, cwd, ...input },
  };
}

function eventOf(
  dated: DatedRow,
  event: RecallEventName,
  sourceId: string,
  input: HostInput,
  details: { readonly toolUseId?: string | undefined; readonly typed?: boolean } = {},
): ReplayEvent {
  const { row, cwd, sidechain } = dated;
  return {
    ...hookResult(dated, event, sourceId, input),
    event,
    projectDir: cwd,
    branch: stringField(row.gitBranch) || undefined,
    sidechain,
    toolUseId: details.toolUseId,
    typed: details.typed === true,
  };
}

function addEvent(events: Map<string, ReplayEvent>, event: ReplayEvent): void {
  if (!events.has(event.key)) {
    events.set(event.key, event);
  }
}

function blocksOf(content: unknown): JsonRecord[] {
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function textOf(content: unknown): string {
  return typeof content === "string"
    ? content
    : blocksOf(content)
        .flatMap((block) => (block.type === "text" ? [stringField(block.text) ?? ""] : []))
        .join("\n");
}

function reducedInput(input: unknown): JsonRecord {
  return Object.fromEntries(
    KEPT_INPUT_FIELDS.map((field) => [field, fieldOf(input, field)]).filter(
      ([, value]) => value !== undefined,
    ),
  );
}

function startEvent(dated: DatedRow, attachment: JsonRecord): ReplayEvent | undefined {
  const source = START_HOOK_NAME.exec(stringField(attachment.hookName) ?? "")?.[1];
  const ours =
    stringField(attachment.command)?.includes(OUR_HOOK_SCRIPT) === true ||
    stringField(attachment.stdout)?.includes(MEMORY_BLOCK_OPEN) === true;
  if (attachment.type !== HOOK_RUN || source === undefined || !ours) {
    return undefined;
  }
  return eventOf(
    dated,
    "SessionStart",
    dated.rowId,
    { source },
    { toolUseId: stringField(attachment.toolUseID) },
  );
}

function hookRunContext(stdout: string): string {
  const output = parseJsonObject(stdout)?.hookSpecificOutput;
  return stringField(fieldOf(output, "additionalContext")) ?? stdout;
}

function shownText(attachment: JsonRecord): string {
  if (attachment.type === HOOK_RUN) {
    return hookRunContext(stringField(attachment.stdout) ?? "");
  }
  if (attachment.type !== HOOK_CONTEXT || attachment.hookEvent === "SessionStart") {
    return "";
  }
  return [attachment.content]
    .flat()
    .filter((part) => typeof part === "string")
    .join("\n");
}

function addShownLines(
  shown: Map<string, ShownLines>,
  dated: DatedRow,
  attachment: JsonRecord,
): void {
  const event = RECALL_EVENT_NAMES.find((name) => name === attachment.hookEvent);
  const memoryIds = [...shownText(attachment).matchAll(MEMORY_LINE_END)].flatMap(
    ([, id]) => id ?? [],
  );
  if (event === undefined || memoryIds.length === 0) {
    return;
  }
  const { sessionId, at, rowId } = dated;
  const toolUseId = stringField(attachment.toolUseID);
  const key = `${sessionId}|${event}|${toolUseId ?? rowId}`;
  const known = shown.get(key) ?? { sessionId, event, toolUseId, at, memoryIds: [] };
  shown.set(key, { ...known, memoryIds: [...new Set([...known.memoryIds, ...memoryIds])] });
}

function addAttachment(collected: Collected, dated: DatedRow): void {
  const { attachment } = dated.row;
  if (!isRecord(attachment)) {
    return;
  }
  addShownLines(collected.shown, dated, attachment);
  const start = startEvent(dated, attachment);
  if (start !== undefined) {
    addEvent(collected.events, start);
  }
}

function callKey(dated: DatedRow, toolUseId: string): string {
  return `${dated.sessionId}|${toolUseId}`;
}

function addToolCall(collected: Collected, dated: DatedRow, block: JsonRecord): void {
  const tool = stringField(block.name);
  const toolUseId = stringField(block.id);
  if (block.type !== "tool_use" || tool === undefined || toolUseId === undefined) {
    return;
  }
  const input = reducedInput(block.input);
  if (RECALL_TOOLS.has(tool)) {
    addEvent(
      collected.events,
      eventOf(
        dated,
        "PreToolUse",
        toolUseId,
        { tool_name: tool, tool_input: input },
        { toolUseId },
      ),
    );
  }
  const key = callKey(dated, toolUseId);
  if ((tool === BASH_TOOL || WRITE_TOOLS.has(tool)) && !collected.calls.has(key)) {
    collected.calls.set(key, { tool, input });
  }
}

function namesCommand(input: unknown): boolean {
  return stringField(fieldOf(input, "command")) !== undefined;
}

function addToolResult(collected: Collected, dated: DatedRow, block: JsonRecord): void {
  const toolUseId = stringField(block.tool_use_id);
  if (toolUseId === undefined) {
    return;
  }
  const key = callKey(dated, toolUseId);
  const call = collected.calls.get(key);
  if (call === undefined) {
    return;
  }
  collected.calls.set(key, undefined);
  const failed = block.is_error === true;
  if (call.tool !== BASH_TOOL) {
    if (!failed) {
      collected.stores.push({ sessionId: dated.sessionId, at: dated.at });
    }
    return;
  }
  const { executedInput, toolUseResult } = dated.row;
  const input = {
    tool_name: BASH_TOOL,
    tool_input: namesCommand(executedInput) ? reducedInput(executedInput) : call.input,
  };
  const interrupted = fieldOf(toolUseResult, "interrupted") === true;
  if (!failed) {
    if (!interrupted) {
      collected.onPassedCommand?.(hookResult(dated, "PostToolUse", toolUseId, input));
    }
    return;
  }
  const error = textOf(block.content);
  if (!EXIT_CODE_START.test(error)) {
    return;
  }
  addEvent(
    collected.events,
    eventOf(
      dated,
      "PostToolUseFailure",
      toolUseId,
      { ...input, error, is_interrupt: interrupted },
      { toolUseId },
    ),
  );
}

function addPrompt(collected: Collected, dated: DatedRow, content: unknown): void {
  const { row, rowId, sidechain } = dated;
  const prompt = textOf(content);
  if (sidechain || row.isMeta === true || row.isCompactSummary === true || prompt.trim() === "") {
    return;
  }
  addEvent(
    collected.events,
    eventOf(
      dated,
      "UserPromptSubmit",
      stringField(row.promptId) ?? rowId,
      { prompt },
      { typed: !UNTYPED_PROMPT_SOURCES.has(row.promptSource) },
    ),
  );
}

function addUserRow(collected: Collected, dated: DatedRow): void {
  const content = fieldOf(dated.row.message, "content");
  const results = blocksOf(content).filter((block) => block.type === "tool_result");
  if (results.length === 0) {
    addPrompt(collected, dated, content);
    return;
  }
  for (const block of results) {
    addToolResult(collected, dated, block);
  }
}

function addAssistantRow(collected: Collected, dated: DatedRow): void {
  for (const block of blocksOf(fieldOf(dated.row.message, "content"))) {
    addToolCall(collected, dated, block);
  }
}

const ROW_HANDLERS: ReadonlyMap<unknown, (collected: Collected, dated: DatedRow) => void> = new Map(
  [
    ["attachment", addAttachment],
    ["assistant", addAssistantRow],
    ["user", addUserRow],
  ],
);

export function byTimeThenKey(
  left: Pick<BashResult, "at" | "key">,
  right: Pick<BashResult, "at" | "key">,
): number {
  if (left.at !== right.at) {
    return left.at < right.at ? -1 : 1;
  }
  return left.key < right.key ? -1 : 1;
}

async function* rowsUntil(
  rows: AsyncIterable<TranscriptRow>,
  to: string,
  stats: RowCounters,
): AsyncGenerator<TimedRow> {
  let currentFile: number | undefined;
  let undated: RowCounters = { damagedRows: 0, unknownRows: 0 };
  let pastEnd = false;
  for await (const { file, subagent, row } of rows) {
    if (file !== currentFile) {
      currentFile = file;
      undated = { damagedRows: 0, unknownRows: 0 };
      pastEnd = false;
    }
    const at = row === undefined ? undefined : rowTime(row);
    if (row === undefined) {
      undated.damagedRows += 1;
    } else if (at === undefined) {
      undated.unknownRows += 1;
    } else if (at > to) {
      pastEnd = true;
    } else {
      if (!pastEnd) {
        stats.damagedRows += undated.damagedRows;
        stats.unknownRows += undated.unknownRows;
      }
      undated = { damagedRows: 0, unknownRows: 0 };
      yield { row, at, subagent };
    }
  }
}

export async function collectEvents(
  rows: AsyncIterable<TranscriptRow>,
  window: ReplayWindow,
  onPassedCommand?: OnPassedCommand,
): Promise<CollectedTranscripts> {
  const collected: Collected = {
    events: new Map(),
    calls: new Map(),
    stores: [],
    shown: new Map(),
    onPassedCommand,
  };
  const sessions = new Map<string, SessionProgress>();
  const stats: RowCounters = { damagedRows: 0, unknownRows: 0 };
  for await (const timed of rowsUntil(rows, window.to, stats)) {
    const { row, at, subagent } = timed;
    const sessionId = stringField(row.sessionId);
    const inWindow = at >= window.from;
    if (sessionId !== undefined) {
      sessions.set(sessionId, withRow(sessions.get(sessionId), sessionId, timed, inWindow));
    }
    if (!inWindow) {
      continue;
    }
    const addRow = ROW_HANDLERS.get(row.type);
    const cwd = stringField(row.cwd);
    if (sessionId === undefined || (addRow !== undefined && cwd === undefined)) {
      stats.unknownRows += 1;
    } else if (addRow !== undefined && cwd !== undefined) {
      const rowId = stringField(row.uuid) ?? at;
      const sidechain = subagent || row.isSidechain === true;
      addRow(collected, { row, sessionId, at, cwd, rowId, sidechain });
    }
  }
  return {
    events: [...collected.events.values()]
      .map((event) => ({
        ...event,
        projectDir: sessions.get(event.sessionId)?.projectDir ?? event.projectDir,
      }))
      .sort(byTimeThenKey),
    stores: collected.stores,
    shown: [...collected.shown.values()],
    sessions: [...sessions.values()]
      .filter((session) => session.inWindow)
      .map(({ inWindow: _inWindow, ...facts }) => facts),
    stats,
  };
}

function skipReason(
  session: SessionFacts,
  from: string,
  directoryExists: (dir: string) => boolean,
): SkipReason | undefined {
  if (!session.hasMainTranscript) {
    return "no main transcript";
  }
  if (session.firstAt < from) {
    return "starts before the window";
  }
  return session.projectDir !== undefined && directoryExists(session.projectDir)
    ? undefined
    : "project directory gone";
}

export function selectSessions(
  sessions: readonly SessionFacts[],
  from: string,
  directoryExists: (dir: string) => boolean,
): SessionSelection {
  const judged = sessions.map((session) => ({
    id: session.id,
    reason: skipReason(session, from, directoryExists),
  }));
  const skippedFor = (reason: SkipReason) => judged.filter((item) => item.reason === reason).length;
  return {
    replayed: new Set(judged.filter((item) => item.reason === undefined).map((item) => item.id)),
    skipped: {
      "no main transcript": skippedFor("no main transcript"),
      "starts before the window": skippedFor("starts before the window"),
      "project directory gone": skippedFor("project directory gone"),
    },
  };
}

export function sessionCoverage(
  storeSessions: ReadonlySet<string>,
  transcriptSessions: ReadonlySet<string>,
): SessionCoverage {
  const found = [...storeSessions].filter((id) => transcriptSessions.has(id)).length;
  return {
    found,
    withoutTranscript: storeSessions.size - found,
    unknownToStore: new Set([...transcriptSessions].filter((id) => !storeSessions.has(id))),
  };
}
