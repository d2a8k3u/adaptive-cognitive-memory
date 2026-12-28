import { type TriggerEvidence, triggerIsNoise } from "../lifecycle";
import type { Db } from "./database";
import type { TriggerEvent } from "./events";
import type { VerdictRecord } from "./verdicts";

interface MutedAnchor {
  readonly memoryId: string;
  readonly anchor: string;
}

interface JudgedTrigger extends TriggerEvidence, MutedAnchor {
  readonly event: TriggerEvent;
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

export function mutedAnchors(
  db: Db,
  event: TriggerEvent,
  memoryIds: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
  if (memoryIds.length === 0) {
    return new Map();
  }
  const rows = db
    .prepare(
      `SELECT memory_id AS memoryId, anchor FROM muted_anchors
       WHERE event = ? AND memory_id IN (${placeholders(memoryIds)})`,
    )
    .all(event, ...memoryIds) as MutedAnchor[];
  const muted = new Map<string, Set<string>>();
  for (const { memoryId, anchor } of rows) {
    muted.set(memoryId, (muted.get(memoryId) ?? new Set()).add(anchor));
  }
  return muted;
}

function judgedTriggers(db: Db, sessionId: string, memoryIds: readonly string[]): JudgedTrigger[] {
  return db
    .prepare(
      `WITH shown AS (
         SELECT DISTINCT line.memory_id, line.event, line.anchor FROM injections line
         WHERE line.session_id = ? AND line.memory_id IN (${placeholders(memoryIds)})
           AND line.anchor IS NOT NULL
           AND line.at > coalesce((SELECT max(at) FROM verdicts
             WHERE memory_id = line.memory_id AND verdict = 'used'), '')),
       judged AS (
         SELECT i.memory_id, i.event, i.anchor, max(v.verdict = 'used') AS used
         FROM shown s
         CROSS JOIN memories m ON m.id = s.memory_id
         CROSS JOIN injections i
           ON i.memory_id = s.memory_id AND i.event = s.event AND i.anchor = s.anchor
             AND i.at > coalesce(m.triggers_restarted_at, '')
         CROSS JOIN verdicts v
           ON v.memory_id = i.memory_id AND v.session_id = i.session_id AND v.at >= i.at
         GROUP BY i.memory_id, i.event, i.anchor, i.session_id)
       SELECT memory_id AS memoryId, event, anchor, count(*) AS judgedSessions,
         sum(used) AS usedSessions
       FROM judged GROUP BY memory_id, event, anchor`,
    )
    .all(sessionId, ...memoryIds) as JudgedTrigger[];
}

function muteNoise(db: Db, { sessionId, verdicts, at }: VerdictRecord): void {
  const judgedUseless = [...verdicts.not_applicable, ...verdicts.wrong];
  if (judgedUseless.length === 0) {
    return;
  }
  const mute = db.prepare(
    `INSERT INTO muted_anchors (memory_id, event, anchor, muted_at, judged_sessions, used_sessions)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (memory_id, event, anchor) DO NOTHING`,
  );
  for (const trigger of judgedTriggers(db, sessionId, judgedUseless).filter(triggerIsNoise)) {
    const { memoryId, event, anchor, judgedSessions, usedSessions } = trigger;
    mute.run(memoryId, event, anchor, at, judgedSessions, usedSessions);
  }
}

function unmute(db: Db, memoryIds: readonly string[]): void {
  if (memoryIds.length === 0) {
    return;
  }
  db.prepare(`DELETE FROM muted_anchors WHERE memory_id IN (${placeholders(memoryIds)})`).run(
    ...memoryIds,
  );
}

export function settleTriggers(db: Db, record: VerdictRecord): void {
  unmute(db, record.verdicts.used);
  muteNoise(db, record);
}

export function restartTriggers(db: Db, memoryId: string, at: string): void {
  db.prepare("UPDATE memories SET triggers_restarted_at = ? WHERE id = ?").run(at, memoryId);
  unmute(db, [memoryId]);
}
