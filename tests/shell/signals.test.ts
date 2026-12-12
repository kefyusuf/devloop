import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installShutdownHandlers } from '../../src/shell/signals.js';
import { Orchestrator } from '../../src/orchestrator/orchestrator.js';
import { VerdictStore } from '../../src/store/store.js';
import { ReviewPipeline } from '../../src/pipeline/pipeline.js';
import { loadConfig } from '../../src/config/config.js';
import type { StageResult } from '../../src/contracts/review.js';

describe('installShutdownHandlers (issue #9)', () => {
  it('writes .devloop/STOP on first SIGTERM without force exiting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-term-'));
    const emitter = new EventEmitter();
    const forceExit = vi.fn();
    const writes: string[] = [];
    const dispose = installShutdownHandlers(dir, {
      target: emitter,
      onForceExit: forceExit,
      stderr: (line) => writes.push(line),
    });

    try {
      emitter.emit('SIGTERM');
      const stopFile = join(dir, '.devloop', 'STOP');
      expect(existsSync(stopFile)).toBe(true);
      expect(readFileSync(stopFile, 'utf8')).toContain('SIGTERM');
      expect(forceExit).not.toHaveBeenCalled();
      expect(writes.join('\n')).toContain('SIGTERM');
    } finally {
      dispose();
    }
  });

  it('writes .devloop/STOP on first SIGINT and calls onForceExit(130) on second SIGINT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-int-'));
    const emitter = new EventEmitter();
    const forceExit = vi.fn();
    const writes: string[] = [];
    const dispose = installShutdownHandlers(dir, {
      target: emitter,
      onForceExit: forceExit,
      stderr: (line) => writes.push(line),
    });

    try {
      emitter.emit('SIGINT');
      expect(existsSync(join(dir, '.devloop', 'STOP'))).toBe(true);
      expect(forceExit).not.toHaveBeenCalled();

      emitter.emit('SIGINT');
      expect(forceExit).toHaveBeenCalledTimes(1);
      expect(forceExit).toHaveBeenCalledWith(130);
    } finally {
      dispose();
    }
  });

  it('calls onForceExit(143) on second SIGTERM', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-term2-'));
    const emitter = new EventEmitter();
    const forceExit = vi.fn();
    const dispose = installShutdownHandlers(dir, {
      target: emitter,
      onForceExit: forceExit,
      stderr: () => {},
    });

    try {
      emitter.emit('SIGTERM');
      emitter.emit('SIGTERM');
      expect(forceExit).toHaveBeenCalledWith(143);
    } finally {
      dispose();
    }
  });

  it('removes both SIGINT and SIGTERM listeners when disposed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sig-disp-'));
    const emitter = new EventEmitter();
    const dispose = installShutdownHandlers(dir, {
      target: emitter,
      onForceExit: vi.fn(),
      stderr: () => {},
    });

    expect(emitter.listenerCount('SIGINT')).toBe(1);
    expect(emitter.listenerCount('SIGTERM')).toBe(1);
    dispose();
    expect(emitter.listenerCount('SIGINT')).toBe(0);
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
  });

  it('SIGTERM stops Orchestrator run cleanly via .devloop/STOP and cleans up worktrees', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'sig-orch-'));
    writeFileSync(join(repo, 'README.md'), '# fixture\n');
    execSync('git init -b main && git config user.email t@t && git config user.name t && git add . && git commit -m init', { cwd: repo });
    const tasksPath = join(repo, 'tasks.json');
    writeFileSync(tasksPath, JSON.stringify([
      { id: 't1', description: 'task 1', acceptanceCriteria: ['a'], filesScope: [] },
      { id: 't2', description: 'task 2', acceptanceCriteria: ['b'], filesScope: [] },
    ]));

    const emitter = new EventEmitter();
    const dispose = installShutdownHandlers(repo, { target: emitter, onForceExit: vi.fn(), stderr: () => {} });
    const base = loadConfig(process.cwd()).policy;
    const policy = { ...base, gates: ['static-gates'], advisory: [], maxFixTours: 3, budgetUsd: 2.0 };
    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    let generated = 0;

    try {
      const orch = new Orchestrator({
        store,
        backend: {
          id: 'fake',
          generate: vi.fn(async () => {
            generated += 1;
            // Trigger SIGTERM during first fix tour of t1
            emitter.emit('SIGTERM');
            return { diff: '', intent: 'i', rejectedAlternatives: [], testEvidence: '', files: [{ path: 'src/a.ts', content: 'export const a=1;\n' }] };
          }),
        },
        pipeline: new ReviewPipeline([{
          name: 'static-gates',
          kind: 'gate',
          evaluate: async (): Promise<StageResult> => ({
            status: 'fail',
            findings: [{ id: 'f1', stage: 'static-gates', category: 'lint', severity: 'required', confidence: 1, corroborated: false, evidence: { file: 'src/a.ts', line: 1 } }],
            durationMs: 1,
          }),
        }], policy),
        gateway: { complete: vi.fn(async () => ({ data: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })) } as never,
        policy,
        repoPath: repo,
        pr: { openPr: vi.fn(async () => ({ url: null })) } as never,
      });

      const summary = await orch.run(tasksPath);
      expect(existsSync(join(repo, '.devloop', 'STOP'))).toBe(true);
      expect(summary.aborted).toBe('kill');
      expect(generated).toBe(1); // stopped before fix tour 2 and before task t2
      const wtDir = join(repo, '.devloop', 'worktrees');
      expect(existsSync(wtDir) ? readdirSync(wtDir) : []).toEqual([]); // zero orphan worktrees
    } finally {
      dispose();
    }
  });
});
