import type { Policy } from '../config/config.js';
import type { ReviewStage } from '../contracts/review.js';
import type { LlmGateway } from '../gateway/gateway.js';
import { altModelFor } from '../gateway/factory.js';
import { TypeScriptAdapter } from '../adapters/typescript/index.js';
import { ReviewPipeline } from './pipeline.js';
import { RiskTriageStage } from './stages/riskTriage.js';
import { StaticGatesStage } from './stages/staticGates.js';
import { TestGateStage } from './stages/testGate.js';
import { SecretScanStage } from './stages/secretScan.js';
import { MutationStage } from './stages/mutationStage.js';
import { LlmReviewerStage } from './stages/llmReviewer.js';
import { LlmReviewerAltStage } from './stages/llmReviewerAlt.js';
import { LlmEnsembleStage } from './stages/llmEnsemble.js';

export interface CreateReviewPipelineOptions {
  policy: Policy;
  repoPath: string;
  gateway?: LlmGateway;
  reviewerLessons?: { reviewerContext(): string };
  includeAdvisory?: boolean;
  policyOverride?: Policy;
}

/**
 * Single factory for constructing a ReviewPipeline with deterministic gates and optional
 * LLM ensemble advisory stage (Issue #8 — replaces 5x duplicated CLI wiring).
 */
export function createReviewPipeline(opts: CreateReviewPipelineOptions): ReviewPipeline {
  const { policy, repoPath, gateway, reviewerLessons } = opts;
  const includeAdvisory = opts.includeAdvisory ?? Boolean(gateway);
  const adapter = new TypeScriptAdapter(policy, repoPath);
  const stages: ReviewStage[] = [
    new RiskTriageStage(policy),
    new StaticGatesStage(adapter),
    new TestGateStage(adapter),
    new SecretScanStage(),
    new MutationStage(policy, undefined, repoPath),
  ];

  if (includeAdvisory && gateway) {
    stages.push(
      new LlmEnsembleStage(
        new LlmReviewerStage(gateway, reviewerLessons),
        new LlmReviewerAltStage(gateway, { model: altModelFor(policy), reviewerLessons }),
        policy,
      ),
    );
  }

  const effectivePolicy = opts.policyOverride ?? {
    ...policy,
    gates: policy.gates,
    advisory: includeAdvisory ? policy.advisory : [],
  };
  return new ReviewPipeline(stages, effectivePolicy);
}
