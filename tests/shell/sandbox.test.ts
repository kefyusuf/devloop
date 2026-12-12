import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFile, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dockerAvailable, dockerizeSpawn, cleanupDockerContainer, type AsyncExecProbe } from '../../src/shell/sandbox.js';
import { spawnTool } from '../../src/adapters/typescript/index.js';
import { safeEnv } from '../../src/shell/safeEnv.js';
import { Orchestrator, type OrchestratorDeps } from '../../src/orchestrator/orchestrator.js';
import { VerdictStore } from '../../src/store/store.js';
import { ReviewPipeline } from '../../src/pipeline/pipeline.js';
import { loadConfig, type Policy } from '../../src/config/config.js';
// hüküm: tsconfig.test kapsamı (R26h) — payload union daraltma yardımcısı
import { queryTyped } from '../helpers/events.js';
import type { StageResult } from '../../src/contracts/review.js';
import type { Artifact } from '../../src/contracts/schemas.js';
import type { LlmGateway, TokenUsage } from '../../src/gateway/gateway.js';

const base = loadConfig(process.cwd()).policy;
// Orchestrator testlerinde fake pipeline tek stage (static-gates) sağlar — gates buna daraltılır
// (PipelineConfigError penceresi; orchestrator.test.ts ile aynı desen). sandbox alanları odur.
const runBase: Policy = { ...base, gates: ['static-gates'], advisory: [], maxFixTours: 3, budgetUsd: 2.0 };
const dockerPolicy: Policy = { ...runBase, sandbox: { ...runBase.sandbox, mode: 'docker', image: 'node:20-bookworm-slim' } };
const hostPolicy: Policy = { ...runBase, sandbox: { ...runBase.sandbox, mode: 'host', image: 'node:20-bookworm-slim' } };

