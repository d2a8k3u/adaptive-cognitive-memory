import type { AnchorUsage } from "../authoring";
import { anchorDigest } from "../breadth";
import type { Db } from "./database";

export const RECALL_EVENT_NAMES = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUseFailure",
] as const;

export type RecallEventName = (typeof RECALL_EVENT_NAMES)[number];

export const TRIGGER_EVENTS = ["PreToolUse", "PostToolUseFailure"] as const;

export type TriggerEvent = (typeof TRIGGER_EVENTS)[number];

export interface RecallEvent {
  readonly sessionId: string | undefined;
  readonly event: RecallEventName;
  readonly at: string;
  readonly injected: number;
  readonly anchorDigests?: readonly string[];
}

interface DigestMatches {
  readonly digest: string;
  readonly matches: number;
}

export function recordRecallEvent(db: Db, recallEvent: RecallEvent): void {
  db.prepare(
    "INSERT INTO recall_events (session_id, event, at, injected, anchor_digests) VALUES (?, ?, ?, ?, ?)",
  ).run(
    recallEvent.sessionId ?? null,
    recallEvent.event,
    recallEvent.at,
    recallEvent.injected,
    recallEvent.anchorDigests === undefined ? null : JSON.stringify(recallEvent.anchorDigests),
  );
}

export function toolCallUsage(db: Db, anchors: readonly string[]): AnchorUsage {
  if (anchors.length === 0) {
    return { calls: 0, matches: new Map() };
  }
  const counted = db
    .prepare(
      `SELECT recorded.value AS digest, count(*) AS matches
       FROM recall_events, json_each(recall_events.anchor_digests) AS recorded
       WHERE recorded.value IN (SELECT value FROM json_each(?))
       GROUP BY recorded.value`,
    )
    .all(JSON.stringify(anchors.map(anchorDigest))) as DigestMatches[];
  const matchesByDigest = new Map(counted.map(({ digest, matches }) => [digest, matches]));
  const calls = db
    .prepare("SELECT count(*) FROM recall_events WHERE anchor_digests IS NOT NULL")
    .pluck()
    .get() as number;
  return {
    calls,
    matches: new Map(
      anchors.map((anchor) => [anchor, matchesByDigest.get(anchorDigest(anchor)) ?? 0]),
    ),
  };
}

export function pruneRecallEvents(db: Db, keep: number): void {
  db.prepare(
    "DELETE FROM recall_events WHERE id <= (SELECT id FROM recall_events ORDER BY id DESC LIMIT 1 OFFSET ?)",
  ).run(keep);
}
