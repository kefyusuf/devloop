import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PrReporter } from '../../src/shell/pr.js';

describe('PrReporter security hardening (issue #1)', () => {
  it('passes "--" separator before branch in git push', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-sep-'));
    const calls: Array<{ file: string; args: string[] }> = [];
    const execSpy = vi.fn(async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (file === 'gh') return { stdout: 'https://github.com/org/repo/pull/1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const pr = new PrReporter(dir, execSpy as never);
    const res = await pr.openPr('devloop/t1', 't1: intent', 'body', 't1');
    expect(res.url).toBe('https://github.com/org/repo/pull/1');
    expect(calls[0]).toEqual({ file: 'git', args: ['push', '-u', 'origin', '--', 'devloop/t1'] });
    expect(calls[1]).toEqual({ file: 'gh', args: ['pr', 'create', '--title', 't1: intent', '--body', 'body', '--head', 'devloop/t1'] });
  });

  it('rejects traversal or slash taskId before running git/gh or writing report files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-id-'));
    const execSpy = vi.fn(async () => { throw new Error('push failed'); });
    const pr = new PrReporter(dir, execSpy as never);
    for (const badId of ['../escape', 'a/b', 'a\\b', 'a..b', '-flag', '']) {
      await expect(pr.openPr('devloop/x', 'title', 'body', badId), badId).rejects.toThrow();
    }
    expect(execSpy).not.toHaveBeenCalled();
    expect(existsSync(join(dir, '.devloop', 'escape.md'))).toBe(false);
    expect(existsSync(join(dir, '.devloop', 'reports'))).toBe(false);
  });

  it('writes local report inside .devloop/reports and emits stderr warning when git push fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-fb-'));
    const execSpy = vi.fn(async () => { throw new Error('no remote'); });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const pr = new PrReporter(dir, execSpy as never);
      const res = await pr.openPr('devloop/t1', 't1: intent', 'hello body', 't1');
      expect(res.url).toBeNull();
      const reportPath = join(dir, '.devloop', 'reports', 't1.md');
      expect(existsSync(reportPath)).toBe(true);
      expect(readFileSync(reportPath, 'utf8')).toContain('hello body');
      const output = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(output).toContain('no remote');
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
