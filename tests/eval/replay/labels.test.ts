import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecallEventName } from "../../../src/db/events";
import type { HostInput } from "../../../src/hosts/request";
import { wilsonInterval } from "../metrics";
import {
  changedMoments,
  drawMoments,
  type Label,
  type LabelDraw,
  openSheet,
  parseSheet,
  probes,
  renderSheet,
  scoreLabels,
} from "./labels";
import type { ArmLine, ReplayEvent } from "./model";

const SESSION = "session-1";
const AT = "2026-12-14T09:12:30.000Z";

const INPUTS: Readonly<Record<RecallEventName, HostInput>> = {
  UserPromptSubmit: { prompt: "ship the release" },
  PreToolUse: { tool_name: "Bash", tool_input: { command: "npm run build" } },
  PostToolUseFailure: {
    tool_name: "Bash",
    tool_input: { command: "npm test" },
    error: "Exit code 1\nno such table",
  },
  SessionStart: { source: "startup" },
};

function replayEvent(
  event: RecallEventName,
  key: string,
  overrides: Partial<ReplayEvent> = {},
): ReplayEvent {
  return {
    key,
    event,
    sessionId: SESSION,
    at: AT,
    projectDir: "/work/shop",
    branch: undefined,
    sidechain: false,
    toolUseId: undefined,
    typed: event === "UserPromptSubmit",
    input: INPUTS[event],
    ...overrides,
  };
}

function typedPrompt(key: string, prompt: string, at: string, sessionId = SESSION): ReplayEvent {
  return replayEvent("UserPromptSubmit", key, { at, sessionId, input: { prompt } });
}

function many(event: RecallEventName, count: number): ReplayEvent[] {
  return Array.from({ length: count }, (_, index) => replayEvent(event, `${event}-${index}`));
}

function memoryId(index: number): string {
  return `01KDZZZZZZZZZZZZZZZZZZZZ${String(index).padStart(2, "0")}`;
}

function memoryIds(first: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => memoryId(first + index));
}

function showing(
  events: readonly ReplayEvent[],
  ids: readonly string[] = [memoryId(1)],
): Map<string, readonly string[]> {
  return new Map(events.map(({ key }) => [key, ids]));
}

function byHash(ids: readonly string[], prefix: string): string[] {
  const hashOf = (id: string) => createHash("sha256").update(`${prefix}|${id}`).digest("hex");
  return [...ids].sort((left, right) => (hashOf(left) < hashOf(right) ? -1 : 1));
}

function candidatesOf(shown: readonly string[], searched: readonly string[]): readonly string[] {
  const start = replayEvent("SessionStart", "start");
  const { moments } = drawMoments(
    [start],
    new Map([["start", shown]]),
    new Map([["start", searched]]),
  );
  return moments[0]?.candidates ?? [];
}

