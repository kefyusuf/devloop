import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeId } from '../contracts/schemas.js';
import { resolveContained } from '../util/safePath.js';
import { safeEnv } from './safeEnv.js';
const run = promisify(execFile);

export type ExecRunner = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export class PrReporter {
  constructor(private readonly repoPath: string, private readonly exec: ExecRunner = run) {}
  async openPr(branch: string, title: string, body: string, taskId: string): Promise<{ url: string | null }> {
    assertSafeId(taskId, 'taskId');
    const dir = join(this.repoPath, '.devloop', 'reports');
    const reportPath = resolveContained(dir, `${taskId}.md`);
    try {
      // I2 (final review): git/gh süreçlerine seçilmiş env geçilir — ANTHROPIC_API_KEY vb. sırlar
      // çocuk sürece sızmaz; git/gh kimlik akışı PATH + GIT_/SSH_ + HOME/UserProfile ayak iziyle yürür.
      const spawnOpts = { cwd: this.repoPath, env: safeEnv(), timeout: 60_000, maxBuffer: 4 * 1024 * 1024 };
      await this.exec('git', ['push', '-u', 'origin', '--', branch], spawnOpts);
      const { stdout } = await this.exec('gh', ['pr', 'create', '--title', title, '--body', body, '--head', branch], spawnOpts);
      return { url: stdout.trim().split('\n').pop() ?? null };
    } catch {
      mkdirSync(dir, { recursive: true });
      writeFileSync(reportPath, `# ${title}\n\nBranch: ${branch}\n\n${body}\n`, 'utf8');
      return { url: null }; // gh yok / remote yok → yerel rapor (insan gate yine insanda)
    }
  }
}