describe('dockerizeSpawn (R13)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('docker modu: CIS Benchmark hardening flags, unique --name, :ro node_modules, valueless -e KEY runtime env only (issue #3)', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    vi.stubEnv('GIT_DIR', 'C:\\repo\\.git');
    vi.stubEnv('GIT_HTTP_EXTRAHEADER', 'AUTHORIZATION: secret');
    vi.stubEnv('SSH_PRIVATE_KEY', 'secret-key');
    vi.stubEnv('CI', 'true');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NO_COLOR', '1');
    vi.stubEnv('TZ', 'UTC');

    const r = dockerizeSpawn({
      repoPath: 'C:\\repo\\.devloop\\worktrees\\run1234-t1',
      originalRepoPath: 'C:\\Users\\repo\\proj',
      policy: dockerPolicy,
      bin: 'host-yolunda-kalan.js',
      toolArgs: ['tsc', '--version'],
      containerName: 'devloop-test-1234',
      posixUidGid: '1000:1000',
    });

    expect(r.cmd).toBe('docker');
    expect(r.containerName).toBe('devloop-test-1234');
    expect(r.args).toContain('--rm');
    expect(r.args).toContain('--init');
    expect(r.args).toContain('--cap-drop=ALL');
    expect(r.args).toContain('--security-opt=no-new-privileges:true');
    expect(r.args).toContain('--read-only');
    expect(r.args).toContain('--tmpfs');
    expect(r.args).toContain('/tmp:rw,noexec,nosuid,size=256m');
    expect(r.args).toContain('--memory');
    expect(r.args).toContain('--cpus');
    expect(r.args).toContain('--pids-limit');
    expect(r.args).toContain('--name');
    expect(r.args).toContain('devloop-test-1234');
    expect(r.args).toContain('--user');
    expect(r.args).toContain('1000:1000');
    expect(r.args).toContain('C:/repo/.devloop/worktrees/run1234-t1:/workspace');
    expect(r.args).toContain('C:/Users/repo/proj/node_modules:/workspace/node_modules:ro');
    expect(r.args).toContain('--network');
    expect(r.args).toContain('none');
    expect(r.args.slice(-4)).toEqual(['node:20-bookworm-slim', 'npx', 'tsc', '--version']);

    // Valueless -e KEY only — no secret values in argv, no GIT_*/SSH_*/ANTHROPIC_API_KEY
    const envArgs: string[] = [];
    for (let i = 0; i < r.args.length; i++) {
      if (r.args[i] === '-e') envArgs.push(r.args[i + 1] ?? '');
    }
    expect(envArgs.length).toBeGreaterThan(0);
    expect(envArgs.every((e) => !e.includes('='))).toBe(true);
    expect(envArgs).toContain('CI');
    expect(envArgs).toContain('NODE_ENV');
    expect(envArgs).toContain('NO_COLOR');
    expect(envArgs).toContain('TZ');
    expect(envArgs).not.toContain('GIT_DIR');
    expect(envArgs).not.toContain('GIT_HTTP_EXTRAHEADER');
    expect(envArgs).not.toContain('SSH_PRIVATE_KEY');
    expect(envArgs).not.toContain('ANTHROPIC_API_KEY');
  });

  it('R20: node_modules bind :ro içerir — konteyner bağımlılık yazımı engelli (read-only hardening)', () => {
    const r = dockerizeSpawn({ repoPath: '/repo', originalRepoPath: '/orig', policy: dockerPolicy, bin: '', toolArgs: ['tsc'] });
    const bind = r.args.find((a) => a.includes(':/workspace/node_modules'));
    expect(bind).toBeDefined();
    expect(bind!.endsWith(':ro')).toBe(true);
  });

  it('I2: originalRepoPath verilmedi → node_modules bind YOK (npx fail-closed error — dokümante davranış)', () => {
    const r = dockerizeSpawn({ repoPath: '/repo', policy: dockerPolicy, bin: '', toolArgs: ['tsc'] });
    expect(r.args.filter((a) => a === '-v')).toHaveLength(1); // yalnız worktree bind
    expect(r.args.some((a) => a.endsWith(':/workspace/node_modules'))).toBe(false);
    const vIdx = r.args.indexOf('-v');
    expect(r.args[vIdx + 1]).toBe('/repo:/workspace');
  });

  it('cleanupDockerContainer invokes docker rm -f <containerName> and spawnTool triggers cleanup on timeout (issue #3)', async () => {
    const probe: AsyncExecProbe = vi.fn(async () => ({ stdout: '', stderr: '' }));
    await cleanupDockerContainer('devloop-orphan-99', probe);
    expect(probe).toHaveBeenCalledWith('docker', ['rm', '-f', 'devloop-orphan-99'], { timeout: 10_000 });

    const dir = mkdtempSync(join(tmpdir(), 'sbx-timeout-'));
    const cleanupSpy = vi.fn(async () => { await cleanupDockerContainer('devloop-timeout-1', probe); });
    await expect(
      spawnTool(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], dir, 80, undefined, cleanupSpy),
    ).rejects.toThrow();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith('docker', ['rm', '-f', 'devloop-timeout-1'], { timeout: 10_000 });
  });

  it('host modu: spawn değişmez — { cmd: bin, args: toolArgs }', () => {
    const r = dockerizeSpawn({ repoPath: '/repo', originalRepoPath: '/orig', policy: hostPolicy, bin: '/repo/node_modules/tsc/bin/tsc.js', toolArgs: ['--noEmit'] });
    expect(r).toEqual({ cmd: '/repo/node_modules/tsc/bin/tsc.js', args: ['--noEmit'] });
  });

  it('rejects leading-dash or whitespace sandbox.image in docker mode (issue #1 defense-in-depth)', () => {
    for (const badImage of ['--privileged', '-v', ' --net=host', 'node:20 --privileged', '']) {
      const badPolicy: Policy = { ...dockerPolicy, sandbox: { ...dockerPolicy.sandbox, mode: 'docker', image: badImage } };
      expect(() => dockerizeSpawn({ repoPath: '/repo', policy: badPolicy, bin: '', toolArgs: ['tsc'] }), badImage).toThrow();
    }
  });
});

describe('dockerAvailable (R13)', () => {
  it('probe başarılı → true', async () => {
    const probe: AsyncExecProbe = async () => ({ stdout: 'ok', stderr: '' });
    await expect(dockerAvailable(probe)).resolves.toBe(true);
  });
  it('probe throw (daemon yok / CLI yok / timeout) → false — hata sızmaz', async () => {
    const probe: AsyncExecProbe = async () => { throw new Error('docker daemon yok'); };
    await expect(dockerAvailable(probe)).resolves.toBe(false);
  });
});

