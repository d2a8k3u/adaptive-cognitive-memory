import { describe, expect, it } from "vitest";
import type { RecallEventName } from "../../../src/db/events";
import type { FeedbackVerdict } from "../../../src/lifecycle";
import {
  comparePasses,
  type EventComparison,
  type LineVerdicts,
  matchRecorded,
  neverShownAtStart,
  noiseEffect,
  type PairBucket,
  type PairVerdict,
} from "./compare";
import type { ArmLine, RecordedLine, ReplayEvent } from "./model";

const FIRST_ID = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const SECOND_ID = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const THIRD_ID = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const LAST_MOMENT_OF_12_19 = "2026-12-19T23:59:59.999Z";
const FIRST_MOMENT_OF_12_20 = "2026-12-20T00:00:00.000Z";

const EMPTY_BUCKETS: Record<PairBucket, number> = {
  usedKept: 0,
  usedLost: 0,
  notApplicableKept: 0,
  notApplicableGone: 0,
  wrongKept: 0,
  wrongGone: 0,
  unjudgedKept: 0,
  unjudgedGone: 0,
  newJudged: 0,
  newUnjudged: 0,
};
const NO_VERDICTS: LineVerdicts = { used: 0, notApplicable: 0, wrong: 0, unjudged: 0 };
const NO_SUBAGENTS: ReadonlySet<string> = new Set();

function line(fields: Partial<ArmLine> = {}): ArmLine {
  return {
    key: "tool-1",
    event: "PreToolUse",
    sessionId: "s1",
    memoryId: FIRST_ID,
    at: "2026-12-12T10:00:00.000Z",
    contextStart: "",
    ...fields,
  };
}

function verdictOn(shown: ArmLine, verdict: FeedbackVerdict): PairVerdict {
  return { sessionId: shown.sessionId, memoryId: shown.memoryId, verdict };
}

function recordedLine(fields: Partial<RecordedLine> = {}): RecordedLine {
  return {
    sessionId: "s1",
    memoryId: FIRST_ID,
    event: "PreToolUse",
    at: FIRST_MOMENT_OF_12_20,
    eventKey: "tool-1",
    ...fields,
  };
}

function toolCall(key: string, at: string, sessionId = "s1"): ReplayEvent {
  return {
    key,
    event: "PreToolUse",
    sessionId,
    at,
    projectDir: "/synthetic/project",
    branch: undefined,
    sidechain: false,
    toolUseId: undefined,
    typed: false,
    input: {},
  };
}

function under(comparisons: readonly EventComparison[], event: RecallEventName): EventComparison {
  return comparisons.find((comparison) => comparison.event === event)!;
}

