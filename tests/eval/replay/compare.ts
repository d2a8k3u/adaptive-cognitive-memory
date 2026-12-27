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

export interface ArmCount {
  readonly lines: number;
  readonly repeats: number;
}

export interface LostMemory {
  readonly memoryId: string;
  readonly sessions: number;
}

export interface EventComparison extends Readonly<Record<PairBucket, number>> {
  readonly event: RecallEventName;
  readonly old: ArmCount;
  readonly new: ArmCount;
  readonly moved: number;
  readonly lostUsed: readonly LostMemory[];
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
  verdicts: readonly PairVerdict[],
): JudgedPair[] {
  const verdictOf = new Map(verdicts.map((judged) => [pairKey(judged), judged.verdict]));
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

function armCount(
  lines: readonly ArmLine[],
  first: ReadonlyMap<string, ArmLine>,
  event: RecallEventName,
): ArmCount {
  const ofEvent = lines.filter((line) => line.event === event);
  return {
    lines: ofEvent.length,
    repeats: ofEvent.filter((line) => first.get(pairKey(line)) !== line).length,
  };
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
): EventComparison[] {
  const oldFirst = firstLines(old);
  const newFirst = firstLines(next);
  const pairs = judgedPairs(oldFirst, newFirst, verdicts);
  return RECALL_EVENT_NAMES.map((event) => {
    const ofEvent = pairs.filter((pair) => pair.event === event);
    return {
      event,
      old: armCount(old, oldFirst, event),
      new: armCount(next, newFirst, event),
      ...bucketCounts(ofEvent),
      moved: ofEvent.filter((pair) => pair.moved).length,
      lostUsed: lostMemories(ofEvent),
    };
  });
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
