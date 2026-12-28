import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import type { FeedbackVerdict } from "../../../src/lifecycle";
import type { ArmLine, RecordedLine, ReplayEvent } from "./model";

export interface PairVerdict {
  readonly sessionId: string;
  readonly memoryId: string;
  readonly verdict: FeedbackVerdict;
}

const PAIR_BUCKETS = [
  "usedKept",
  "usedLost",
  "notApplicableKept",
  "notApplicableGone",
  "wrongKept",
  "wrongGone",
  "unjudgedKept",
  "unjudgedGone",
  "newJudged",
  "newUnjudged",
] as const;

export type PairBucket = (typeof PAIR_BUCKETS)[number];

export interface LineVerdicts {
  readonly used: number;
  readonly notApplicable: number;
  readonly wrong: number;
  readonly unjudged: number;
}

export interface ArmCount {
  readonly lines: number;
  readonly repeats: number;
  readonly events: number;
  readonly repeatsInSubagent: number;
  readonly verdicts: LineVerdicts;
}

export interface LostMemory {
  readonly memoryId: string;
  readonly sessions: number;
}

export interface EventComparison extends Readonly<Record<PairBucket, number>> {
  readonly event: RecallEventName;
  readonly old: ArmCount;
  readonly new: ArmCount;
  readonly added: LineVerdicts;
  readonly removed: LineVerdicts;
  readonly moved: number;
  readonly lostUsed: readonly LostMemory[];
}

export interface NoiseLines {
  readonly lines: number;
  readonly used: number;
  readonly notApplicable: number;
}

export interface NoisyMemory {
  readonly memoryId: string;
  readonly old: NoiseLines;
  readonly new: NoiseLines;
}

export interface NoiseEffect {
  readonly memories: readonly NoisyMemory[];
  readonly notApplicable: { readonly old: number; readonly new: number };
}

export const MATCH_PERIODS = [
  { period: "from the window start", from: "" },
  { period: "from 2026-12-20", from: "2026-12-20T00:00:00.000Z" },
] as const;

export type MatchPeriod = (typeof MATCH_PERIODS)[number]["period"];

export interface MatchRate {
  readonly event: RecallEventName;
  readonly period: MatchPeriod;
  readonly recorded: number;
  readonly reproduced: number;
  readonly extra: number;
  readonly notJoined: number;
}

interface PairKey {
  readonly sessionId: string;
  readonly memoryId: string;
}

interface JudgedPair {
  readonly event: RecallEventName;
  readonly memoryId: string;
  readonly bucket: PairBucket;
  readonly moved: boolean;
}

type VerdictOfPair = ReadonlyMap<string, FeedbackVerdict>;

type ShownBy = "both" | "old" | "new";

const BUCKET_OF: Readonly<
  Record<FeedbackVerdict | "unjudged", Readonly<Record<ShownBy, PairBucket>>>
> = {
  used: { both: "usedKept", old: "usedLost", new: "newJudged" },
  not_applicable: { both: "notApplicableKept", old: "notApplicableGone", new: "newJudged" },
  wrong: { both: "wrongKept", old: "wrongGone", new: "newJudged" },
  unjudged: { both: "unjudgedKept", old: "unjudgedGone", new: "newUnjudged" },
};

function pairKey({ sessionId, memoryId }: PairKey): string {
  return `${sessionId}|${memoryId}`;
}

function verdictsByPair(verdicts: readonly PairVerdict[]): VerdictOfPair {
  return new Map(verdicts.map((judged) => [pairKey(judged), judged.verdict]));
}

function toolCallLines(lines: readonly ArmLine[]): ArmLine[] {
  return lines.filter(({ event }) => event === "PreToolUse");
}

function isEarlier(line: ArmLine, other: ArmLine): boolean {
  return line.at === other.at ? line.key < other.key : line.at < other.at;
}

