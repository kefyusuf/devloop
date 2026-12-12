import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ReviewStage, ReviewContext, StageResult } from '../../contracts/review.js';
import type { Finding } from '../../contracts/schemas.js';
import type { Policy } from '../../config/config.js';
import { resolveBin, runTool, runToolDockerAware, type ToolOutput } from '../../adapters/typescript/index.js';

/**
 * Extracts mutation score from Stryker clear-text stdout, preferring the LAST
 * `All files | <score> |` summary row (or last `mutation score` match) so test stdout
 * logs like `console.log("Mutation score: 100%")` cannot spoof the result.
 */
export function parseMutationScore(stdout: string): number | null {
  const tableMatches = [...stdout.matchAll(/^\s*All files\s*\|\s*(\d+(?:\.\d+)?)\s*\|/gim)];
  if (tableMatches.length > 0) {
    return Number(tableMatches[tableMatches.length - 1][1]);
  }
  const matches = [...stdout.matchAll(/mutation score\D*(\d+(?:\.\d+)?)/gi)];
  return matches.length > 0 ? Number(matches[matches.length - 1][1]) : null;
}

/**
 * Computes mutation score directly from a Stryker JSON report (preferred over stdout regex).
 * Returns null if the report contains no valid mutant array or zero scored mutants.
 */
export function computeScoreFromJsonReport(resultsJson: string): number | null {
  const parsed: unknown = JSON.parse(resultsJson);
  type RawMutant = { status?: unknown };
  type RawReport = { files?: Record<string, { mutants?: unknown }> };
  const raw = parsed as RawReport | RawMutant[] | null;
  const mutants: RawMutant[] = [];
  if (raw && !Array.isArray(raw) && raw.files) {
    for (const fileEntry of Object.values(raw.files)) {
      if (Array.isArray(fileEntry?.mutants)) mutants.push(...(fileEntry.mutants as RawMutant[]));
    }
  } else if (Array.isArray(raw)) {
    mutants.push(...raw);
  }
  let detected = 0;
  let undetected = 0;
  for (const m of mutants) {
    if (m.status === 'Killed' || m.status === 'Timeout') detected++;
    else if (m.status === 'Survived' || m.status === 'NoCoverage') undetected++;
  }
  const total = detected + undetected;
  if (total === 0) return null;
  return Math.round((detected / total) * 10000) / 100;
}

export interface SurvivedMutant {
  file: string; line: number; id: string; status: string;
}

/** `\` → `/` ve öndeki `./` temizliği — yollar karşılaştırılabilir hale gelir. */
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

const MUTABLE_SOURCE_RE = /\.(?:ts|tsx|js|jsx)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/|tests\/|[^/]+\.(?:test|spec)\.(?:ts|tsx|js|jsx)$)/i;
const GLOB_OR_COMMA_RE = /[,*?[\]{}]/;

function isMutableSourceFile(path: string): boolean {
  const normalized = normPath(path);
  return MUTABLE_SOURCE_RE.test(normalized) && !TEST_FILE_RE.test(normalized) && !GLOB_OR_COMMA_RE.test(normalized);
}

export function survivedInTouchedFiles(resultsJson: string, touchedPaths: string[]): SurvivedMutant[] {
  const parsed: unknown = JSON.parse(resultsJson);
  const touched = new Set(touchedPaths.map(normPath));
  type RawMutant = { id?: unknown; status?: unknown; location?: { file?: unknown; start?: { line?: unknown } } };
  type RawReport = { files?: Record<string, { mutants?: unknown }> };
  const raw = parsed as RawReport | RawMutant[] | null;
  const entries: Array<{ file: unknown; mutant: RawMutant }> = [];
  if (raw && !Array.isArray(raw) && raw.files) {
    for (const [fileKey, fileEntry] of Object.entries(raw.files)) {
      const mutants = fileEntry?.mutants;
      if (Array.isArray(mutants)) for (const m of mutants as RawMutant[]) entries.push({ file: m.location?.file ?? fileKey, mutant: m });
    }
  } else if (Array.isArray(raw)) {
    for (const m of raw as RawMutant[]) entries.push({ file: m.location?.file, mutant: m });
  }
  const out: SurvivedMutant[] = [];
  for (const { file: rawFile, mutant } of entries) {
    if (typeof rawFile !== 'string' || mutant.status !== 'Survived') continue;
    const file = normPath(rawFile);
    const match = touched.has(file) || [...touched].some((t) => file.endsWith('/' + t));
    const line = (mutant.location as { start?: { line?: unknown } } | undefined)?.start?.line;
    if (!match || typeof line !== 'number' || !Number.isInteger(line)) continue;
    out.push({ file, line, id: String(mutant.id), status: String(mutant.status) });
  }
  return out;
}

