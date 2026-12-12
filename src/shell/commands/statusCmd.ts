import type { Command } from 'commander';
import { loadConfig } from '../../config/config.js';
import { validateChain } from '../../store/store.js';
import { loadGoldenTasks } from '../../eval/golden.js';
import { readGoldenDraftFiles } from '../../golden/draft.js';
import { validateConfiguredModels } from '../../gateway/modelCheck.js';
import { lastEvalRun, resolveL3 } from '../../evolution/l3Gate.js';
import type { CliRuntime } from './context.js';

export function registerStatusCommand(program: Command, rt: CliRuntime): void {
  program.command('status')
    .option('--check-models', 'yapılandırılmış LLM model kimliklerini sağlayıcı API üzerinden doğrula')
    .action(async (opts: { checkModels?: boolean }) => {
      const s = rt.store();
      const chain = validateChain(s.readAll());
      const { policy } = loadConfig(rt.repoDir());
      const goldenCount = loadGoldenTasks(rt.repoDir()).tasks.length;
      const goldenDrafts = readGoldenDraftFiles(rt.repoDir()).length;
      const lastEvalScore = lastEvalRun(s, 'production')?.payload.score ?? null;
      const l3 = resolveL3(s, goldenCount, policy);
      let modelStatus = '';
      if (opts.checkModels) {
        const check = await validateConfiguredModels(policy);
        if (!check.checked) {
          modelStatus = ' models=skipped(no-key)';
        } else if (check.missing.length === 0) {
          modelStatus = ' models=ok';
        } else {
          modelStatus = ` models=INVALID(${check.missing.map((m) => `${m.provider}:${m.model}`).join(',')})`;
          process.exitCode = 1;
        }
      }
      console.log(`runs=${s.events({ type: 'RunStarted' }).length} prs=${s.events({ type: 'PRCreated' }).length} blocked=${s.events({ type: 'TaskBlocked' }).length} decisions=${s.events({ type: 'HumanDecision' }).length} lessons=${s.events({ type: 'LessonLearned' }).length} chain=${chain.ok ? 'ok' : 'BROKEN: ' + chain.errors.join('; ')} goldenCount=${goldenCount} goldenDrafts=${goldenDrafts} l3Active=${l3.active} l3Source=${l3.source} lastEvalScore=${lastEvalScore}${modelStatus}`);
    });
}
