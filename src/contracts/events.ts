import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { FindingSchema, TaskSpecSchema, ArtifactSchema, DecisionReason } from './schemas.js';

const EnvBase = z.object({
  event_id: z.string(),
  schema_version: z.number().int().positive(),
  ts: z.string().datetime({ offset: true }),
  run_id: z.string(),
  task_id: z.string(),
  actor: z.string(),
  idempotencyKey: z.string().optional(),
});

const P = {
  RunStarted: z.object({ configSnapshot: z.record(z.string(), z.unknown()) }),
  TaskPicked: z.object({ taskSpec: TaskSpecSchema }),
  ArtifactProduced: z.object({ artifact: ArtifactSchema, parentTaskEventId: z.string() }),
  RiskScored: z.object({ score: z.number().min(0).max(100), signals: z.record(z.string(), z.number()), policyVersion: z.string(), parentArtifactEventId: z.string() }),
  FindingEmitted: z.object({ finding: FindingSchema, parentArtifactEventId: z.string(), parentRiskEventId: z.string().optional() }),
  StageVerdict: z.object({ stage: z.string(), status: z.enum(['pass', 'fail', 'error', 'skipped']), durationMs: z.number(), errorMessage: z.string().optional(), parentArtifactEventId: z.string() }),
  HumanDecision: z.object({ decision: z.enum(['accept', 'reject']), reason: DecisionReason, note: z.string().optional(), parentFindingEventIds: z.array(z.string()) }),
  PRCreated: z.object({ url: z.string().nullable(), title: z.string(), commitSha: z.string().nullable(), diffDigest: z.string() }),
  TaskBlocked: z.object({ reason: z.string(), parentArtifactEventId: z.string().optional() }),
  LessonLearned: z.object({
    lessonId: z.string(), rule: z.string(), scope: z.string(), confidence: z.number().min(0).max(1),
    status: z.enum(['candidate', 'active', 'retired']),
    targetComponent: z.enum(['generator', 'reviewer']),
    parentDecisionEventIds: z.array(z.string()), parentLessonEventId: z.string().optional(),
  }),
  EvalRun: z.object({
    evalId: z.string(),
    goldenCount: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    score: z.number(),
    perTask: z.array(z.object({ goldenId: z.string(), pass: z.boolean(), reasons: z.array(z.string()) })),
    // R15 fix round 1: şemaya uymayan golden dosyaları kanıta YAZILIR (sessiz hariç tutum yok —
    // eval harness için zayıf sinyal). `.default([])`: eski store satırları (alan yok) okunabilir kalır.
    invalid: z.array(z.string()).default([]),
    configSnapshot: z.record(z.string(), z.unknown()), comparedTo: z.string().optional(),
    // R30 (faz 6 T2): multi-repo eval — hedef repo yolu payload KÖKÜNE yazılır (configSnapshot'a
    // DEĞİL; aggregate perRepo alanı payload.repo'dan okunur). Additive optional: tek-repo koşumda
    // TANIMSIZ (alan hiç yazılmaz) — geriye-uyumlu, eski store satırları da alanı taşımaz.
    repo: z.string().optional(),
    // R37 (faz 7 T3): multi-eval batch işareti — AYNI `--repos` koşumunun TÜM per-repo EvalRun'ları
    // AYNI multiEvalId değerini payload KÖKÜNDE taşır (repo gibi; configSnapshot'a DEĞİL). resolveL3
    // en son batch'i bu alandan gruplar. Additive optional: tek-repo koşumda yazılmaz — eski store
    // satırları da taşımaz (geriye-uyumlu; alan yokken resolveL3 yalnız 'own' kaynağıyla değerlenir).
    multiEvalId: z.string().optional(),
  // R22 (faz 4 T3): çapraz değişken invariant — passed + failed goldenCount ile toplamı eşleşmeli
  // (perTask.length = goldenCount sözleşmesinin şema düzeyinde zorlanması; yazım katı parse, okuma
  // safeParse olduğu için tutarsız eski satırlar da okuma anında elenir).
  }).superRefine((e, ctx) => {
    if (e.passed + e.failed !== e.goldenCount) ctx.addIssue({ code: 'custom', message: 'passed + failed goldenCount ile toplamı eşleşmeli' });
  }),
  ProposalCreated: z.object({
    // R10 (faz 3 T4): L3 evrim kindleri — playbook-reviewer/playbook-generator (playbook-only
    // shadow); policy-tweak zaten vardı, L3 aday union'ında kalır (shadow'ı faz 4).
    proposalId: z.string(), kind: z.enum(['lint-rule', 'regression-test', 'policy-tweak', 'playbook-reviewer', 'playbook-generator']),
    category: z.string(), title: z.string(), content: z.record(z.string(), z.unknown()),
    parentDecisionEventIds: z.array(z.string()),
  }),
  RunAborted: z.object({ reason: z.enum(['budget', 'kill', 'panic', 'wallclock']) }),
  RunCompleted: z.object({ prs: z.number().int().nonnegative(), blocked: z.number().int().nonnegative() }),
} as const;

export type EventType = keyof typeof P;
export type EventPayloadMap = { [K in EventType]: z.infer<(typeof P)[K]> };

function branch<K extends EventType>(type: K) {
  return EnvBase.extend({ type: z.literal(type), payload: P[type] });
}
export const DevloopEventSchema = z.discriminatedUnion('type', [
  branch('RunStarted'), branch('TaskPicked'), branch('ArtifactProduced'), branch('RiskScored'),
  branch('FindingEmitted'), branch('StageVerdict'), branch('HumanDecision'), branch('PRCreated'),
  branch('TaskBlocked'), branch('LessonLearned'), branch('EvalRun'), branch('ProposalCreated'),
  branch('RunAborted'), branch('RunCompleted'),
]);
export type DevloopEvent = z.infer<typeof DevloopEventSchema>;

export function makeEnvelope(runId: string, taskId: string, actor: string, idempotencyKey?: string) {
  return {
    event_id: randomUUID(), schema_version: 1, ts: new Date().toISOString(),
    run_id: runId, task_id: taskId, actor, ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}
export { P as EventPayloads };
