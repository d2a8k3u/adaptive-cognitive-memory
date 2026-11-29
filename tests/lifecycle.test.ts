import { describe, expect, it } from "vitest";
import {
  derivedImportance,
  FRESH_COUNTERS,
  feedbackRejection,
  feedbackTransition,
  parseFeedbackVerdicts,
  type ReceiptCounters,
  type TrialEvidence,
  trialEvidenceTransition,
} from "../src/lifecycle";

function counters(overrides: Partial<ReceiptCounters>): ReceiptCounters {
  return { ...FRESH_COUNTERS, ...overrides };
}

function trial(overrides: Partial<TrialEvidence>): TrialEvidence {
  return { state: "active", kind: "fact", verdictSessions: 0, usedSessions: 0, ...overrides };
}

describe("feedbackTransition", () => {
  it.each([
    {
      state: "active",
      verdict: "wrong",
      expected: { toState: "hypothesis", reason: "feedback_wrong", evidence: "wrong" },
    },
    {
      state: "hypothesis",
      verdict: "used",
      expected: { toState: "active", reason: "feedback_used", evidence: "used" },
    },
    { state: "active", verdict: "used", expected: undefined },
    { state: "hypothesis", verdict: "wrong", expected: undefined },
    { state: "hypothesis", verdict: "not_applicable", expected: undefined },
  ] as const)(
    "moves a $state row on $verdict to $expected.toState",
    ({ state, verdict, expected }) => {
      expect(feedbackTransition(state, verdict)).toEqual(expected);
    },
  );
});

describe("parseFeedbackVerdicts", () => {
  it("reads one id list per verdict, dropping repeats within a list", () => {
    expect(
      parseFeedbackVerdicts({ used: ["01A", "01A"], wrong: ["01B"], not_applicable: [] }),
    ).toEqual({
      outcome: "parsed",
      verdicts: { used: ["01A"], wrong: ["01B"], not_applicable: [] },
    });
  });

  it("accepts a hundred ids across the lists", () => {
    const parsed = parseFeedbackVerdicts({
      used: Array.from({ length: 50 }, (_, index) => `01U${index}`),
      not_applicable: Array.from({ length: 50 }, (_, index) => `01N${index}`),
    });

    expect(parsed.outcome).toBe("parsed");
  });

  it.each([
    { name: "no list at all", input: {}, field: undefined },
    {
      name: "the old ids and verdict shape",
      input: { ids: ["01A"], verdict: "used" },
      field: undefined,
    },
    { name: "only empty lists", input: { used: [], wrong: [] }, field: undefined },
    {
      name: "more than a hundred ids across the lists",
      input: {
        used: Array.from({ length: 51 }, (_, index) => `01U${index}`),
        not_applicable: Array.from({ length: 50 }, (_, index) => `01N${index}`),
      },
      field: undefined,
    },
    { name: "a list that is not an array", input: { used: "01A" }, field: "used" },
    { name: "a non-string id", input: { not_applicable: [42] }, field: "not_applicable" },
    { name: "an empty id", input: { wrong: [""] }, field: "wrong" },
    { name: "an id over the id length", input: { used: ["0".repeat(27)] }, field: "used" },
  ])("rejects $name", ({ input, field }) => {
    const parsed = parseFeedbackVerdicts(input);

    expect(parsed.outcome).toBe("invalid");
    expect(parsed.outcome === "invalid" ? parsed.field : "parsed").toBe(field);
  });

  it("names the id given under two verdicts", () => {
    expect(parseFeedbackVerdicts({ used: ["01A", "01B"], wrong: ["01B"] })).toEqual({
      outcome: "invalid",
      message: "memory 01B is under both used and wrong; give each id one verdict",
    });
  });
});

describe("feedbackRejection", () => {
  it("names every unknown and revoked id so the whole call can be retried", () => {
    expect(
      feedbackRejection(
        ["01ACTIVE", "01GONE", "01REVOKED", "01HYPOTHESIS"],
        [
          { id: "01ACTIVE", state: "active" },
          { id: "01REVOKED", state: "revoked" },
          { id: "01HYPOTHESIS", state: "hypothesis" },
        ],
      ),
    ).toBe(
      "no feedback recorded: unknown memory ids 01GONE; revoked memory ids 01REVOKED. Give feedback only on ids of active or hypothesis memories, exactly as recall printed them",
    );
  });

  it("accepts a call whose ids are all active or hypothesis memories", () => {
    expect(
      feedbackRejection(
        ["01ACTIVE", "01HYPOTHESIS"],
        [
          { id: "01ACTIVE", state: "active" },
          { id: "01HYPOTHESIS", state: "hypothesis" },
        ],
      ),
    ).toBeUndefined();
  });
});

describe("trialEvidenceTransition", () => {
  it.each([
    { name: "four sessions with a verdict and no use", row: { verdictSessions: 4 } },
    {
      name: "a used share of exactly one half",
      row: { verdictSessions: 6, usedSessions: 3 },
    },
    {
      name: "a hypothesis row already out of recall",
      row: { state: "hypothesis", verdictSessions: 9 } as const,
    },
    {
      name: "a pinned constraint injected at every session start",
      row: { kind: "constraint", verdictSessions: 9 } as const,
    },
    {
      name: "a pinned preference injected at every session start",
      row: { kind: "preference", verdictSessions: 9 } as const,
    },
  ])("keeps the row for $name", ({ row }) => {
    expect(trialEvidenceTransition(trial(row))).toBeUndefined();
  });

  it("demotes an active row used in fewer than half of at least five sessions with a verdict", () => {
    expect(trialEvidenceTransition(trial({ verdictSessions: 5, usedSessions: 2 }))).toEqual({
      toState: "hypothesis",
      reason: "unused_after_verdicts",
      evidence: "used in 2 of 5 sessions with a verdict",
    });
  });
});

describe("derivedImportance", () => {
  it.each([
    { name: "a fresh row", counts: {}, expected: 1 / 2 },
    {
      name: "two used receipts",
      counts: { usedCount: 2, receiptedInjections: 2 },
      expected: 3 / 4,
    },
    { name: "one wrong receipt weighs double", counts: { wrongCount: 1 }, expected: 1 / 4 },
    {
      name: "receipted injections without use",
      counts: { usedCount: 1, receiptedInjections: 5 },
      expected: 2 / 7,
    },
    {
      name: "more used receipts than receipted injections",
      counts: { usedCount: 3, receiptedInjections: 1 },
      expected: 4 / 5,
    },
    {
      name: "mixed evidence",
      counts: { usedCount: 1, wrongCount: 1, receiptedInjections: 3 },
      expected: 2 / 7,
    },
  ])("derives $expected for $name", ({ counts, expected }) => {
    expect(derivedImportance(counters(counts))).toBeCloseTo(expected, 12);
  });
});
