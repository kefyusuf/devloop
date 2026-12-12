import type { Command } from 'commander';
import { resolve } from 'node:path';
import { loadConfig } from '../../config/config.js';
import { createGatewayOrChain } from '../../gateway/factory.js';
import { assertConfiguredModelsValid } from '../../gateway/modelCheck.js';
import { LlmGeneratorBackend } from '../../generator/generator.js';
import { loadAppliedPlaybooks } from '../../evolution/evolve.js';
import { Orchestrator, BudgetedGateway } from '../../orchestrator/orchestrator.js';
import { createReviewPipeline } from '../../pipeline/factory.js';
import { PrReporter } from '../pr.js';
import { composeReviewerLessons } from '../composeLessons.js';
import { installShutdownHandlers } from '../signals.js';
import type { CliRuntime } from './context.js';

export function registerRunCommand(program: Command, rt: CliRuntime): void {
  program.command('run')
    .argument('[tasksFile]', 'görev listesi', 'tasks.json')
    .option('--skip-model-check', 'başlangıç model kimliği API doğrulamasını atla')
    .action(async (tasksFile: string, opts: { skipModelCheck?: boolean }) => {
      const { policy } = loadConfig(rt.repoDir());
      if (!opts.skipModelCheck) {
        await assertConfiguredModelsValid(policy);
      }
      const s = rt.store();
      const mem = rt.memory();
      const gateway = new BudgetedGateway(createGatewayOrChain(policy), policy.budgetUsd, () => {});
      const playbooks = loadAppliedPlaybooks(rt.repoDir());
      const reviewerLessons = composeReviewerLessons([mem, playbooks]);
      const pipeline = createReviewPipeline({ policy, repoPath: rt.repoDir(), gateway, reviewerLessons, includeAdvisory: true });
      const orchestrator = new Orchestrator({
        store: s,
        backend: new LlmGeneratorBackend(gateway, mem, playbooks),
        pipeline,
        gateway,
        policy,
        repoPath: rt.repoDir(),
        pr: new PrReporter(rt.repoDir()),
      });

      const disposeSignals = installShutdownHandlers(rt.repoDir());
      try {
        const summary = await orchestrator.run(resolve(rt.repoDir(), tasksFile));
        mem.render();
        console.log(JSON.stringify(summary, null, 2));
      } finally {
        disposeSignals();
      }
    });
}
