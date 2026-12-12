import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Returns true if a relative path escapes its base directory (is "..", starts with "../" or "..\\", or is absolute). */
export function isPathEscaping(relPath: string): boolean {
  return relPath === '..' || relPath.startsWith('..' + sep) || isAbsolute(relPath);
}

/**
 * Resolves segments under baseDir and verifies the resolved target remains strictly inside baseDir.
 * Rejects empty relative resolution (baseDir itself) and any path traversal escape.
 */
export function resolveContained(baseDir: string, ...segments: string[]): string {
  const root = resolve(baseDir);
  const target = resolve(root, ...segments);
  const rel = relative(root, target);
  if (rel === '' || isPathEscaping(rel)) {
    throw new Error(`Yol kaçışı reddedildi: ${segments.join('/')}`);
  }
  return target;
}
