import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import {
  type EventComparison,
  type LineVerdicts,
  MATCH_PERIODS,
  type MatchRate,
  type NoiseEffect,
  type NoiseLines,
  type PairBucket,
} from "./compare";
import { CHANGED_MOMENTS_MIN, changedMoments } from "./labels";
import {
  type CheckpointCount,
  type FirstEventVerdicts,
  type FormCount,
  LESSON_WINDOW_MINUTES,
  NOISIEST_MEMORIES,
  type NoiseCount,
  type StoreMeasures,
} from "./measures";
import type { LabelScore, ReplayWindow, SkipReason, TranscriptStats } from "./model";
import type { RepairCount } from "./repairs";
import type { AnchorEvidence, KeptRows, MutedTrigger, TriggerSummary } from "./triggers";

export interface EventCount {
  readonly event: RecallEventName;
  readonly replayed: number;
  readonly replayedSinceKept: number;
  readonly recordedSinceKept: number;
}

export interface ReportInput {
  readonly input: {
    readonly storeSha256: string;
    readonly digest: string;
    readonly oldArm: string;
    readonly newArm: string;
    readonly window: ReplayWindow;
  };
  readonly repairs: RepairCount | undefined;
  readonly sessions: {
    readonly replayed: number;
    readonly skipped: Readonly<Record<SkipReason, number>>;
    readonly withoutTranscript: number;
    readonly unknownToStore: number;
  };
  readonly events: {
    readonly keptSince: string | undefined;
    readonly counts: readonly EventCount[];
  };
  readonly matchRates: readonly MatchRate[];
  readonly comparisons: readonly EventComparison[];
  readonly startCoverage: {
    readonly rules: number;
    readonly neverShownOld: number;
    readonly neverShownNew: number;
  };
  readonly labels: {
    readonly moments: number;
    readonly silent: number;
    readonly passedOver: Readonly<Record<RecallEventName, number>>;
    readonly old: LabelScore;
    readonly new: LabelScore;
  };
  readonly measures: StoreMeasures;
  readonly transcripts: TranscriptStats;
  readonly failed: {
    readonly old: Readonly<Record<RecallEventName, number>>;
    readonly new: Readonly<Record<RecallEventName, number>>;
  };
  readonly triggers: TriggerSummary | undefined;
  readonly keptRows: readonly KeptRows[];
  readonly noise: NoiseEffect;
  readonly anchors: readonly AnchorEvidence[] | undefined;
}

type Cell = string | number;

const PAIR_ROWS: readonly (readonly [string, PairBucket | "moved"])[] = [
  ["Used, kept", "usedKept"],
  ["Used, lost", "usedLost"],
  ["Not applicable, kept", "notApplicableKept"],
  ["Not applicable, gone", "notApplicableGone"],
  ["Wrong, kept", "wrongKept"],
  ["Wrong, gone", "wrongGone"],
  ["No verdict, kept", "unjudgedKept"],
  ["No verdict, gone", "unjudgedGone"],
  ["Only in the new build, with a verdict", "newJudged"],
  ["Only in the new build, no verdict", "newUnjudged"],
  ["Kept, first shown at another event", "moved"],
];

const TOOL_CALLS_MIN = 1000;
const NO_REPAIRS = "none given";

const KNOWN_LIMITS = [
  "Both builds match against today's texts and anchors. Earlier versions are overwritten in the store.",
  "The transcripts hold no session start after a compaction, so recall at that moment is not measured.",
  "A verdict is the agent's own opinion. Used is no proof of benefit, and showing less raises the used share by itself.",
  "A line only the new build shows has no verdict of its own. A verdict on such a pair was given to a showing in the real session.",
  "Counts are comparable within this report only.",
  "Calls saved by the newer checkpoint are not in the store copy.",
];

export function table(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const line = (cells: readonly Cell[]) => `| ${cells.join(" | ")} |`;
  return [line(header), `|${"---|".repeat(header.length)}`, ...rows.map(line)].join("\n");
}

