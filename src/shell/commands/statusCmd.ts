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
    .option('--json', 'JSON formatında çıktı ver')
    .action(async (opts: { checkModels?: boolean; json?: boolean }) => {
      const s = rt.store();
      const chain = validateChain(s.readAll());
      const { policy } = loadConfig(rt.repoDir());
      const goldenCount = loadGoldenTasks(rt.repoDir()).tasks.length;
      const goldenDrafts = readGoldenDraftFiles(rt.repoDir()).length;
      const lastEvalScore = lastEvalRun(s, 'production')?.payload.score ?? null;
      const l3 = resolveL3(s, goldenCount, policy);
      const runs = s.events({ type: 'RunStarted' }).length;
      const prs = s.events({ type: 'PRCreated' }).length;
      const blocked = s.events({ type: 'TaskBlocked' }).length;
      const decisions = s.events({ type: 'HumanDecision' }).length;
      const lessons = s.events({ type: 'LessonLearned' }).length;

      let modelStatus = '';
      let modelsInfo: { checked: boolean; ok: boolean; missing: Array<{ provider: string; model: string }> } | undefined;
      if (opts.checkModels) {
        const check = await validateConfiguredModels(policy);
        modelsInfo = { checked: check.checked, ok: check.missing.length === 0, missing: check.missing };
        if (!check.checked) {
          modelStatus = ' models=skipped(no-key)';
        } else if (check.missing.length === 0) {
          modelStatus = ' models=ok';
        } else {
          modelStatus = ` models=INVALID(${check.missing.map((m) => `${m.provider}:${m.model}`).join(',')})`;
          process.exitCode = 1;
        }
      }
      if (opts.json) {
        console.log(JSON.stringify({
          runs,
          prs,
          blocked,
          decisions,
          lessons,
          chain,
          goldenCount,
          goldenDrafts,
          l3Active: l3.active,
          l3Source: l3.source,
          lastEvalScore,
          ...(modelsInfo ? { models: modelsInfo } : {}),
        }, null, 2));
        return;
      }
      console.log(`runs=${runs} prs=${prs} blocked=${blocked} decisions=${decisions} lessons=${lessons} chain=${chain.ok ? 'ok' : 'BROKEN: ' + chain.errors.join('; ')} goldenCount=${goldenCount} goldenDrafts=${goldenDrafts} l3Active=${l3.active} l3Source=${l3.source} lastEvalScore=${lastEvalScore}${modelStatus}`);
    });
}
