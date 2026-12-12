import type { Command } from 'commander';
import { join } from 'node:path';
import { loadConfig, type Policy } from '../../config/config.js';
import { createGatewayOrChain } from '../../gateway/factory.js';
import { BudgetedGateway } from '../../orchestrator/orchestrator.js';
import {
  generateEvolutionCandidates, writeShadowCandidates, applyEvolution, loadCandidate,
  candidatePlaybookProvider, generateLlmMutations, retirePlaybook,
  type EvolveContext, type EvolutionCandidate, type LlmMutationDraft,
} from '../../evolution/evolve.js';
import { evalRunToSummary, lastEvalRun, resolveL3 } from '../../evolution/l3Gate.js';
import { runEval, type EvalSummary } from '../../eval/evalRunner.js';
import { loadGoldenTasks } from '../../eval/golden.js';
import { createReviewPipeline } from '../../pipeline/factory.js';
import { installShutdownHandlers } from '../signals.js';
import type { CliRuntime } from './context.js';

export function registerEvolveCommand(program: Command, rt: CliRuntime): void {
  const evolveCtx = (policy: Policy): EvolveContext => ({
    store: rt.store(),
    playbookDir: join(rt.repoDir(), '.devloop', 'playbooks'),
    candidateDir: join(rt.repoDir(), '.devloop', 'candidates'),
    goldenCount: loadGoldenTasks(rt.repoDir()).tasks.length,
    l3MinGoldenTasks: policy.l3MinGoldenTasks,
  });

  const evolve = program.command('evolve').description('L3 evrim: shadow aday üretimi + golden-gerileme kapılı apply');
  evolve.option('--shadow', 'playbook aday üretimi + shadow eval')
    .option('--llm', 'shadow sonrası LLM üretimli mutasyon taslakları (R19 — l3Active + gerileme kapılı, anahtarsız fail-closed)')
    .action(async (opts: { shadow?: boolean; llm?: boolean }) => {
      const disposeSignals = installShutdownHandlers(rt.repoDir());
      try {
        if (!opts.shadow) throw new Error('--shadow gerekli (v3: yalnız shadow modu desteklenir)');
        const { policy } = loadConfig(rt.repoDir());
        const s = rt.store();
        const ctx = evolveCtx(policy);
        const baseEv = lastEvalRun(s, 'production');
        if (!baseEv) throw new Error('Önce production eval koşun');
        const baseline = evalRunToSummary(baseEv.payload, policy.l3MinGoldenTasks);

        const l3 = resolveL3(s, ctx.goldenCount, policy);
        if (!l3.active) {
          console.log(JSON.stringify({
            l3Active: false,
            message: `L3 eşik altı (l3MinGoldenTasks=${policy.l3MinGoldenTasks}, golden=${ctx.goldenCount}, multiEvalTotal=${l3.multiEvalTotal ?? 0}) — eval koşulmadı`,
          }, null, 2));
          return;
        }

        const candidates = generateEvolutionCandidates(ctx, baseline);
        writeShadowCandidates(ctx, candidates);
        const provider = candidatePlaybookProvider(ctx);
        const gateway = new BudgetedGateway(createGatewayOrChain(policy), policy.budgetUsd, () => {});
        const pipeline = createReviewPipeline({
          policy,
          repoPath: rt.repoDir(),
          gateway,
          reviewerLessons: provider,
          includeAdvisory: true,
          policyOverride: policy,
        });
        const shadowEval = await runEval({
          repoPath: rt.repoDir(),
          pipeline,
          policy,
          store: s,
          l3MinGoldenTasks: policy.l3MinGoldenTasks,
          candidate: { label: 'evolve-shadow' },
        });

        const out: {
          candidates: EvolutionCandidate[];
          shadowEval: EvalSummary;
          baseline: { evalId: string; failed: number; score: number };
          llmMutations?: LlmMutationDraft[];
        } = {
          candidates,
          shadowEval,
          baseline: { evalId: baseline.evalId, failed: baseline.failed, score: baseline.score },
        };

        if (opts.llm) {
          try {
            const mutGateway = new BudgetedGateway(createGatewayOrChain(policy), policy.budgetUsd, () => {});
            out.llmMutations = await generateLlmMutations({ ctx, gateway: mutGateway, baseline, shadowEval });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error(`evolve --llm başarısız: ${msg}`);
            process.exitCode = 1;
          }
        }
        console.log(JSON.stringify(out, null, 2));
      } finally {
        disposeSignals();
      }
    });

  evolve.command('apply').argument('<evoId>')
    .description('adayı golden-gerileme kapısıyla playbook staging dizinine yaz')
    .action(async (evoId: string) => {
      const { policy } = loadConfig(rt.repoDir());
      const s = rt.store();
      const ctx = evolveCtx(policy);
      const candidate = loadCandidate(ctx, evoId);
      if (!candidate) throw new Error('Aday bulunamadı');
      const baseEv = lastEvalRun(s, 'production');
      if (!baseEv) throw new Error('Önce production eval koşun');
      const shadowEv = lastEvalRun(s, 'shadow');
      if (!shadowEv) throw new Error('Önce evolve --shadow koşun');
      await applyEvolution(
        ctx,
        candidate,
        evalRunToSummary(shadowEv.payload, policy.l3MinGoldenTasks),
        evalRunToSummary(baseEv.payload, policy.l3MinGoldenTasks),
      );
      console.log(`Evrim uygulandı: ${evoId} — playbook staging dosyası yazıldı (insan devreye alır) + ProposalCreated kaydedildi.`);
    });

  evolve.command('retire').argument('<evoId>')
    .description('uygulanmış playbook staging dosyasını devre dışı bırak (rollback)')
    .action(async (evoId: string) => {
      const removed = retirePlaybook(join(rt.repoDir(), '.devloop', 'playbooks'), evoId);
      if (!removed) throw new Error(`Playbook bulunamadı: ${evoId}`);
      console.log(`Playbook devre dışı bırakıldı: ${evoId}`);
    });
}