describe('Orchestrator docker sandbox aktivasyonu (R13)', () => {
  const ART: Artifact = { diff: '', intent: 'i', rejectedAlternatives: [], testEvidence: '', files: [{ path: 'src/a.ts', content: 'export const a=1;' }] };
  const fakeBackend = (art: Artifact = ART) => ({ id: 'fake', generate: vi.fn(async () => art) });
  const passPipeline = (p: Policy) => new ReviewPipeline([{ name: 'static-gates', kind: 'gate' as const, evaluate: async (): Promise<StageResult> => ({ status: 'pass', findings: [], durationMs: 1 }) }], p);

  function initRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
    writeFileSync(join(dir, 'README.md'), '# fixture\n');
    execSync('git init -b main && git config user.email t@t && git config user.name t && git add . && git commit -m init', { cwd: dir });
    return dir;
  }
  const task = (id: string) => ({ id, description: 'd', acceptanceCriteria: ['a'], filesScope: [] });
  const tasksFile = (dir: string, tasks: unknown[]) => { const f = join(dir, 'tasks.json'); writeFileSync(f, JSON.stringify(tasks)); return f; };
  function deps(repo: string, store: VerdictStore, policy: Policy, opts: Partial<OrchestratorDeps> = {}): OrchestratorDeps {
    return {
      store, backend: fakeBackend(), pipeline: passPipeline(policy),
      gateway: { complete: vi.fn(async () => { const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 }; return { data: {}, usage }; }) } as LlmGateway,
      policy, repoPath: repo, pr: { openPr: vi.fn(async () => ({ url: 'https://pr.example/1' })) } as never,
      ...opts,
    };
  }

  it('docker modu + Docker kullanılamıyor (probe false) → RunAborted(panic) + açık hata — sessiz host-fallback yok (A6)', async () => {
    const repo = initRepo();
    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    const orch = new Orchestrator(deps(repo, store, dockerPolicy, { dockerProbe: async () => false }));
    await expect(orch.run(tasksFile(repo, [task('t1')]))).rejects.toThrow('docker modu seçili ama Docker kullanılamıyor');
    // hüküm: tsconfig.test kapsamı — query payload union döndürür; queryTyped ile daraltılır
    const aborted = queryTyped(store, { type: 'RunAborted' });
    expect(aborted).toHaveLength(1);
    expect(aborted[0].payload.reason).toBe('panic');
    expect(aborted[0].task_id).toBe('-'); // run-level abort — görev-topu değil
    expect(store.events({ type: 'TaskPicked' })).toHaveLength(0); // görev işlenmeden dur
  });

  it('docker modu + Docker kullanılabilir (probe true) → koşum normal ilerler (yanlış-abort yok)', async () => {
    const repo = initRepo();
    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    const backend = fakeBackend();
    const summary = await new Orchestrator(deps(repo, store, dockerPolicy, { backend, dockerProbe: async () => true }))
      .run(tasksFile(repo, [task('t1')]));
    expect(summary.aborted).toBeUndefined();
    expect(summary.prs).toHaveLength(1);
    expect(store.events({ type: 'RunAborted' })).toHaveLength(0);
    expect(backend.generate).toHaveBeenCalledTimes(1);
  });

  it('host modu: docker probe hiç çağrılmaz (varsayılan davranış korunur)', async () => {
    const repo = initRepo();
    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    const probe = vi.fn(async () => false);
    const summary = await new Orchestrator(deps(repo, store, hostPolicy, { dockerProbe: probe })).run(tasksFile(repo, [task('t1')]));
    expect(summary.prs).toHaveLength(1);
    expect(probe).not.toHaveBeenCalled();
  });
});

// R13: gerçek konteyner koşumu — yalnız DEVLOOP_DOCKER=1 ile (Docker Desktop kurulu + daemon
// çalışıyor gerektirir; CI/geliştirici makinesinde Docker yoksa koşum skip olur).
// Konteyner içi `npx tsc` mount edilen reponun kendi node_modules'undan çözülür (--network none;
// I2: devloop node_modules'u ayrıca /workspace/node_modules'a bind edilir).
describe('gerçek docker koşumu (DEVLOOP_DOCKER=1)', () => {
  const enabled = process.env.DEVLOOP_DOCKER === '1';
  it.skipIf(!enabled)('dockerizeSpawn çıktısıyla konteynerde npx tsc --version başarılı', async () => {
    const runReal = promisify(execFile);
    const r = dockerizeSpawn({ repoPath: process.cwd(), originalRepoPath: process.cwd(), policy: dockerPolicy, bin: '', toolArgs: ['tsc', '--version'] });
    const out = await runReal(r.cmd, r.args, { timeout: 300_000 });
    expect(out.stdout).toContain('Version');
  }, 300_000);
});
