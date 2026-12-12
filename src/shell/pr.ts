import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { assertSafeId } from '../contracts/schemas.js';
import { atomicWriteFileSync } from '../util/atomicWrite.js';
import { createLogger, type Logger } from '../util/logger.js';
import { resolveContained } from '../util/safePath.js';
import { safeEnv } from './safeEnv.js';
const run = promisify(execFile);

export type ExecRunner = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export class PrReporter {
  private readonly logger: Logger;
  constructor(private readonly repoPath: string, private readonly exec: ExecRunner = run, logger?: Logger) {
    this.logger = logger ?? createLogger();
  }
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
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn('PR creation failed; falling back to local report', { taskId, branch, reportPath, reason });
      atomicWriteFileSync(reportPath, `# ${title}\n\nBranch: ${branch}\n\n${body}\n`);
      return { url: null }; // gh yok / remote yok → yerel rapor (insan gate yine insanda)
    }
  }
}