export interface MutationRunnerDesc {
  repoPath: string;
  originalRepoPath?: string;
  policy: Policy;
  pkg: string;
  args: string[];
  timeoutMs?: number;
}
export type MutationRunner = (desc: MutationRunnerDesc) => Promise<ToolOutput>;

const defaultRunner: MutationRunner = (desc) =>
  runToolDockerAware(desc.repoPath, desc.originalRepoPath, desc.policy, desc.pkg, desc.args, desc.timeoutMs, { resolveBin, runTool });

export class MutationStage implements ReviewStage {
  readonly name = 'mutation-testing';
  readonly kind = 'gate' as const;
  constructor(private readonly policy: Policy, private readonly runner: MutationRunner = defaultRunner, private readonly originalRepoPath?: string) {}

  async evaluate(ctx: ReviewContext): Promise<StageResult> {
    const t0 = Date.now();
    try {
      if (!existsSync(join(ctx.repoPath, 'stryker.config.json'))) {
        return { status: 'skipped', findings: [], durationMs: Date.now() - t0 };
      }

      // Issue #5: clean stale reports from previous tours before running Stryker.
      const reportCandidates = [
        join(ctx.repoPath, 'reports', 'mutation', 'results.json'),
        join(ctx.repoPath, 'reports', 'mutation', 'mutation.json'),
      ];
      for (const rp of reportCandidates) {
        try { rmSync(rp, { force: true }); } catch { /* ignore */ }
      }

      const scope = ctx.riskScore < 30 ? this.policy.mutationScopeLow : this.policy.mutationScopeHigh;
      const sourceFiles = ctx.artifact.files.filter((f) => isMutableSourceFile(f.path));
      if (ctx.artifact.files.length > 0 && sourceFiles.length === 0) {
        return { status: 'pass', findings: [], durationMs: Date.now() - t0 };
      }
      const mutate = [...sourceFiles]
        .sort((a, b) => b.content.length - a.content.length)
        .slice(0, scope)
        .map((f) => normPath(f.path))
        .join(',');

      const res = await this.runner({
        repoPath: ctx.repoPath,
        originalRepoPath: this.originalRepoPath,
        policy: this.policy,
        pkg: 'stryker',
        args: ['run', '--mutate', mutate, '--concurrency', '1', '--reporters', 'clear-text,json'],
        timeoutMs: this.policy.mutationTimeoutMinutes * 60_000,
      });
      if (res.killed || res.truncated) {
        return { status: 'error', findings: [], durationMs: Date.now() - t0, errorMessage: 'stryker timeout/çıktı taşması — fail-closed' };
      }

      const reportPath = reportCandidates.find((p) => existsSync(p));
      const reportJson = reportPath ? readFileSync(reportPath, 'utf8') : null;
      const jsonScore = reportJson ? computeScoreFromJsonReport(reportJson) : null;
      const score = jsonScore ?? parseMutationScore(res.stdout);

      if (score === null) {
        return {
          status: 'error',
          findings: [],
          durationMs: Date.now() - t0,
          errorMessage: `stryker skorları ayrıştırılamadı (exitedCleanly=${res.exitedCleanly}, stderr: ${res.stderr.slice(0, 300)})`,
        };
      }

      const findings: Finding[] = [];
      if (score < this.policy.mutationScoreThreshold) {
        findings.push({
          id: randomUUID(), stage: this.name, category: 'mutation', severity: 'critical', confidence: 1,
          evidence: { file: '(mutation-report)' }, corroborated: false,
          suggestion: `Mutation skoru ${score}% < ${this.policy.mutationScoreThreshold}% — testler mutantları öldürmüyor.`,
        });
      }
      if (reportJson) {
        const survived = survivedInTouchedFiles(reportJson, ctx.artifact.files.map((f) => f.path));
        for (const m of survived) {
          findings.push({
            id: randomUUID(), stage: this.name, category: 'mutation', severity: 'critical', confidence: 1,
            evidence: { file: m.file, line: m.line, mutantId: m.id }, corroborated: false,
            suggestion: `Survived mutant (${m.status}, id ${m.id}) @ ${m.file}:${m.line} — test bu mutasyonu öldürmüyor (R3).`,
          });
        }
      }
      return { status: findings.length === 0 ? 'pass' : 'fail', findings, durationMs: Date.now() - t0 };
    } catch (e) {
      return { status: 'error', findings: [], durationMs: Date.now() - t0, errorMessage: String(e) };
    }
  }
}
