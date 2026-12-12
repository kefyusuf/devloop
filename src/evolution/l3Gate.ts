import type { VerdictStore } from '../store/store.js';
import type { Policy } from '../config/config.js';
import type { EvalSummary } from '../eval/evalRunner.js';
import type { DevloopEvent, EventPayloadMap } from '../contracts/events.js';

export type EvalRunEvent = Extract<DevloopEvent, { type: 'EvalRun' }>;

export function evalRunToSummary(p: EventPayloadMap['EvalRun'], l3MinGoldenTasks: number): EvalSummary {
  return {
    evalId: p.evalId,
    goldenCount: p.goldenCount,
    passed: p.passed,
    failed: p.failed,
    score: p.score,
    invalid: p.invalid,
    perTask: p.perTask,
    configSnapshot: p.configSnapshot,
    l3Active: p.goldenCount >= l3MinGoldenTasks,
    ...(p.comparedTo ? { comparedTo: p.comparedTo } : {}),
  };
}

export function lastEvalRun(s: VerdictStore, kind: 'production' | 'shadow'): EvalRunEvent | undefined {
  const runs = s.events({ type: 'EvalRun' });
  const filtered = runs.filter((e) => (
    kind === 'production'
      ? !('candidate' in e.payload.configSnapshot)
      : e.payload.configSnapshot['candidate'] === 'evolve-shadow'
  ));
  return filtered[filtered.length - 1];
}

function latestMultiEvalTotal(s: VerdictStore): number {
  const batched = s.events({ type: 'EvalRun' })
    .filter((e) => e.payload.multiEvalId !== undefined);
  if (batched.length === 0) return 0;
  const latestBatchId = batched[batched.length - 1].payload.multiEvalId;
  return batched
    .filter((e) => e.payload.multiEvalId === latestBatchId)
    .filter((e) => !('candidate' in e.payload.configSnapshot))
    .reduce((a, e) => a + e.payload.goldenCount, 0);
}

/**
 * Shared L3 activation gate (R37 + R40):
 * Active if own goldenCount >= l3MinGoldenTasks ('own') OR latest multi-eval batch
 * production golden total >= l3MinGoldenTasks ('multi-eval'); otherwise inactive ('none').
 */
export function resolveL3(
  s: VerdictStore,
  ownGoldenCount: number,
  policy: Policy,
): { active: boolean; source: 'own' | 'multi-eval' | 'none'; multiEvalTotal?: number } {
  if (ownGoldenCount >= policy.l3MinGoldenTasks) return { active: true, source: 'own' };
  const multiEvalTotal = latestMultiEvalTotal(s);
  if (multiEvalTotal >= policy.l3MinGoldenTasks) return { active: true, source: 'multi-eval', multiEvalTotal };
  return { active: false, source: 'none', multiEvalTotal };
}

export function resolveRunIdForTask(s: VerdictStore, taskId: string): string | null {
  const picked = s.events({ type: 'TaskPicked' })
    .filter((e) => e.payload.taskSpec.id === taskId)
    .pop();
  return picked ? picked.run_id : null;
}
