import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedDb } from "../../../src/db/database";
import { FAKE_SECRETS } from "../../fixtures/secrets";
import type { JsonRecord } from "../narrow";
import { loadEngine, newLocationCache } from "./engine";
import { applyRepairs, parseRepairs, type Repair } from "./repairs";
import { addMemory, openFixtureStore } from "./store-fixture";

const MARKER = "zzprivate";
const ID = "01HZZZZZZZZZZZZZZZZZZZZZZ1";
const OTHER_ID = "01HZZZZZZZZZZZZZZZZZZZZZZ2";
const BASIS = "2026-12-20T08:00:00.000Z";
const OPEN = {
  id: ID,
  batch: 1,
  basis: BASIS,
  decision: "open",
  abstract: "Export the token first.",
};
const LEFT = {
  id: ID,
  batch: 1,
  basis: BASIS,
  decision: "left",
  reason: `${MARKER} nothing narrower fits`,
};

function thrownBy(text: string): unknown {
  try {
    parseRepairs(text);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("parseRepairs", () => {
  it("reads a complete file", () => {
    const repairs = [
      { ...OPEN, reason: "the old one stopped mid-sentence", questions: ["How do I log in?"] },
      {
        ...OPEN,
        id: OTHER_ID,
        batch: 2,
        decision: "approved",
        written: "2026-12-22T08:00:00.000Z",
        anchors: ["git push", "billing/tax.py"],
      },
      { ...OPEN, id: "01HZZZZZZZZZZZZZZZZZZZZZZ3", decision: "rejected" },
      { ...LEFT, id: "01HZZZZZZZZZZZZZZZZZZZZZZ4" },
    ];

    expect(parseRepairs(JSON.stringify(repairs))).toEqual(repairs);
  });

  it.each([
    { name: "text that is not JSON", text: `[{"id": ${MARKER}` },
    { name: "an object", text: JSON.stringify({ [MARKER]: MARKER }) },
  ])("names entry and field of a bad entry, never its text: $name", ({ text }) => {
    const error = thrownBy(text);

    expect(error).toEqual(new Error("REPLAY_REPAIRS is not a JSON list"));
    expect(error).not.toHaveProperty("cause");
  });

  it.each([
    { name: "no object", entries: [MARKER], message: "entry 1: id is missing or not usable" },
    {
      name: "unknown key",
      entries: [{ ...OPEN, [MARKER]: MARKER }],
      message: "entry 1: field is unknown",
    },
    {
      name: "bad id",
      entries: [{ ...OPEN, id: `${ID.slice(1)}I` }],
      message: "entry 1: id is missing or not usable",
    },
    {
      name: "repeated id",
      entries: [OPEN, { ...OPEN, id: OTHER_ID }, OPEN],
      message: "entry 3: id is repeated",
    },
    {
      name: "batch 0",
      entries: [{ ...OPEN, batch: 0 }],
      message: "entry 1: batch is missing or not usable",
    },
    {
      name: "batch 1.5",
      entries: [{ ...OPEN, batch: 1.5 }],
      message: "entry 1: batch is missing or not usable",
    },
    {
      name: "empty basis",
      entries: [{ ...OPEN, basis: "" }],
      message: "entry 1: basis is missing or not usable",
    },
    {
      name: "unknown decision",
      entries: [{ ...OPEN, decision: MARKER }],
      message: "entry 1: decision is missing or not usable",
    },
    {
      name: "open without a field",
      entries: [{ ...OPEN, abstract: undefined }],
      message: "entry 1: decision is not allowed here",
    },
    {
      name: "left without a reason",
      entries: [{ ...LEFT, reason: undefined }],
      message: "entry 1: reason is missing or not usable",
    },
    {
      name: "left with a field",
      entries: [{ ...LEFT, anchors: [`${MARKER} push`] }],
      message: "entry 1: anchors is not allowed here",
    },
    {
      name: "written on open",
      entries: [{ ...OPEN, written: MARKER }],
      message: "entry 1: written is not allowed here",
    },
    {
      name: "cut abstract",
      entries: [{ ...OPEN, abstract: MARKER.padEnd(195, "a") }],
      message: "entry 1: abstract is cut",
    },
    {
      name: "abstract of 201 characters",
      entries: [{ ...OPEN, abstract: `${MARKER.padEnd(200, "a")}.` }],
      message: "entry 1: abstract is too long",
    },
    {
      name: "bad abstract of a rejected entry",
      entries: [{ ...OPEN, decision: "rejected", abstract: MARKER.padEnd(195, "a") }],
      message: "entry 1: abstract is cut",
    },
    {
      name: "an anchor no recall can match",
      entries: [{ ...OPEN, anchors: [`/${MARKER}/deploy.sh`] }],
      message: "entry 1: anchors is missing or not usable",
    },
    {
      name: "no question in the list",
      entries: [{ ...OPEN, questions: [] }],
      message: "entry 1: questions is missing or not usable",
    },
    {
      name: "a repeated question",
      entries: [{ ...OPEN, questions: [MARKER, MARKER] }],
      message: "entry 1: questions is missing or not usable",
    },
  ])("names entry and field of a bad entry, never its text: $name", ({ entries, message }) => {
    const error = thrownBy(JSON.stringify(entries));

    expect(error).toEqual(new Error(`REPLAY_REPAIRS ${message}`));
    expect(error).not.toHaveProperty("cause");
  });

  it.each([
    { field: "abstract", withText: (text: string) => `Log in with ${text} first.` },
    { field: "questions", withText: (text: string) => ["How do I log in?", `What is ${text}?`] },
    { field: "anchors", withText: (text: string) => ["git push", `login ${text}`] },
  ])("refuses text that redaction would change: $field", ({ field, withText }) => {
    const fileWith = (text: string) => JSON.stringify([{ ...OPEN, [field]: withText(text) }]);

    expect(thrownBy(fileWith(FAKE_SECRETS.awsAccessKeyId))).toEqual(
      new Error(`REPLAY_REPAIRS entry 1: ${field} would be changed by redaction`),
    );
    expect(parseRepairs(fileWith("the-token"))).toHaveLength(1);
  });
});

describe("applyRepairs", () => {
  const engine = loadEngine(join(process.cwd(), "dist"), newLocationCache());
  const opened: { readonly dir: string; readonly store: OpenedDb }[] = [];

  function newStore(): OpenedDb {
    const dir = mkdtempSync(join(tmpdir(), "acm-replay-repairs-"));
    const store = openFixtureStore(dir);
    opened.push({ dir, store });
    return store;
  }

  afterEach(() => {
    for (const { dir, store } of opened.splice(0)) {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function repair(id: string, fields: Partial<Repair>): Repair {
    return { id, batch: 1, basis: BASIS, decision: "open", ...fields };
  }

  function textOf({ db }: OpenedDb, id: string): JsonRecord {
    return db
      .prepare("SELECT title, content, abstract, anchors, questions FROM memories WHERE id = ?")
      .get(id) as JsonRecord;
  }

  function vectorsOf({ db }: OpenedDb, id: string): { passage: unknown; questions: unknown[] } {
    return {
      passage: db.prepare("SELECT embedding FROM memories_vec WHERE memory_id = ?").pluck().get(id),
      questions: db
        .prepare("SELECT embedding FROM questions_vec WHERE memory_id = ? ORDER BY question_id")
        .pluck()
        .all(id),
    };
  }

  it("applies open and approved entries only", async () => {
    const store = newStore();
    const [open, approved, rejected, left] = [
      addMemory(store, { anchors: ["git"] }),
      addMemory(store, { anchors: ["git"] }),
      addMemory(store, { anchors: ["git"] }),
      addMemory(store, { anchors: ["git"] }),
    ] as const;
    const before = {
      text: textOf(store, open),
      rejected: [textOf(store, rejected), vectorsOf(store, rejected)],
      left: [textOf(store, left), vectorsOf(store, left)],
      approvedVectors: vectorsOf(store, approved),
    };

    const count = await applyRepairs(engine, store, [
      repair(open, { abstract: "Log in first.", anchors: ["git push"] }),
      repair(ID, { abstract: "Log in first." }),
      repair(approved, { decision: "approved", questions: ["How do I log in?", "Which token?"] }),
      repair(rejected, { decision: "rejected", questions: ["How do I log in?"] }),
      repair(left, { decision: "left", reason: "nothing narrower fits" }),
    ]);

    expect(count).toEqual({ applied: 2, notInStore: 1 });
    expect([textOf(store, open), textOf(store, approved)]).toEqual([
      { ...before.text, abstract: "Log in first.", anchors: '["git push"]' },
      { ...before.text, questions: '["How do I log in?","Which token?"]' },
    ]);
    const { passage, questions } = vectorsOf(store, approved);
    expect(passage).not.toEqual(before.approvedVectors.passage);
    expect(questions).toHaveLength(2);
    expect(questions).not.toContainEqual(before.approvedVectors.questions[0]);
    expect({
      rejected: [textOf(store, rejected), vectorsOf(store, rejected)],
      left: [textOf(store, left), vectorsOf(store, left)],
    }).toEqual({ rejected: before.rejected, left: before.left });
  });

  it("stops on a memory that cannot be updated", async () => {
    const store = newStore();
    const revoked = addMemory(store, { state: "revoked" });

    await expect(
      applyRepairs(engine, store, [repair(revoked, { abstract: `${MARKER} log in.` })]),
    ).rejects.toThrow(new Error(`repair of ${revoked} failed: MemoryRejection`));
  });
});
