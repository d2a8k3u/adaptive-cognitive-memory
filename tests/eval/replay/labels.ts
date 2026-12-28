import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RecallEventName } from "../../../src/db/events";
import { fieldOf, stringField } from "../../../src/hosts/request";
import { redact, redactWithin } from "../../../src/redact";
import { wilsonInterval } from "../metrics";
import {
  type JsonRecord,
  parseJsonObject,
  requireArray,
  requireRecord,
  requireString,
  requireStringArray,
} from "../narrow";
import type { ArmLine, LabelScore, ReplayEvent } from "./model";

const SEED = "recall-labels-1";
const DRAW_ORDER: readonly RecallEventName[] = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUseFailure",
  "SessionStart",
];
const MOMENTS_PER_TYPE: Readonly<Record<RecallEventName, number>> = {
  UserPromptSubmit: 12,
  PreToolUse: 12,
  PostToolUseFailure: 6,
  SessionStart: 6,
};
export const CHANGED_MOMENTS_MIN = 6;
const LOOKED_AT_PER_MOMENT = 3;
const CANDIDATES_PER_SOURCE = 4;
const BEFORE_ANY_START = "";
const SHEET_FILE = "labels.md";
const DRAW_FILE = "labels-draw.json";
const NEW_OWNER_ONLY_FILE = { flag: "wx", mode: 0o600 } as const;
const MOMENT_TEXT_MAX_CHARS = 600;
const SEARCH_TEXT_MAX_CHARS = 2_000;
const ISO_MINUTE_CHARS = "2026-12-14T09:12".length;
const HEADING_START = "## ";
const BOX_START = "- [";
const UNTICKED_BOX = "- [ ] ";
const HEADING = /^## (\d+ \[[^\]]*\])(?: |$)/;
const BOX = /^- \[([ xX])\] (.+)$/;
const NOTHING_NEEDED = "nothing needed here";
const SOMETHING_MISSING = "something else was missing";
const TYPE_WORDS: Readonly<Record<RecallEventName, string>> = {
  UserPromptSubmit: "prompt",
  PreToolUse: "tool call",
  PostToolUseFailure: "failed command",
  SessionStart: "session start",
};
const INTRO = `# Which memories did these moments need?

Each moment below comes from one of your past sessions. Times are UTC.
Under it, change \`[ ]\` to \`[x]\` for every memory Claude should have known at that moment.

Tick "${NOTHING_NEEDED}" alone when no memory would have helped.
Tick "${SOMETHING_MISSING}" when a memory that is not listed would have helped. It can stand beside ticked memories.

A moment with nothing ticked counts as not judged. To drop a moment, leave it as it is or delete it with its heading.
Keep the headings and the memory ids as they are.
`;

export interface DrawnMoment {
  readonly number: number;
  readonly key: string;
  readonly candidates: readonly string[];
}

export interface LabelDraw {
  readonly moments: readonly DrawnMoment[];
  readonly passedOver: Readonly<Record<RecallEventName, number>>;
}

export interface Label {
  readonly key: string;
  readonly needed: readonly string[];
  readonly nothingNeeded: boolean;
  readonly somethingMissing: boolean;
}

export interface OpenedSheet {
  readonly draw: LabelDraw;
  readonly labels: readonly Label[];
}

interface OpenMoment {
  readonly moment: DrawnMoment;
  readonly answers: Map<string, boolean>;
}

function inHashOrder<T>(items: readonly T[], hashedText: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, hash: createHash("sha256").update(hashedText(item)).digest("hex") }))
    .sort((left, right) => (left.hash < right.hash ? -1 : 1))
    .map(({ item }) => item);
}

function drawPool(events: readonly ReplayEvent[], type: RecallEventName): ReplayEvent[] {
  const eligible = events.filter(
    ({ event, sidechain, typed }) =>
      event === type && !sidechain && (event !== "UserPromptSubmit" || typed),
  );
  return inHashOrder(eligible, ({ key }) => `${SEED}|${key}`).slice(
    0,
    LOOKED_AT_PER_MOMENT * MOMENTS_PER_TYPE[type],
  );
}

