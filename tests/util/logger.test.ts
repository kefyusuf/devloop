import { describe, it, expect } from 'vitest';
import { createLogger } from '../../src/util/logger.js';

describe('createLogger (issue #9)', () => {
  it('filters log entries below configured level', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'warn', format: 'human', write: (s) => lines.push(s) });
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('WARN');
    expect(lines[0]).toContain('w');
    expect(lines[1]).toContain('ERROR');
    expect(lines[1]).toContain('e');
  });

  it('emits structured JSON lines with runId and metadata in json format', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', format: 'json', runId: 'run-42', write: (s) => lines.push(s) });
    log.info('stage finished', { stage: 'static-gates', durationMs: 120 });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.msg).toBe('stage finished');
    expect(parsed.runId).toBe('run-42');
    expect(parsed.stage).toBe('static-gates');
    expect(parsed.durationMs).toBe(120);
    expect(typeof parsed.ts).toBe('string');
  });

  it('supports child loggers with bound runId and context', () => {
    const lines: string[] = [];
    const root = createLogger({ level: 'info', format: 'json', write: (s) => lines.push(s) });
    const child = root.child({ runId: 'run-99', taskId: 't1' });
    child.warn('fallback used', { reason: 'no remote' });
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.runId).toBe('run-99');
    expect(parsed.taskId).toBe('t1');
    expect(parsed.reason).toBe('no remote');
  });

  it('emits nothing when level is silent', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'silent', format: 'json', write: (s) => lines.push(s) });
    log.error('boom');
    expect(lines).toHaveLength(0);
  });
});