describe("drawMoments", () => {
  it("draws the same moments for the same events", () => {
    const main = many("PreToolUse", 30);
    const subagent = Array.from({ length: 30 }, (_, index) =>
      replayEvent("PreToolUse", `subagent-${index}`, { sidechain: true }),
    );
    const events = [...main, ...subagent];

    const draw = drawMoments(events, showing(events), new Map());

    expect(draw.moments).toHaveLength(12);
    expect(draw.moments.filter(({ key }) => key.startsWith("subagent"))).toEqual([]);
    expect(drawMoments([...events].reverse(), showing(events), new Map())).toEqual(draw);
  });

  it("takes 12, 12, 6 and 6 moments, numbered over the types", () => {
    const events = [
      ...many("SessionStart", 20),
      ...many("PostToolUseFailure", 20),
      ...many("PreToolUse", 20),
      ...many("UserPromptSubmit", 20),
    ];

    const { moments, passedOver } = drawMoments(events, showing(events), new Map());

    expect(moments.map(({ number }) => number)).toEqual(
      Array.from({ length: 36 }, (_, index) => index + 1),
    );
    expect(moments.map(({ key }) => key.split("-")[0])).toEqual([
      ...Array<string>(12).fill("UserPromptSubmit"),
      ...Array<string>(12).fill("PreToolUse"),
      ...Array<string>(6).fill("PostToolUseFailure"),
      ...Array<string>(6).fill("SessionStart"),
    ]);
    expect(passedOver).toEqual({
      UserPromptSubmit: 0,
      PreToolUse: 0,
      PostToolUseFailure: 0,
      SessionStart: 0,
    });
  });

  it("counts a moment without a candidate and takes the next one", () => {
    const events = many("PreToolUse", 20);
    const shown = showing(events);
    const first = drawMoments(events, shown, new Map()).moments[0]?.key ?? "";
    shown.delete(first);

    const { moments, passedOver } = drawMoments(events, shown, new Map());

    expect(moments).toHaveLength(12);
    expect(moments.map(({ key }) => key)).not.toContain(first);
    expect(passedOver.PreToolUse).toBe(1);
  });

  it("draws fewer moments when a type has too few and looks at 3 times as many at most", () => {
    const events = [...many("SessionStart", 2), ...many("UserPromptSubmit", 40)];

    const { moments, passedOver } = drawMoments(
      events,
      showing(many("SessionStart", 2)),
      new Map(),
    );

    expect(moments).toHaveLength(2);
    expect(passedOver).toEqual({
      UserPromptSubmit: 36,
      PreToolUse: 0,
      PostToolUseFailure: 0,
      SessionStart: 0,
    });
  });

  it("offers at most 8 candidates and does not say which were shown", () => {
    const left = memoryIds(1, 4);
    const right = memoryIds(5, 4);

    expect(candidatesOf(left, right)).toEqual(byHash([...left, ...right], "start"));
    expect(candidatesOf(right, left)).toEqual(candidatesOf(left, right));
    expect(candidatesOf(memoryIds(1, 10), memoryIds(20, 10))).toHaveLength(8);
  });

  it("picks 4 of 22 shown lines by the salted hash and skips every shown line in the search", () => {
    const shown = memoryIds(1, 22);
    const offered = byHash(shown, "shown|start").slice(0, 4);
    const notOffered = shown.filter((id) => !offered.includes(id));
    const searched = [...notOffered.slice(0, 2), ...memoryIds(30, 6)];

    expect(candidatesOf(shown, searched)).toEqual(
      byHash([...offered, ...memoryIds(30, 4)], "start"),
    );
  });

  it("never draws a prompt the user did not type and does not count it as passed over", () => {
    const untyped = many("UserPromptSubmit", 5).map((event) => ({ ...event, typed: false }));

    const { moments, passedOver } = drawMoments(untyped, showing(untyped.slice(1)), new Map());

    expect([moments, passedOver.UserPromptSubmit]).toEqual([[], 0]);
  });
});

