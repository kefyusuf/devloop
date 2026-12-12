import { mkdirSync, writeFileSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { Artifact } from '../contracts/schemas.js';
import { isPathEscaping } from '../util/safePath.js';

/**
 * I3 (final review): agent'ın dokunamayacağı politika/kanıt/bağımlılık yüzeyleri — fail-closed.
 * policy.yaml: gate politikası; .devloop/: devloop kanıt günlüğü + worktree'ler; .gitignore:
 * repo sahibinin izin yüzeyi; package.json: bağımlılık yüzeyi (araç zinciri güvenliği).
 * R14 (faz 3 T8): gate-config yüzeyleri de kapalı — tsconfig.json (derleyici politikası),
 * eslint.config.js / .eslintrc.json (lint gate politikası). Aksi halde artifact, gate sonuçlarını
 * değiştirerek kendi çıktısını onaylatabilir (gate-manipülasyonu).
 * R22 (faz 4 T3): kardeş yüzeyler — eski eslintrc formatları (.eslintrc.js/.cjs/.yml) ve alternatif
 * flat-config uzantıları (eslint.config.mjs/.cjs) DA lint-gate politikası yüzeyidir (aynı gerekçe).
 * Issue #1 (P0): canonical denylist + .git/, vitest/stryker/tsconfig configs, eslint.config.{ts,mts,cts},
 * .eslintrc variants, .npmrc, package-lock.json, and .github/workflows/ protection.
 */
const DENIED_EXACT = new Set([
  '',
  'policy.yaml',
  '.gitignore',
  'package.json',
  'package-lock.json',
  '.npmrc',
  'tsconfig.json',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
]);

const DENIED_PREFIXES = ['.devloop', '.git', '.github/workflows'] as const;

const DENIED_PATTERNS: readonly RegExp[] = [
  /^vitest\.config\.[^/]+$/,
  /^stryker\.config\.[^/]+$/,
  /^tsconfig\.[^/]+\.json$/,
  /^\.eslintrc[^/]*$/,
];

function isDeniedCanonicalPath(canonRel: string): boolean {
  if (DENIED_EXACT.has(canonRel)) return true;
  if (DENIED_PREFIXES.some((prefix) => canonRel === prefix || canonRel.startsWith(prefix + '/'))) return true;
  return DENIED_PATTERNS.some((pattern) => pattern.test(canonRel));
}

function assertNotSymlink(targetPath: string, displayPath: string): void {
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Sembolik bağ hedefi reddedildi: ${displayPath}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** A5: canonicalization + `..` reddi + symlink denetimi. Repo dışına yazma yok. */
export async function applyArtifact(repoPath: string, artifact: Artifact): Promise<void> {
  const root = realpathSync(resolve(repoPath));
  for (const file of artifact.files) {
    if (file.path.includes('\0')) {
      throw new Error(`Yol kaçışı reddedildi: ${file.path}`);
    }
    const rel = file.path.replaceAll('\\', '/');
    const target = resolve(root, rel);
    const relFromRoot = relative(root, target);
    if (isPathEscaping(relFromRoot)) {
      throw new Error(`Yol kaçışı reddedildi: ${file.path}`);
    }
    // Canonical denylist check on normalized relative path (case-insensitive)
    const canonRel = relFromRoot.replaceAll('\\', '/').toLowerCase();
    if (isDeniedCanonicalPath(canonRel)) {
      throw new Error(`Yasaklı yol reddedildi: ${file.path} (politika/kanıt yüzeyleri agent'a kapalıdır)`);
    }
    // A5: check every existing or dangling ancestor segment via lstatSync (swallow ENOENT only)
    let probe = root;
    const segments = relFromRoot.split(/[\\/]/).filter(Boolean).slice(0, -1);
    for (const seg of segments) {
      probe = join(probe, seg);
      assertNotSymlink(probe, file.path);
    }
    assertNotSymlink(target, file.path);
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true });
    // Post-mkdir realpath containment check to close TOCTOU window
    const realParent = realpathSync(parent);
    if (isPathEscaping(relative(root, realParent))) {
      throw new Error(`Sembolik bağ hedefi reddedildi: ${file.path}`);
    }
    assertNotSymlink(target, file.path);
    writeFileSync(target, file.content, 'utf8');
  }
}
