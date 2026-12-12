import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { VerdictStore } from '../store/store.js';
import type { LessonMemory } from '../memory/memory.js';
import type { DevloopEvent, EventPayloadMap } from '../contracts/events.js';
import { assertSafeId } from '../contracts/schemas.js';
import { atomicWriteFileSync } from '../util/atomicWrite.js';
import { resolveContained } from '../util/safePath.js';
import { collectProductionSignals } from './signals.js';

export interface CandidateLesson {
  lessonId: string; rule: string; scope: string; confidence: number;
  targetComponent: 'generator' | 'reviewer';
  parentDecisionEventIds: string[]; pattern: 'repeated-false-positive' | 'repeated-real-issue';
}

/**
 * v1 + Issue #7 deterministic L1 candidate generation:
 * - Excludes eval-* and shadow runs via shared `collectProductionSignals`.
 * - Uses ratio-based FP/TP dominance (`>= 50%`) alongside minimum count (`>= 2`)
 *   so noisy minority counts (e.g. 100 TP + 2 FP) do not trigger false-positive rules
 *   and contradictory lessons for the same category cannot be emitted simultaneously.
 */
export function generateCandidates(store: VerdictStore): CandidateLesson[] {
  const { buckets } = collectProductionSignals(store);

  const out: CandidateLesson[] = [];
  const makeId = (pattern: string, ids: string[]) =>
    createHash('sha256').update(`${pattern}:${[...ids].sort().join('|')}`).digest('hex').slice(0, 16);

  for (const [category, b] of buckets) {
    const fpCount = b.reasons.get('false-positive') ?? 0;
    const tpCount = b.reasons.get('real-issue-accepted') ?? 0;
    const total = fpCount + tpCount;
    if (total === 0) continue;

    if (fpCount >= 2 && fpCount / total >= 0.5 && fpCount > tpCount) {
      out.push({
        pattern: 'repeated-false-positive',
        targetComponent: 'reviewer',
        lessonId: makeId('repeated-false-positive', b.decisionIds),
        rule: `Reviewer "${category}" kategorisinde tekrarlayan false-positive üretiyor. Bu kategoride bulgu raporlamadan önce kanıt eşiğini yükselt; şiddeti bir kademe düşürmeyi değerlendir.`,
        scope: 'review-rubric',
        confidence: 0.7,
        parentDecisionEventIds: b.decisionIds,
      });
    } else if (tpCount >= 2 && tpCount / total >= 0.5 && tpCount >= fpCount) {
      out.push({
        pattern: 'repeated-real-issue',
        targetComponent: 'reviewer',
        lessonId: makeId('repeated-real-issue', b.decisionIds),
        rule: `"${category}" kategorisindeki bulgular tekrarlayan şekilde gerçek çıktı ve kabul edildi. Bu kategori güçlü sinyal; rubrikte önceliğini koru.`,
        scope: 'review-rubric',
        confidence: 0.8,
        parentDecisionEventIds: b.decisionIds,
      });
    }
  }

  const latestLesson = new Map<string, EventPayloadMap['LessonLearned']>();
  for (const ev of store.events({ type: 'LessonLearned' })) {
    latestLesson.set(ev.payload.lessonId, ev.payload);
  }
  const retiredIds = new Set([...latestLesson.values()].filter((l) => l.status === 'retired').map((l) => l.lessonId));
  return out.filter((c) => !retiredIds.has(c.lessonId));
}

export async function confirmCandidate(store: VerdictStore, memory: LessonMemory, c: CandidateLesson) {
  const ev = await memory.appendLesson({
    lessonId: c.lessonId, rule: c.rule, scope: c.scope, confidence: c.confidence,
    status: 'active', targetComponent: c.targetComponent, parentDecisionEventIds: c.parentDecisionEventIds,
  });
  memory.render();
  return ev;
}

export interface Proposal {
  proposalId: string; kind: 'lint-rule' | 'regression-test' | 'policy-tweak';
  category: string; title: string; content: Record<string, unknown>; parentDecisionEventIds: string[];
}

export function generateProposals(store: VerdictStore, l2MinDecisions: number): Proposal[] {
  const { decisions, buckets } = collectProductionSignals(store);
  if (decisions.length < l2MinDecisions) return [];
  const applied = new Set(store.events({ type: 'ProposalCreated' }).map((e) => e.payload.proposalId));

  const out: Proposal[] = [];
  const id = (kind: string, cat: string, ids: string[]) =>
    createHash('sha256').update(`${kind}:${cat}:${[...ids].sort().join('|')}`).digest('hex').slice(0, 16);

  for (const [category, b] of buckets) {
    if (b.rejectReasons.length < 2 || b.rejectRuns.size < 3 || applied.has(id('lint-rule', category, b.rejectDecisionIds))) continue;
    out.push({
      proposalId: id('lint-rule', category, b.rejectDecisionIds),
      kind: 'lint-rule',
      category,
      title: `"${category}" bulguları tekrarlıyor — erken yakalayan lint kuralı önerisi`,
      content: { note: 'İnsan onayıyla eslint.config.js kurallarına eklenir; deterministik şablon (faz 2).', category },
      parentDecisionEventIds: b.rejectDecisionIds,
    });
  }
  return out;
}

export async function applyProposal(store: VerdictStore, proposalsDir: string, p: Proposal): Promise<DevloopEvent> {
  assertSafeId(p.proposalId, 'proposalId');
  const dir = resolveContained(proposalsDir, p.proposalId);
  atomicWriteFileSync(
    join(dir, 'PROPOSAL.md'),
    `# ${p.title}\n\nkind: ${p.kind}\ncategory: ${p.category}\n\nİnsan onayı sonrası elle uygulanır — devloop otomatik yazmaz.\n\nDetay: ${JSON.stringify(p.content, null, 2)}\n`,
  );
  return store.append('ProposalCreated', 'learning', p.proposalId, 'learning', {
    proposalId: p.proposalId, kind: p.kind, category: p.category, title: p.title,
    content: p.content, parentDecisionEventIds: p.parentDecisionEventIds,
  });
}
