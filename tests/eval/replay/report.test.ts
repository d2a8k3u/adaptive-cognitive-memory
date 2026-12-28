import { describe, expect, it } from "vitest";
import { broadAnchorFaults } from "../../../src/authoring";
import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import type { ArmCount, EventComparison, LineVerdicts, MatchRate, NoiseEffect } from "./compare";
import type { LabelScore } from "./model";
import { type ReportInput, renderReport } from "./report";
import type { AnchorEvidence, TriggerSummary } from "./triggers";

const FIRST_ID = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const SECOND_ID = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const THIRD_ID = "01JCCCCCCCCCCCCCCCCCCCCCCC";
const FOURTH_ID = "01JDDDDDDDDDDDDDDDDDDDDDDD";
const FIFTH_ID = "01JEEEEEEEEEEEEEEEEEEEEEEE";

const NOTHING_JUDGED: LabelScore = {
  judged: 0,
  missed: 0,
  interval: undefined,
  neededShown: 0,
  neededMissing: 0,
  somethingMissing: 0,
  eventGone: 0,
  missedKeys: [],
};
const NO_VERDICTS: LineVerdicts = { used: 0, notApplicable: 0, wrong: 0, unjudged: 0 };
const NOTHING_SHOWN: ArmCount = {
  lines: 0,
  repeats: 0,
  events: 0,
  repeatsInSubagent: 0,
  verdicts: NO_VERDICTS,
};

function momentKeys(first: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `moment-${first + index}`);
}

function comparison(
  event: RecallEventName,
  fields: Partial<EventComparison> = {},
): EventComparison {
  return {
    event,
    old: NOTHING_SHOWN,
    new: NOTHING_SHOWN,
    added: NO_VERDICTS,
    removed: NO_VERDICTS,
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
    moved: 0,
    lostUsed: [],
    ...fields,
  };
}

function rates(event: RecallEventName, whole: number[], late: number[]): MatchRate[] {
  const rate = (period: MatchRate["period"], counts: number[]): MatchRate => {
    const [recorded = 0, reproduced = 0, extra = 0, notJoined = 0] = counts;
    return { event, period, recorded, reproduced, extra, notJoined };
  };
  return [rate("from the window start", whole), rate("from 2026-12-20", late)];
}

const FULL_TRIGGERS: TriggerSummary = {
  muted: [
    { memoryId: FIRST_ID, event: "PreToolUse", judgedSessions: 10, usedSessions: 1 },
    { memoryId: FIRST_ID, event: "PreToolUse", judgedSessions: 12, usedSessions: 0 },
    { memoryId: FIRST_ID, event: "PreToolUse", judgedSessions: 12, usedSessions: 1 },
    { memoryId: FIRST_ID, event: "PostToolUseFailure", judgedSessions: 11, usedSessions: 0 },
    { memoryId: THIRD_ID, event: "PreToolUse", judgedSessions: 10, usedSessions: 0 },
  ],
  mutesMade: new Map([
    [FIRST_ID, 4],
    [THIRD_ID, 3],
  ]),
  broad: {
    calls: 1000,
    anchors: 7,
    memories: [FIRST_ID, SECOND_ID, THIRD_ID, FOURTH_ID, FIFTH_ID],
  },
};

const FULL_NOISE: NoiseEffect = {
  memories: [
    {
      memoryId: FIRST_ID,
      old: { lines: 12, used: 2, notApplicable: 9 },
      new: { lines: 4, used: 1, notApplicable: 0 },
    },
    {
      memoryId: THIRD_ID,
      old: { lines: 6, used: 1, notApplicable: 4 },
      new: { lines: 5, used: 3, notApplicable: 2 },
    },
  ],
  notApplicable: { old: 15, new: 9 },
};

const FULL_ANCHORS: readonly AnchorEvidence[] = [
  { memoryId: FIRST_ID, position: 1, event: "PreToolUse", judgedSessions: 9, usedSessions: 2 },
  {
    memoryId: FIRST_ID,
    position: 1,
    event: "PostToolUseFailure",
    judgedSessions: 3,
    usedSessions: 0,
  },
  { memoryId: FIRST_ID, position: 2, event: "PreToolUse", judgedSessions: 5, usedSessions: 0 },
  { memoryId: THIRD_ID, position: 1, event: "PreToolUse", judgedSessions: 4, usedSessions: 1 },
];