function firstLines(lines: readonly ArmLine[]): ReadonlyMap<string, ArmLine> {
  const first = new Map<string, ArmLine>();
  for (const line of lines) {
    const pair = pairKey(line);
    const known = first.get(pair);
    if (known === undefined || isEarlier(line, known)) {
      first.set(pair, line);
    }
  }
  return first;
}

function judgedPairs(
  oldFirst: ReadonlyMap<string, ArmLine>,
  newFirst: ReadonlyMap<string, ArmLine>,
  verdictOf: VerdictOfPair,
): JudgedPair[] {
  const homeLines = new Map([...newFirst, ...oldFirst]);
  return [...homeLines].map(([pair, home]) => {
    const oldLine = oldFirst.get(pair);
    const newLine = newFirst.get(pair);
    return {
      event: home.event,
      memoryId: home.memoryId,
      bucket: BUCKET_OF[verdictOf.get(pair) ?? "unjudged"][shownBy(oldLine, newLine)],
      moved: oldLine !== undefined && newLine !== undefined && oldLine.key !== newLine.key,
    };
  });
}

function shownBy(oldLine: ArmLine | undefined, newLine: ArmLine | undefined): ShownBy {
  if (oldLine === undefined) {
    return "new";
  }
  return newLine === undefined ? "old" : "both";
}

function lineVerdicts(lines: readonly ArmLine[], verdictOf: VerdictOfPair): LineVerdicts {
  const counts = { used: 0, not_applicable: 0, wrong: 0, unjudged: 0 };
  for (const line of lines) {
    counts[verdictOf.get(pairKey(line)) ?? "unjudged"] += 1;
  }
  const { not_applicable: notApplicable, ...others } = counts;
  return { ...others, notApplicable };
}

function armCount(
  ofEvent: readonly ArmLine[],
  first: ReadonlyMap<string, ArmLine>,
  verdictOf: VerdictOfPair,
  subagentEvents: ReadonlySet<string>,
): ArmCount {
  const repeats = ofEvent.filter((line) => first.get(pairKey(line)) !== line);
  return {
    lines: ofEvent.length,
    repeats: repeats.length,
    events: new Set(ofEvent.map(({ key }) => key)).size,
    repeatsInSubagent: repeats.filter(({ key }) => subagentEvents.has(key)).length,
    verdicts: lineVerdicts(ofEvent, verdictOf),
  };
}

function shownKeys(lines: readonly ArmLine[]): ReadonlySet<string> {
  return new Set(lines.map(({ key, memoryId }) => shownAt(key, memoryId)));
}

function linesMissingFrom(shown: ReadonlySet<string>, lines: readonly ArmLine[]): ArmLine[] {
  return lines.filter(({ key, memoryId }) => !shown.has(shownAt(key, memoryId)));
}

function bucketCounts(pairs: readonly JudgedPair[]): Record<PairBucket, number> {
  const counts = Object.fromEntries(PAIR_BUCKETS.map((bucket) => [bucket, 0])) as Record<
    PairBucket,
    number
  >;
  for (const { bucket } of pairs) {
    counts[bucket] += 1;
  }
  return counts;
}

function lostMemories(pairs: readonly JudgedPair[]): LostMemory[] {
  const sessionsOf = new Map<string, number>();
  for (const { bucket, memoryId } of pairs) {
    if (bucket === "usedLost") {
      sessionsOf.set(memoryId, (sessionsOf.get(memoryId) ?? 0) + 1);
    }
  }
  return [...sessionsOf.keys()]
    .sort()
    .map((memoryId) => ({ memoryId, sessions: sessionsOf.get(memoryId) ?? 0 }));
}

