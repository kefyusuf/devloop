import type { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../../config/config.js';
import { createGatewayOrChain } from '../../gateway/factory.js';
import { loadAppliedPlaybooks } from '../../evolution/evolve.js';
import { BudgetedGateway } from '../../orchestrator/orchestrator.js';
import { createReviewPipeline } from '../../pipeline/factory.js';
import { composeReviewerLessons } from '../composeLessons.js';
import { runReviewDiff } from '../reviewDiff.js';
import { installShutdownHandlers } from '../signals.js';
import type { CliRuntime } from './context.js';

export function registerReviewDiffCommand(program: Command, rt: CliRuntime): void {
  program.command('review-diff').description('PR diff review (CI trigger mode — diff uygulanmaz)')
    .requiredOption('--diff <path>', 'unified diff dosyası; - ise stdin')
    .requiredOption('--task <id>', 'görev/kimlik (ör. pr-12)')
    .option('--json', 'JSON formatında çıktı ver')
    .action(async (opts: { diff: string; task: string; json?: boolean }) => {
      const disposeSignals = installShutdownHandlers(rt.repoDir());
      try {
        const { policy } = loadConfig(rt.repoDir());
        const diffText = opts.diff === '-' ? readFileSync(0, 'utf8') : readFileSync(opts.diff, 'utf8');
        const mem = rt.memory();
        const gateway = new BudgetedGateway(createGatewayOrChain(policy), policy.budgetUsd, () => {});
        const playbooks = loadAppliedPlaybooks(rt.repoDir());
        const reviewerLessons = composeReviewerLessons([mem, playbooks]);
        // Issue #8: respect policy.gates instead of hardcoding the 5 gate names
        const gateOverride = { ...policy, gates: policy.gates, advisory: [] };
        const fullOverride = { ...policy, gates: policy.gates, advisory: ['llm-ensemble'] };
        const gatePipeline = createReviewPipeline({ policy, repoPath: rt.repoDir(), includeAdvisory: false, policyOverride: gateOverride });
        const fullPipeline = createReviewPipeline({ policy, repoPath: rt.repoDir(), gateway, reviewerLessons, includeAdvisory: true, policyOverride: fullOverride });
        const r = await runReviewDiff({
          diffText,
          taskSpecId: opts.task,
          gatePipeline,
          fullPipeline,
          store: rt.store(),
          policy,
          repoPath: rt.repoDir(),
        });
        if (opts.json) {
          console.log(JSON.stringify(r, null, 2));
        } else {
          console.log(`review-diff: exit=${r.exitCode} gateFailed=${r.gateFailed ?? '-'} findings=${r.findings.length}`);
        }
        process.exitCode = r.exitCode;
      } finally {
        disposeSignals();
      }
    });
}
