import { callDigests } from "../../src/breadth";
import type { Db } from "../../src/db/database";
import { recordRecallEvent } from "../../src/db/events";

export interface ToolCallHistory {
  readonly calls: number;
  readonly matching: number;
  readonly anchor: string;
}

export function recordToolCalls(db: Db, { calls, matching, anchor }: ToolCallHistory): void {
  db.transaction(() => {
    for (let index = 0; index < calls; index += 1) {
      recordRecallEvent(db, {
        sessionId: "session-history",
        event: "PreToolUse",
        at: "2026-12-01T10:00:00.000Z",
        injected: 0,
        anchorDigests: callDigests(index < matching ? [anchor] : []),
      });
    }
  })();
}
