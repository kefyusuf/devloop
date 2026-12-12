import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewPipeline } from '../pipeline/pipeline.js';
import type { Policy } from '../config/config.js';
import type { VerdictStore } from '../store/store.js';
import type { DevloopEvent } from '../contracts/events.js';
import type { Finding } from '../contracts/schemas.js';
import type { GoldenTask } from './golden.js';
import { loadGoldenTasks } from './golden.js';
import { parseDiff } from '../shell/reviewDiff.js';
import { canonicalJson } from '../util/canonicalJson.js'; // R31: policyHash seed key-order duyarlılığı kapanır

export interface EvalSummary {
  evalId: string; goldenCount: number; passed: number; failed: number; score: number;
  // R15 fix round 1: şemaya uymayan golden dosya adları — koşum dışı bırakılma sessiz DEĞİL,
  // summary + EvalRun kanıtıyla raporlanır.
  invalid: string[];
  perTask: Array<{ goldenId: string; pass: boolean; reasons: string[] }>;
  configSnapshot: Record<string, unknown>; l3Active: boolean; comparedTo?: string;
}

export function scoreEval(
  result: { passed: boolean; findings: Finding[] },
  expected: GoldenTask['expected'],
): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (result.passed !== expected.gatesPass) reasons.push(`gate beklenenin tersi: pipeline ${result.passed ? 'pass' : 'fail'}, expected ${expected.gatesPass ? 'pass' : 'fail'}`);
  for (const req of expected.requiredFindings) {
    if (!result.findings.some((f) => f.category === req.category && (!req.severity || f.severity === req.severity))) {
      reasons.push(`required bulgu eksik: ${req.category}`);
    }
  }
  for (const cat of expected.forbiddenCategories) {
    if (result.findings.some((f) => f.category === cat)) reasons.push(`forbidden kategori ihlali: ${cat}`);
  }
  return { pass: reasons.length === 0, reasons };
}

export async function runEval(args: {
  repoPath: string; pipeline: ReviewPipeline; policy: Policy; store: VerdictStore;
  candidate?: { label: string }; l3MinGoldenTasks: number;
  repo?: string;
  multiEvalId?: string;
  split?: 'train' | 'holdout';
}): Promise<EvalSummary> {
  const loaded = loadGoldenTasks(args.repoPath);
  const tasks = args.split ? loaded.tasks.filter((t) => t.split === args.split) : loaded.tasks;
  const invalid = loaded.invalid;
  const evalId = createHash('sha256').update(args.repoPath + tasks.length + invalid.join() + randomUUID()).digest('hex').slice(0, 12) + '-' + Date.now();
  const runId = `eval-${evalId}`;
  const lessonsPath = join(args.repoPath, '.devloop', 'lessons.md');
  const lessonsContent = existsSync(lessonsPath) ? readFileSync(lessonsPath, 'utf8') : '';
  const lessonsHash = createHash('sha256').update(lessonsContent).digest('hex').slice(0, 16);
  const playbooksDir = join(args.repoPath, '.devloop', 'playbooks');
  const playbooksHashInput = existsSync(playbooksDir)
    ? readdirSync(playbooksDir).filter((f) => f.endsWith('.json')).sort()
      .map((f) => `${f}:${readFileSync(join(playbooksDir, f), 'utf8')}`).join('\n')
    : '';
  const playbooksHash = createHash('sha256').update(playbooksHashInput).digest('hex').slice(0, 16);
  const resolvedModel = args.policy.llm.provider === 'openai' ? args.policy.llm.openai.model : args.policy.llm.model;
  const configSnapshot = {
    ...(args.candidate ? { candidate: args.candidate.label } : { mode: 'production' }),
    policyHash: createHash('sha256').update(canonicalJson(args.policy)).digest('hex').slice(0, 16),
    lessonsHash,
    playbooksHash,
    model: resolvedModel,
    ...(args.split ? { split: args.split } : {}),
  };

  const perTask: EvalSummary['perTask'] = [];
  for (const t of tasks) {
    const files = parseDiff(t.fixtureDiff).map((f) => ({ path: f.path, content: f.addedContent }));
    const artifact = { diff: t.fixtureDiff, intent: `eval:${t.goldenId}`, rejectedAlternatives: [], testEvidence: 'golden', files };
    const ctx = { taskSpec: t.taskSpec, artifact, repoPath: args.repoPath, riskScore: 0 };
    const result = await args.pipeline.run(ctx);
    const verdict = scoreEval({ passed: result.passed, findings: result.findings }, t.expected);
    // Hüküm (faz 2 T8 ile aynı): brief `parentTaskEventId: 'eval'` literal'i yazıyordu — A3 nedensel
    // bütünlük (validateChain) tüm parent*EventId referanslarının GERÇEK event'lere işaret etmesini
    // zorunlu kılar; reviewDiff.ts'teki CI koşumu gibi gerçek TaskPicked event_id'si kullanılır.
    const picked = await args.store.append('TaskPicked', runId, t.taskSpec.id, 'eval', { taskSpec: t.taskSpec });
    const art = await args.store.append('ArtifactProduced', runId, t.taskSpec.id, 'eval', { artifact, parentTaskEventId: picked.event_id });
    await args.store.append('StageVerdict', runId, t.taskSpec.id, 'eval', { stage: 'eval', status: result.passed ? 'pass' : 'fail', durationMs: 0, parentArtifactEventId: art.event_id });
    for (const f of result.findings) await args.store.append('FindingEmitted', runId, t.taskSpec.id, f.stage, { finding: f, parentArtifactEventId: art.event_id });
    perTask.push({ goldenId: t.goldenId, pass: verdict.pass, reasons: verdict.reasons });
  }

  const passed = perTask.filter((p) => p.pass).length;
  const failed = perTask.length - passed;
  const score = perTask.length === 0 ? 0 : Math.round((passed / perTask.length) * 1000) / 10;
  const l3Active = tasks.length >= args.l3MinGoldenTasks;
  // events() tip daraltmaz (farklı payload union'ı) — EvalRun payload'una tip guard ile daraltılır
  const prevRuns = args.store.events({ type: 'EvalRun' }).filter((e): e is Extract<DevloopEvent, { type: 'EvalRun' }> => e.type === 'EvalRun')
    .filter((e) => !('candidate' in e.payload.configSnapshot))
    // R35 (faz 7 T1): repo-scope — aday koşumu yalnız AYNI reponun en son production koşumuyla
    // karşılaştırılır (payload.repo optional: tanımsız↔tanımsız eşleşir — tek-repo davranış
    // değişmez); farklı repo koşumlarıyla çapraz referans imkânsızlaşır.
    .filter((e) => (e.payload.repo ?? undefined) === (args.repo ?? undefined));
  const comparedTo = args.candidate && prevRuns.length > 0 ? prevRuns[prevRuns.length - 1].payload.evalId : undefined;
  const summary: EvalSummary = { evalId, goldenCount: perTask.length, passed, failed, score, invalid, perTask, configSnapshot, l3Active, ...(comparedTo ? { comparedTo } : {}) };
  await args.store.append('EvalRun', runId, '-', 'eval', {
    evalId: summary.evalId, goldenCount: summary.goldenCount, passed, failed, score, invalid,
    perTask: summary.perTask, configSnapshot, ...(comparedTo ? { comparedTo } : {}),
    ...(args.repo ? { repo: args.repo } : {}), // R30 (faz 6 T2): multi-repo hedef repo — payload kökü
    ...(args.multiEvalId ? { multiEvalId: args.multiEvalId } : {}), // R37 (faz 7 T3): multi-eval batch işareti — payload kökü
  });
  return summary;
}
