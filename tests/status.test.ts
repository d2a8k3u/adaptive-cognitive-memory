import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/cfg";
import { openDatabase } from "../src/db/database";
import { statusFacts } from "../src/db/status";
import { RECALL_RATE_WINDOW, type StatusFacts, statusReport } from "../src/status";

const NOW = "2026-10-14T12:00:00.000Z";

const NO_KINDS = { constraint: 0, preference: 0, fact: 0, procedure: 0, belief: 0 };

const EMPTY_FACTS: StatusFacts = {
  projectId: "proj-a1b2c3",
  recallEnabled: true,
  memoryCounts: [],
  unanchoredCounts: [],
  transitionCounts: [],
  recallEvents: [],
  receiptInjections: { memories: 0, neverUsed: 0 },
  verdictCoverage: { injections: 0, judged: 0 },
  openSignals: [],
  recentInjections: [],
};

describe("statusReport", () => {
  it("fills every state and kind per scope and both kinds without anchors per scope, derives the realized rates and ages open signals", () => {
    const facts: StatusFacts = {
      ...EMPTY_FACTS,
      recallEnabled: false,
      memoryCounts: [
        { scope: "user", state: "active", kind: "preference", count: 2 },
        { scope: "project", state: "hypothesis", kind: "fact", count: 1 },
        { scope: "project", state: "active", kind: "fact", count: 4 },
      ],
      unanchoredCounts: [
        { scope: "user", kind: "procedure", count: 3 },
        { scope: "project", kind: "constraint", count: 2 },
      ],
      transitionCounts: [
        { reason: "superseded", count: 3 },
        { reason: "feedback_wrong", count: 1 },
      ],
      recallEvents: [
        { event: "PostToolUseFailure", events: 3, injecting: 1 },
        { event: "UserPromptSubmit", events: 5, injecting: 1 },
      ],
      receiptInjections: { memories: 5, neverUsed: 2 },
      verdictCoverage: { injections: 8, judged: 6 },
      openSignals: [
        {
          sessionId: "session-a",
          kind: "correction",
          detail: "don't",
          openedAt: "2026-10-14T11:58:30.000Z",
        },
      ],
      recentInjections: [
        {
          id: "01J8GZSQSTATUS000000000AAA",
          title: "deploy freeze",
          event: "UserPromptSubmit",
          at: "2026-10-14T11:00:00.000Z",
        },
      ],
    };

    expect(statusReport(facts, NOW)).toEqual({
      project: { id: "proj-a1b2c3", recall: "off" },
      memories: {
        user: {
          active: { ...NO_KINDS, preference: 2 },
          hypothesis: NO_KINDS,
          revoked: NO_KINDS,
        },
        project: {
          active: { ...NO_KINDS, fact: 4 },
          hypothesis: { ...NO_KINDS, fact: 1 },
          revoked: NO_KINDS,
        },
      },
      unanchored: {
        user: { procedure: 3, constraint: 0 },
        project: { procedure: 0, constraint: 2 },
      },
      transitions: { superseded: 3, feedback_wrong: 1 },
      recall_events: {
        window: 500,
        events: 8,
        injecting: 2,
        rate: 0.25,
        by_event: {
          SessionStart: { events: 0, injecting: 0 },
          UserPromptSubmit: { events: 5, injecting: 1 },
          PreToolUse: { events: 0, injecting: 0 },
          PostToolUseFailure: { events: 3, injecting: 1 },
        },
      },
      receipt_sessions: { memories_injected: 5, never_used: 2, share: 0.4 },
      verdict_coverage: { window: 500, injections: 8, judged: 6, share: 0.75 },
      open_signals: [
        { session_id: "session-a", kind: "correction", detail: "don't", age_seconds: 90 },
      ],
      last_injections: [
        {
          id: "01J8GZSQSTATUS000000000AAA",
          title: "deploy freeze",
          event: "UserPromptSubmit",
          at: "2026-10-14T11:00:00.000Z",
        },
      ],
    });
  });

  it("reports no rate rather than dividing by zero before any recall event or receipt", () => {
    const report = statusReport(EMPTY_FACTS, NOW);

    expect(report.recall_events.rate).toBeNull();
    expect(report.receipt_sessions.share).toBeNull();
    expect(report.verdict_coverage.share).toBeNull();
    expect(report.project).toEqual({ id: "proj-a1b2c3", recall: "on" });
  });
});

describe("statusFacts", () => {
  it("counts only active procedures and constraints visible to the project that have no anchors", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "acm-status-"));
    const opened = openDatabase(loadConfig({ CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir }));
    try {
      const insert = opened.db.prepare(
        `INSERT INTO memories (id, type, kind, scope, project_id, title, abstract, content, state,
           anchors, importance, created_at, updated_at)
         VALUES (?, 'procedural', ?, ?, ?, 't', 'a', 'c', ?, ?, 0.5, ?, ?)`,
      );
      const seeds = [
        ["procedure", "project", "proj-status", "active", ""],
        ["procedure", "project", "proj-status", "active", "[]"],
        ["constraint", "project", "proj-status", "active", ""],
        ["procedure", "user", "proj-other", "active", ""],
        ["procedure", "project", "proj-status", "active", '["pytest"]'],
        ["procedure", "project", "proj-status", "hypothesis", ""],
        ["fact", "project", "proj-status", "active", ""],
        ["constraint", "project", "proj-other", "active", ""],
      ];
      seeds.forEach(([kind, scope, project, state, anchors], index) => {
        insert.run(
          `01K7STATUS${String(index).padStart(16, "0")}`,
          kind,
          scope,
          project,
          state,
          anchors,
          NOW,
          NOW,
        );
      });

      expect(statusFacts(opened.db, "proj-status").unanchoredCounts).toEqual([
        { scope: "project", kind: "constraint", count: 1 },
        { scope: "project", kind: "procedure", count: 2 },
        { scope: "user", kind: "procedure", count: 1 },
      ]);
    } finally {
      opened.db.close();
    }
  });

  it("counts the newest recall events per event name, leaving older ones out of the window", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "acm-status-"));
    const opened = openDatabase(loadConfig({ CLAUDE_PLUGIN_DATA: dataDir, ACM_DATA_DIR: dataDir }));
    try {
      const insert = opened.db.prepare(
        "INSERT INTO recall_events (session_id, event, at, injected) VALUES ('s', ?, ?, ?)",
      );
      insert.run("SessionStart", NOW, 4);
      const failures = 200;
      for (let index = 0; index < RECALL_RATE_WINDOW; index += 1) {
        const event = index < failures ? "PostToolUseFailure" : "PreToolUse";
        insert.run(event, NOW, index % 4 === 0 ? 1 : 0);
      }

      expect(statusFacts(opened.db, "proj-status").recallEvents).toEqual([
        { event: "PostToolUseFailure", events: failures, injecting: failures / 4 },
        {
          event: "PreToolUse",
          events: RECALL_RATE_WINDOW - failures,
          injecting: (RECALL_RATE_WINDOW - failures) / 4,
        },
      ]);
    } finally {
      opened.db.close();
    }
  });
});