const FULL: ReportInput = {
  input: {
    storeSha256: "5707e5a1",
    digest: "d16e57d1",
    oldArm: "da9a3d4",
    newArm: "0ff1ce00",
    window: { from: "2026-12-10T00:00:00.000Z", to: "2026-12-27T06:24:33.138Z" },
  },
  repairs: { applied: 38, notInStore: 2 },
  sessions: {
    replayed: 40,
    skipped: {
      "starts before the window": 3,
      "no main transcript": 1,
      "project directory gone": 2,
    },
    withoutTranscript: 5,
    unknownToStore: 4,
  },
  events: {
    keptSince: "2026-12-24T14:19:32.790Z",
    counts: [
      { event: "SessionStart", replayed: 60, replayedSinceKept: 17, recordedSinceKept: 17 },
      { event: "UserPromptSubmit", replayed: 300, replayedSinceKept: 190, recordedSinceKept: 195 },
      { event: "PreToolUse", replayed: 9000, replayedSinceKept: 970, recordedSinceKept: 974 },
      { event: "PostToolUseFailure", replayed: 80, replayedSinceKept: 19, recordedSinceKept: 19 },
    ],
  },
  matchRates: [
    ...rates("SessionStart", [200, 180, 4, 10], [100, 95, 1, 2]),
    ...rates("UserPromptSubmit", [50, 40, 6, 12], [20, 18, 2, 3]),
    ...rates("PreToolUse", [900, 870, 30, 5], [578, 570, 8, 1]),
    ...rates("PostToolUseFailure", [0, 0, 1, 3], [0, 0, 0, 0]),
  ],
  comparisons: [
    comparison("SessionStart", {
      old: {
        lines: 100,
        repeats: 20,
        events: 55,
        repeatsInSubagent: 0,
        verdicts: { used: 30, notApplicable: 40, wrong: 5, unjudged: 25 },
      },
      new: {
        lines: 70,
        repeats: 5,
        events: 50,
        repeatsInSubagent: 0,
        verdicts: { used: 25, notApplicable: 15, wrong: 0, unjudged: 30 },
      },
      added: { used: 1, notApplicable: 0, wrong: 0, unjudged: 5 },
      removed: { used: 6, notApplicable: 25, wrong: 5, unjudged: 0 },
      usedKept: 18,
      usedLost: 3,
      notApplicableKept: 12,
      notApplicableGone: 25,
      wrongGone: 1,
      unjudgedKept: 15,
      unjudgedGone: 6,
      moved: 2,
      lostUsed: [
        { memoryId: FIRST_ID, sessions: 2 },
        { memoryId: SECOND_ID, sessions: 1 },
      ],
    }),
    comparison("UserPromptSubmit", {
      old: {
        lines: 9,
        repeats: 0,
        events: 8,
        repeatsInSubagent: 0,
        verdicts: { used: 4, notApplicable: 4, wrong: 1, unjudged: 0 },
      },
      new: {
        lines: 11,
        repeats: 1,
        events: 9,
        repeatsInSubagent: 0,
        verdicts: { used: 4, notApplicable: 4, wrong: 1, unjudged: 2 },
      },
      added: { ...NO_VERDICTS, unjudged: 2 },
      usedKept: 4,
      wrongKept: 1,
      notApplicableKept: 4,
      newUnjudged: 1,
    }),
    comparison("PreToolUse", {
      old: {
        lines: 30,
        repeats: 3,
        events: 25,
        repeatsInSubagent: 2,
        verdicts: { used: 12, notApplicable: 15, wrong: 0, unjudged: 3 },
      },
      new: {
        lines: 28,
        repeats: 2,
        events: 22,
        repeatsInSubagent: 1,
        verdicts: { used: 16, notApplicable: 9, wrong: 0, unjudged: 3 },
      },
      added: { used: 5, notApplicable: 2, wrong: 0, unjudged: 3 },
      removed: { used: 1, notApplicable: 8, wrong: 0, unjudged: 3 },
      usedKept: 10,
      usedLost: 1,
      notApplicableKept: 8,
      notApplicableGone: 8,
      newJudged: 5,
      newUnjudged: 3,
      lostUsed: [{ memoryId: THIRD_ID, sessions: 1 }],
    }),
    comparison("PostToolUseFailure"),
  ],
  startCoverage: { rules: 68, neverShownOld: 44, neverShownNew: 41 },
  labels: {
    moments: 36,
    silent: 9,
    passedOver: { SessionStart: 0, UserPromptSubmit: 2, PreToolUse: 7, PostToolUseFailure: 1 },
    old: {
      judged: 30,
      missed: 12,
      interval: [0.2459, 0.5768],
      neededShown: 20,
      neededMissing: 15,
      somethingMissing: 3,
      eventGone: 1,
      missedKeys: momentKeys(1, 12),
    },
    new: {
      judged: 30,
      missed: 0,
      interval: [0, 0.1136],
      neededShown: 35,
      neededMissing: 0,
      somethingMissing: 3,
      eventGone: 1,
      missedKeys: [],
    },
  },
  measures: {
    firstEvents: [
      { event: "SessionStart", pairs: 90, used: 21, notApplicable: 37, wrong: 1 },
      { event: "UserPromptSubmit", pairs: 10, used: 4, notApplicable: 4, wrong: 1 },
      { event: "PreToolUse", pairs: 40, used: 11, notApplicable: 16, wrong: 0 },
      { event: "PostToolUseFailure", pairs: 2, used: 0, notApplicable: 0, wrong: 0 },
    ],
    checkpointsInStore: { checkpoints: 606, followed: 180 },
    checkpointsInTranscripts: { checkpoints: 346, followed: 90 },
    newSince: "2026-11-27T06:24:33.138Z",
    newMemories: { memories: 203, cutAbstract: 57, withoutQuestions: 74 },
    activeMemories: { memories: 719, cutAbstract: 123, withoutQuestions: 151 },
    toolCallNoise: { noisiest: [FIRST_ID, THIRD_ID], fromNoisiest: 771, notApplicable: 1659 },
  },
  transcripts: { damagedRows: 2, unknownRows: 7 },
  failed: {
    old: { SessionStart: 0, UserPromptSubmit: 1, PreToolUse: 0, PostToolUseFailure: 0 },
    new: { SessionStart: 0, UserPromptSubmit: 0, PreToolUse: 3, PostToolUseFailure: 0 },
  },
  triggers: FULL_TRIGGERS,
  keptRows: [
    { table: "memories", rows: 731, unchanged: true },
    { table: "verdicts", rows: 4102, unchanged: true },
    { table: "injections", rows: 9120, unchanged: false },
    { table: "recall_events", rows: 1205, unchanged: true },
  ],
  noise: FULL_NOISE,
  anchors: FULL_ANCHORS,
};

