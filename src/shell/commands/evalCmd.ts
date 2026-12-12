import type { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../config/config.js';
import { createGatewayOrChain } from '../../gateway/factory.js';
import { loadAppliedPlaybooks } from '../../evolution/evolve.js';
import { BudgetedGateway } from '../../orchestrator/orchestrator.js';
import { runEval, type EvalSummary } from '../../eval/evalRunner.js';
import { loadGoldenTasks } from '../../eval/golden.js';
import { createReviewPipeline } from '../../pipeline/factory.js';
import { composeReviewerLessons } from '../composeLessons.js';
import { installShutdownHandlers } from '../signals.js';
import type { CliRuntime } from './context.js';

export function registerEvalCommand(program: Command, rt: CliRuntime): void {
  program.command('eval')
    .description('golden task eval — production pipeline veya aday policy karşılaştırması (shadow)')
    .option('--candidate <policyDir>', 'aday policy dizini (policy.yaml içerir)')
    .option('--full', 'ensemble dahil koş (LLM çağrısı yapar)')
    .option('--repos <paths>', 'multi-repo eval, R30 kuralı: virgülle ayrık hedef repo yolları — golden set agregasyonu')
    .action(async (opts: { candidate?: string; full?: boolean; repos?: string }) => {
      const disposeSignals = installShutdownHandlers(rt.repoDir());
      try {
        if (opts.candidate && !existsSync(join(opts.candidate, 'policy.yaml'))) {
          throw new Error(`aday policy dizininde policy.yaml yok: ${opts.candidate}`);
        }
        const effPolicy = opts.candidate ? loadConfig(opts.candidate).policy : loadConfig(rt.repoDir()).policy;

        if (opts.repos !== undefined) {
          const paths = opts.repos.split(',').map((p) => p.trim());
          if (paths.some((p) => p.length === 0)) throw new Error(`boş repo yolu: ${opts.repos}`);
          const repos = paths.map((p) => resolve(p));
          const dup = repos.find((p, i) => repos.indexOf(p) !== i);
          if (dup) throw new Error(`duplicate repo yolu: ${dup}`);
          for (const repo of repos) {
            if (!existsSync(repo)) throw new Error(`hedef repo yolu yok: ${repo}`);
          }
          const goldenCounts = repos.map((r) => loadGoldenTasks(r).tasks.length);
          if (goldenCounts.reduce((a, b) => a + b, 0) === 0) {
            throw new Error('hiçbir hedef repoda golden task yok');
          }
          const gateway = opts.full ? new BudgetedGateway(createGatewayOrChain(effPolicy), effPolicy.budgetUsd, () => {}) : undefined;
          const reviewerLessons = gateway ? composeReviewerLessons([rt.memory(), loadAppliedPlaybooks(rt.repoDir())]) : undefined;
          const perRepo: Array<EvalSummary & { repo: string }> = [];
          const multiEvalId = `multi-${Date.now()}-${randomUUID().slice(0, 8)}`;

          for (const repo of repos) {
            const pipeline = createReviewPipeline({
              policy: effPolicy,
              repoPath: repo,
              gateway,
              reviewerLessons,
              includeAdvisory: Boolean(opts.full),
            });
            const summary = await runEval({
              repoPath: repo,
              pipeline,
              policy: effPolicy,
              store: rt.store(),
              l3MinGoldenTasks: effPolicy.l3MinGoldenTasks,
              ...(opts.candidate ? { candidate: { label: opts.candidate } } : {}),
              repo,
              multiEvalId,
            });
            perRepo.push({ ...summary, repo });
          }

          const totalTasks = perRepo.reduce((a, s) => a + s.goldenCount, 0);
          const totalPassed = perRepo.reduce((a, s) => a + s.passed, 0);
          const totalFailed = perRepo.reduce((a, s) => a + s.failed, 0);
          const weightedScore = totalTasks === 0 ? 0 : Math.round(perRepo.reduce((a, s) => a + s.score * s.goldenCount, 0) / totalTasks * 10) / 10;
          const mergedInvalid = perRepo.flatMap((s) => s.invalid);
          console.log(JSON.stringify({ perRepo, aggregate: { totalTasks, totalPassed, totalFailed, weightedScore, mergedInvalid } }, null, 2));
          return;
        }

        const gateway = opts.full ? new BudgetedGateway(createGatewayOrChain(effPolicy), effPolicy.budgetUsd, () => {}) : undefined;
        const reviewerLessons = gateway ? composeReviewerLessons([rt.memory(), loadAppliedPlaybooks(rt.repoDir())]) : undefined;
        const pipeline = createReviewPipeline({
          policy: effPolicy,
          repoPath: rt.repoDir(),
          gateway,
          reviewerLessons,
          includeAdvisory: Boolean(opts.full),
        });
        const summary = await runEval({
          repoPath: rt.repoDir(),
          pipeline,
          policy: effPolicy,
          store: rt.store(),
          l3MinGoldenTasks: effPolicy.l3MinGoldenTasks,
          ...(opts.candidate ? { candidate: { label: opts.candidate } } : {}),
        });
        console.log(JSON.stringify(summary, null, 2));
      } finally {
        disposeSignals();
      }
    });
}