describe("probes", () => {
  it("searches at most 108 events, the ones the draw looks at", () => {
    const events = [
      ...many("UserPromptSubmit", 50),
      ...many("PreToolUse", 50),
      ...many("PostToolUseFailure", 50),
      ...many("SessionStart", 50),
    ];

    const queries = probes(events);
    const searched = new Map([...queries.keys()].map((key) => [key, [memoryId(1)]]));

    expect(queries.size).toBe(108);
    expect(drawMoments(events, new Map(), searched)).toEqual(
      drawMoments(events, showing(events), new Map()),
    );
  });

  const later = "2026-12-14T10:00:00.000Z";
  const earlier = "2026-12-14T08:00:00.000Z";
  const earliest = "2026-12-14T07:00:00.000Z";
  const history = [
    typedPrompt("p1", "first question", earliest),
    typedPrompt("p2", "fix the build", earlier),
    { ...typedPrompt("p3", "task notification", "2026-12-14T09:00:00.000Z"), typed: false },
    typedPrompt("p4", "asked afterwards", later),
    typedPrompt("p5", "asked elsewhere", "2026-12-14T09:10:00.000Z", "session-2"),
  ];
  const readCall: HostInput = { tool_name: "Read", tool_input: { file_path: "/work/shop/a.ts" } };
  const longestPrompt = "p".repeat(2_000);
  const longestCommand = "c".repeat(2_000);
  const longPrompt = typedPrompt("p1", `${longestPrompt}!`, earlier);
  const longCall: HostInput = {
    tool_name: "Bash",
    tool_input: { command: `${longestCommand}!` },
  };

  it.each<[string, ReplayEvent, readonly ReplayEvent[], string | undefined]>([
    ["a prompt", typedPrompt("probe", "ship it", AT), history, "ship it"],
    [
      "a command with the last typed prompt before it",
      replayEvent("PreToolUse", "probe"),
      history,
      "npm run build\nfix the build",
    ],
    [
      "a path with the last typed prompt before it",
      replayEvent("PreToolUse", "probe", { input: readCall }),
      history,
      "/work/shop/a.ts\nfix the build",
    ],
    [
      "a command alone after untyped prompts only",
      replayEvent("PreToolUse", "probe"),
      history.filter(({ typed }) => !typed),
      "npm run build",
    ],
    [
      "a failed command with its error",
      replayEvent("PostToolUseFailure", "probe"),
      history,
      "npm test\nExit code 1\nno such table",
    ],
    [
      "a start with the first typed prompt of its session",
      replayEvent("SessionStart", "probe"),
      history,
      "first question",
    ],
    [
      "nothing for a start without a typed prompt",
      replayEvent("SessionStart", "probe"),
      history.filter(({ typed }) => !typed),
      undefined,
    ],
    [
      "the first 2,000 characters of a prompt",
      typedPrompt("probe", `${longestPrompt}!`, AT),
      [],
      longestPrompt,
    ],
    [
      "the first 2,000 characters of a command and of the prompt before it",
      replayEvent("PreToolUse", "probe", { input: longCall }),
      [longPrompt],
      `${longestCommand}\n${longestPrompt}`,
    ],
    [
      "the first 2,000 characters of the prompt after a start",
      replayEvent("SessionStart", "probe"),
      [longPrompt],
      longestPrompt,
    ],
  ])("searches for %s", (_name, event, others, query) => {
    expect(probes([...others].reverse().concat(event)).get("probe")).toBe(query);
  });

  it("still draws a start without a query from its shown lines", () => {
    const start = replayEvent("SessionStart", "start");

    expect(probes([start]).size).toBe(0);
    expect(drawMoments([start], showing([start]), new Map()).moments).toEqual([
      { number: 1, key: "start", candidates: [memoryId(1)] },
    ]);
  });
});

const PROMPT_KEY = "aaaaaaaaaaaa";
const CALL_KEY = "bbbbbbbbbbbb";
const FAILURE_KEY = "cccccccccccc";
const START_KEY = "dddddddddddd";
const NOTHING = "nothing needed here";
const SOMETHING = "something else was missing";
const DRAW: LabelDraw = {
  moments: [
    { number: 1, key: PROMPT_KEY, candidates: [memoryId(1), memoryId(2)] },
    { number: 2, key: CALL_KEY, candidates: [memoryId(2), memoryId(3)] },
    { number: 3, key: FAILURE_KEY, candidates: [memoryId(4)] },
    { number: 4, key: START_KEY, candidates: [memoryId(5)] },
  ],
  passedOver: { UserPromptSubmit: 0, PreToolUse: 2, PostToolUseFailure: 0, SessionStart: 0 },
};
const ABSTRACTS = new Map(
  memoryIds(1, 5).map((id, index) => [id, `stored rule ${index + 1}`] as const),
);

