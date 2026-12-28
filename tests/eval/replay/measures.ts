import type { Db } from "../../../src/db/database";
import { RECALL_EVENT_NAMES, type RecallEventName } from "../../../src/db/events";
import type { MemoryWrite, ReplayWindow } from "./model";

export interface MeasureInput {
  readonly writes: readonly MemoryWrite[];
  readonly transcriptSessions: ReadonlySet<string>;
  readonly window: ReplayWindow;
  readonly newSince: string;
}

export interface FirstEventVerdicts {
  readonly event: RecallEventName;
  readonly pairs: number;
  readonly used: number;
  readonly notApplicable: number;
  readonly wrong: number;
}

export interface CheckpointCount {
  readonly checkpoints: number;
  readonly followed: number;
}

export interface FormCount {
  readonly memories: number;
  readonly cutAbstract: number;
  readonly withoutQuestions: number;
}

export interface NoiseCount {
  readonly noisiest: readonly string[];
  readonly fromNoisiest: number;
  readonly notApplicable: number;
}

export interface StoreMeasures {
  readonly firstEvents: readonly FirstEventVerdicts[];
  readonly checkpointsInStore: CheckpointCount;
  readonly checkpointsInTranscripts: CheckpointCount;
  readonly newSince: string;
  readonly newMemories: FormCount;
  readonly activeMemories: FormCount;
  readonly toolCallNoise: NoiseCount;
}

export const LESSON_WINDOW_MINUTES = 15;
const MINUTES_PER_DAY = 1440;
const MS_PER_MINUTE = 60_000;
const CUT_ABSTRACT_MIN_CHARS = 195;
const CLOSING_CHARACTERS: readonly string[] = [".", "!", "?", ")", "`"];
export const CUT_ABSTRACT_SQL = `length(abstract) >= ${CUT_ABSTRACT_MIN_CHARS}
  AND substr(abstract, -1) NOT IN (${CLOSING_CHARACTERS.map((closing) => `'${closing}'`).join(", ")})`;
export const NOISIEST_MEMORIES = 20;

export function isCutAbstract(abstract: string): boolean {
  const characters = [...abstract];
  return (
    characters.length >= CUT_ABSTRACT_MIN_CHARS &&
    !CLOSING_CHARACTERS.includes(characters.at(-1) ?? "")
  );
}

const JUDGED_PAIRS = `
  first_shown AS (SELECT session_id, memory_id, event, min(at) AS at
                  FROM injections GROUP BY session_id, memory_id),
  last_verdict AS (SELECT session_id, memory_id, verdict, max(at) AS at
                   FROM verdicts GROUP BY session_id, memory_id),
  pairs AS (SELECT first_shown.memory_id, first_shown.event, last_verdict.verdict
            FROM first_shown LEFT JOIN last_verdict USING (session_id, memory_id))`;

function firstEventVerdicts(db: Db): FirstEventVerdicts[] {
  const rows = db
    .prepare(
      `WITH ${JUDGED_PAIRS}
       SELECT event, count(*) AS pairs,
         count(*) FILTER (WHERE verdict = 'used') AS used,
         count(*) FILTER (WHERE verdict = 'not_applicable') AS notApplicable,
         count(*) FILTER (WHERE verdict = 'wrong') AS wrong
       FROM pairs GROUP BY event`,
    )
    .all() as FirstEventVerdicts[];
  return RECALL_EVENT_NAMES.map(
    (event) =>
      rows.find((row) => row.event === event) ?? {
        event,
        pairs: 0,
        used: 0,
        notApplicable: 0,
        wrong: 0,
      },
  );
}

function checkpointsInStore(db: Db): CheckpointCount {
  return db
    .prepare(
      `WITH closed AS (SELECT DISTINCT session_id, closed_at FROM session_signals
                       WHERE closed_by = 'checkpoint')
       SELECT count(*) AS checkpoints,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM memories
           WHERE julianday(created_at) BETWEEN julianday(closed.closed_at)
             AND julianday(closed.closed_at) + ${LESSON_WINDOW_MINUTES}.0 / ${MINUTES_PER_DAY}
         )) AS followed
       FROM closed`,
    )
    .get() as CheckpointCount;
}

function writeTimesBySession(writes: readonly MemoryWrite[]): ReadonlyMap<string, number[]> {
  const times = new Map<string, number[]>();
  for (const { sessionId, at } of writes) {
    const known = times.get(sessionId);
    if (known === undefined) {
      times.set(sessionId, [Date.parse(at)]);
    } else {
      known.push(Date.parse(at));
    }
  }
  return times;
}

function checkpointsInTranscripts(
  db: Db,
  { writes, transcriptSessions, window }: MeasureInput,
): CheckpointCount {
  const closed = db
    .prepare(
      `SELECT DISTINCT session_id AS sessionId, closed_at AS closedAt FROM session_signals
       WHERE closed_by = 'checkpoint' AND closed_at BETWEEN ? AND ?`,
    )
    .all(window.from, window.to) as { sessionId: string; closedAt: string }[];
  const checkpoints = closed.filter(({ sessionId }) => transcriptSessions.has(sessionId));
  const writeTimes = writeTimesBySession(writes);
  const followed = checkpoints.filter(({ sessionId, closedAt }) => {
    const start = Date.parse(closedAt);
    const end = start + LESSON_WINDOW_MINUTES * MS_PER_MINUTE;
    return (writeTimes.get(sessionId) ?? []).some((time) => time >= start && time <= end);
  });
  return { checkpoints: checkpoints.length, followed: followed.length };
}

function activeMemoryForm(db: Db, createdSince: string): FormCount {
  return db
    .prepare(
      `SELECT count(*) AS memories,
         count(*) FILTER (WHERE ${CUT_ABSTRACT_SQL}) AS cutAbstract,
         count(*) FILTER (WHERE questions = '[]') AS withoutQuestions
       FROM memories WHERE state = 'active' AND created_at >= ?`,
    )
    .get(createdSince) as FormCount;
}

function toolCallNoise(db: Db): NoiseCount {
  const rows = db
    .prepare(
      `WITH ${JUDGED_PAIRS},
         noise AS (SELECT memory_id, count(*) AS dismissed FROM pairs
                   WHERE event = 'PreToolUse' AND verdict = 'not_applicable' GROUP BY memory_id)
       SELECT memory_id AS memoryId, dismissed, sum(dismissed) OVER () AS total
       FROM noise ORDER BY dismissed DESC, memory_id LIMIT ${NOISIEST_MEMORIES}`,
    )
    .all() as { memoryId: string; dismissed: number; total: number }[];
  return {
    noisiest: rows.map((row) => row.memoryId),
    fromNoisiest: rows.reduce((sum, row) => sum + row.dismissed, 0),
    notApplicable: rows[0]?.total ?? 0,
  };
}

export function olderUserRules(db: Db, before: string): readonly string[] {
  const rows = db
    .prepare(
      `SELECT id FROM memories
       WHERE state = 'active' AND scope = 'user' AND kind IN ('constraint', 'preference')
         AND created_at < ?
       ORDER BY id`,
    )
    .all(before) as { id: string }[];
  return rows.map(({ id }) => id);
}

export function storeMeasures(db: Db, input: MeasureInput): StoreMeasures {
  return {
    firstEvents: firstEventVerdicts(db),
    checkpointsInStore: checkpointsInStore(db),
    checkpointsInTranscripts: checkpointsInTranscripts(db, input),
    newSince: input.newSince,
    newMemories: activeMemoryForm(db, input.newSince),
    activeMemories: activeMemoryForm(db, ""),
    toolCallNoise: toolCallNoise(db),
  };
}