function toolText({ input }: ReplayEvent): string {
  const toolInput = input.tool_input;
  return (
    stringField(fieldOf(toolInput, "command")) ?? stringField(fieldOf(toolInput, "file_path")) ?? ""
  );
}

function momentText(event: ReplayEvent): string {
  switch (event.event) {
    case "UserPromptSubmit":
      return stringField(event.input.prompt) ?? "";
    case "PreToolUse":
      return toolText(event);
    case "PostToolUseFailure":
      return `${toolText(event)}\n${stringField(event.input.error) ?? ""}`;
    case "SessionStart":
      return stringField(event.input.source) ?? "";
  }
}

function searchText(event: ReplayEvent): string {
  return momentText(event).slice(0, SEARCH_TEXT_MAX_CHARS);
}

function searchQuery(event: ReplayEvent, typedPrompts: readonly ReplayEvent[]): string | undefined {
  const inSession = typedPrompts.filter(({ sessionId }) => sessionId === event.sessionId);
  if (event.event === "SessionStart") {
    const first = inSession[0];
    return first && searchText(first);
  }
  const lastBefore = inSession.filter(({ at }) => at < event.at).at(-1);
  return event.event === "PreToolUse" && lastBefore !== undefined
    ? `${searchText(event)}\n${searchText(lastBefore)}`
    : searchText(event);
}

export function probes(events: readonly ReplayEvent[]): ReadonlyMap<string, string> {
  const typedPrompts = events
    .filter(({ typed }) => typed)
    .sort((left, right) => (left.at < right.at ? -1 : 1));
  return new Map(
    DRAW_ORDER.flatMap((type) => drawPool(events, type)).flatMap((event) => {
      const query = searchQuery(event, typedPrompts);
      return query ? [[event.key, query] as const] : [];
    }),
  );
}

function candidatesFor(
  key: string,
  shown: readonly string[],
  searched: readonly string[],
): string[] {
  const offered = inHashOrder([...new Set(shown)], (id) => `shown|${key}|${id}`);
  const found = [...new Set(searched)].filter((id) => !shown.includes(id));
  return inHashOrder(
    [...offered.slice(0, CANDIDATES_PER_SOURCE), ...found.slice(0, CANDIDATES_PER_SOURCE)],
    (id) => `${key}|${id}`,
  );
}

export function drawMoments(
  events: readonly ReplayEvent[],
  shown: ReadonlyMap<string, readonly string[]>,
  searched: ReadonlyMap<string, readonly string[]>,
): LabelDraw {
  const moments: DrawnMoment[] = [];
  const passedOver: Record<RecallEventName, number> = {
    UserPromptSubmit: 0,
    PreToolUse: 0,
    PostToolUseFailure: 0,
    SessionStart: 0,
  };
  for (const type of DRAW_ORDER) {
    const lastNumber = moments.length + MOMENTS_PER_TYPE[type];
    for (const { key } of drawPool(events, type)) {
      if (moments.length === lastNumber) {
        break;
      }
      const candidates = candidatesFor(key, shown.get(key) ?? [], searched.get(key) ?? []);
      if (candidates.length === 0) {
        passedOver[type] += 1;
      } else {
        moments.push({ number: moments.length + 1, key, candidates });
      }
    }
  }
  return { moments, passedOver };
}

function oneLine(text: string): string {
  return text.replace(/\p{White_Space}+/gu, " ");
}

function maskedLine(text: string): string {
  return oneLine(redact(text).text);
}

function momentBlock(
  { number, key, candidates }: DrawnMoment,
  events: ReadonlyMap<string, ReplayEvent>,
  abstracts: ReadonlyMap<string, string>,
): string {
  const event = events.get(key);
  if (event === undefined) {
    throw new Error(`moment ${number} has no event`);
  }
  const boxes = candidates.map((id) => {
    const abstract = abstracts.get(id);
    if (abstract === undefined) {
      throw new Error(`moment ${number} offers a memory without an abstract`);
    }
    return `${id} ${maskedLine(abstract)}`;
  });
  const minute = event.at.slice(0, ISO_MINUTE_CHARS).replace("T", " ");
  const folder = maskedLine(basename(event.projectDir));
  return [
    `${HEADING_START}${number} [${key}] ${TYPE_WORDS[event.event]} · ${minute} · ${folder}`,
    `> ${oneLine(redactWithin(momentText(event), MOMENT_TEXT_MAX_CHARS))}`,
    ...[...boxes, NOTHING_NEEDED, SOMETHING_MISSING].map((box) => `${UNTICKED_BOX}${box}`),
    "",
  ].join("\n");
}