function eventsByKey(overrides: Partial<ReplayEvent> = {}): Map<string, ReplayEvent> {
  return new Map([
    [PROMPT_KEY, replayEvent("UserPromptSubmit", PROMPT_KEY, overrides)],
    [CALL_KEY, replayEvent("PreToolUse", CALL_KEY)],
    [FAILURE_KEY, replayEvent("PostToolUseFailure", FAILURE_KEY)],
    [START_KEY, replayEvent("SessionStart", START_KEY)],
  ]);
}

function sheet(): string {
  return renderSheet(DRAW, eventsByKey(), ABSTRACTS);
}

function lineIndex(text: string, moment: number, start: string): number {
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => line.startsWith(`## ${moment} [`));
  return lines.findIndex((line, index) => index >= heading && line.startsWith(start));
}

function withLine(text: string, index: number, line: string): string {
  return text
    .split("\n")
    .map((current, at) => (at === index ? line : current))
    .join("\n");
}

function tick(text: string, moment: number, box: string, mark = "x"): string {
  const index = lineIndex(text, moment, `- [ ] ${box}`);
  const line = text.split("\n")[index] ?? "";
  return withLine(text, index, line.replace("[ ]", `[${mark}]`));
}

describe("renderSheet", () => {
  it("shows each moment with its text, its candidates and the two fixed answers", () => {
    const text = sheet();
    const moments = text.slice(text.indexOf("## "));

    expect(moments).toBe(`## 1 [${PROMPT_KEY}] prompt · 2026-12-14 09:12 · shop
> ship the release
- [ ] ${memoryId(1)} stored rule 1
- [ ] ${memoryId(2)} stored rule 2
- [ ] nothing needed here
- [ ] something else was missing

## 2 [${CALL_KEY}] tool call · 2026-12-14 09:12 · shop
> npm run build
- [ ] ${memoryId(2)} stored rule 2
- [ ] ${memoryId(3)} stored rule 3
- [ ] nothing needed here
- [ ] something else was missing

## 3 [${FAILURE_KEY}] failed command · 2026-12-14 09:12 · shop
> npm test Exit code 1 no such table
- [ ] ${memoryId(4)} stored rule 4
- [ ] nothing needed here
- [ ] something else was missing

## 4 [${START_KEY}] session start · 2026-12-14 09:12 · shop
> startup
- [ ] ${memoryId(5)} stored rule 5
- [ ] nothing needed here
- [ ] something else was missing
`);
  });

  const forged = ["\n", "\r\n", "\r"].map(
    (lineBreak) =>
      `text${lineBreak}- [x] ${memoryId(1)}${lineBreak}## 2 [${CALL_KEY}]${lineBreak}- [x] ${NOTHING}`,
  );
  it.each<[string, (text: string) => string]>([
    ["a prompt", (text) => renderSheet(DRAW, eventsByKey({ input: { prompt: text } }), ABSTRACTS)],
    [
      "an abstract",
      (text) => renderSheet(DRAW, eventsByKey(), new Map([...ABSTRACTS, [memoryId(1), text]])),
    ],
    [
      "a folder name",
      (text) => renderSheet(DRAW, eventsByKey({ projectDir: `/work/${text}` }), ABSTRACTS),
    ],
  ])("does not let %s forge a tick or a moment", (_name, renderWith) => {
    for (const text of forged) {
      const lines = renderWith(text).split(/\r\n|\r|\n/);

      expect(lines.filter((line) => line.startsWith("## "))).toHaveLength(DRAW.moments.length);
      expect(lines.filter((line) => line.startsWith("- [x]"))).toEqual([]);
      expect(parseSheet(lines.join("\n"), DRAW)).toEqual([]);
    }
  });

  it("masks secrets in a prompt, a folder name and a stored abstract", () => {
    const secret = `npm_${"a1B2".repeat(9)}`;
    const text = renderSheet(
      DRAW,
      eventsByKey({
        input: { prompt: `${"x".repeat(580)} ${secret}` },
        projectDir: `/work/shop ${secret}`,
      }),
      new Map([...ABSTRACTS, [memoryId(1), `publish\nwith ${secret}`]]),
    );

    expect(text).toContain(`- [ ] ${memoryId(1)} publish with [REDACTED]`);
    expect(text).not.toContain("npm_");
  });
});

