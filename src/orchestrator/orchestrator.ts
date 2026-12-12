import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VerdictStore } from '../store/store.js';
import type { GeneratorBackend } from '../generator/generator.js';
import { readRepoContext } from '../generator/generator.js';
import { applyArtifact } from '../generator/apply.js';
import type { ReviewPipeline, PipelineResult } from '../pipeline/pipeline.js';
import type { LlmGateway, LlmRequest, TokenUsage } from '../gateway/gateway.js';
import { BudgetExceededError, GatewayError } from '../gateway/gateway.js';
import type { Policy } from '../config/config.js';
import type { ReviewContext } from '../contracts/review.js';
import { assertSafeId, TaskSpecSchema, type TaskSpec, type Artifact, type Finding } from '../contracts/schemas.js';
import { resolveContained } from '../util/safePath.js';
import type { PrReporter } from '../shell/pr.js';
import { safeEnv } from '../shell/safeEnv.js';
import { dockerAvailable } from '../shell/sandbox.js';
import { canonicalJson } from '../util/canonicalJson.js'; // R31: policyHash seed key-order duyarlılığı kapanır

const runGit = promisify(execFile);
// I2 (final review): tüm git çocuk süreçleri seçilmiş env ile koşar — sırlar (API anahtarları)
// worktree/git süreçlerine sızmaz. GIT_/SSH_ + PATH gibi ayak izi safeEnv'de.
const GIT_OPTS = { timeout: 60_000, maxBuffer: 20 * 1024 * 1024 } as const;
const git = (args: string[], cwd: string) => runGit('git', args, { cwd, env: safeEnv(), ...GIT_OPTS });

export interface OrchestratorDeps {
  store: VerdictStore; backend: GeneratorBackend; pipeline: ReviewPipeline;
  gateway: LlmGateway; policy: Policy; repoPath: string; pr: PrReporter;
  /** R13: docker sandbox aktivasyon probe'u — test enjeksiyonu için; verilmmezse gerçek dockerAvailable. */
  dockerProbe?: () => Promise<boolean>;
}
export interface RunSummary {
  runId: string; prs: Array<{ taskId: string; url: string | null }>;
  blocked: string[]; aborted?: 'budget' | 'wallclock' | 'kill' | 'panic';
}
export { BudgetExceededError } from '../gateway/types.js';
export class PrCreationError extends Error {}