const EMPTY: ReportInput = {
  ...FULL,
  repairs: undefined,
  events: {
    keptSince: undefined,
    counts: RECALL_EVENT_NAMES.map((event) => ({
      event,
      replayed: 0,
      replayedSinceKept: 0,
      recordedSinceKept: 0,
    })),
  },
  matchRates: RECALL_EVENT_NAMES.flatMap((event) => rates(event, [], [])),
  comparisons: RECALL_EVENT_NAMES.map((event) => comparison(event)),
  startCoverage: { rules: 0, neverShownOld: 0, neverShownNew: 0 },
  labels: { ...FULL.labels, old: NOTHING_JUDGED, new: NOTHING_JUDGED },
  measures: {
    firstEvents: RECALL_EVENT_NAMES.map((event) => ({
      event,
      pairs: 0,
      used: 0,
      notApplicable: 0,
      wrong: 0,
    })),
    checkpointsInStore: { checkpoints: 0, followed: 0 },
    checkpointsInTranscripts: { checkpoints: 0, followed: 0 },
    newSince: "2026-11-27T06:24:33.138Z",
    newMemories: { memories: 0, cutAbstract: 0, withoutQuestions: 0 },
    activeMemories: { memories: 0, cutAbstract: 0, withoutQuestions: 0 },
    toolCallNoise: { noisiest: [], fromNoisiest: 0, notApplicable: 0 },
  },
  triggers: undefined,
  noise: { memories: [], notApplicable: { old: 0, new: 0 } },
  anchors: undefined,
};

const BROAD_TITLE = "Active memories with an anchor above the limit:";

