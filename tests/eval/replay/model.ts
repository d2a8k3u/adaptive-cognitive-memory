import type { RecallEventName } from "../../../src/db/events";
import type { HostInput } from "../../../src/hosts/request";
import type { JsonRecord } from "../narrow";

export interface ReplayEvent {
  readonly key: string;
  readonly event: RecallEventName;
  readonly sessionId: string;
  readonly at: string;
  readonly projectDir: string;
  readonly branch: string | undefined;
  readonly sidechain: boolean;
  readonly toolUseId: string | undefined;
  readonly typed: boolean;
  readonly input: HostInput;
}

export interface BashResult {
  readonly key: string;
  readonly sessionId: string;
  readonly at: string;
  readonly input: HostInput;
}

export interface ReplayWindow {
  readonly from: string;
  readonly to: string;
}

export interface TranscriptRow {
  readonly file: number;
  readonly subagent: boolean;
  readonly row: JsonRecord | undefined;
}

export interface TranscriptStats {
  readonly damagedRows: number;
  readonly unknownRows: number;
}

export interface SessionFacts {
  readonly id: string;
  readonly projectDir: string | undefined;
  readonly firstAt: string;
  readonly hasMainTranscript: boolean;
}

export type SkipReason =
  | "no main transcript"
  | "starts before the window"
  | "project directory gone";

export interface SessionSelection {
  readonly replayed: ReadonlySet<string>;
  readonly skipped: Readonly<Record<SkipReason, number>>;
}

export interface SessionCoverage {
  readonly found: number;
  readonly withoutTranscript: number;
  readonly unknownToStore: ReadonlySet<string>;
}

export interface MemoryWrite {
  readonly sessionId: string;
  readonly at: string;
}

export interface ShownLines {
  readonly sessionId: string;
  readonly event: RecallEventName;
  readonly toolUseId: string | undefined;
  readonly at: string;
  readonly memoryIds: readonly string[];
}

export interface ArmLine {
  readonly key: string;
  readonly event: RecallEventName;
  readonly sessionId: string;
  readonly memoryId: string;
  readonly at: string;
  readonly contextStart: string;
}

export interface RecordedLine {
  readonly sessionId: string;
  readonly memoryId: string;
  readonly event: RecallEventName;
  readonly at: string;
  readonly eventKey: string | undefined;
}

export interface LabelScore {
  readonly judged: number;
  readonly missed: number;
  readonly interval: readonly [number, number] | undefined;
  readonly neededShown: number;
  readonly neededMissing: number;
  readonly somethingMissing: number;
  readonly eventGone: number;
  readonly missedKeys: readonly string[];
}

export type ArmSource =
  | { readonly kind: "commit"; readonly sha: string }
  | { readonly kind: "dist"; readonly dir: string };

export interface ReplayConfig {
  readonly store: string;
  readonly old: ArmSource;
  readonly new: ArmSource;
  readonly transcripts: readonly string[];
  readonly from: string;
  readonly repairs?: string;
}
