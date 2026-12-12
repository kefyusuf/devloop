import { Command } from 'commander';
import { createCliRuntime } from './commands/context.js';
import { registerRunCommand } from './commands/runCmd.js';
import { registerStatusCommand } from './commands/statusCmd.js';
import { registerLearnCommand } from './commands/learnCmd.js';
import { registerDecideCommand } from './commands/decideCmd.js';
import { registerReviewDiffCommand } from './commands/reviewDiffCmd.js';
import { registerEvalCommand } from './commands/evalCmd.js';
import { registerEvolveCommand } from './commands/evolveCmd.js';
import { registerGoldenCommand } from './commands/goldenCmd.js';

// Re-export resolveL3 for backward compatibility with existing consumers and tests.
export { resolveL3 } from '../evolution/l3Gate.js';

export function buildCli(workDir = process.cwd()): Command {
  const program = new Command();
  program
    .name('devloop')
    .description('AI geliştirme + otomatik review döngüsü (trusted repos only)')
    .option('--verbose', 'detaylı loglama (LOG_LEVEL=debug)')
    .option('--quiet', 'yalnız hata logları (LOG_LEVEL=error)')
    .hook('preAction', (thisCommand) => {
      const opts = thisCommand.opts<{ verbose?: boolean; quiet?: boolean }>();
      if (opts.verbose && opts.quiet) {
        throw new Error('--verbose ve --quiet aynı anda verilemez');
      }
      if (opts.verbose) process.env.LOG_LEVEL = 'debug';
      else if (opts.quiet) process.env.LOG_LEVEL = 'error';
    });
  const rt = createCliRuntime(workDir);

  registerRunCommand(program, rt);
  registerStatusCommand(program, rt);
  registerLearnCommand(program, rt);
  registerDecideCommand(program, rt);
  registerReviewDiffCommand(program, rt);
  registerEvalCommand(program, rt);
  registerEvolveCommand(program, rt);
  registerGoldenCommand(program, rt);

  return program;
}
