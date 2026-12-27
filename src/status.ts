import { TOOL_STEP_KINDS, type ToolStepKind } from "./authoring";
import type { SignalKind } from "./capture";
import { RECALL_EVENT_NAMES, type RecallEventName, type TriggerEvent } from "./db/events";
import type { TriggerEvidence } from "./lifecycle";
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_STATES,
  type MemoryKind,
  type MemoryScope,
  type MemoryState,
} from "./policy";

export const RECALL_RATE_WINDOW = 500;
export const VERDICT_COVERAGE_WINDOW = 500;
export const STATUS_LIST_LIMIT = 10;

const MS_PER_SECOND = 1000;

export interface MemoryCount {
  readonly scope: MemoryScope;
  readonly state: MemoryState;
  readonly kind: MemoryKind;
  readonly count: number;
}

export interface UnanchoredCount {
  readonly scope: MemoryScope;
  readonly kind: ToolStepKind;
  readonly count: number;
}

export interface ReasonCount {
  readonly reason: string;
  readonly count: number;
}

export interface OpenSignalFact {
  readonly sessionId: string;
  readonly kind: SignalKind;
  readonly detail: string;
  readonly openedAt: string;
}

export interface InjectionFact {
  readonly id: string;
  readonly title: string;
  readonly event: string;
  readonly at: string;
}

export interface MutedTriggerFact extends TriggerEvidence {
  readonly id: string;
  readonly title: string;
  readonly event: TriggerEvent;
  readonly anchor: string;
  readonly mutedAt: string;
}

export interface MutedTriggers {
  readonly count: number;
  readonly newest: readonly MutedTriggerFact[];
}

export interface RecallEventCount {
  readonly event: RecallEventName;
  readonly events: number;
  readonly injecting: number;
}

interface EventTally {
  readonly events: number;
  readonly injecting: number;
}

export interface StatusFacts {
  readonly projectId: string;
  readonly recallEnabled: boolean;
  readonly memoryCounts: readonly MemoryCount[];
  readonly unanchoredCounts: readonly UnanchoredCount[];
  readonly transitionCounts: readonly ReasonCount[];
  readonly recallEvents: readonly RecallEventCount[];
  readonly receiptInjections: { readonly memories: number; readonly neverUsed: number };
  readonly verdictCoverage: { readonly injections: number; readonly judged: number };
  readonly openSignals: readonly OpenSignalFact[];
  readonly recentInjections: readonly InjectionFact[];
  readonly mutedTriggers: MutedTriggers;
}

type KindCounts = Record<MemoryKind, number>;
type StateCounts = Record<MemoryState, KindCounts>;
type ToolStepCounts = Record<ToolStepKind, number>;

export interface StatusReport {
  readonly project: { readonly id: string; readonly recall: "on" | "off" };
  readonly memories: Record<MemoryScope, StateCounts>;
  readonly unanchored: Record<MemoryScope, ToolStepCounts>;
  readonly transitions: Record<string, number>;
  readonly recall_events: {
    readonly window: number;
    readonly events: number;
    readonly injecting: number;
    readonly rate: number | null;
    readonly by_event: Record<RecallEventName, EventTally>;
  };
  readonly receipt_sessions: {
    readonly memories_injected: number;
    readonly never_used: number;
    readonly share: number | null;
  };
  readonly verdict_coverage: {
    readonly window: number;
    readonly injections: number;
    readonly judged: number;
    readonly share: number | null;
  };
  readonly open_signals: readonly {
    readonly session_id: string;
    readonly kind: SignalKind;
    readonly detail: string;
    readonly age_seconds: number;
  }[];
  readonly last_injections: readonly InjectionFact[];
  readonly muted_triggers: {
    readonly count: number;
    readonly newest: readonly {
      readonly id: string;
      readonly title: string;
      readonly event: TriggerEvent;
      readonly anchor: string;
      readonly judged_sessions: number;
      readonly used_sessions: number;
      readonly muted_at: string;
    }[];
  };
}

function ratio(part: number, whole: number): number | null {
  return whole === 0 ? null : part / whole;
}

