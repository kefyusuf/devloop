import type { ReviewStage, ReviewContext, StageResult } from '../../contracts/review.js';
import type { Artifact, Finding } from '../../contracts/schemas.js';
import { randomUUID } from 'node:crypto';
import type { Policy } from '../../config/config.js';

const TEST_FILE_RE = /(^|\/)(tests?|__tests__)\/|\.test\.|\.spec\./;
const SCOPE_PATH_RE = /(^|\/)(src|lib)\//;
const normPath = (p: string): string => p.replaceAll('\\', '/');

export function computeRisk(artifact: Artifact, policy: Policy): { score: number; signals: Record<string, number> } {
  const diffLines = artifact.diff.split('\n').length;
  const diffSize = Math.min(1, diffLines / 500);
  const normalizedPaths = artifact.files.map((f) => normPath(f.path));
  const testDiff = normalizedPaths.some((p) => TEST_FILE_RE.test(p)) ? 1 : 0;
  const scopePaths = normalizedPaths.some((p) => SCOPE_PATH_RE.test(p)) ? 1 : 0;
  const w = policy.risk.weights;
  const score = Math.round(100 * Math.min(1, w.diffSize * diffSize + w.testDiff * testDiff + w.scopePaths * scopePaths));
  return { score, signals: { diffSize: Number(diffSize.toFixed(3)), testDiff, scopePaths } };
}

export class RiskTriageStage implements ReviewStage {
  readonly name = 'risk-triage';
  readonly kind = 'gate' as const;
  constructor(private readonly policy: Policy) {}

  async evaluate(ctx: ReviewContext): Promise<StageResult> {
    const t0 = Date.now();
    const { score, signals } = computeRisk(ctx.artifact, this.policy);
    ctx.riskScore = score;
    ctx.riskSignals = signals;
    const testFile = ctx.artifact.files.find((f) => TEST_FILE_RE.test(normPath(f.path)));
    const findings: Finding[] = signals.testDiff === 1 && testFile ? [{
      id: randomUUID(), stage: this.name, category: 'test-diff', severity: 'required', confidence: 1,
      evidence: { file: normPath(testFile.path) },
      suggestion: 'Test değişiklikleri önce review edilmeli; assert değişimleri kırık davranışı gizleyebilir.',
      corroborated: false,
    }] : [];
    return { status: 'pass', findings, durationMs: Date.now() - t0 };
  }
}