describe("comparePasses", () => {
  it.each<[FeedbackVerdict | "no verdict", "both" | "old only" | "new only", PairBucket]>([
    ["used", "both", "usedKept"],
    ["used", "old only", "usedLost"],
    ["used", "new only", "newJudged"],
    ["not_applicable", "both", "notApplicableKept"],
    ["not_applicable", "old only", "notApplicableGone"],
    ["not_applicable", "new only", "newJudged"],
    ["wrong", "both", "wrongKept"],
    ["wrong", "old only", "wrongGone"],
    ["wrong", "new only", "newJudged"],
    ["no verdict", "both", "unjudgedKept"],
    ["no verdict", "old only", "unjudgedGone"],
    ["no verdict", "new only", "newUnjudged"],
  ])("puts a pair with %s shown by %s into %s and nowhere else", (verdict, shownBy, bucket) => {
    const shown = line();
    const comparison = under(
      comparePasses(
        shownBy === "new only" ? [] : [shown],
        shownBy === "old only" ? [] : [shown],
        verdict === "no verdict" ? [] : [verdictOn(shown, verdict)],
        NO_SUBAGENTS,
      ),
      "PreToolUse",
    );

    expect(comparison).toMatchObject({ ...EMPTY_BUCKETS, [bucket]: 1, moved: 0 });
  });

  it("counts a repeat once per extra line under its own event and never as a second pair", () => {
    const comparisons = comparePasses(
      [
        line(),
        line({ key: "tool-2", at: "2026-12-12T10:01:00.000Z" }),
        line({ key: "prompt-1", event: "UserPromptSubmit", at: "2026-12-12T10:02:00.000Z" }),
      ],
      [line()],
      [],
      NO_SUBAGENTS,
    );

    expect(under(comparisons, "PreToolUse")).toMatchObject({
      old: { lines: 2, repeats: 1 },
      new: { lines: 1, repeats: 0 },
      unjudgedKept: 1,
    });
    expect(under(comparisons, "UserPromptSubmit")).toMatchObject({
      ...EMPTY_BUCKETS,
      old: { lines: 1, repeats: 1 },
    });
  });

  it("books a moved pair under the event of its first line in the old arm", () => {
    const prompt = line({
      key: "prompt-1",
      event: "UserPromptSubmit",
      at: "2026-12-12T10:05:00.000Z",
    });
    const comparisons = comparePasses(
      [prompt, line()],
      [prompt],
      [verdictOn(prompt, "used")],
      NO_SUBAGENTS,
    );

    expect(under(comparisons, "PreToolUse")).toMatchObject({
      ...EMPTY_BUCKETS,
      usedKept: 1,
      moved: 1,
    });
    expect(under(comparisons, "UserPromptSubmit")).toMatchObject({ ...EMPTY_BUCKETS, moved: 0 });
  });

  it("counts a pair as moved when another event of the same type shows it first", () => {
    const later = line({ key: "tool-2", at: "2026-12-12T10:05:00.000Z" });

    expect(under(comparePasses([line()], [later], [], NO_SUBAGENTS), "PreToolUse")).toMatchObject({
      ...EMPTY_BUCKETS,
      unjudgedKept: 1,
      moved: 1,
    });
  });

  it("takes the last verdict of a pair", () => {
    const shown = line();
    const verdicts = [verdictOn(shown, "not_applicable"), verdictOn(shown, "used")];

    expect(
      under(comparePasses([shown], [shown], verdicts, NO_SUBAGENTS), "PreToolUse"),
    ).toMatchObject({
      ...EMPTY_BUCKETS,
      usedKept: 1,
    });
  });

  it("lists every lost used pair by memory with its number of sessions", () => {
    const lost = [line({ memoryId: SECOND_ID }), line({ sessionId: "s2", key: "tool-2" }), line()];
    const lostNoise = line({ memoryId: THIRD_ID });
    const comparison = under(
      comparePasses(
        [...lost, lostNoise],
        [],
        [...lost.map((shown) => verdictOn(shown, "used")), verdictOn(lostNoise, "not_applicable")],
        NO_SUBAGENTS,
      ),
      "PreToolUse",
    );

    expect(comparison.lostUsed).toEqual([
      { memoryId: FIRST_ID, sessions: 2 },
      { memoryId: SECOND_ID, sessions: 1 },
    ]);
    expect(comparison.usedLost).toBe(3);
  });

  it("counts a line only one build shows under its own event and verdict", () => {
    const atStart = line({ key: "start-1", event: "SessionStart" });
    const atPrompt = line({
      key: "prompt-1",
      event: "UserPromptSubmit",
      at: "2026-12-12T10:05:00.000Z",
    });
    const wrong = { ...atPrompt, memoryId: SECOND_ID };
    const noise = { ...atPrompt, memoryId: THIRD_ID };
    const unjudged = { ...atPrompt, memoryId: "01JDDDDDDDDDDDDDDDDDDDDDDD" };
    const onlyOld = line({ key: "tool-1", memoryId: THIRD_ID });

    const comparisons = comparePasses(
      [atStart, onlyOld],
      [atStart, atPrompt, wrong, noise, unjudged],
      [verdictOn(atPrompt, "used"), verdictOn(wrong, "wrong"), verdictOn(noise, "not_applicable")],
      NO_SUBAGENTS,
    );

    expect(under(comparisons, "UserPromptSubmit")).toMatchObject({
      added: { used: 1, notApplicable: 1, wrong: 1, unjudged: 1 },
      removed: NO_VERDICTS,
    });
    expect(under(comparisons, "PreToolUse")).toMatchObject({
      added: NO_VERDICTS,
      removed: { ...NO_VERDICTS, notApplicable: 1 },
    });
    expect(under(comparisons, "SessionStart")).toMatchObject({
      ...EMPTY_BUCKETS,
      usedKept: 1,
      added: NO_VERDICTS,
      removed: NO_VERDICTS,
    });
  });

  it("counts events with a line, not lines", () => {
    const comparisons = comparePasses(
      [line(), line({ memoryId: SECOND_ID })],
      [line(), line({ key: "tool-2" })],
      [],
      NO_SUBAGENTS,
    );

    expect(under(comparisons, "PreToolUse")).toMatchObject({
      old: { lines: 2, events: 1 },
      new: { lines: 2, events: 2 },
    });
  });

  it("counts repeats shown to a subagent", () => {
    const shown = [
      line(),
      line({ key: "tool-2", at: "2026-12-12T10:01:00.000Z" }),
      line({ key: "subagent-1", at: "2026-12-12T10:02:00.000Z" }),
      line({ key: "subagent-1", at: "2026-12-12T10:02:00.000Z", memoryId: SECOND_ID }),
    ];

    const comparisons = comparePasses(shown, [], [], new Set(["subagent-1"]));

    expect(under(comparisons, "PreToolUse").old).toMatchObject({
      repeats: 2,
      repeatsInSubagent: 1,
    });
  });

  it("sums the verdicts of all lines of an event", () => {
    const kept = line();
    const added = line({ key: "tool-2", at: "2026-12-12T10:01:00.000Z" });
    const addedNoise = { ...added, memoryId: SECOND_ID };

    const comparisons = comparePasses(
      [kept],
      [kept, added, addedNoise],
      [verdictOn(kept, "used"), verdictOn(addedNoise, "not_applicable")],
      NO_SUBAGENTS,
    );

    expect(under(comparisons, "PreToolUse")).toMatchObject({
      old: { verdicts: { ...NO_VERDICTS, used: 1 } },
      new: { verdicts: { ...NO_VERDICTS, used: 2, notApplicable: 1 } },
    });
  });
});