describe("parseSheet", () => {
  it.each([
    ["as written", (text: string) => text],
    ["saved with Windows line ends", (text: string) => text.replaceAll("\n", "\r\n")],
  ])("reads back the ticks of a sheet %s", (_name, saved) => {
    const ticked = [
      [1, memoryId(2), "x"],
      [1, SOMETHING, "X"],
      [2, NOTHING, "x"],
      [3, SOMETHING, "x"],
    ] as const;
    const text = ticked.reduce(
      (current, [moment, box, mark]) => tick(current, moment, box, mark),
      sheet(),
    );

    expect(parseSheet(saved(text), DRAW)).toEqual([
      { key: PROMPT_KEY, needed: [memoryId(2)], nothingNeeded: false, somethingMissing: true },
      { key: CALL_KEY, needed: [], nothingNeeded: true, somethingMissing: false },
      { key: FAILURE_KEY, needed: [], nothingNeeded: false, somethingMissing: true },
    ]);
  });

  it("does not judge a moment the user deleted", () => {
    const text = [1, 2, 3].reduce((current, moment) => tick(current, moment, NOTHING), sheet());
    const lines = text.split("\n");
    const kept = [
      ...lines.slice(0, lineIndex(text, 2, "## 2")),
      ...lines.slice(lineIndex(text, 3, "## 3")),
    ];

    expect(parseSheet(kept.join("\n"), DRAW).map(({ key }) => key)).toEqual([
      PROMPT_KEY,
      FAILURE_KEY,
    ]);
  });

  it.each<[string, (text: string) => string]>([
    ["nothing needed beside a needed memory", (text) => tick(text, 2, memoryId(3))],
    ["nothing needed beside something else", (text) => tick(text, 2, SOMETHING)],
    ["the same moment twice", (text) => `${text}\n## 2 [${CALL_KEY}] tool call\n`],
  ])("stops on %s and names the moment", (_name, contradict) => {
    const text = tick(sheet(), 2, NOTHING);

    expect(() => parseSheet(contradict(text), DRAW)).toThrow(/^labels\.md moment 2: /);
  });

  const PRIVATE = "private words";
  it.each<[string, string, string]>([
    ["a memory of another moment", `- [ ] ${memoryId(2)}`, `- [x] ${memoryId(4)} ${PRIVATE}`],
    ["a memory that was not drawn", `- [ ] ${memoryId(2)}`, `- [ ] ${memoryId(9)} ${PRIVATE}`],
    ["a box twice", `- [ ] ${memoryId(3)}`, `- [ ] ${memoryId(2)} ${PRIVATE}`],
    ["an answer with other words", `- [ ] ${NOTHING}`, `- [x] ${NOTHING} ${PRIVATE}`],
    ["an unknown mark", `- [ ] ${memoryId(2)}`, `- [?] ${memoryId(2)} ${PRIVATE}`],
    ["a key that was not drawn", "## 2", `## 2 [eeeeeeeeeeee] ${PRIVATE}`],
    ["a drawn key under another number", "## 2", `## 7 [${CALL_KEY}] ${PRIVATE}`],
    ["a heading without a key", "## 2", `## ${PRIVATE}`],
  ])("stops on %s and names the line, not its text", (_name, start, replacement) => {
    const index = lineIndex(sheet(), 2, start);
    const failure = parseFailure(withLine(sheet(), index, replacement));

    expect(failure).toMatch(new RegExp(`^labels\\.md line ${index + 1}: `));
    expect(failure).not.toContain(PRIVATE);
  });

  it("stops on a box before the first moment", () => {
    expect(parseFailure(`- [x] ${NOTHING}\n${sheet()}`)).toMatch(/^labels\.md line 1: /);
  });
});

