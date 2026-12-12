import { createHash } from 'node:crypto';
import type { Finding } from '../contracts/schemas.js';
import type { ReviewContext } from '../contracts/review.js';
import type { ReviewPipeline } from '../pipeline/pipeline.js';
import { RiskTriageStage } from '../pipeline/stages/riskTriage.js';
import { findingKey, severityRank } from '../pipeline/findingUtils.js';
import type { VerdictStore } from '../store/store.js';
import type { Policy } from '../config/config.js';
import { computeGateConfigHash } from '../orchestrator/orchestrator.js';
import { canonicalJson } from '../util/canonicalJson.js';

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** Strips optional tab-separated diff timestamp and unquotes git-quoted paths. */
function parseHeaderPath(rawTarget: string, prefix: 'a/' | 'b/'): string | null {
  const withoutTs = rawTarget.split('\t')[0] ?? '';
  const cleaned = unquoteGitPath(withoutTs);
  if (cleaned === '/dev/null') return null;
  if (cleaned.startsWith(prefix)) return cleaned.slice(prefix.length);
  return null;
}

function isDelHeader(line: string): boolean {
  if (!line.startsWith('--- ')) return false;
  const raw = (line.slice(4).split('\t')[0] ?? '').trim();
  if (raw === '/dev/null') return true;
  return parseHeaderPath(line.slice(4), 'a/') !== null;
}

function extractAddPath(line: string): string | null {
  if (!line.startsWith('+++ ')) return null;
  return parseHeaderPath(line.slice(4), 'b/');
}

