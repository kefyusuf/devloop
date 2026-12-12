import type { Command } from 'commander';
import { join } from 'node:path';
import { generateGoldenDrafts, acceptDraft, discardDraft, readGoldenDraftFiles } from '../../golden/draft.js';
import type { CliRuntime } from './context.js';

export function registerGoldenCommand(program: Command, rt: CliRuntime): void {
  const goldenCmd = program.command('golden').description('golden dataset küratörlüğü');
  goldenCmd.command('draft').option('--from-run <runId>').action(async (opts: { fromRun?: string }) => {
    const r = await generateGoldenDrafts({
      store: rt.store(),
      repoPath: rt.repoDir(),
      draftsDir: join(rt.repoDir(), '.devloop', 'golden-drafts'),
      ...(opts.fromRun ? { fromRun: opts.fromRun } : {}),
    });
    console.log(JSON.stringify(r, null, 2));
  });
  goldenCmd.command('list').option('--json', 'JSON formatında çıktı ver').action(async (opts: { json?: boolean }) => {
    const names = readGoldenDraftFiles(rt.repoDir());
    if (opts.json) {
      console.log(JSON.stringify({ drafts: names }, null, 2));
      return;
    }
    console.log(names.join('\n') || '(taslak yok)');
  });
  goldenCmd.command('accept').argument('<draftId>').action(async (id: string) => {
    acceptDraft(join(rt.repoDir(), '.devloop', 'golden-drafts'), join(rt.repoDir(), '.devloop', 'golden'), id);
    console.log('Golden görev kabul edildi.');
  });
  goldenCmd.command('discard').argument('<draftId>').action(async (id: string) => {
    discardDraft(join(rt.repoDir(), '.devloop', 'golden-drafts'), id);
    console.log('Taslak atıldı.');
  });
}