function countOf(
  counts: readonly MemoryCount[],
  scope: MemoryScope,
  state: MemoryState,
  kind: MemoryKind,
): number {
  return counts
    .filter((row) => row.scope === scope && row.state === state && row.kind === kind)
    .reduce((sum, row) => sum + row.count, 0);
}

function stateCounts(counts: readonly MemoryCount[], scope: MemoryScope): StateCounts {
  const kindCounts = (state: MemoryState): KindCounts =>
    Object.fromEntries(
      MEMORY_KINDS.map((kind) => [kind, countOf(counts, scope, state, kind)]),
    ) as KindCounts;
  return Object.fromEntries(
    MEMORY_STATES.map((state) => [state, kindCounts(state)]),
  ) as StateCounts;
}

function unanchoredCounts(counts: readonly UnanchoredCount[], scope: MemoryScope): ToolStepCounts {
  return Object.fromEntries(
    TOOL_STEP_KINDS.map((kind) => [
      kind,
      counts.find((row) => row.scope === scope && row.kind === kind)?.count ?? 0,
    ]),
  ) as ToolStepCounts;
}

function ageSeconds(openedAt: string, now: string): number {
  return Math.floor((Date.parse(now) - Date.parse(openedAt)) / MS_PER_SECOND);
}

function tallyOf(counts: readonly RecallEventCount[]): EventTally {
  return counts.reduce(
    (sum, row) => ({ events: sum.events + row.events, injecting: sum.injecting + row.injecting }),
    { events: 0, injecting: 0 },
  );
}

function tallyByEvent(counts: readonly RecallEventCount[]): Record<RecallEventName, EventTally> {
  return Object.fromEntries(
    RECALL_EVENT_NAMES.map((event) => [
      event,
      tallyOf(counts.filter((row) => row.event === event)),
    ]),
  ) as Record<RecallEventName, EventTally>;
}

export function statusReport(facts: StatusFacts, now: string): StatusReport {
  const { receiptInjections } = facts;
  const recallEvents = tallyOf(facts.recallEvents);
  return {
    project: { id: facts.projectId, recall: facts.recallEnabled ? "on" : "off" },
    memories: Object.fromEntries(
      MEMORY_SCOPES.map((scope) => [scope, stateCounts(facts.memoryCounts, scope)]),
    ) as Record<MemoryScope, StateCounts>,
    unanchored: Object.fromEntries(
      MEMORY_SCOPES.map((scope) => [scope, unanchoredCounts(facts.unanchoredCounts, scope)]),
    ) as Record<MemoryScope, ToolStepCounts>,
    transitions: Object.fromEntries(facts.transitionCounts.map((row) => [row.reason, row.count])),
    recall_events: {
      window: RECALL_RATE_WINDOW,
      events: recallEvents.events,
      injecting: recallEvents.injecting,
      rate: ratio(recallEvents.injecting, recallEvents.events),
      by_event: tallyByEvent(facts.recallEvents),
    },
    receipt_sessions: {
      memories_injected: receiptInjections.memories,
      never_used: receiptInjections.neverUsed,
      share: ratio(receiptInjections.neverUsed, receiptInjections.memories),
    },
    verdict_coverage: {
      window: VERDICT_COVERAGE_WINDOW,
      injections: facts.verdictCoverage.injections,
      judged: facts.verdictCoverage.judged,
      share: ratio(facts.verdictCoverage.judged, facts.verdictCoverage.injections),
    },
    open_signals: facts.openSignals.map((signal) => ({
      session_id: signal.sessionId,
      kind: signal.kind,
      detail: signal.detail,
      age_seconds: ageSeconds(signal.openedAt, now),
    })),
    last_injections: facts.recentInjections,
    muted_triggers: {
      count: facts.mutedTriggers.count,
      newest: facts.mutedTriggers.newest.map((trigger) => ({
        id: trigger.id,
        title: trigger.title,
        event: trigger.event,
        anchor: trigger.anchor,
        judged_sessions: trigger.judgedSessions,
        used_sessions: trigger.usedSessions,
        muted_at: trigger.mutedAt,
      })),
    },
  };
}