function isDevNullAdd(line: string): boolean {
  if (!line.startsWith('+++ ')) return false;
  const raw = (line.slice(4).split('\t')[0] ?? '').trim();
  return raw === '/dev/null';
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Unified diff parser (R6 + R14 + R22 + R26e + R31 + Issue #8):
 * - Extracts added lines per file using a state machine (`--- a/` + `+++ b/` confirmation pair).
 * - Supports git-quoted paths (`"b/src/my file.ts"`), tab-separated timestamps, and CRLF.
 * - Tracks hunk remaining line counters cleanly and removes dead branches.
 */
export function parseDiff(diff: string): Array<{ path: string; addedContent: string }> {
  const out = new Map<string, string[]>();
  let current: string | null = null;
  type State = 'EXPECT_FILE_HEADER' | 'PENDING' | 'IN_HUNK';
  let state: State = 'EXPECT_FILE_HEADER';
  let pendingFrom: State = 'EXPECT_FILE_HEADER';
  let remOld = 0;
  let remNew = 0;

  const open = (path: string): void => {
    current = path;
    out.set(path, out.get(path) ?? []);
    remOld = 0;
    remNew = 0;
  };

  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (state === 'PENDING') {
      const addPath = extractAddPath(line);
      if (addPath !== null) { open(addPath); state = 'IN_HUNK'; continue; }
      if (isDevNullAdd(line)) { state = 'IN_HUNK'; continue; }
      if (isDelHeader(line)) { state = 'PENDING'; continue; }
      if (pendingFrom === 'IN_HUNK') {
        state = 'IN_HUNK';
        if (current !== null && line.startsWith('+')) {
          out.get(current)?.push(line.slice(1));
          if (remNew > 0) remNew--;
        }
      } else {
        state = 'EXPECT_FILE_HEADER';
        if (HUNK_RE.test(line)) state = 'IN_HUNK';
      }
      continue;
    }

    if (state === 'EXPECT_FILE_HEADER') {
      if (isDelHeader(line)) { pendingFrom = 'EXPECT_FILE_HEADER'; state = 'PENDING'; continue; }
      const addPath = extractAddPath(line);
      if (addPath !== null) { open(addPath); state = 'IN_HUNK'; continue; }
      if (isDevNullAdd(line)) continue;
      const hm = HUNK_RE.exec(line);
      if (hm) {
        remOld = hm[2] !== undefined ? Number(hm[2]) : 1;
        remNew = hm[4] !== undefined ? Number(hm[4]) : 1;
        state = 'IN_HUNK';
      }
      continue;
    }

    // IN_HUNK
    const hm = HUNK_RE.exec(line);
    if (hm) {
      remOld = hm[2] !== undefined ? Number(hm[2]) : 1;
      remNew = hm[4] !== undefined ? Number(hm[4]) : 1;
      continue;
    }
    if (isDelHeader(line)) { pendingFrom = 'IN_HUNK'; state = 'PENDING'; continue; }
    if (isDevNullAdd(line)) continue;
    if (current !== null && line.startsWith('+')) {
      out.get(current)?.push(line.slice(1));
      if (remNew > 0) remNew--;
    } else if (line.startsWith('-')) {
      if (remOld > 0) remOld--;
    } else if (line.startsWith(' ')) {
      if (remOld > 0) remOld--;
      if (remNew > 0) remNew--;
    }
  }
  return [...out.entries()].map(([path, lines]) => ({ path, addedContent: lines.join('\n') }));
}

/**
 * R11 + R15 + Issue #8: risk-tiered CI review-diff.
 * Uses pure `computeRisk` to select `gatePipeline` vs `fullPipeline` without running
 * `RiskTriageStage` twice or writing duplicate `risk-triage` `StageVerdict` events.
 */
export async function runReviewDiff(args: {
  diffText: string; taskSpecId: string; gatePipeline: ReviewPipeline; fullPipeline: ReviewPipeline; store: VerdictStore;
  policy: Policy; repoPath: string;
}): Promise<{ exitCode: 0 | 1 | 2; gateFailed: string | null; findings: Finding[] }> {
  const files = parseDiff(args.diffText).map((f) => ({ path: f.path, content: f.addedContent }));
  const artifact = { diff: args.diffText, intent: 'ci-review', rejectedAlternatives: [], testEvidence: 'ci', files };
  const runId = `ci-${args.taskSpecId}`;
  const taskSpec = { id: args.taskSpecId, description: 'CI review-diff', acceptanceCriteria: ['gates pass'], filesScope: [] };
  const ctx: ReviewContext = { taskSpec, artifact, repoPath: args.repoPath, riskScore: 0 };

  // Compute triage risk & test-diff findings once to select gatePipeline vs fullPipeline.
  const triageResult = await new RiskTriageStage(args.policy).evaluate(ctx);
  const chosen = ctx.riskScore < args.policy.ciEnsembleRiskThreshold ? args.gatePipeline : args.fullPipeline;
  const chosenStageNames = chosen.stageNames();

  if (args.store.events({ runId, type: 'RunStarted' }).length === 0) {
    const policyHash = createHash('sha256').update(canonicalJson(args.policy)).digest('hex').slice(0, 16);
    await args.store.append('RunStarted', runId, args.taskSpecId, 'ci', {
      configSnapshot: {
        policyHash,
        gateConfigHash: computeGateConfigHash(args.repoPath),
        model: args.policy.llm.model,
        budgetUsd: args.policy.budgetUsd,
        gates: chosenStageNames,
      },
    });
  }
  const picked = await args.store.append('TaskPicked', runId, args.taskSpecId, 'ci', { taskSpec });
  const art = await args.store.append('ArtifactProduced', runId, args.taskSpecId, 'ci', { artifact, parentTaskEventId: picked.event_id });

  const result = await chosen.run(ctx);
  // Emit a single risk-triage StageVerdict (never duplicate when chosen pipeline already ran risk-triage).
  const hasTriageVerdict = result.verdicts.some((v) => v.stage === 'risk-triage');
  if (!hasTriageVerdict) {
    await args.store.append('StageVerdict', runId, args.taskSpecId, 'risk-triage', {
      stage: 'risk-triage',
      status: triageResult.status,
      durationMs: triageResult.durationMs,
      parentArtifactEventId: art.event_id,
    });
  }
  for (const v of result.verdicts) {
    await args.store.append('StageVerdict', runId, args.taskSpecId, 'pipeline', { ...v, parentArtifactEventId: art.event_id });
  }
  await args.store.append('RiskScored', runId, args.taskSpecId, 'risk-triage', {
    score: ctx.riskScore,
    signals: ctx.riskSignals ?? {},
    policyVersion: String(args.policy.version),
    parentArtifactEventId: art.event_id,
  });

  const byKey = new Map<string, Finding>();
  for (const f of [...triageResult.findings, ...result.findings]) {
    const cur = byKey.get(findingKey(f));
    if (!cur || severityRank(f) < severityRank(cur)) byKey.set(findingKey(f), f);
  }
  const findings = [...byKey.values()].sort((a, b) => severityRank(a) - severityRank(b));
  for (const f of findings) {
    await args.store.append('FindingEmitted', runId, args.taskSpecId, f.stage, { finding: f, parentArtifactEventId: art.event_id });
  }

  const exitCode: 0 | 1 | 2 = result.gateFailed !== null ? 1
    : findings.some((f) => f.severity === 'critical') ? 1
    : findings.length > 0 ? 2 : 0;
  return { exitCode, gateFailed: result.gateFailed, findings };
}
