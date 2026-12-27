"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TRIGGER_EVENTS = exports.RECALL_EVENT_NAMES = void 0;
exports.recordRecallEvent = recordRecallEvent;
exports.toolCallUsage = toolCallUsage;
exports.pruneRecallEvents = pruneRecallEvents;
const breadth_1 = require("../breadth");
exports.RECALL_EVENT_NAMES = [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUseFailure",
];
exports.TRIGGER_EVENTS = ["PreToolUse", "PostToolUseFailure"];
function recordRecallEvent(db, recallEvent) {
    db.prepare("INSERT INTO recall_events (session_id, event, at, injected, anchor_digests) VALUES (?, ?, ?, ?, ?)").run(recallEvent.sessionId ?? null, recallEvent.event, recallEvent.at, recallEvent.injected, recallEvent.anchorDigests === undefined ? null : JSON.stringify(recallEvent.anchorDigests));
}
function toolCallUsage(db, anchors) {
    if (anchors.length === 0) {
        return { calls: 0, matches: new Map() };
    }
    const counted = db
        .prepare(`SELECT recorded.value AS digest, count(*) AS matches
       FROM recall_events, json_each(recall_events.anchor_digests) AS recorded
       WHERE recorded.value IN (SELECT value FROM json_each(?))
       GROUP BY recorded.value`)
        .all(JSON.stringify(anchors.map(breadth_1.anchorDigest)));
    const matchesByDigest = new Map(counted.map(({ digest, matches }) => [digest, matches]));
    const calls = db
        .prepare("SELECT count(*) FROM recall_events WHERE anchor_digests IS NOT NULL")
        .pluck()
        .get();
    return {
        calls,
        matches: new Map(anchors.map((anchor) => [anchor, matchesByDigest.get((0, breadth_1.anchorDigest)(anchor)) ?? 0])),
    };
}
function pruneRecallEvents(db, keep) {
    db.prepare("DELETE FROM recall_events WHERE id <= (SELECT id FROM recall_events ORDER BY id DESC LIMIT 1 OFFSET ?)").run(keep);
}
