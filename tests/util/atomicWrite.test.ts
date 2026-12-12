import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteFileSync } from '../../src/util/atomicWrite.js';

describe('atomicWriteFileSync (issue #6)', () => {
  it('creates parent directories, writes content atomically, and leaves no temp files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-'));
    const target = join(dir, 'nested', 'state.json');
    atomicWriteFileSync(target, '{"v":1}\n');
    expect(readFileSync(target, 'utf8')).toBe('{"v":1}\n');
    atomicWriteFileSync(target, '{"v":2}\n');
    expect(readFileSync(target, 'utf8')).toBe('{"v":2}\n');
    expect(readdirSync(join(dir, 'nested'))).toEqual(['state.json']);
  });
});