export function renderSheet(
  draw: LabelDraw,
  events: ReadonlyMap<string, ReplayEvent>,
  abstracts: ReadonlyMap<string, string>,
): string {
  return [INTRO, ...draw.moments.map((moment) => momentBlock(moment, events, abstracts))].join(
    "\n",
  );
}

function momentName(moment: DrawnMoment): string {
  return `${moment.number} [${moment.key}]`;
}

function answerOf(box: string, moment: DrawnMoment): string | undefined {
  const text = box.trimEnd();
  if (text === NOTHING_NEEDED || text === SOMETHING_MISSING) {
    return text;
  }
  return moment.candidates.find((id) => text === id || text.startsWith(`${id} `));
}

function labelOf({ moment, answers }: OpenMoment): Label | undefined {
  const ticked = [...answers].flatMap(([answer, isTicked]) => (isTicked ? [answer] : []));
  if (ticked.length === 0) {
    return undefined;
  }
  const nothingNeeded = ticked.includes(NOTHING_NEEDED);
  if (nothingNeeded && ticked.length > 1) {
    throw new Error(
      `${SHEET_FILE} moment ${moment.number}: "${NOTHING_NEEDED}" is ticked beside another box`,
    );
  }
  return {
    key: moment.key,
    needed: ticked.filter((answer) => moment.candidates.includes(answer)),
    nothingNeeded,
    somethingMissing: ticked.includes(SOMETHING_MISSING),
  };
}

function readBox(line: string, place: string, { moment, answers }: OpenMoment): void {
  const [, mark, box = ""] = BOX.exec(line) ?? [];
  if (mark === undefined) {
    throw new Error(`${place}: a box is written "- [ ] " or "- [x] "`);
  }
  const answer = answerOf(box, moment);
  if (answer === undefined) {
    throw new Error(`${place}: this box was not offered for moment ${moment.number}`);
  }
  if (answers.has(answer)) {
    throw new Error(`${place}: this box is there twice in moment ${moment.number}`);
  }
  answers.set(answer, mark !== " ");
}

export function parseSheet(text: string, draw: LabelDraw): Label[] {
  const drawn = new Map(draw.moments.map((moment) => [momentName(moment), moment]));
  const read: OpenMoment[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const place = `${SHEET_FILE} line ${index + 1}`;
    if (line.startsWith(HEADING_START)) {
      const moment = drawn.get(HEADING.exec(line)?.[1] ?? "");
      if (moment === undefined) {
        throw new Error(`${place}: this heading does not name a drawn moment`);
      }
      if (read.some((known) => known.moment === moment)) {
        throw new Error(`${SHEET_FILE} moment ${moment.number}: it is there twice`);
      }
      read.push({ moment, answers: new Map() });
    } else if (line.startsWith(BOX_START)) {
      const open = read.at(-1);
      if (open === undefined) {
        throw new Error(`${place}: this box belongs to no moment`);
      }
      readBox(line, place, open);
    }
  }
  return read.flatMap((moment) => labelOf(moment) ?? []);
}

function contextStartOf(moment: ReplayEvent, events: ReadonlyMap<string, ReplayEvent>): string {
  return [...events.values()]
    .filter(
      ({ event, sessionId, at }) =>
        event === "SessionStart" && sessionId === moment.sessionId && at <= moment.at,
    )
    .reduce((latest, { at }) => (at > latest ? at : latest), BEFORE_ANY_START);
}

