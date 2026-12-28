import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ContradictionCase,
  type ErrorCase,
  errorCaseProblems,
  errorCases,
  type FixtureMemory,
  type Fixtures,
  type Lang,
  loadFixtures,
  type NegativePrompt,
  type PositivePrompt,
  parseRedaction,
  pretoolSplit,
  promptSplit,
  referenceProblems,
  type Split,
  type SupersessionCase,
} from "./fixtures";

function positive(
  id: string,
  project: string,
  lang: Lang,
  gold: string[],
  split: Split,
): PositivePrompt {
  return { id, project, lang, prompt: `prompt ${id}`, gold, family: gold[0] ?? id, split };
}

function negative(id: string, prompt: string, split: Split): NegativePrompt {
  return {
    id,
    project: "p1",
    lang: "en",
    category: "content_free",
    prompt,
    gold: [],
    family: "content_free/p1",
    split,
  };
}

function memory(id: string, project: string | undefined): FixtureMemory {
  return {
    id,
    scope: project === undefined ? "user" : "project",
    project,
    type: "semantic",
    kind: "fact",
    title: `title ${id}`,
    content: `content ${id}`,
    conflict_key: `test.${id}`,
    cardinality: "single",
    value_text: id,
    keywords: id,
    anchors: [],
    questions: [],
  };
}

function coveredFamily(family: string, project: string): PositivePrompt[] {
  return [
    positive(`pos-${family}-1`, project, "en", [family], "calibration"),
    positive(`pos-${family}-conf-1`, project, "en", [family], "confirmation"),
    positive(`pos-${family}-conf-2`, project, "cs", [family], "confirmation"),
  ];
}

function validFixtures(): Fixtures {
  return {
    corpus: {
      projects: [
        { key: "p1", description: "first" },
        { key: "p2", description: "second" },
      ],
      memories: [memory("m1", "p1"), memory("m2", "p2"), memory("u1", undefined)],
    },
    positives: [
      ...coveredFamily("m1", "p1"),
      ...coveredFamily("m2", "p2"),
      ...coveredFamily("u1", "p1"),
    ],
    negatives: [],
    pretool: [],
    supersession: [],
    contradictions: [],
    redaction: [],
    multilingualPrompts: [],
  };
}

function caseMemory(
  id: string,
  project: string,
  value: string,
  questions: readonly string[],
): FixtureMemory {
  return { ...memory(id, project), conflict_key: "test.shared", value_text: value, questions };
}

function supersessionCase(
  oldQuestions: readonly string[],
  newQuestions: readonly string[],
): SupersessionCase {
  return {
    id: "sup-1",
    project: "p1",
    conflict_key: "test.shared",
    old: caseMemory("sup-1-old", "p1", "before", oldQuestions),
    new: caseMemory("sup-1-new", "p1", "after", newQuestions),
    probe: { lang: "en", prompt: "Which value is current?" },
    current_value: "after",
  };
}

function contradictionCase(
  firstQuestions: readonly string[],
  secondQuestions: readonly string[],
): ContradictionCase {
  return {
    id: "con-1",
    conflict_key: "test.shared",
    a: { project: "p1", memory: caseMemory("con-1-a", "p1", "left", firstQuestions) },
    b: { project: "p2", memory: caseMemory("con-1-b", "p2", "right", secondQuestions) },
    probes: [
      { project: "p1", lang: "en", prompt: "What does p1 use?", expect_memory_id: "con-1-a" },
      { project: "p2", lang: "cs", prompt: "Co používá p2?", expect_memory_id: "con-1-b" },
    ],
  };
}

function casesFixtures(supersession: SupersessionCase, contradiction: ContradictionCase): Fixtures {
  return { ...validFixtures(), supersession: [supersession], contradictions: [contradiction] };
}

const OWN_QUESTION = ["Where is the shared value kept?"];

