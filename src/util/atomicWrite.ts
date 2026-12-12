import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Atomically writes a file via same-directory temporary file + fsync + rename.
 * Ensures parent directories exist and cleans up temp artifacts on failure so
 * the target file is never left partially written or corrupted.
 */
export function atomicWriteFileSync(targetPath: string, content: string | Buffer): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx');
    writeFileSync(fd, content, typeof content === 'string' ? { encoding: 'utf8' } : undefined);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}