export function scoreLabels(
  labels: readonly Label[],
  events: ReadonlyMap<string, ReplayEvent>,
  lines: readonly ArmLine[],
): LabelScore {
  const judged = labels.flatMap(({ key, needed, somethingMissing }) => {
    const moment = events.get(key);
    if (moment === undefined) {
      return [];
    }
    const contextStart = contextStartOf(moment, events);
    const present = new Set(
      lines
        .filter(
          (line) =>
            events.get(line.key)?.sidechain === false &&
            line.sessionId === moment.sessionId &&
            line.contextStart === contextStart &&
            line.at <= moment.at,
        )
        .map(({ memoryId }) => memoryId),
    );
    const shown = needed.filter((id) => present.has(id)).length;
    return [{ key, shown, missing: needed.length - shown, somethingMissing }];
  });
  const missedKeys = judged.filter(({ missing }) => missing > 0).map(({ key }) => key);
  return {
    judged: judged.length,
    missed: missedKeys.length,
    interval: judged.length === 0 ? undefined : wilsonInterval(missedKeys.length, judged.length),
    neededShown: judged.reduce((sum, { shown }) => sum + shown, 0),
    neededMissing: judged.reduce((sum, { missing }) => sum + missing, 0),
    somethingMissing: judged.filter(({ somethingMissing }) => somethingMissing).length,
    eventGone: labels.length - judged.length,
    missedKeys,
  };
}

export function changedMoments(
  old: LabelScore,
  fresh: LabelScore,
): { readonly onlyOld: number; readonly onlyNew: number } {
  const missedByOld = new Set(old.missedKeys);
  const missedByNew = new Set(fresh.missedKeys);
  return {
    onlyOld: old.missedKeys.filter((key) => !missedByNew.has(key)).length,
    onlyNew: fresh.missedKeys.filter((key) => !missedByOld.has(key)).length,
  };
}

function requireCount(record: JsonRecord, key: string, path: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path}.${key} must be a whole number`);
  }
  return value;
}

function parseDraw(text: string): LabelDraw {
  const draw = requireRecord(parseJsonObject(text), DRAW_FILE);
  const passedOver = requireRecord(draw.passedOver, `${DRAW_FILE}.passedOver`);
  const passedOverOf = (type: RecallEventName) =>
    requireCount(passedOver, type, `${DRAW_FILE}.passedOver`);
  return {
    moments: requireArray(draw.moments, `${DRAW_FILE}.moments`).map((value, index) => {
      const path = `${DRAW_FILE}.moments[${index}]`;
      const moment = requireRecord(value, path);
      return {
        number: requireCount(moment, "number", path),
        key: requireString(moment, "key", path),
        candidates: requireStringArray(moment, "candidates", path),
      };
    }),
    passedOver: {
      UserPromptSubmit: passedOverOf("UserPromptSubmit"),
      PreToolUse: passedOverOf("PreToolUse"),
      PostToolUseFailure: passedOverOf("PostToolUseFailure"),
      SessionStart: passedOverOf("SessionStart"),
    },
  };
}

export function readSheet(outputDir: string): OpenedSheet | undefined {
  const sheetPath = join(outputDir, SHEET_FILE);
  const drawPath = join(outputDir, DRAW_FILE);
  if (!existsSync(sheetPath)) {
    return undefined;
  }
  if (!existsSync(drawPath)) {
    throw new Error(`${DRAW_FILE} is missing beside ${SHEET_FILE}, so its ticks cannot be read`);
  }
  const draw = parseDraw(readFileSync(drawPath, "utf8"));
  return { draw, labels: parseSheet(readFileSync(sheetPath, "utf8"), draw) };
}

export function openSheet(
  outputDir: string,
  create: () => { draw: LabelDraw; sheet: string },
): OpenedSheet {
  const known = readSheet(outputDir);
  if (known !== undefined) {
    return known;
  }
  const { draw, sheet } = create();
  const drawPath = join(outputDir, DRAW_FILE);
  rmSync(drawPath, { force: true });
  writeFileSync(drawPath, `${JSON.stringify(draw, null, 2)}\n`, NEW_OWNER_ONLY_FILE);
  writeFileSync(join(outputDir, SHEET_FILE), sheet, NEW_OWNER_ONLY_FILE);
  return { draw, labels: [] };
}