const FULL_TEXT = `# Replay of past recall

Past Claude Code sessions, replayed through an old and a new build of the plugin.

## Input

| Input | Value |
|---|---|
| Store, sha256 | \`5707e5a1\` |
| Digest of the replayed input | \`d16e57d1\` |
| Old build | \`da9a3d4\` |
| New build | \`0ff1ce00\` |
| Window | 2026-12-10T00:00:00.000Z to 2026-12-27T06:24:33.138Z |
| Repairs applied | 38 |
| Repairs not in the store copy | 2 |

| Sessions | Count |
|---|---|
| Replayed | 40 |
| Skipped, no main transcript | 1 |
| Skipped, project directory gone | 2 |
| Skipped, starts before the window | 3 |
| In the store without a transcript | 5 |
| Replayed, unknown to the store | 4 |

Transcript rows skipped: 2 damaged, 7 of an unknown kind.

## Before values

| Question | Old build and store |
|---|---|
| Does recall stay silent when it should? | recorded pairs by first event: SessionStart 37 not applicable, 21 used of 59 judged; UserPromptSubmit 4 not applicable, 4 used of 9 judged; PreToolUse 16 not applicable, 11 used of 27 judged; PostToolUseFailure none judged |
| Does it speak when it should? | moments with a needed memory missing: 40.0% (12/30), 95% interval 24.6 to 57.7 |
| Do useful lines survive? | used pairs of the old build that the new build loses: SessionStart 3 of 21; UserPromptSubmit 0 of 4; PreToolUse 1 of 11; PostToolUseFailure 0 of 0 |
| Does the checkpoint lead to a lesson? | within 15 minutes, a new memory in any session: 29.7% (180/606) of the checkpoints in the store; a store or update in the same session: 26.0% (90/346) of the checkpoints with a transcript in the window |
| Are new memories well formed? | active memories created since 2026-11-27: 203, of them 57 with a cut abstract and 74 without questions; all active memories: 719, of them 123 with a cut abstract and 151 without questions |
| Is the backlog repaired? | all active memories: 719, of them 123 with a cut abstract and 151 without questions; not applicable pairs before tool calls that come from the 20 noisiest memories: 46.5% (771/1659) |

The noisiest memories before tool calls:

- \`01JAAAAAAAAAAAAAAAAAAAAAAA\`
- \`01JCCCCCCCCCCCCCCCCCCCCCCC\`

## Old build against new build

A line is one memory shown at one event. A repeat is a further line of a memory already shown in the session.

| Event | Lines, old | Lines, new | Repeats, old | Repeats, new | Repeats in a subagent, old | Repeats in a subagent, new |
|---|---|---|---|---|---|---|
| SessionStart | 100 | 70 | 20 | 5 | 0 | 0 |
| UserPromptSubmit | 9 | 11 | 0 | 1 | 0 | 0 |
| PreToolUse | 30 | 28 | 3 | 2 | 2 | 1 |
| PostToolUseFailure | 0 | 0 | 0 | 0 | 0 | 0 |

A pair is one memory in one session. It counts under the event that showed it first in the old build, or in the new build when the old one never showed it. Kept means both builds show it, lost or gone means only the old build does.

| Pairs | SessionStart | UserPromptSubmit | PreToolUse | PostToolUseFailure |
|---|---|---|---|---|
| Used, kept | 18 | 4 | 10 | 0 |
| Used, lost | 3 | 0 | 1 | 0 |
| Not applicable, kept | 12 | 4 | 8 | 0 |
| Not applicable, gone | 25 | 0 | 8 | 0 |
| Wrong, kept | 0 | 1 | 0 | 0 |
| Wrong, gone | 1 | 0 | 0 | 0 |
| No verdict, kept | 15 | 0 | 0 | 0 |
| No verdict, gone | 6 | 0 | 0 | 0 |
| Only in the new build, with a verdict | 0 | 0 | 5 | 0 |
| Only in the new build, no verdict | 0 | 1 | 3 | 0 |
| Kept, first shown at another event | 2 | 0 | 0 | 0 |

Used memories the new build loses:

| Event | Memory | Sessions | Muted |
|---|---|---|---|
| SessionStart | \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | 2 | yes (4) |
| SessionStart | \`01JBBBBBBBBBBBBBBBBBBBBBBB\` | 1 | no |
| PreToolUse | \`01JCCCCCCCCCCCCCCCCCCCCCCC\` | 1 | yes (3) |

Muted says whether the new build muted a trigger of that memory in the window, and how often.

A line that only one build shows counts under the event that showed it. Its verdict is the one the memory got in that session.

| Lines by their own event | Used | Not applicable | Wrong | No verdict |
|---|---|---|---|---|
| SessionStart, only in the new build | 1 | 0 | 0 | 5 |
| SessionStart, only in the old build | 6 | 25 | 5 | 0 |
| UserPromptSubmit, only in the new build | 0 | 0 | 0 | 2 |
| UserPromptSubmit, only in the old build | 0 | 0 | 0 | 0 |
| PreToolUse, only in the new build | 5 | 2 | 0 | 3 |
| PreToolUse, only in the old build | 1 | 8 | 0 | 3 |
| PostToolUseFailure, only in the new build | 0 | 0 | 0 | 0 |
| PostToolUseFailure, only in the old build | 0 | 0 | 0 | 0 |

| Events with a line | Replayed | Old | New | Not applicable of judged lines, old | Not applicable of judged lines, new |
|---|---|---|---|---|---|
| SessionStart | 60 | 55 | 50 | 53.3% (40/75) | 37.5% (15/40) |
| UserPromptSubmit | 300 | 8 | 9 | 44.4% (4/9) | 44.4% (4/9) |
| PreToolUse | 9000 | 25 | 22 | 55.6% (15/27) | 36.0% (9/25) |
| PostToolUseFailure | 80 | 0 | 0 | none judged | none judged |

| Start coverage | Old | New |
|---|---|---|
| User rules never shown at a session start | 44 of 68 | 41 of 68 |

| Muted triggers | Event | Sessions judged | Sessions used |
|---|---|---|---|
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | PreToolUse | 10 | 1 |
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | PreToolUse | 12 | 0 |
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | PreToolUse | 12 | 1 |
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | PostToolUseFailure | 11 | 0 |
| \`01JCCCCCCCCCCCCCCCCCCCCCCC\` | PreToolUse | 10 | 0 |

| Trigger check | New build |
|---|---|
| Stored anchors above 5 of 100 tool calls | 7 in 5 active memories, 1000 tool calls recorded |

Active memories with an anchor above the limit:

- \`01JAAAAAAAAAAAAAAAAAAAAAAA\`
- \`01JBBBBBBBBBBBBBBBBBBBBBBB\`
- \`01JCCCCCCCCCCCCCCCCCCCCCCC\`
- \`01JDDDDDDDDDDDDDDDDDDDDDDD\`
- \`01JEEEEEEEEEEEEEEEEEEEEEEE\`

| Rows kept by the schema change | Rows | Old columns unchanged |
|---|---|---|
| memories | 731 | yes |
| verdicts | 4102 | yes |
| injections | 9120 | no |
| recall events | 1205 | yes |

| The noisiest memories, old and new | Lines, old | Lines, new | Used, old | Used, new | Not applicable, old | Not applicable, new |
|---|---|---|---|---|---|---|
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | 12 | 4 | 2 | 1 | 9 | 0 |
| \`01JCCCCCCCCCCCCCCCCCCCCCCC\` | 6 | 5 | 1 | 3 | 4 | 2 |
| Total | 18 | 9 | 3 | 4 | 13 | 2 |

Their share of all not applicable lines before tool calls: 86.7% (13/15) in the old build, 22.2% (2/9) in the new build.

| Anchors of the noisiest memories, old build | Anchor | Event | Sessions judged | Sessions used |
|---|---|---|---|---|
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | 1 | PreToolUse | 9 | 2 |
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | 1 | PostToolUseFailure | 3 | 0 |
| \`01JAAAAAAAAAAAAAAAAAAAAAAA\` | 2 | PreToolUse | 5 | 0 |
| \`01JCCCCCCCCCCCCCCCCCCCCCCC\` | 1 | PreToolUse | 4 | 1 |

Anchor is the position in the stored list of the memory, starting at 1.

## Labelled moments

36 moments drawn, 9 of them silent in the old build. Passed over because there was no memory to offer: SessionStart 0; UserPromptSubmit 2; PreToolUse 7; PostToolUseFailure 1.

| Build | Moments with a needed memory missing | Needed memories shown | Needed memories missing | Moments missing something else | Labels without their event |
|---|---|---|---|---|---|
| Old | 40.0% (12/30), 95% interval 24.6 to 57.7 | 20 | 15 | 3 | 1 |
| New | 0.0% (0/30), 95% interval 0.0 to 11.4 | 35 | 0 | 3 | 1 |

| Paired | Only the old build | Only the new build | Reading |
|---|---|---|---|
| Labelled moments missed by one build only | 12 | 0 | 12 moments changed |

## How well the old build matches the past

Reproduced is the share of recorded lines that the old build shows again at the same event. Extra lines were shown by the old build only. Recorded lines not joined to a replayed event are outside the share, and the lines the old build shows at such an event count as extra.

| Event | Period | Reproduced | Extra | Not joined |
|---|---|---|---|---|
| SessionStart | from the window start | 90.0% (180/200) | 4 | 10 |
| SessionStart | from 2026-12-20 | 95.0% (95/100) | 1 | 2 |
| UserPromptSubmit | from the window start | 80.0% (40/50) | 6 | 12 |
| UserPromptSubmit | from 2026-12-20 | 90.0% (18/20) | 2 | 3 |
| PreToolUse | from the window start | 96.7% (870/900) | 30 | 5 |
| PreToolUse | from 2026-12-20 | 98.6% (570/578) | 8 | 1 |
| PostToolUseFailure | from the window start | no rate, no recorded line joined | 1 | 3 |
| PostToolUseFailure | from 2026-12-20 | no rate, no recorded line joined | 0 | 0 |

The store keeps its recall events since 2026-12-24T14:19:32.790Z. Replayed and recorded events are compared from there.

| Event | Replayed in the window | Replayed since then | Recorded since then | Failed, old | Failed, new |
|---|---|---|---|---|---|
| SessionStart | 60 | 17 | 17 | 0 | 0 |
| UserPromptSubmit | 300 | 190 | 195 | 1 | 0 |
| PreToolUse | 9000 | 970 | 974 | 0 | 3 |
| PostToolUseFailure | 80 | 19 | 19 | 0 | 0 |

## Known limits

- Both builds match against today's texts and anchors. Earlier versions are overwritten in the store.
- The transcripts hold no session start after a compaction, so recall at that moment is not measured.
- A verdict is the agent's own opinion. Used is no proof of benefit, and showing less raises the used share by itself.
- A line only the new build shows has no verdict of its own. A verdict on such a pair was given to a showing in the real session.
- Counts are comparable within this report only.
- Calls saved by the newer checkpoint are not in the store copy.
`;

