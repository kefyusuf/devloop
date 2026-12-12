import type { Command } from 'commander';
import { DecisionReason } from '../../contracts/schemas.js';
import { resolveRunIdForTask } from '../../evolution/l3Gate.js';
import type { CliRuntime } from './context.js';

export function registerDecideCommand(program: Command, rt: CliRuntime): void {
  program.command('decide').requiredOption('--task <id>').option('--accept').option('--reject')
    .option('--run <runId>', 'run_id (auto-resolve override; manuel karar için --run manual)')
    .requiredOption('--reason <reason>').option('--note <note>').option('--findings <ids>')
    .action(async (opts: { task: string; accept?: boolean; reject?: boolean; run?: string; reason: string; note?: string; findings?: string }) => {
      if (opts.accept && opts.reject) {
        throw new Error('--accept ve --reject aynı anda verilemez');
      }
      const decision = opts.accept ? 'accept' : opts.reject ? 'reject' : null;
      if (!decision) throw new Error('--accept veya --reject gerekli');
      const reason = DecisionReason.parse(opts.reason);
      const runId = opts.run ?? resolveRunIdForTask(rt.store(), opts.task);
      if (!runId) throw new Error(`Görev için koşum bulunamadı: ${opts.task} — önce run, sonra decide veya --run ile belirtin`);
      await rt.store().append('HumanDecision', runId, opts.task, 'human', {
        decision,
        reason,
        note: opts.note,
        parentFindingEventIds: (opts.findings ?? '').split(',').filter(Boolean),
      });
      console.log('Karar kaydedildi.');
    });
}
