import type { Command } from 'commander';
import { join } from 'node:path';
import { loadConfig } from '../../config/config.js';
import { generateCandidates, confirmCandidate, generateProposals, applyProposal } from '../../learning/learn.js';
import type { CliRuntime } from './context.js';

export function registerLearnCommand(program: Command, rt: CliRuntime): void {
  const learn = program.command('learn').description('aday dersleri listele/onayla');
  learn.action(async () => {
    const { policy } = loadConfig(rt.repoDir());
    const s = rt.store();
    const candidates = generateCandidates(s);
    const listed = candidates.map((c) => `${c.lessonId}  [${c.pattern}→${c.targetComponent}]  ${c.rule}`).join('\n');
    if (listed) { console.log(listed); return; }
    const decisions = s.events({ type: 'HumanDecision' });
    console.log(decisions.length < policy.l2MinDecisions
      ? `L2 devre dışı (l2MinDecisions=${policy.l2MinDecisions}, mevcut: ${decisions.length})`
      : '(aday yok)');
  });
  learn.command('confirm').argument('<lessonId>').action(async (lessonId: string) => {
    const s = rt.store();
    const c = generateCandidates(s).find((x) => x.lessonId === lessonId);
    if (!c) throw new Error('Aday bulunamadı');
    await confirmCandidate(s, rt.memory(), c);
    console.log('Aktif edildi + render edildi.');
  });
  learn.command('reject').argument('<lessonId>').action(async (lessonId: string) => {
    const s = rt.store();
    const mem = rt.memory();
    const candidate = generateCandidates(s).find((x) => x.lessonId === lessonId);
    if (candidate) {
      await mem.appendLesson({
        lessonId: candidate.lessonId, rule: candidate.rule, scope: candidate.scope,
        confidence: candidate.confidence, status: 'retired', targetComponent: candidate.targetComponent,
        parentDecisionEventIds: [],
      });
      mem.render();
      console.log('Aday reddedildi (tombstone yazıldı).');
      return;
    }
    const isActive = s.events({ type: 'LessonLearned' }).some((e) => e.payload.lessonId === lessonId && e.payload.status === 'active');
    if (!isActive) throw new Error('Aday veya aktif ders bulunamadı');
    await mem.markRetired(lessonId, []);
    console.log('Retired.');
  });
  learn.command('proposals').action(async () => {
    const { policy } = loadConfig(rt.repoDir());
    const proposals = generateProposals(rt.store(), policy.l2MinDecisions);
    console.log(proposals.map((p) => `${p.proposalId}  [${p.kind}]  ${p.category} — ${p.title}`).join('\n') || '(öneri yok)');
  });
  learn.command('apply').argument('<proposalId>').action(async (proposalId: string) => {
    const { policy } = loadConfig(rt.repoDir());
    const s = rt.store();
    const p = generateProposals(s, policy.l2MinDecisions).find((x) => x.proposalId === proposalId);
    if (!p) throw new Error('Öneri bulunamadı veya eşik altında');
    await applyProposal(s, join(rt.repoDir(), '.devloop', 'proposals'), p);
    console.log('Öneri kaydedildi (ProposalCreated) + PROPOSAL.md yazıldı — insan onayı bekler.');
  });
}