export function comparePasses(
  old: readonly ArmLine[],
  next: readonly ArmLine[],
  verdicts: readonly PairVerdict[],
  subagentEvents: ReadonlySet<string>,
): EventComparison[] {
  const verdictOf = verdictsByPair(verdicts);
  const oldFirst = firstLines(old);
  const newFirst = firstLines(next);
  const oldShown = shownKeys(old);
  const newShown = shownKeys(next);
  const pairs = judgedPairs(oldFirst, newFirst, verdictOf);
  return RECALL_EVENT_NAMES.map((event) => {
    const pairsOfEvent = pairs.filter((pair) => pair.event === event);
    const oldLines = old.filter((line) => line.event === event);
    const newLines = next.filter((line) => line.event === event);
    return {
      event,
      old: armCount(oldLines, oldFirst, verdictOf, subagentEvents),
      new: armCount(newLines, newFirst, verdictOf, subagentEvents),
      added: lineVerdicts(linesMissingFrom(oldShown, newLines), verdictOf),
      removed: lineVerdicts(linesMissingFrom(newShown, oldLines), verdictOf),
      ...bucketCounts(pairsOfEvent),
      moved: pairsOfEvent.filter((pair) => pair.moved).length,
      lostUsed: lostMemories(pairsOfEvent),
    };
  });
}

export function noiseEffect(
  ids: readonly string[],
  oldLines: readonly ArmLine[],
  newLines: readonly ArmLine[],
  verdicts: readonly PairVerdict[],
): NoiseEffect {
  const verdictOf = verdictsByPair(verdicts);
  const oldToolLines = toolCallLines(oldLines);
  const newToolLines = toolCallLines(newLines);
  const noiseOf = (memoryId: string, lines: readonly ArmLine[]): NoiseLines => {
    const ofMemory = lines.filter((line) => line.memoryId === memoryId);
    const { used, notApplicable } = lineVerdicts(ofMemory, verdictOf);
    return { lines: ofMemory.length, used, notApplicable };
  };
  return {
    memories: ids.map((memoryId) => ({
      memoryId,
      old: noiseOf(memoryId, oldToolLines),
      new: noiseOf(memoryId, newToolLines),
    })),
    notApplicable: {
      old: lineVerdicts(oldToolLines, verdictOf).notApplicable,
      new: lineVerdicts(newToolLines, verdictOf).notApplicable,
    },
  };
}

export function neverShownAtStart(ruleIds: readonly string[], lines: readonly ArmLine[]): number {
  const shownAtStart = new Set(
    lines.filter(({ event }) => event === "SessionStart").map(({ memoryId }) => memoryId),
  );
  return ruleIds.filter((id) => !shownAtStart.has(id)).length;
}

function shownAt(eventKey: string, memoryId: string): string {
  return `${eventKey}|${memoryId}`;
}

export function matchRecorded(
  lines: readonly ArmLine[],
  recorded: readonly RecordedLine[],
  events: readonly ReplayEvent[],
  unknownToStore: ReadonlySet<string>,
): MatchRate[] {
  const replayedKeys = new Set(events.map((event) => event.key));
  const armLines = lines.filter((line) => !unknownToStore.has(line.sessionId));
  const armShown = new Set(armLines.map((line) => shownAt(line.key, line.memoryId)));
  const recordedLines = recorded
    .filter((line) => !unknownToStore.has(line.sessionId))
    .map(({ event, at, eventKey, memoryId }) => ({
      event,
      at,
      shown:
        eventKey !== undefined && replayedKeys.has(eventKey)
          ? shownAt(eventKey, memoryId)
          : undefined,
    }));
  const recordedShown = new Set(recordedLines.map((line) => line.shown));
  const extraLines = armLines.filter(
    (line) => !recordedShown.has(shownAt(line.key, line.memoryId)),
  );
  return RECALL_EVENT_NAMES.flatMap((event) =>
    MATCH_PERIODS.map(({ period, from }) => {
      const inPeriod = (line: { event: RecallEventName; at: string }) =>
        line.event === event && line.at >= from;
      const ofPeriod = recordedLines.filter(inPeriod);
      const joined = ofPeriod.flatMap((line) => (line.shown === undefined ? [] : [line.shown]));
      return {
        event,
        period,
        recorded: joined.length,
        reproduced: joined.filter((shown) => armShown.has(shown)).length,
        extra: extraLines.filter(inPeriod).length,
        notJoined: ofPeriod.length - joined.length,
      };
    }),
  );
}