describe("scoreLabels", () => {
  const startAt = "2026-12-14T09:00:00.000Z";
  const callAt = "2026-12-14T09:12:30.000Z";
  const events = new Map([
    ["old-start", replayEvent("SessionStart", "old-start", { at: "2026-12-14T07:00:00.000Z" })],
    [START_KEY, replayEvent("SessionStart", START_KEY, { at: startAt })],
    [
      "other-start",
      replayEvent("SessionStart", "other-start", {
        at: "2026-12-14T09:05:00.000Z",
        sessionId: "session-2",
      }),
    ],
    [CALL_KEY, replayEvent("PreToolUse", CALL_KEY, { at: callAt })],
    ["subagent-call", replayEvent("PreToolUse", "subagent-call", { sidechain: true })],
    ["next-start", replayEvent("SessionStart", "next-start", { at: "2026-12-14T10:00:00.000Z" })],
  ]);

  function line(memory: string, overrides: Partial<ArmLine> = {}): ArmLine {
    return {
      key: START_KEY,
      event: "SessionStart",
      sessionId: SESSION,
      memoryId: memory,
      at: startAt,
      contextStart: startAt,
      ...overrides,
    };
  }

  function label(key: string, needed: readonly string[], somethingMissing = false): Label {
    return { key, needed, nothingNeeded: false, somethingMissing };
  }

  it.each<[string, Partial<ArmLine>, number]>([
    ["earlier in the same context as present", {}, 0],
    ["at the moment itself as present", { key: CALL_KEY, at: callAt }, 0],
    ["later as missed", { at: "2026-12-14T09:12:30.001Z" }, 1],
    [
      "before the last start of the session as missed",
      { at: "2026-12-14T07:00:00.000Z", contextStart: "2026-12-14T07:00:00.000Z" },
      1,
    ],
    ["in another session as missed", { sessionId: "session-2" }, 1],
    ["only to a subagent as missed", { key: "subagent-call", event: "PreToolUse" }, 1],
  ])("counts a needed memory shown %s", (_name, shownLine, missed) => {
    const score = scoreLabels([label(CALL_KEY, [memoryId(1)])], events, [
      line(memoryId(1), shownLine),
    ]);

    expect([score.judged, score.missed]).toEqual([1, missed]);
  });

  it("counts a memory shown before any start of the session as present", () => {
    const withoutStart = new Map([[CALL_KEY, replayEvent("PreToolUse", CALL_KEY)]]);
    const shownLine = line(memoryId(1), { key: CALL_KEY, at: AT, contextStart: "" });

    const score = scoreLabels([label(CALL_KEY, [memoryId(1)])], withoutStart, [shownLine]);

    expect([score.judged, score.missed]).toEqual([1, 0]);
  });

  it("scores moments, not memories", () => {
    const score = scoreLabels([label(CALL_KEY, [memoryId(1), memoryId(2)], true)], events, [
      line(memoryId(1)),
    ]);

    expect(score).toEqual({
      judged: 1,
      missed: 1,
      interval: wilsonInterval(1, 1),
      neededShown: 1,
      neededMissing: 1,
      somethingMissing: 1,
      eventGone: 0,
      missedKeys: [CALL_KEY],
    });
  });

  it("names the missed moments", () => {
    const labels = [
      label("next-start", [memoryId(2)]),
      label("gone", [memoryId(2)]),
      label(CALL_KEY, [memoryId(1)]),
      label(START_KEY, [memoryId(2)]),
    ];

    const score = scoreLabels(labels, events, [line(memoryId(1))]);

    expect(score.missedKeys).toEqual(["next-start", START_KEY]);
  });

  it("pairs moments missed by one build only", () => {
    const labels = [
      label("next-start", [memoryId(3)]),
      label(CALL_KEY, [memoryId(1)]),
      label(START_KEY, [memoryId(2)]),
      label("old-start", [memoryId(1)]),
    ];
    const old = scoreLabels(labels, events, [line(memoryId(2))]);
    const fresh = scoreLabels(labels, events, [
      line(memoryId(1)),
      line(memoryId(1), {
        key: "old-start",
        at: "2026-12-14T07:00:00.000Z",
        contextStart: "2026-12-14T07:00:00.000Z",
      }),
    ]);

    expect(changedMoments(old, fresh)).toEqual({ onlyOld: 2, onlyNew: 1 });
  });

  it("counts a label whose event is gone and does not judge it", () => {
    expect(scoreLabels([label("gone", [memoryId(1)], true)], events, [])).toEqual({
      judged: 0,
      missed: 0,
      interval: undefined,
      neededShown: 0,
      neededMissing: 0,
      somethingMissing: 0,
      eventGone: 1,
      missedKeys: [],
    });
  });
});

