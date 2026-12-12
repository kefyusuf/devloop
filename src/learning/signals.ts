import type { VerdictStore } from '../store/store.js';
import type { DevloopEvent } from '../contracts/events.js';

export type FindingEmittedEvent = Extract<DevloopEvent, { type: 'FindingEmitted' }>;
export type HumanDecisionEvent = Extract<DevloopEvent, { type: 'HumanDecision' }>;

/**
 * Shared production-signal exclusion predicate (R26g + R31 + Issue #7):
 * Excludes shadow/candidate eval runs and all `eval-*` runs so synthetic eval noise
 * never pollutes L1/L2/L3 learning or evolution signals.
 */
export function signalExcludedFor(store: VerdictStore): (runId: string) => boolean {
  const shadowRunIds = new Set(
    store.events({ type: 'EvalRun' })
      .filter((e) => 'candidate' in e.payload.configSnapshot)
      .map((e) => e.run_id),
  );
  return (runId: string): boolean => shadowRunIds.has(runId) || runId.startsWith('eval-');
}

export interface CategoryDecisionBucket {
  reasons: Map<string, number>;
  rejectReasons: string[];
  runs: Set<string>;
  rejectRuns: Set<string>;
  decisionIds: string[];
  rejectDecisionIds: string[];
}

export interface ProductionSignals {
  findings: FindingEmittedEvent[];
  decisions: HumanDecisionEvent[];
  buckets: Map<string, CategoryDecisionBucket>;
}

/**
 * Single shared decision/finding category grouping used across L1 (learn.ts),
 * L2 (proposals), and L3 (evolve.ts deterministic + LLM mutation prompts).
 */
export function collectProductionSignals(store: VerdictStore): ProductionSignals {
  const excluded = signalExcludedFor(store);
  const findings = store.events({ type: 'FindingEmitted' }).filter((e) => !excluded(e.run_id));
  const decisions = store.events({ type: 'HumanDecision' }).filter((e) => !excluded(e.run_id));
  const byFinding = new Map<string, string>(findings.map((e) => [e.event_id, e.payload.finding.category]));
  const buckets = new Map<string, CategoryDecisionBucket>();

  for (const d of decisions) {
    const category = d.payload.parentFindingEventIds.map((id) => byFinding.get(id)).find(Boolean) ?? 'unknown';
    const b = buckets.get(category) ?? {
      reasons: new Map<string, number>(),
      rejectReasons: [],
      runs: new Set<string>(),
      rejectRuns: new Set<string>(),
      decisionIds: [],
      rejectDecisionIds: [],
    };
    b.reasons.set(d.payload.reason, (b.reasons.get(d.payload.reason) ?? 0) + 1);
    b.runs.add(d.run_id);
    b.decisionIds.push(d.event_id);
    if (d.payload.decision === 'reject') {
      b.rejectReasons.push(d.payload.reason);
      b.rejectRuns.add(d.run_id);
      b.rejectDecisionIds.push(d.event_id);
    }
    buckets.set(category, b);
  }

  return { findings, decisions, buckets };
}