describe("promptSplit", () => {
  it("puts ids ending in the confirmation marker in confirmation and every other id in calibration", () => {
    expect(promptSplit("pos-billing-db-primary-conf-2")).toBe("confirmation");
    expect(promptSplit("neg-billing-api-off_topic-conf-07")).toBe("confirmation");
    expect(promptSplit("pos-billing-db-primary-2")).toBe("calibration");
    expect(promptSplit("pos-guide-conf-banner-1")).toBe("calibration");
  });
});

describe("pretoolSplit", () => {
  it("calibrates on odd case numbers and holds out even ones", () => {
    expect(pretoolSplit("pt-billing-api-07")).toBe("calibration");
    expect(pretoolSplit("pt-billing-api-10")).toBe("heldout");
    expect(() => pretoolSplit("pt-billing-api")).toThrowError(/no case number/);
  });
});

describe("referenceProblems", () => {
  it("accepts calibration prompts beside an English and a Czech confirmation prompt per family", () => {
    expect(referenceProblems(validFixtures())).toEqual([]);
  });

  it("reports unknown gold, gold from another project and splits that break the rule", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      positives: [
        ...base.positives,
        positive("pos-m1-2", "p1", "en", ["m1", "ghost"], "calibration"),
        positive("pos-m1-3", "p1", "cs", ["m1", "m2"], "calibration"),
        positive("pos-m2-conf-3", "p2", "en", ["m2"], "calibration"),
        positive("pos-m2-2", "p2", "cs", ["m2"], "confirmation"),
      ],
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/pos-m1-2.*unknown memory ghost/),
      expect.stringMatching(/pos-m1-3.*m2.*project p2/),
      expect.stringMatching(/pos-m2-conf-3.*split calibration.*expected confirmation/),
      expect.stringMatching(/pos-m2-2.*split confirmation.*expected calibration/),
    ]);
  });

  it("reports a family that lacks a confirmation prompt in one language", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      positives: base.positives.filter((item) => item.id !== "pos-m2-conf-2"),
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/m2.*no cs confirmation positive/),
    ]);
  });

  it("reports confirmation prompts that repeat a calibration prompt", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      positives: base.positives.map((item) =>
        item.id === "pos-m1-conf-1" ? { ...item, prompt: " Prompt  pos-m1-1" } : item,
      ),
      negatives: [
        negative("neg-p1-content_free-01", "ok", "calibration"),
        negative("neg-p1-content_free-conf-01", "OK", "confirmation"),
        negative("neg-p1-content_free-conf-02", "okay then", "confirmation"),
      ],
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/pos-m1-conf-1.*repeats a calibration prompt/),
      expect.stringMatching(/neg-p1-content_free-conf-01.*repeats a calibration prompt/),
    ]);
  });

  it("reports distractors with anchors, a shared conflict key or a place in gold", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      corpus: {
        ...base.corpus,
        memories: [
          ...base.corpus.memories,
          { ...memory("dx-anchored", "p1"), anchors: ["src/app.ts"] },
          { ...memory("dx-sharing", "p2"), conflict_key: "test.m2" },
          memory("dx-gold", "p1"),
        ],
      },
      positives: [
        ...base.positives,
        positive("pos-m1-2", "p1", "en", ["m1", "dx-gold"], "calibration"),
      ],
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/dx-anchored.*must not carry anchors/),
      expect.stringMatching(/dx-sharing.*shares conflict key test\.m2/),
      expect.stringMatching(/pos-m1-2.*gold names distractor dx-gold/),
    ]);
  });

  it("reports translations whose source is not a labelled prompt", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      multilingualPrompts: [
        { id: "pos-m1-1#de", source: "pos-m1-1", lang: "de", prompt: "Frage" },
        { id: "pos-gone-1#ja", source: "pos-gone-1", lang: "ja", prompt: "質問" },
      ],
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/pos-gone-1#ja.*no labelled prompt pos-gone-1/),
    ]);
  });

  it("reports a superseding or contradicting memory without questions", () => {
    const fixtures = casesFixtures(
      supersessionCase([], OWN_QUESTION),
      contradictionCase(OWN_QUESTION, []),
    );
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/^sup-1-old: .*no recall question/),
      expect.stringMatching(/^con-1-b: .*no recall question/),
    ]);
  });

  it("reports a question that copies the probe of its case", () => {
    const fixtures = casesFixtures(
      supersessionCase(OWN_QUESTION, ["  which VALUE  is current? "]),
      contradictionCase(["Co používá P2?"], ["what does p1  use?"]),
    );
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/^sup-1-new: .*copies a probe/),
      expect.stringMatching(/^con-1-a: .*copies a probe/),
      expect.stringMatching(/^con-1-b: .*copies a probe/),
    ]);
  });

  it("reports a memory whose conflict key the store would reject, before any store", () => {
    const base = validFixtures();
    const fixtures: Fixtures = {
      ...base,
      corpus: {
        ...base.corpus,
        memories: base.corpus.memories.map((item) =>
          item.id === "m1" ? { ...item, conflict_key: "billing.x" } : item,
        ),
      },
    };
    expect(referenceProblems(fixtures)).toEqual([
      expect.stringMatching(/^m1: conflict_key must be namespace\.topic/),
    ]);
  });
});

