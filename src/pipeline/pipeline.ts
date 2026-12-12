import type { ReviewStage, ReviewContext, StageResult } from '../contracts/review.js';
import type { Finding } from '../contracts/schemas.js';
import type { Policy } from '../config/config.js';
import { BudgetExceededError } from '../gateway/types.js';
import { findingKey, severityRank } from './findingUtils.js';

export interface PipelineResult {
  verdicts: Array<{ stage: string; status: StageResult['status']; durationMs: number; errorMessage?: string }>;
  findings: Finding[];
  gateFailed: string | null;
  passed: boolean;
}
export class PipelineConfigError extends Error {}

export class ReviewPipeline {
  constructor(private readonly stages: ReviewStage[], private readonly policy: Policy) {}

  private ordered(): ReviewStage[] {
    const byName = new Map(this.stages.map((s) => [s.name, s]));
    const gateSet = new Set<string>();
    for (const g of this.policy.gates) {
      if (gateSet.has(g)) throw new PipelineConfigError(`Duplicate gate stage in policy: ${g}`);
      gateSet.add(g);
    }
    const advSet = new Set<string>();
    for (const a of this.policy.advisory) {
      if (advSet.has(a)) throw new PipelineConfigError(`Duplicate advisory stage in policy: ${a}`);
      if (gateSet.has(a)) throw new PipelineConfigError(`Stage cannot appear in both gates and advisory: ${a}`);
      advSet.add(a);
    }
    const wanted = [...this.policy.gates, ...this.policy.advisory];
    const missing = wanted.filter((n) => !byName.has(n));
    if (missing.length > 0) throw new PipelineConfigError(`Politikada olup implementasyonu olmayan stage'ler: ${missing.join(', ')}`);
    return wanted.map((n) => byName.get(n)!);
  }

  stageNames(): string[] {
    return this.ordered().map((s) => s.name);
  }

  async run(ctx: ReviewContext): Promise<PipelineResult> {
    const verdicts: PipelineResult['verdicts'] = [];
    const allFindings: Finding[] = [];
    let gateFailed: string | null = null;
    const gateNames = new Set(this.policy.gates);

    for (const s of this.ordered()) {
      let res: StageResult;
      try { res = await s.evaluate(ctx); }
      catch (e) {
        if (e instanceof BudgetExceededError) throw e;
        res = { status: 'error', findings: [], durationMs: 0, errorMessage: String(e) };
      }
      verdicts.push({
        stage: s.name,
        status: res.status,
        durationMs: res.durationMs,
        ...(res.errorMessage !== undefined ? { errorMessage: res.errorMessage } : {}),
      });
      allFindings.push(...res.findings);
      // Issue #8: blocking gate governance is driven by policy.gates (not hardcoded s.kind)
      if (gateNames.has(s.name)) {
        const unauthorizedSkip = res.status === 'skipped' && !this.policy.authorizedSkips.includes(s.name);
        if (res.status === 'fail' || res.status === 'error' || unauthorizedSkip) { gateFailed = s.name; break; }
      }
    }
    return { verdicts, findings: this.dedupe(allFindings), gateFailed, passed: gateFailed === null };
  }

  private dedupe(findings: Finding[]): Finding[] {
    const byKey = new Map<string, Finding>();
    for (const f of findings) {
      const cur = byKey.get(findingKey(f));
      if (!cur || severityRank(f) < severityRank(cur)) byKey.set(findingKey(f), f);
    }
    return [...byKey.values()].sort((a, b) => severityRank(a) - severityRank(b));
  }
}