describe("openSheet", () => {
  const folders: string[] = [];

  function outputDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "acm-replay-labels-"));
    folders.push(dir);
    return dir;
  }

  function filesIn(dir: string): Record<string, string> {
    return Object.fromEntries(
      readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
    );
  }

  afterEach(() => {
    for (const dir of folders.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the draw without text and the sheet, both for the owner only", () => {
    const dir = outputDir();
    writeFileSync(join(dir, "labels-draw.json"), "left by a run that was killed", { mode: 0o644 });

    const opened = openSheet(dir, () => ({ draw: DRAW, sheet: sheet() }));

    const files = filesIn(dir);
    expect(opened).toEqual({ draw: DRAW, labels: [] });
    expect(Object.keys(files).sort()).toEqual(["labels-draw.json", "labels.md"]);
    expect(files["labels.md"]).toBe(sheet());
    expect(JSON.parse(files["labels-draw.json"] ?? "")).toEqual(DRAW);
    expect(Object.keys(files).map((name) => statSync(join(dir, name)).mode & 0o777)).toEqual([
      0o600, 0o600,
    ]);
  });

  it("reads an existing sheet and never overwrites it", () => {
    const dir = outputDir();
    const create = vi.fn(() => ({ draw: DRAW, sheet: sheet() }));
    openSheet(dir, create);
    writeFileSync(join(dir, "labels.md"), tick(sheet(), 1, memoryId(2)));
    const before = filesIn(dir);

    const opened = openSheet(dir, create);

    expect(opened).toEqual({
      draw: DRAW,
      labels: [
        { key: PROMPT_KEY, needed: [memoryId(2)], nothingNeeded: false, somethingMissing: false },
      ],
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(filesIn(dir)).toEqual(before);
  });

  it.each<[string, string | undefined]>([
    ["is missing", undefined],
    ["is not JSON", "private words"],
    ["has a moment without a number", JSON.stringify({ ...DRAW, moments: [{ key: CALL_KEY }] })],
    ["has no counts", JSON.stringify({ moments: DRAW.moments })],
  ])("stops and keeps the sheet when its draw %s", (_name, draw) => {
    const dir = outputDir();
    writeFileSync(join(dir, "labels.md"), sheet());
    if (draw !== undefined) {
      writeFileSync(join(dir, "labels-draw.json"), draw);
    }
    const before = filesIn(dir);
    const create = vi.fn(() => ({ draw: DRAW, sheet: sheet() }));

    expect(() => openSheet(dir, create)).toThrow(/^labels-draw\.json(?!.*private words)/);
    expect(create).not.toHaveBeenCalled();
    expect(filesIn(dir)).toEqual(before);
  });
});

function parseFailure(text: string): string {
  try {
    parseSheet(text, DRAW);
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
  return "";
}