function bullets(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

export function code(value: string): string {
  return `\`${value}\``;
}

function notMeasured(reason: string): string {
  return `not measured, ${reason}`;
}

function percent(share: number): string {
  return (share * 100).toFixed(1);
}

function shareOf(part: number, whole: number): string {
  return `${percent(part / whole)}% (${part}/${whole})`;
}

function judgedShare(part: number, judged: number): string {
  return judged === 0 ? "none judged" : shareOf(part, judged);
}

function inEventOrder<Row extends { readonly event: RecallEventName }>(
  rows: readonly Row[],
): Row[] {
  return RECALL_EVENT_NAMES.flatMap((event) => rows.filter((row) => row.event === event));
}

interface OfMemory {
  readonly memoryId: string;
}

function byId(one: OfMemory, other: OfMemory): number {
  if (one.memoryId === other.memoryId) {
    return 0;
  }
  return one.memoryId < other.memoryId ? -1 : 1;
}

function byEvent(
  one: { readonly event: RecallEventName },
  other: { readonly event: RecallEventName },
): number {
  return RECALL_EVENT_NAMES.indexOf(one.event) - RECALL_EVENT_NAMES.indexOf(other.event);
}

function perEvent(counts: Readonly<Record<RecallEventName, number>>): string {
  return RECALL_EVENT_NAMES.map((event) => `${event} ${counts[event]}`).join("; ");
}

function inputSection({ input, repairs, sessions, transcripts }: ReportInput): string[] {
  const skipped = Object.entries(sessions.skipped)
    .map(([reason, count]): [string, number] => [`Skipped, ${reason}`, count])
    .sort(([one], [other]) => (one < other ? -1 : 1));
  return [
    "## Input",
    table(
      ["Input", "Value"],
      [
        ["Store, sha256", code(input.storeSha256)],
        ["Digest of the replayed input", code(input.digest)],
        ["Old build", code(input.oldArm)],
        ["New build", code(input.newArm)],
        ["Window", `${input.window.from} to ${input.window.to}`],
        ["Repairs applied", repairs?.applied ?? NO_REPAIRS],
        ["Repairs not in the store copy", repairs?.notInStore ?? NO_REPAIRS],
      ],
    ),
    table(
      ["Sessions", "Count"],
      [
        ["Replayed", sessions.replayed],
        ...skipped,
        ["In the store without a transcript", sessions.withoutTranscript],
        ["Replayed, unknown to the store", sessions.unknownToStore],
      ],
    ),
    `Transcript rows skipped: ${transcripts.damagedRows} damaged, ${transcripts.unknownRows} of an unknown kind.`,
  ];
}

function silenceValue(firstEvents: readonly FirstEventVerdicts[]): string {
  const judgedOf = (row: FirstEventVerdicts) => row.used + row.notApplicable + row.wrong;
  if (firstEvents.every((row) => judgedOf(row) === 0)) {
    return notMeasured("no verdicts");
  }
  const values = inEventOrder(firstEvents).map((row) =>
    judgedOf(row) === 0
      ? `${row.event} none judged`
      : `${row.event} ${row.notApplicable} not applicable, ${row.used} used of ${judgedOf(row)} judged`,
  );
  return `recorded pairs by first event: ${values.join("; ")}`;
}

function missedShare({ judged, missed, interval }: LabelScore): string {
  if (judged === 0 || interval === undefined) {
    return notMeasured("no labels");
  }
  const [low, high] = interval;
  return `${shareOf(missed, judged)}, 95% interval ${percent(low)} to ${percent(high)}`;
}

function speakingValue(old: LabelScore): string {
  return old.judged === 0
    ? missedShare(old)
    : `moments with a needed memory missing: ${missedShare(old)}`;
}

function survivalValue(comparisons: readonly EventComparison[]): string {
  const usedIn = (row: EventComparison) => row.usedKept + row.usedLost;
  if (comparisons.every((row) => usedIn(row) === 0)) {
    return notMeasured("no used pair in the old build");
  }
  const values = inEventOrder(comparisons).map(
    (row) => `${row.event} ${row.usedLost} of ${usedIn(row)}`,
  );
  return `used pairs of the old build that the new build loses: ${values.join("; ")}`;
}

function followedShare({ checkpoints, followed }: CheckpointCount, scope: string): string {
  return checkpoints === 0
    ? notMeasured(`no checkpoint ${scope}`)
    : `${shareOf(followed, checkpoints)} of the checkpoints ${scope}`;
}

function lessonValue({ checkpointsInStore, checkpointsInTranscripts }: StoreMeasures): string {
  const inAnySession = followedShare(checkpointsInStore, "in the store");
  if (checkpointsInStore.checkpoints === 0) {
    return inAnySession;
  }
  const inSameSession = followedShare(checkpointsInTranscripts, "with a transcript in the window");
  return `within ${LESSON_WINDOW_MINUTES} minutes, a new memory in any session: ${inAnySession}; a store or update in the same session: ${inSameSession}`;
}

function formOf({ memories, cutAbstract, withoutQuestions }: FormCount): string {
  return `${memories}, of them ${cutAbstract} with a cut abstract and ${withoutQuestions} without questions`;
}

function activeForm(active: FormCount): string {
  return active.memories === 0
    ? notMeasured("no active memory")
    : `all active memories: ${formOf(active)}`;
}

function newMemoryValue({ newMemories, activeMemories, newSince }: StoreMeasures): string {
  const since = newSince.slice(0, "YYYY-MM-DD".length);
  return newMemories.memories === 0
    ? notMeasured(`no active memory created since ${since}`)
    : `active memories created since ${since}: ${formOf(newMemories)}; ${activeForm(activeMemories)}`;
}

function noiseShare({ fromNoisiest, notApplicable }: NoiseCount): string {
  return notApplicable === 0
    ? notMeasured("no pair judged not applicable before a tool call")
    : `not applicable pairs before tool calls that come from the ${NOISIEST_MEMORIES} noisiest memories: ${shareOf(fromNoisiest, notApplicable)}`;
}

function beforeSection({ comparisons, labels, measures }: ReportInput): string[] {
  const noisiest = [...measures.toolCallNoise.noisiest].sort().map(code);
  const noisiestTitle = "The noisiest memories before tool calls:";
  return [
    "## Before values",
    table(
      ["Question", "Old build and store"],
      [
        ["Does recall stay silent when it should?", silenceValue(measures.firstEvents)],
        ["Does it speak when it should?", speakingValue(labels.old)],
        ["Do useful lines survive?", survivalValue(comparisons)],
        ["Does the checkpoint lead to a lesson?", lessonValue(measures)],
        ["Are new memories well formed?", newMemoryValue(measures)],
        [
          "Is the backlog repaired?",
          `${activeForm(measures.activeMemories)}; ${noiseShare(measures.toolCallNoise)}`,
        ],
      ],
    ),
    ...(noisiest.length === 0 ? [`${noisiestTitle} none.`] : [noisiestTitle, bullets(noisiest)]),
  ];
}

function ownEventTable(ordered: readonly EventComparison[]): string {
  const verdictCells = ({ used, notApplicable, wrong, unjudged }: LineVerdicts): Cell[] => [
    used,
    notApplicable,
    wrong,
    unjudged,
  ];
  return table(
    ["Lines by their own event", "Used", "Not applicable", "Wrong", "No verdict"],
    ordered.flatMap(({ event, added, removed }) => [
      [`${event}, only in the new build`, ...verdictCells(added)],
      [`${event}, only in the old build`, ...verdictCells(removed)],
    ]),
  );
}

function notApplicableShare({ used, notApplicable, wrong }: LineVerdicts): string {
  return judgedShare(notApplicable, used + notApplicable + wrong);
}

function eventsWithLineTable(
  ordered: readonly EventComparison[],
  counts: readonly EventCount[],
): string {
  return table(
    [
      "Events with a line",
      "Replayed",
      "Old",
      "New",
      "Not applicable of judged lines, old",
      "Not applicable of judged lines, new",
    ],
    ordered.flatMap((row) =>
      counts
        .filter(({ event }) => event === row.event)
        .map(({ replayed }) => [
          row.event,
          replayed,
          row.old.events,
          row.new.events,
          notApplicableShare(row.old.verdicts),
          notApplicableShare(row.new.verdicts),
        ]),
    ),
  );
}

function startCoverageTable({
  rules,
  neverShownOld,
  neverShownNew,
}: ReportInput["startCoverage"]): string {
  const neverShown = (count: number) =>
    rules === 0 ? notMeasured("no user rule older than the window") : `${count} of ${rules}`;
  return table(
    ["Start coverage", "Old", "New"],
    [
      [
        "User rules never shown at a session start",
        neverShown(neverShownOld),
        neverShown(neverShownNew),
      ],
    ],
  );
}

function mutedCell(triggers: TriggerSummary | undefined, memoryId: string): string {
  if (triggers === undefined) {
    return "not measured";
  }
  const mutes = triggers.mutesMade.get(memoryId);
  return mutes === undefined ? "no" : `yes (${mutes})`;
}

function byIdEventAndSessions(one: MutedTrigger, other: MutedTrigger): number {
  return (
    byId(one, other) ||
    byEvent(one, other) ||
    one.judgedSessions - other.judgedSessions ||
    one.usedSessions - other.usedSessions
  );
}

function byIdPositionAndEvent(one: AnchorEvidence, other: AnchorEvidence): number {
  return byId(one, other) || one.position - other.position || byEvent(one, other);
}

function mutedBlock(triggers: TriggerSummary | undefined): string {
  if (triggers === undefined) {
    return `Muted triggers: ${notMeasured("the new build mutes nothing")}.`;
  }
  if (triggers.muted.length === 0) {
    return "Muted triggers at the end of the window: none.";
  }
  return table(
    ["Muted triggers", "Event", "Sessions judged", "Sessions used"],
    [...triggers.muted]
      .sort(byIdEventAndSessions)
      .map(({ memoryId, event, judgedSessions, usedSessions }) => [
        code(memoryId),
        event,
        judgedSessions,
        usedSessions,
      ]),
  );
}

function broadAnchorsValue(triggers: TriggerSummary | undefined): string {
  if (triggers === undefined) {
    return notMeasured("the new build counts none");
  }
  const { calls, anchors, memories } = triggers.broad;
  return calls < TOOL_CALLS_MIN
    ? notMeasured(`fewer than ${TOOL_CALLS_MIN} tool calls recorded`)
    : `${anchors} in ${memories.length} active memories, ${calls} tool calls recorded`;
}

function broadMemoriesBlock(triggers: TriggerSummary | undefined): string[] {
  if (
    triggers === undefined ||
    triggers.broad.calls < TOOL_CALLS_MIN ||
    triggers.broad.memories.length === 0
  ) {
    return [];
  }
  return [
    "Active memories with an anchor above the limit:",
    bullets(triggers.broad.memories.toSorted().map(code)),
  ];
}

function totalOf(perMemory: readonly NoiseLines[]): NoiseLines {
  return perMemory.reduce((total, { lines, used, notApplicable }) => ({
    lines: total.lines + lines,
    used: total.used + used,
    notApplicable: total.notApplicable + notApplicable,
  }));
}

function noiseBlocks({ memories, notApplicable }: NoiseEffect): string[] {
  const title = "The noisiest memories, old and new";
  if (memories.length === 0) {
    return [`${title}: none.`];
  }
  const noiseCells = (old: NoiseLines, fresh: NoiseLines): Cell[] => [
    old.lines,
    fresh.lines,
    old.used,
    fresh.used,
    old.notApplicable,
    fresh.notApplicable,
  ];
  const oldTotal = totalOf(memories.map((memory) => memory.old));
  const newTotal = totalOf(memories.map((memory) => memory.new));
  const oldShare = judgedShare(oldTotal.notApplicable, notApplicable.old);
  const newShare = judgedShare(newTotal.notApplicable, notApplicable.new);
  return [
    table(
      [
        title,
        "Lines, old",
        "Lines, new",
        "Used, old",
        "Used, new",
        "Not applicable, old",
        "Not applicable, new",
      ],
      [
        ...memories
          .toSorted(byId)
          .map((memory) => [code(memory.memoryId), ...noiseCells(memory.old, memory.new)]),
        ["Total", ...noiseCells(oldTotal, newTotal)],
      ],
    ),
    `Their share of all not applicable lines before tool calls: ${oldShare} in the old build, ${newShare} in the new build.`,
  ];
}

function anchorBlocks(anchors: ReportInput["anchors"]): string[] {
  const title = "Anchors of the noisiest memories";
  if (anchors === undefined) {
    return [`${title}: ${notMeasured("the old build stores no matched anchor")}.`];
  }
  if (anchors.length === 0) {
    return [`${title}: no session judged.`];
  }
  return [
    table(
      [`${title}, old build`, "Anchor", "Event", "Sessions judged", "Sessions used"],
      anchors
        .toSorted(byIdPositionAndEvent)
        .map(({ memoryId, position, event, judgedSessions, usedSessions }) => [
          code(memoryId),
          position,
          event,
          judgedSessions,
          usedSessions,
        ]),
    ),
    "Anchor is the position in the stored list of the memory, starting at 1.",
  ];
}

function keptRowsTable(keptRows: readonly KeptRows[]): string {
  return table(
    ["Rows kept by the schema change", "Rows", "Old columns unchanged"],
    keptRows.map(({ table: name, rows, unchanged }) => [
      name.replaceAll("_", " "),
      rows,
      unchanged ? "yes" : "no",
    ]),
  );
}

function comparisonSection(input: ReportInput): string[] {
  const { comparisons, events, startCoverage, triggers, keptRows, noise, anchors } = input;
  const ordered = inEventOrder(comparisons);
  const lost = ordered.flatMap(({ event, lostUsed }) =>
    lostUsed
      .toSorted(byId)
      .map(({ memoryId, sessions }): Cell[] => [
        event,
        code(memoryId),
        sessions,
        mutedCell(triggers, memoryId),
      ]),
  );
  const lostTitle = "Used memories the new build loses:";
  return [
    "## Old build against new build",
    "A line is one memory shown at one event. A repeat is a further line of a memory already shown in the session.",
    table(
      [
        "Event",
        "Lines, old",
        "Lines, new",
        "Repeats, old",
        "Repeats, new",
        "Repeats in a subagent, old",
        "Repeats in a subagent, new",
      ],
      ordered.map((row) => [
        row.event,
        row.old.lines,
        row.new.lines,
        row.old.repeats,
        row.new.repeats,
        row.old.repeatsInSubagent,
        row.new.repeatsInSubagent,
      ]),
    ),
    "A pair is one memory in one session. It counts under the event that showed it first in the old build, or in the new build when the old one never showed it. Kept means both builds show it, lost or gone means only the old build does.",
    table(
      ["Pairs", ...ordered.map((row) => row.event)],
      PAIR_ROWS.map(([label, count]) => [label, ...ordered.map((row) => row[count])]),
    ),
    ...(lost.length === 0
      ? [`${lostTitle} none.`]
      : [
          lostTitle,
          table(["Event", "Memory", "Sessions", "Muted"], lost),
          "Muted says whether the new build muted a trigger of that memory in the window, and how often.",
        ]),
    "A line that only one build shows counts under the event that showed it. Its verdict is the one the memory got in that session.",
    ownEventTable(ordered),
    eventsWithLineTable(ordered, events.counts),
    startCoverageTable(startCoverage),
    mutedBlock(triggers),
    table(
      ["Trigger check", "New build"],
      [["Stored anchors above 5 of 100 tool calls", broadAnchorsValue(triggers)]],
    ),
    ...broadMemoriesBlock(triggers),
    keptRowsTable(keptRows),
    ...noiseBlocks(noise),
    ...anchorBlocks(anchors),
  ];
}

function changeReading(old: LabelScore, fresh: LabelScore, changed: number): string {
  if (old.judged === 0 || fresh.judged === 0) {
    return notMeasured("no labels");
  }
  return changed < CHANGED_MOMENTS_MIN
    ? `no evidence, ${changed} moments changed, at least ${CHANGED_MOMENTS_MIN} needed`
    : `${changed} moments changed`;
}

function pairedTable({ old, new: fresh }: ReportInput["labels"]): string {
  const { onlyOld, onlyNew } = changedMoments(old, fresh);
  return table(
    ["Paired", "Only the old build", "Only the new build", "Reading"],
    [
      [
        "Labelled moments missed by one build only",
        onlyOld,
        onlyNew,
        changeReading(old, fresh, onlyOld + onlyNew),
      ],
    ],
  );
}

function labelSection({ labels }: ReportInput): string[] {
  const scoreRow = (build: string, score: LabelScore): Cell[] => [
    build,
    missedShare(score),
    score.neededShown,
    score.neededMissing,
    score.somethingMissing,
    score.eventGone,
  ];
  return [
    "## Labelled moments",
    `${labels.moments} moments drawn, ${labels.silent} of them silent in the old build. Passed over because there was no memory to offer: ${perEvent(labels.passedOver)}.`,
    table(
      [
        "Build",
        "Moments with a needed memory missing",
        "Needed memories shown",
        "Needed memories missing",
        "Moments missing something else",
        "Labels without their event",
      ],
      [scoreRow("Old", labels.old), scoreRow("New", labels.new)],
    ),
    pairedTable(labels),
  ];
}

function matchSection({ matchRates, events, failed }: ReportInput): string[] {
  const rates = inEventOrder(
    MATCH_PERIODS.flatMap(({ period }) => matchRates.filter((rate) => rate.period === period)),
  );
  return [
    "## How well the old build matches the past",
    "Reproduced is the share of recorded lines that the old build shows again at the same event. Extra lines were shown by the old build only. Recorded lines not joined to a replayed event are outside the share, and the lines the old build shows at such an event count as extra.",
    table(
      ["Event", "Period", "Reproduced", "Extra", "Not joined"],
      rates.map((rate) => [
        rate.event,
        rate.period,
        rate.recorded === 0
          ? "no rate, no recorded line joined"
          : shareOf(rate.reproduced, rate.recorded),
        rate.extra,
        rate.notJoined,
      ]),
    ),
    events.keptSince === undefined
      ? "The store keeps no recall events to compare with."
      : `The store keeps its recall events since ${events.keptSince}. Replayed and recorded events are compared from there.`,
    table(
      [
        "Event",
        "Replayed in the window",
        "Replayed since then",
        "Recorded since then",
        "Failed, old",
        "Failed, new",
      ],
      inEventOrder(events.counts).map((row) => [
        row.event,
        row.replayed,
        row.replayedSinceKept,
        row.recordedSinceKept,
        failed.old[row.event],
        failed.new[row.event],
      ]),
    ),
  ];
}

export function renderReport(input: ReportInput): string {
  const blocks = [
    "# Replay of past recall",
    "Past Claude Code sessions, replayed through an old and a new build of the plugin.",
    ...inputSection(input),
    ...beforeSection(input),
    ...comparisonSection(input),
    ...labelSection(input),
    ...matchSection(input),
    "## Known limits",
    bullets(KNOWN_LIMITS),
  ];
  return `${blocks.join("\n\n")}\n`;
}
