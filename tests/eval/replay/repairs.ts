import { ABSTRACT_MAX_CHARS } from "../../../src/cfg";
import type { OpenedDb } from "../../../src/db/database";
import { storedKeyProblem, storedKeys } from "../../../src/db/memories";
import { redactWithin } from "../../../src/redact";
import { testModelCacheDir } from "../../../vitest.config";
import { isRecord, type JsonRecord } from "../narrow";
import { REPAIRS_ENV } from "./config";
import type { Engine } from "./engine";
import { isCutAbstract } from "./measures";
import { errorClass } from "./run";

const DECISIONS = ["open", "approved", "rejected", "left"] as const;

export type RepairDecision = (typeof DECISIONS)[number];

export interface Repair {
  readonly id: string;
  readonly batch: number;
  readonly basis: string;
  readonly decision: RepairDecision;
  readonly reason?: string;
  readonly written?: string;
  readonly abstract?: string;
  readonly anchors?: readonly string[];
  readonly questions?: readonly string[];
}

export interface RepairCount {
  readonly applied: number;
  readonly notInStore: number;
}

type RefusalReason =
  | "is missing or not usable"
  | "is repeated"
  | "is unknown"
  | "is too long"
  | "is cut"
  | "would be changed by redaction"
  | "is not allowed here";

type Refuse = (field: keyof Repair | "field", reason: RefusalReason) => never;

const PROPOSED_FIELDS = ["abstract", "anchors", "questions"] as const;
const REPAIR_FIELDS: readonly string[] = [
  "id",
  "batch",
  "basis",
  "decision",
  "reason",
  "written",
  ...PROPOSED_FIELDS,
] satisfies readonly (keyof Repair)[];
const MEMORY_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function isApplied({ decision }: Pick<Repair, "decision">): boolean {
  return decision === "open" || decision === "approved";
}

function optionalText(
  entry: JsonRecord,
  field: "basis" | "reason" | "written" | "abstract",
  refuse: Refuse,
): string | undefined {
  const value = entry[field];
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "string" && value.trim() !== ""
    ? value
    : refuse(field, "is missing or not usable");
}

function idOf({ id }: JsonRecord, refuse: Refuse): string {
  return typeof id === "string" && MEMORY_ID.test(id)
    ? id
    : refuse("id", "is missing or not usable");
}

function batchOf({ batch }: JsonRecord, refuse: Refuse): number {
  return typeof batch === "number" && Number.isSafeInteger(batch) && batch >= 1
    ? batch
    : refuse("batch", "is missing or not usable");
}

function decisionOf(entry: JsonRecord, refuse: Refuse): RepairDecision {
  return (
    DECISIONS.find((decision) => decision === entry.decision) ??
    refuse("decision", "is missing or not usable")
  );
}

function abstractOf(entry: JsonRecord, refuse: Refuse): string | undefined {
  const abstract = optionalText(entry, "abstract", refuse);
  if (abstract === undefined) {
    return undefined;
  }
  if (abstract.length > ABSTRACT_MAX_CHARS) {
    return refuse("abstract", "is too long");
  }
  if (redactWithin(abstract, ABSTRACT_MAX_CHARS) !== abstract) {
    return refuse("abstract", "would be changed by redaction");
  }
  return isCutAbstract(abstract) ? refuse("abstract", "is cut") : abstract;
}

function isTextList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((text) => typeof text === "string");
}

function keyListOf(
  entry: JsonRecord,
  field: "anchors" | "questions",
  refuse: Refuse,
): readonly string[] | undefined {
  const value = entry[field];
  if (value === undefined) {
    return undefined;
  }
  if (!isTextList(value)) {
    return refuse(field, "is missing or not usable");
  }
  const stored = storedKeys[field](value);
  if (value.some((text, index) => text !== stored[index])) {
    return refuse(field, "would be changed by redaction");
  }
  return storedKeyProblem[field](value) === undefined
    ? value
    : refuse(field, "is missing or not usable");
}

function questionsOf(entry: JsonRecord, refuse: Refuse): readonly string[] | undefined {
  const questions = keyListOf(entry, "questions", refuse);
  return questions?.length === 0 ? refuse("questions", "is missing or not usable") : questions;
}

function refuseMisplacedFields(repair: Repair, refuse: Refuse): void {
  const proposed = PROPOSED_FIELDS.find((field) => repair[field] !== undefined);
  if (repair.written !== undefined && repair.decision !== "approved") {
    refuse("written", "is not allowed here");
  }
  if (isApplied(repair) && proposed === undefined) {
    refuse("decision", "is not allowed here");
  }
  if (repair.decision !== "left") {
    return;
  }
  if (repair.reason === undefined) {
    refuse("reason", "is missing or not usable");
  }
  if (proposed !== undefined) {
    refuse(proposed, "is not allowed here");
  }
}

function repairOf(entry: JsonRecord, refuse: Refuse): Repair {
  if (Object.keys(entry).some((key) => !REPAIR_FIELDS.includes(key))) {
    refuse("field", "is unknown");
  }
  const repair: Repair = {
    id: idOf(entry, refuse),
    batch: batchOf(entry, refuse),
    basis: optionalText(entry, "basis", refuse) ?? refuse("basis", "is missing or not usable"),
    decision: decisionOf(entry, refuse),
    reason: optionalText(entry, "reason", refuse),
    written: optionalText(entry, "written", refuse),
    abstract: abstractOf(entry, refuse),
    anchors: keyListOf(entry, "anchors", refuse),
    questions: questionsOf(entry, refuse),
  };
  refuseMisplacedFields(repair, refuse);
  return repair;
}

function jsonList(text: string): readonly unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

export async function applyRepairs(
  engine: Engine,
  { db, vecLoaded }: OpenedDb,
  repairs: readonly Repair[],
): Promise<RepairCount> {
  const env = { db, vecLoaded, modelCacheDir: testModelCacheDir };
  const stored = db.prepare("SELECT 1 FROM memories WHERE id = ?");
  const proposed = repairs.filter(isApplied);
  const inStore = proposed.filter(({ id }) => stored.get(id) !== undefined);
  for (const { id, abstract, anchors, questions } of inStore) {
    try {
      await engine.writers.updateMemory(env, id, { abstract, anchors, questions });
    } catch (error) {
      throw new Error(`repair of ${id} failed: ${errorClass(error)}`);
    }
  }
  return { applied: inStore.length, notInStore: proposed.length - inStore.length };
}

export function parseRepairs(text: string): readonly Repair[] {
  const entries = jsonList(text);
  if (entries === undefined) {
    throw new Error(`${REPAIRS_ENV} is not a JSON list`);
  }
  const knownIds = new Set<string>();
  return entries.map((entry, index) => {
    const refuse: Refuse = (field, reason) => {
      throw new Error(`${REPAIRS_ENV} entry ${index + 1}: ${field} ${reason}`);
    };
    const repair = repairOf(isRecord(entry) ? entry : {}, refuse);
    if (knownIds.has(repair.id)) {
      refuse("id", "is repeated");
    }
    knownIds.add(repair.id);
    return repair;
  });
}