describe("noiseEffect", () => {
  it("counts tool lines of the given memories per build", () => {
    const judgedNoise = line();
    const repeat = line({ key: "tool-2", at: "2026-12-12T10:01:00.000Z" });
    const atStart = line({ key: "start-1", event: "SessionStart" });
    const judgedUsed = line({ key: "tool-3", sessionId: "s2" });
    const notListed = line({ memoryId: THIRD_ID });

    const effect = noiseEffect(
      [FIRST_ID, SECOND_ID],
      [atStart, judgedNoise, repeat, judgedUsed, notListed],
      [judgedUsed, notListed],
      [
        verdictOn(judgedNoise, "not_applicable"),
        verdictOn(judgedUsed, "used"),
        verdictOn(notListed, "not_applicable"),
      ],
    );

    expect(effect).toEqual({
      memories: [
        {
          memoryId: FIRST_ID,
          old: { lines: 3, used: 1, notApplicable: 2 },
          new: { lines: 1, used: 1, notApplicable: 0 },
        },
        {
          memoryId: SECOND_ID,
          old: { lines: 0, used: 0, notApplicable: 0 },
          new: { lines: 0, used: 0, notApplicable: 0 },
        },
      ],
      notApplicable: { old: 3, new: 1 },
    });
  });
});

describe("neverShownAtStart", () => {
  it("counts rules no session start showed", () => {
    const lines = [line({ event: "SessionStart" }), line({ memoryId: SECOND_ID })];

    expect(neverShownAtStart([FIRST_ID, SECOND_ID, THIRD_ID], lines)).toBe(2);
    expect(neverShownAtStart([], lines)).toBe(0);
  });
});

describe("matchRecorded", () => {
  it("rates recorded lines per event type and period", () => {
    const events = [
      toolCall("tool-1", LAST_MOMENT_OF_12_19),
      toolCall("tool-2", FIRST_MOMENT_OF_12_20),
    ];
    const early = { key: "tool-1", at: LAST_MOMENT_OF_12_19 };
    const late = { key: "tool-2", at: FIRST_MOMENT_OF_12_20 };
    const shown = [line(early), line(late), line({ ...late, memoryId: THIRD_ID })];
    const recorded = [
      recordedLine({ eventKey: "tool-1", at: LAST_MOMENT_OF_12_19 }),
      recordedLine({ eventKey: "tool-2" }),
      recordedLine({ eventKey: "tool-2", memoryId: SECOND_ID }),
      recordedLine({ eventKey: undefined }),
      recordedLine({ eventKey: "event of a session that was not replayed" }),
    ];

    const rates = matchRecorded(shown, recorded, events, new Set());

    expect(rates.filter((rate) => rate.event === "PreToolUse")).toEqual([
      {
        event: "PreToolUse",
        period: "from the window start",
        recorded: 3,
        reproduced: 2,
        extra: 1,
        notJoined: 2,
      },
      {
        event: "PreToolUse",
        period: "from 2026-12-20",
        recorded: 2,
        reproduced: 1,
        extra: 1,
        notJoined: 2,
      },
    ]);
    expect(rates.filter((rate) => rate.event === "SessionStart")).toEqual([
      expect.objectContaining({ recorded: 0, reproduced: 0, extra: 0, notJoined: 0 }),
      expect.objectContaining({ recorded: 0, reproduced: 0, extra: 0, notJoined: 0 }),
    ]);
  });

  it("leaves sessions the store never saw out of the match", () => {
    const at = FIRST_MOMENT_OF_12_20;
    const events = [toolCall("tool-1", at), toolCall("tool-2", at, "unknown")];
    const shown = [line({ at }), line({ at, key: "tool-2", sessionId: "unknown" })];

    const rates = matchRecorded(shown, [], events, new Set(["unknown"]));

    expect(rates.filter((rate) => rate.event === "PreToolUse").map((rate) => rate.extra)).toEqual([
      1, 1,
    ]);
  });
});