describe("renderReport", () => {
  it("renders fixed input to exact text", () => {
    expect(renderReport(FULL)).toBe(FULL_TEXT);
  });

  it("answers every question of the brief with a reason where the value is missing", () => {
    const text = renderReport(EMPTY);

    expect(text).toContain(`| Question | Old build and store |
|---|---|
| Does recall stay silent when it should? | not measured, no verdicts |
| Does it speak when it should? | not measured, no labels |
| Do useful lines survive? | not measured, no used pair in the old build |
| Does the checkpoint lead to a lesson? | not measured, no checkpoint in the store |
| Are new memories well formed? | not measured, no active memory created since 2026-11-27 |
| Is the backlog repaired? | not measured, no active memory; not measured, no pair judged not applicable before a tool call |
`);
    expect(text).toContain("The noisiest memories before tool calls: none.");
    expect(text).toContain("Used memories the new build loses: none.");
    expect(text).toContain("| Old | not measured, no labels | 0 | 0 | 0 | 0 |");
    expect(text).toContain("The store keeps no recall events to compare with.");
    expect(text).toContain(
      "| SessionStart | from the window start | no rate, no recorded line joined | 0 | 0 |",
    );
  });

  it("names the missing half when only transcripts lack a checkpoint", () => {
    const text = renderReport({
      ...FULL,
      measures: { ...FULL.measures, checkpointsInTranscripts: { checkpoints: 0, followed: 0 } },
    });

    expect(text).toContain(
      "29.7% (180/606) of the checkpoints in the store; a store or update in the same session: not measured, no checkpoint with a transcript in the window |",
    );
  });

  it("calls 5 changed moments no evidence and 6 a change", () => {
    const pairedRow = (onlyOld: number, onlyNew: number) =>
      renderReport({
        ...FULL,
        labels: {
          ...FULL.labels,
          old: { ...FULL.labels.old, missedKeys: momentKeys(1, onlyOld) },
          new: { ...FULL.labels.new, missedKeys: momentKeys(20, onlyNew) },
        },
      })
        .split("\n")
        .find((row) => row.startsWith("| Labelled moments missed by one build only |"));

    expect([pairedRow(3, 2), pairedRow(3, 3)]).toEqual([
      "| Labelled moments missed by one build only | 3 | 2 | no evidence, 5 moments changed, at least 6 needed |",
      "| Labelled moments missed by one build only | 3 | 3 | 6 moments changed |",
    ]);
  });

  it("gives a reason where the new values are missing", () => {
    const text = renderReport(EMPTY);

    expect(text).toContain(
      "| Labelled moments missed by one build only | 0 | 0 | not measured, no labels |",
    );
    expect(text).toContain(
      "| User rules never shown at a session start | not measured, no user rule older than the window | not measured, no user rule older than the window |",
    );
    expect(text).toContain("| SessionStart | 0 | 0 | 0 | none judged | none judged |");
  });

  it("says so when no repair ran and no noisy memory is known", () => {
    const text = renderReport(EMPTY);

    expect(text).toContain(
      "| Repairs applied | none given |\n| Repairs not in the store copy | none given |",
    );
    expect(text).toContain(`The noisiest memories, old and new: none.

Anchors of the noisiest memories: not measured, the old build stores no matched anchor.

## Labelled moments`);
    expect(text).not.toContain("Their share of all not applicable lines");
    expect(text).not.toContain(BROAD_TITLE);
  });

  it("says so when no session judged an anchor of the noisiest memories", () => {
    expect(renderReport({ ...FULL, anchors: [] })).toContain(
      "Anchors of the noisiest memories: no session judged.\n\n## Labelled moments",
    );
  });

  it("says so when the new build mutes nothing by design", () => {
    const text = renderReport({ ...FULL, triggers: undefined });

    expect(text).toContain(`| \`${THIRD_ID}\` | 1 | not measured |`);
    expect(text).toContain("Muted triggers: not measured, the new build mutes nothing.");
    expect(text).toContain(
      "| Stored anchors above 5 of 100 tool calls | not measured, the new build counts none |",
    );
  });

  it("says so when no trigger is muted at the end", () => {
    const text = renderReport({ ...FULL, triggers: { ...FULL_TRIGGERS, muted: [] } });

    expect(text).toContain("Muted triggers at the end of the window: none.");
  });

  it.each([
    { calls: 999, value: "not measured, fewer than 1000 tool calls recorded", listed: false },
    { calls: 1000, value: "7 in 5 active memories, 1000 tool calls recorded", listed: true },
  ])("judges anchors at $calls calls as the plugin does", ({ calls, value, listed }) => {
    const broad = { ...FULL_TRIGGERS.broad, calls };
    const everyCall = { calls, matches: new Map([["git", calls]]) };

    const text = renderReport({ ...FULL, triggers: { ...FULL_TRIGGERS, broad } });

    expect(text).toContain(`| Stored anchors above 5 of 100 tool calls | ${value} |`);
    expect(text.includes(BROAD_TITLE)).toBe(listed);
    expect(broadAnchorFaults(["git"], everyCall)).toHaveLength(listed ? 1 : 0);
  });

  it("does not depend on the order of its input", () => {
    const shuffled: ReportInput = {
      ...FULL,
      triggers: {
        ...FULL_TRIGGERS,
        muted: FULL_TRIGGERS.muted.toReversed(),
        broad: { ...FULL_TRIGGERS.broad, memories: FULL_TRIGGERS.broad.memories.toReversed() },
      },
      noise: { ...FULL_NOISE, memories: FULL_NOISE.memories.toReversed() },
      anchors: FULL_ANCHORS.toReversed(),
      sessions: {
        ...FULL.sessions,
        skipped: {
          "project directory gone": 2,
          "starts before the window": 3,
          "no main transcript": 1,
        },
      },
      events: { ...FULL.events, counts: FULL.events.counts.toReversed() },
      matchRates: FULL.matchRates.toReversed(),
      comparisons: FULL.comparisons
        .toReversed()
        .map((item) => ({ ...item, lostUsed: item.lostUsed.toReversed() })),
      measures: {
        ...FULL.measures,
        firstEvents: FULL.measures.firstEvents.toReversed(),
        toolCallNoise: {
          ...FULL.measures.toolCallNoise,
          noisiest: FULL.measures.toolCallNoise.noisiest.toReversed(),
        },
      },
    };

    expect(renderReport(shuffled)).toBe(FULL_TEXT);
  });
});
