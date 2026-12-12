import { randomUUID } from 'node:crypto';
import { relative, isAbsolute } from 'node:path';
import type { Finding } from '../../contracts/schemas.js';
import type { TestRunResult } from '../types.js';

function rel(p: string, baseDir: string = process.cwd()): string {
  return isAbsolute(p) ? relative(baseDir, p).replaceAll('\\', '/') : p.replaceAll('\\', '/');
}
function f(partial: Omit<Finding, 'id'>): Finding { return { id: randomUUID(), ...partial }; }

type EslintFile = { filePath: string; messages: Array<{ ruleId: string | null; line: number; message: string; severity: 1 | 2 }> };

export function parseEslintJson(raw: string, repoPath: string = process.cwd()): Finding[] {
  let files: EslintFile[];
  try { files = JSON.parse(raw) as EslintFile[]; } catch { return []; }
  if (!Array.isArray(files)) return [];
  return files.filter((x): x is EslintFile => !!x && typeof x === 'object' && Array.isArray(x.messages))
    .flatMap((file) => file.messages.map((m) => f({
      stage: 'static-gates', category: 'lint',
      severity: m.severity === 2 ? 'required' : 'optional',
      confidence: 1, evidence: { file: rel(file.filePath, repoPath), line: m.line },
      suggestion: `eslint:${m.ruleId ?? 'parse'} — ${m.message}`, corroborated: false,
    })));
}

export function parseTscOutput(raw: string, repoPath: string = process.cwd()): Finding[] {
  return raw.split('\n').flatMap((line) => {
    const m = /^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+):\s+(.+)$/.exec(line.trim());
    if (!m) return [];
    return [f({ stage: 'static-gates', category: 'typecheck', severity: 'critical', confidence: 1,
      evidence: { file: rel(m[1], repoPath), line: Number(m[2]) }, suggestion: `tsc ${m[3]}: ${m[4]}`, corroborated: false })];
  });
}

interface VitestJsonReport {
  success?: boolean;
  numFailedTests?: number;
  numPassedTests?: number;
  testResults?: Array<{
    name?: string;
    status?: string;
    assertionResults?: Array<{
      fullName?: string;
      status?: string;
      failureMessages?: string[];
    }>;
  }>;
}

/**
 * Parses `vitest run --reporter=json` output into structured TestRunResult (Issue #8).
 * Returns null if output is not a valid Vitest JSON report (caller falls back to text parser).
 */
export function parseVitestJson(raw: string, repoPath: string = process.cwd()): TestRunResult | null {
  const trimmed = raw.trim();
  const start = trimmed.indexOf('{');
  if (start === -1) return null;
  let parsed: VitestJsonReport;
  try {
    parsed = JSON.parse(trimmed.slice(start)) as VitestJsonReport;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.success !== 'boolean') return null;

  const findings: Finding[] = [];
  for (const suite of parsed.testResults ?? []) {
    const suiteFile = suite.name ? rel(suite.name, repoPath) : '(test-output)';
    const failedAssertions = (suite.assertionResults ?? []).filter((a) => a.status === 'failed');
    if (failedAssertions.length > 0) {
      for (const assertion of failedAssertions) {
        const msg = (assertion.failureMessages ?? []).join('\n').slice(0, 600);
        findings.push(f({
          stage: 'tests', category: 'tests', severity: 'critical', confidence: 1,
          evidence: { file: suiteFile },
          suggestion: `test başarısız (${assertion.fullName ?? 'test'}): ${msg || 'failed'}`,
          corroborated: false,
        }));
      }
    } else if (suite.status === 'failed') {
      findings.push(f({
        stage: 'tests', category: 'tests', severity: 'critical', confidence: 1,
        evidence: { file: suiteFile },
        suggestion: `test suite başarısız: ${suiteFile}`,
        corroborated: false,
      }));
    }
  }

  const failedCount = parsed.numFailedTests ?? findings.length;
  const passed = parsed.success && failedCount === 0 && findings.length === 0;
  if (!passed && findings.length === 0) {
    findings.push(f({
      stage: 'tests', category: 'tests', severity: 'critical', confidence: 1,
      evidence: { file: '(test-output)' },
      suggestion: `${failedCount || 1} test başarısız — çıktı: ${raw.slice(0, 2000)}`,
      corroborated: false,
    }));
  }
  return { passed, output: raw, findings };
}

export function parseVitestOutput(summary: string, fullOutput: string): TestRunResult {
  const m = /(\d+)\s+failed/.exec(summary);
  const failed = m ? Number(m[1]) : 0;
  const findings: Finding[] = failed > 0 ? [f({
    stage: 'tests', category: 'tests', severity: 'critical', confidence: 1,
    evidence: { file: '(test-output)' }, suggestion: `${failed} test başarısız — çıktı: ${fullOutput.slice(0, 2000)}`, corroborated: false,
  })] : [];
  return { passed: failed === 0 && /passed|no tests/i.test(summary), output: fullOutput, findings };
}