describe("loadFixtures", () => {
  it("takes corpus questions from recall-questions.json and finds no problem in the committed fixtures", () => {
    const dir = join(process.cwd(), "tests", "fixtures", "eval");
    const fixtures = loadFixtures(dir);
    const recallQuestions: unknown = JSON.parse(
      readFileSync(join(dir, "recall-questions.json"), "utf8"),
    );
    expect(
      Object.fromEntries(fixtures.corpus.memories.map((item) => [item.id, item.questions])),
    ).toEqual(recallQuestions);
    expect(referenceProblems(fixtures)).toEqual([]);
  });
});

describe("errorCaseProblems", () => {
  const failure: ErrorCase = {
    id: "failure",
    project: "p1",
    session: "s1",
    tool_input: { command: "npm run lint" },
    error: "Exit code 1",
    is_interrupt: false,
    category: null,
    gold: ["m1"],
  };
  const repeat: ErrorCase = { ...failure, id: "repeat", category: "repeat_head", gold: [] };

  function repeatProblems(goldAnchors: readonly string[]): string[] {
    const fixtures = validFixtures();
    const memories = [{ ...memory("m1", "p1"), anchors: goldAnchors }];
    return errorCaseProblems([failure, repeat], {
      ...fixtures,
      corpus: { ...fixtures.corpus, memories },
    }).filter((problem) => problem.startsWith("repeat:"));
  }

  it("finds no problem in the committed failure cases", () => {
    const dir = join(process.cwd(), "tests", "fixtures", "eval");
    expect(errorCaseProblems(errorCases(dir), loadFixtures(dir))).toEqual([]);
  });

  it("accepts a repeat after a failure that showed the command's memory", () => {
    expect(repeatProblems(["npm run lint"])).toEqual([]);
  });

  it("reports a repeat after a failure that showed nothing", () => {
    expect(repeatProblems(["npm run build"])).toEqual([
      "repeat: repeat_head follows no case of session s1 and head npm run lint that injects through an anchor equal to one of its terms or to its command",
    ]);
  });
});

describe("parseRedaction", () => {
  it("assembles the sample text and its secret from their fragments", () => {
    expect(
      parseRedaction(
        {
          name: "split_token",
          text_parts: ["Use -----BEGIN ", "MARKER----- with {secret} today."],
          secret_parts: ["tok", "en_123"],
        },
        "redaction[0]",
      ),
    ).toEqual({
      name: "split_token",
      text: "Use -----BEGIN MARKER----- with token_123 today.",
      secret: "token_123",
    });
  });

  it.each([
    { name: "no placeholder", text_parts: ["no slot here"] },
    { name: "two placeholders", text_parts: ["{secret} and ", "{secret}"] },
  ])("rejects a text with $name", ({ text_parts }) => {
    expect(() =>
      parseRedaction({ name: "bad", text_parts, secret_parts: ["x"] }, "redaction[1]"),
    ).toThrow(new TypeError("redaction[1].text_parts must hold exactly one {secret}"));
  });
});