export class BudgetedGateway implements LlmGateway { // A6: bütçe gerçek usage üzerinden
  private total = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly inner: LlmGateway, private readonly budgetUsd: number, private readonly onSpend: (usd: number) => void) {}
  get spent(): number { return this.total; }
  async complete<T>(req: LlmRequest<T>): Promise<{ data: T; usage: TokenUsage }> {
    const run = async (): Promise<{ data: T; usage: TokenUsage }> => {
      // Ön-kontrol: bütçe dengesine (>=) başlanan çağrı reddedilir (çağrı ücreti harcanmaz).
      if (this.total >= this.budgetUsd) throw new BudgetExceededError(`Bütçe aşıldı: $${this.total.toFixed(2)} / $${this.budgetUsd}`);
      const r = await this.inner.complete(req);
      this.total += r.usage.costUsd;
      this.onSpend(this.total);
      // Gerçek usage toplamı bütçeyi AŞARSA (>) yanıt reddedilir. Tam bütçeye eşitleme (> DEĞİL) serbest.
      if (this.total > this.budgetUsd) throw new BudgetExceededError(`Bütçe aşıldı: $${this.total.toFixed(2)} / $${this.budgetUsd}`);
      return r;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/**
 * R4a: gate config parmak izi — tsconfig.json/eslint.config.js/.eslintrc.json içeriklerinin
 * sha256'sı (16 hex); dosya yoksa hash materyaline 'absent:<name>' marker girer. Plan snippet'i
 * hex-only dönüş öngörüyordu; brief'in kendi testi toContain('absent:...') beklediği için çelişki
 * vardı — Task 4 hükmü (test kazanır) uygulanır: absent marker'lar dönüşte digest'e annotation
 * olarak eklenir (dosyaların hepsi varsa düz hex döner).
 */
const GATE_CONFIG_FILES = ['tsconfig.json', 'eslint.config.js', '.eslintrc.json'] as const;

export function computeGateConfigHash(repoPath: string): string {
  const hash = createHash('sha256');
  const absent: string[] = [];
  for (const name of GATE_CONFIG_FILES) {
    const p = join(repoPath, name);
    if (existsSync(p)) hash.update(name + ':' + readFileSync(p, 'utf8'));
    else { hash.update(`${name}:absent:${name}`); absent.push(`absent:${name}`); }
  }
  const digest = hash.digest('hex').slice(0, 16);
  return absent.length === 0 ? digest : `${digest}|${absent.join('|')}`;
}

export class Orchestrator {
  // Hüküm (fix round 1): bütçe per-run; resume yeni bütçe alır — A6 'gerçek usage' değişmezi
  // koşum bazında işler (açık insan yeniden-koşumu yeni bütçeye rıza gösterir).
  constructor(private readonly deps: OrchestratorDeps) {}

  /**
   * I1 (final review): bütçe TEK KAPI — BudgetedGateway CLI'da kurulur ve backend/reviewer/
   * deps.gateway'a AYNI örnek geçilir (canary çağrısı kaldırıldı). Orchestrator harcamayı yalnız
   * gözlemler: gerçek harcayan (LlmGeneratorBackend/LlmReviewerStage) BudgetedGateway örneğini
   * kullanır; spend onun `spent`'inden okunur. BudgetedGateway değilse (test fake'leri) 0.
   */
  private currentSpend(): number {
    const gw = this.deps.gateway;
    return gw instanceof BudgetedGateway ? gw.spent : 0;
  }

  async run(tasksFile: string): Promise<RunSummary> {
    const { store, policy, repoPath } = this.deps;
    // Validate tasks upfront (including Array.isArray + strict task.id schema) before writing any store events or touching repo files.
    const rawTasks: unknown = JSON.parse(readFileSync(tasksFile, 'utf8'));
    if (!Array.isArray(rawTasks)) {
      throw new Error(`Geçersiz görev dosyası (dizi bekleniyor): ${tasksFile}`);
    }
    const tasks = rawTasks.map((t) => TaskSpecSchema.parse(t));
    const startedAt = Date.now();
    const prevRuns = store.events({ type: 'RunStarted' });
    const completedRunIds = new Set(store.events({ type: 'RunCompleted' }).map((e) => e.run_id));
    const candidateLast = prevRuns.length > 0 ? prevRuns[prevRuns.length - 1] : null;
    const lastRun = candidateLast && !completedRunIds.has(candidateLast.run_id) ? candidateLast : null;
    const runId = lastRun ? lastRun.run_id : randomUUID();
    const policyHash = createHash('sha256').update(canonicalJson(policy)).digest('hex').slice(0, 16);
    const summary: RunSummary = { runId, prs: [], blocked: [] };
    if (lastRun) {
      // Minor (fix round 1): resume'da politika kayması sessiz karışım değil — panic ile dur.
      const storedHash = lastRun.type === 'RunStarted' ? lastRun.payload.configSnapshot.policyHash : undefined;
      if (storedHash !== policyHash) {
        await store.append('RunAborted', runId, '-', 'orchestrator', { reason: 'panic' });
        summary.aborted = 'panic';
        return summary;
      }
    } else {
      // R4a + Issue #5: gate config parmak izi + aktif pipeline stage listesi RunStarted kanıtına yazılır.
      const gateConfigHash = computeGateConfigHash(repoPath);
      const gates = typeof this.deps.pipeline.stageNames === 'function' ? this.deps.pipeline.stageNames() : policy.gates;
      await store.append('RunStarted', runId, '-', 'orchestrator', { configSnapshot: { model: policy.llm.model, budgetUsd: policy.budgetUsd, policyHash, gateConfigHash, gates } });
    }

    // R13: docker sandbox aktivasyon kapısı — docker modu seçiliyse Docker kullanılabilirliği
    // koşum başında doğrulanır. Sessiz host-fallback A6 ihlali olurdu (fail-open): abort kanıtla
    // (RunAborted panic) + açık mesajla durur; koşum devam etmez.
    if (policy.sandbox.mode === 'docker' && !(await (this.deps.dockerProbe ?? dockerAvailable)())) {
      await store.append('RunAborted', runId, '-', 'orchestrator', { reason: 'panic' });
      summary.aborted = 'panic';
      throw new Error('docker modu seçili ama Docker kullanılamıyor — sessiz host-fallback A6 ihlali olurdu');
    }

    // A2 (C2): worktree artık repo içinde (<repo>/.devloop/worktrees/) — .devloop/ hedef reponun
    // .git/info/exclude'una yazılır (kullanıcının .gitignore'una dokunulmaz); koşum başına bir kez.
    this.ensureDevloopExcluded(repoPath);

    const done = new Set([...store.events({ type: 'PRCreated' }), ...store.events({ type: 'TaskBlocked' })].map((e) => e.task_id));
    const abort = async (reason: 'budget' | 'wallclock' | 'kill', taskId: string) => {
      await store.append('RunAborted', runId, taskId, 'orchestrator', { reason });
      summary.aborted = reason;
    };

    for (const task of tasks) {
      if (done.has(task.id)) continue;
      if (summary.aborted) break;
      // Fix round 1: görev-topu guardı > — tam bütçeye eşitleme (==) geçen görevi TAMAMLAR;
      // sonraki görev, gateway pre-call reject (total >= budget) ile RunAborted(budget) alır (run-level).
      // I1: spend, CLI'nın kurduğu BudgetedGateway örneğinden okunur (canary çağrısı yok).
      if (this.currentSpend() > policy.budgetUsd) { await abort('budget', task.id); break; }
      if (existsSync(join(repoPath, '.devloop', 'STOP'))) { await abort('kill', task.id); break; }
      if ((Date.now() - startedAt) / 60000 > policy.wallClockMinutes) { await abort('wallclock', task.id); break; }

      await store.append('TaskPicked', runId, task.id, 'orchestrator', { taskSpec: task });
      // A2 (C2): worktree repo İÇİNDE — Node'un parent-walk'ı hedef reponun node_modules'una
      // ulaşır (araç çözümlemesi lint/typecheck'te worktree'de çalışır; sibling path'te asla erişemezdi).
      assertSafeId(task.id, 'task.id');
      const worktreesDir = join(repoPath, '.devloop', 'worktrees');
      const wt = resolveContained(worktreesDir, `${runId.slice(0, 8)}-${task.id}`);
      try {
        // Fix round 1 (Important): çöken/abort olan önceki koşumun bıraktığı stale branch worktree
        // add'i ölümcül kılar (tam resume vakası) — varsa sil, worktree add taze branch açar.
        await git(['branch', '-D', `devloop/${task.id}`], repoPath).catch(() => undefined);
        await git(['worktree', 'add', wt, '-b', `devloop/${task.id}`], repoPath);
        await this.executeTask(task, wt, runId, startedAt, summary);
      } catch (e) {
        if (e instanceof BudgetExceededError) {
          // bütçe → run-level semantik korunur (kill/wallclock döngü-topunda zaten run-level).
          await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'budget' });
          summary.aborted = 'budget';
        } else if (e instanceof GatewayError) {
          // I5 (final review, spec §7.4): gateway/altyapı hatası (ağ/API) görev-düzeyi blok DEĞİL —
          // run-level suspend (panic): resume edilebilir, kalan görev listesi yanmaz (done setine
          // TaskBlocked/PRCreated yazılmaz); TaskBlocked spam'i oluşmaz.
          await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'panic' });
          summary.aborted = 'panic';
        } else if (e instanceof PrCreationError) {
          const msg = e.message.slice(0, 200);
          await store.append('TaskBlocked', runId, task.id, 'orchestrator', { reason: `pr-hata: ${msg}` });
          summary.blocked.push(task.id);
        } else {
          // Fix round 1 (Important): görev düzeyi izolasyon — git arızası tüm koşumu düşürmez.
          const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
          await store.append('TaskBlocked', runId, task.id, 'orchestrator', { reason: `git-hata: ${msg}` });
          summary.blocked.push(task.id);
        }
      } finally {
        try { rmSync(wt, { recursive: true, force: true }); } catch { /* Windows EBUSY — prune aşağıda */ }
        await git(['worktree', 'prune'], repoPath).catch(() => undefined);
      }
    }
    if (!summary.aborted) {
      await store.append('RunCompleted', runId, '-', 'orchestrator', { prs: summary.prs.length, blocked: summary.blocked.length });
    }
    return summary;
  }

  /**
   * A2 (C2): `.devloop/` hedef reponun `.git/info/exclude`'una yazılır — kullanıcının .gitignore'una
   * dokunulmaz (repo içi worktree ana repoda `?? .devloop/` gürültüsü yaratmasın). Idempotent:
   * mevcut exclude içeriği `.devloop/` içeriyorsa yazım yok. Kanıt günlüğü gitignore'u hedef
   * repolarda buradan karşılanır (devloop repolar arası dosya yazmaz).
   */
  private ensureDevloopExcluded(repoPath: string): void {
    const excludePath = join(repoPath, '.git', 'info', 'exclude');
    try {
      let content = '';
      try { content = readFileSync(excludePath, 'utf8'); } catch { /* dosya yok — yeni yazılacak */ }
      if (content.split(/\r?\n/).some((line) => line.trim() === '.devloop/')) return;
      mkdirSync(join(repoPath, '.git', 'info'), { recursive: true });
      writeFileSync(excludePath, (content && !content.endsWith('\n') ? content + '\n' : content) + '.devloop/\n', 'utf8');
    } catch {
      // exclude yazımı best-effort: başarısızlık koşumu engellemez (git status gürültüsü kalır, işlev bozulmaz)
    }
  }

  /** Gate enforcement gövdesi (A2): her tur pipeline → fail ise feedback → sonraki tur. Tükenirse TaskBlocked, PR yok. */
  private async executeTask(task: TaskSpec, wt: string, runId: string, startedAt: number, summary: RunSummary): Promise<void> {
    const { store, policy, repoPath } = this.deps;
    const taskEventId = store.events({ runId, taskId: task.id, type: 'TaskPicked' }).pop()!.event_id;
    let feedback: Finding[] = [];
    let lastResult: PipelineResult | null = null;
    let artEventId: string | null = null;
    let finalArtifact: Artifact | null = null;

    for (let tour = 1; tour <= policy.maxFixTours; tour++) {
      // Issue #5: check kill switch and wall-clock budget at every fix tour boundary.
      if (existsSync(join(repoPath, '.devloop', 'STOP'))) {
        await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'kill' });
        summary.aborted = 'kill';
        return;
      }
      if ((Date.now() - startedAt) / 60000 > policy.wallClockMinutes) {
        await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'wallclock' });
        summary.aborted = 'wallclock';
        return;
      }
      // Issue #5: reset worktree between fix tours so abandoned files from earlier tours do not leak into git add -A.
      if (tour > 1) {
        await git(['reset', '--hard', 'HEAD'], wt);
        await git(['clean', '-fd'], wt);
      }
      let artifact: Artifact;
      try {
        const repoCtx = readRepoContext(wt, task.filesScope);
        const base = await this.deps.backend.generate(task, {
          ...repoCtx, lessons: '', feedback, gateway: this.deps.gateway,
        });
        artifact = base;
      } catch (e) {
        if (e instanceof BudgetExceededError) {
          await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'budget' });
          summary.aborted = 'budget';
          return;
        }
        throw e;
      }
      if (this.currentSpend() > policy.budgetUsd) {
        await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'budget' });
        summary.aborted = 'budget';
        return;
      }

      await applyArtifact(wt, artifact);
      await git(['add', '-A'], wt); // untracked dahil (inceleme D)
      const diff = (await git(['diff', '--cached', '--unified=0'], wt)).stdout;
      artifact = { ...artifact, diff };
      if (diff.trim() === '') {
        await store.append('TaskBlocked', runId, task.id, 'orchestrator', { reason: 'zero-diff' });
        summary.blocked.push(task.id);
        return;
      }

      const artEvent = await store.append('ArtifactProduced', runId, task.id, 'backend', { artifact, parentTaskEventId: taskEventId });
      artEventId = artEvent.event_id;
      finalArtifact = artifact;

      const reviewCtx: ReviewContext = { taskSpec: task, artifact, repoPath: wt, riskScore: 0 };
      lastResult = await this.deps.pipeline.run(reviewCtx);
      // Issue #5: defense-in-depth post-pipeline budget check
      if (this.currentSpend() > policy.budgetUsd) {
        await store.append('RunAborted', runId, task.id, 'orchestrator', { reason: 'budget' });
        summary.aborted = 'budget';
        return;
      }
      for (const v of lastResult.verdicts) {
        await store.append('StageVerdict', runId, task.id, 'pipeline', { ...v, parentArtifactEventId: artEvent.event_id });
      }
      await store.append('RiskScored', runId, task.id, 'risk-triage', {
        score: reviewCtx.riskScore, signals: reviewCtx.riskSignals ?? {}, policyVersion: String(policy.version),
        parentArtifactEventId: artEvent.event_id,
      });
      for (const f of lastResult.findings) {
        await store.append('FindingEmitted', runId, task.id, f.stage, { finding: f, parentArtifactEventId: artEvent.event_id });
      }
      if (lastResult.passed) break;
      feedback = lastResult.findings;
    }

    if (!lastResult || !lastResult.passed || !finalArtifact || !artEventId) {
      if (!summary.aborted) {
        await store.append('TaskBlocked', runId, task.id, 'orchestrator', {
          reason: lastResult ? `gate-fail: ${lastResult.gateFailed}` : 'tur-tükendi', parentArtifactEventId: artEventId ?? undefined,
        });
        summary.blocked.push(task.id);
      }
      return; // A2: gate fail → commit/PR YOK
    }

    await git(['commit', '-m', `${task.id}: ${finalArtifact.intent}`], wt);
    const commitSha = ((await git(['rev-parse', 'HEAD'], wt)).stdout || '').trim() || null;
    const diffDigest = createHash('sha256').update(finalArtifact.diff).digest('hex');
    let pr: { url: string | null };
    try {
      pr = await this.deps.pr.openPr(`devloop/${task.id}`, `${task.id}: ${finalArtifact.intent}`,
        `${finalArtifact.intent}\n\ncommit: ${commitSha ?? '-'}\ndiffDigest: ${diffDigest}\n\n## Review bulguları (advisory — karar insanın)\n${
          lastResult.findings.map((f) => `- [${f.severity}] ${f.category} @ ${f.evidence.file}:${f.evidence.line ?? '-'} — ${f.suggestion ?? ''}`).join('\n') || '(bulgu yok)'}`,
        task.id);
    } catch (e) {
      throw new PrCreationError(e instanceof Error ? e.message : String(e));
    }
    await store.append('PRCreated', runId, task.id, 'orchestrator', { url: pr.url, title: `${task.id}: ${finalArtifact.intent}`, commitSha, diffDigest });
    summary.prs.push({ taskId: task.id, url: pr.url });
  }
}
