import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { ReviewContext, StageResult } from '../../contracts/review.js';
import type { Finding } from '../../contracts/schemas.js';
import { FindingSeverity } from '../../contracts/schemas.js';
import { BudgetExceededError, type LlmGateway } from '../../gateway/gateway.js';
import { DEFAULT_MAX_DIFF_CHARS, truncateDiff, wrapUntrusted } from '../../util/promptBoundary.js';

export const ReviewerFindingsSchema = z.object({
  findings: z.array(z.object({
    category: z.string(),
    severity: FindingSeverity,
    confidence: z.number().min(0).max(1),
    file: z.string(),
    line: z.number().int().optional(),
    suggestion: z.string().optional(),
  })),
});

export interface ReviewerExecOptions {
  stageName: string;
  system: string;
  gateway: LlmGateway;
  ctx: ReviewContext;
  userBlocks: string[];
  model?: string;
  reviewerLessons?: { reviewerContext(): string };
  maxDiffChars?: number;
}

/** Shared execution helper for primary and alt LLM reviewer stages (eliminates duplication). */
export async function runLlmReviewer(opts: ReviewerExecOptions): Promise<StageResult> {
  const t0 = Date.now();
  try {
    const lessonsText = opts.reviewerLessons?.reviewerContext();
    const blocks = [
      lessonsText ? wrapUntrusted('reviewer_lessons', lessonsText) : '',
      ...opts.userBlocks,
      `RİSK SKORU: ${opts.ctx.riskScore}`,
      wrapUntrusted('diff', truncateDiff(opts.ctx.artifact.diff, opts.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS)),
    ].filter(Boolean);
    const { data } = await opts.gateway.complete({
      system: opts.system,
      user: blocks.join('\n\n'),
      schema: ReviewerFindingsSchema,
      runId: opts.ctx.taskSpec.id,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      temperature: 0,
    });
    const findings: Finding[] = data.findings.map((r) => ({
      id: randomUUID(),
      stage: opts.stageName,
      category: r.category,
      severity: r.severity,
      confidence: r.confidence,
      evidence: { file: r.file, line: r.line },
      suggestion: r.suggestion,
      corroborated: false,
    }));
    return { status: 'pass', findings, durationMs: Date.now() - t0 };
  } catch (e) {
    if (e instanceof BudgetExceededError) throw e;
    return { status: 'error', findings: [], durationMs: Date.now() - t0, errorMessage: String(e) };
  }
}
