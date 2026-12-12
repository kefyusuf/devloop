import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as adapter from '../../src/adapters/typescript/index.js';
import { MutationStage, parseMutationScore, survivedInTouchedFiles, type MutationRunner, type MutationRunnerDesc } from '../../src/pipeline/stages/mutationStage.js';
import { ReviewPipeline } from '../../src/pipeline/pipeline.js';
import { loadConfig, type Policy } from '../../src/config/config.js';
import type { ReviewContext } from '../../src/contracts/review.js';

// Adapter modülü mock'lanır: birim testlerde resolveBin/runTool (host yol) ve runToolDockerAware
// (docker devri) kontrol edilir; mock ayarlanmadığında GERÇEK implementasyona geçilir (gerçek
// Stryker koşum testi bununla çalışır). Orijinal fonksiyonlar fabrikada BİR KEZ yakalanır —
// passthrough mock'un kendisine değil, gerçeğe devretmesi için.
// vi.hoisted: vi.mock fabrikası dosyanın en üstüne çekilir; holder fabrikadan ÖNCE hazır olmalı.
type ActualImpls = {
  resolveBin?: (repoPath: string, subpath: string) => string | null;
  runTool?: (...args: unknown[]) => unknown;
  runToolDockerAware?: (...args: unknown[]) => unknown;
};
const actualImpls = vi.hoisted(() => ({}) as ActualImpls);
vi.mock('../../src/adapters/typescript/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/adapters/typescript/index.js')>();
  actualImpls.resolveBin = actual.resolveBin;
  actualImpls.runTool = actual.runTool as (...args: unknown[]) => unknown;
  actualImpls.runToolDockerAware = actual.runToolDockerAware as unknown as (...args: unknown[]) => unknown;
  return {
    ...actual,
    resolveBin: vi.fn((repoPath: string, subpath: string) => actualImpls.resolveBin!(repoPath, subpath)),
    runTool: vi.fn(((...args: Parameters<typeof actual.runTool>) => actualImpls.runTool!(...args)) as typeof actual.runTool),
    runToolDockerAware: vi.fn(((...args: unknown[]) => actualImpls.runToolDockerAware!(...args)) as unknown as typeof actual.runToolDockerAware),
  };
});

const resolveBinMock = vi.mocked(adapter.resolveBin);
const runToolMock = vi.mocked(adapter.runTool);
const dockerAwareMock = vi.mocked(adapter.runToolDockerAware);

const policy = () => loadConfig(mkdtempSync(join(tmpdir(), 'pol-'))).policy; // DEFAULT_POLICY: eşik 60, timeout 15dk

const mkCtx = (repoPath: string, files: Array<{ path: string; content: string }> = [], riskScore = 10): ReviewContext => ({
  taskSpec: { id: 't', description: 'd', acceptanceCriteria: ['a'], filesScope: [] },
  artifact: { diff: '', intent: 'i', rejectedAlternatives: [], testEvidence: '', files },
  repoPath, riskScore,
});

/** stryker.config.json'I olan (ama stryker kurulu olmayan) minimal fixture repo. */
const repoWithConfig = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'mut-'));
  writeFileSync(join(dir, 'stryker.config.json'), JSON.stringify({ testRunner: 'vitest' }));
  return dir;
};

const toolOut = (stdout: string) => ({ stdout, stderr: '', exitedCleanly: true, killed: false, truncated: false });

beforeEach(() => {
  // Passthrough'i her test başında tazele: Once-mock kalıntıları testler arası sızmaz.
  // Devretme yakalanan GERÇEK implementasyona — mock'a değil (sonsuz özyineleme olmasın).
  resolveBinMock.mockImplementation((repoPath: string, subpath: string) => actualImpls.resolveBin!(repoPath, subpath));
  runToolMock.mockImplementation(((...args: unknown[]) => actualImpls.runTool!(...args)) as typeof adapter.runTool);
  dockerAwareMock.mockImplementation(((...args: unknown[]) => actualImpls.runToolDockerAware!(...args)) as unknown as typeof adapter.runToolDockerAware);
});

afterEach(() => {
  vi.mocked(adapter.resolveBin).mockReset();
  vi.mocked(adapter.runTool).mockReset();
  dockerAwareMock.mockReset();
});

describe('MutationStage birim', () => {
  it('stryker.config.json yok → skipped (bulgu yok)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mut-'));
    const r = await new MutationStage(policy()).evaluate(mkCtx(dir));
    expect(r.status).toBe('skipped');
    expect(r.findings).toEqual([]);
  });

  // R20 (faz 4 T5): faz 3.1 fail-closed guard KALDIRILDI — docker modda stryker konteynerde
  // dockerizeSpawn üzerinden koşar (worktree mount + orijinal node_modules :ro çift mount,
  // --network none). Runner injectable: mock runner docker desc alır; mutation.json worktree
  // mount'undan host yolu üzerinden (join(repoPath, 'reports', 'mutation', 'mutation.json')) okunur.
  describe('docker mod (R20 — guard kaldırıldı, konteyner koşumu)', () => {
    const dockerPolicy = (p: Policy): Policy => ({ ...p, sandbox: { ...p.sandbox, mode: 'docker', image: 'node:20-bookworm-slim' } });

    /** Stryker-in-container çıktısının worktree mount'unda belirmiş halini simüle eder (host yolu). */
    const writeMutationReport = (dir: string): void => {
      mkdirSync(join(dir, 'reports', 'mutation'), { recursive: true });
      writeFileSync(join(dir, 'reports', 'mutation', 'mutation.json'), JSON.stringify({
        schemaVersion: '1.0',
        files: {
          'src/a.ts': { language: 'typescript', source: '', mutants: [
            { id: '9', mutatorName: 'ArithmeticOperator', replacement: 'a-b', status: 'Survived', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 20, line: 2 }, start: { column: 10, line: 2 } } },
          ] },
        },
        thresholds: { high: 80, low: 60, break: 0 },
        projectRoot: dir,
      }));
    };

    it('docker mod + stryker config + mock runner → docker desc (pkg stryker + originalRepoPath); skor parse → fail + mutation.json survived bulgusu', async () => {
      const dir = repoWithConfig();
      const orig = mkdtempSync(join(tmpdir(), 'mutorig-'));
      const seen: MutationRunnerDesc[] = [];
      const mockRunner: MutationRunner = async (desc) => {
        seen.push(desc);
        writeMutationReport(dir); // Stryker writes report during execution
        return toolOut('mutation score 25.00%\nAll files |  25.00 |');
      };
      const dp = dockerPolicy(policy());
      const stage = new MutationStage(dp, mockRunner, orig); // originalRepoPath fixture'a geçilir (node_modules :ro bind için)
      const r = await stage.evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
      // docker desc: docker modu + stryker + çift-mount kaynağı runner'a taşınır
      expect(seen).toHaveLength(1);
      expect(seen[0].policy.sandbox.mode).toBe('docker');
      expect(seen[0].repoPath).toBe(dir);
      expect(seen[0].originalRepoPath).toBe(orig);
      expect(seen[0].pkg).toBe('stryker');
      expect(seen[0].args).toEqual(['run', '--mutate', 'src/a.ts', '--concurrency', '1', '--reporters', 'clear-text,json']);
      expect(seen[0].timeoutMs).toBe(dp.mutationTimeoutMinutes * 60_000);
      // skor parse: 25 < 60 → aggregate fail bulgusu
      expect(r.status, r.errorMessage).toBe('fail');
      const aggregate = r.findings.find((f) => f.evidence.file === '(mutation-report)');
      expect(aggregate).toBeDefined();
      expect(aggregate!.severity).toBe('critical');
      // mutation.json host mount yolu üzerinden okundu → touched dosyada survived → per-mutant bulgu
      const survived = r.findings.filter((f) => f.evidence.file !== '(mutation-report)');
      expect(survived).toHaveLength(1);
      expect(survived[0].evidence.file).toBe('src/a.ts');
      expect(survived[0].evidence.line).toBe(2);
      expect(survived[0].evidence.mutantId).toBe('9');
      // sessiz host-run kanıtı yok — adapter host spawn yolu hiç devreye girmez (A6)
      expect(runToolMock).not.toHaveBeenCalled();
      expect(resolveBinMock).not.toHaveBeenCalled();
    });

    it('docker mod + skor ≥ eşik + survived yok → pass; pipeline hükmü pass (docker mod artık koşar, error değil)', async () => {
      const dir = repoWithConfig();
      const orig = mkdtempSync(join(tmpdir(), 'mutorig-'));
      const mockRunner: MutationRunner = async () => toolOut('mutation score 90.00%\nAll files |  90.00 |');
      const dp = dockerPolicy(policy());
      const stage = new MutationStage(dp, mockRunner, orig);
      const r = await stage.evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
      expect(r.status).toBe('pass');
      expect(r.findings).toEqual([]);
      // pipeline düzeyi: docker mod gate 'error' DEĞİL — pass hükmü taşınır (faz 3.1 kapanır)
      const p = new ReviewPipeline([stage], { ...dp, gates: ['mutation-testing'], advisory: [] });
      const pr = await p.run(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
      expect(pr.verdicts[0].status).toBe('pass');
      expect(pr.passed).toBe(true);
    });

    it('docker mod + config YOK → skipped (koşulacak yerde davranış değişmez)', async () => {
      const empty = mkdtempSync(join(tmpdir(), 'mut-'));
      const dp = dockerPolicy(policy());
      const stage = new MutationStage(dp, async () => toolOut('mutation score 90.00%'), mkdtempSync(join(tmpdir(), 'mutorig-')));
      expect((await stage.evaluate(mkCtx(empty))).status).toBe('skipped');
    });

    // Gerçek spawn inşası hükmü: docker mod + DEFAULT runner → koşum runToolDockerAware'a devredilir
    // (dockerizeSpawn + :ro çift mount orada kurulur — arg inşası sandbox.test.ts'de hükümlü);
    // host yolu (resolveBin/runTool) DEĞİL — sessiz host-run yok.
    it('docker mod + DEFAULT runner → runToolDockerAware devri (repoPath + originalRepoPath + pkg + args + timeout)', async () => {
      const dir = repoWithConfig();
      const orig = mkdtempSync(join(tmpdir(), 'mutorig-'));
      const dp = dockerPolicy(policy());
      dockerAwareMock.mockResolvedValueOnce(toolOut('mutation score 90.00%\nAll files |  90.00 |'));
      const r = await new MutationStage(dp, undefined, orig).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
      expect(r.status).toBe('pass');
      expect(dockerAwareMock).toHaveBeenCalledOnce();
      const [repo, origPath, pol, pkg, args, timeoutMs] = dockerAwareMock.mock.calls[0];
      expect(repo).toBe(dir);
      expect(origPath).toBe(orig);
      expect(pol.sandbox.mode).toBe('docker');
      expect(pkg).toBe('stryker');
      expect(args).toEqual(['run', '--mutate', 'src/a.ts', '--concurrency', '1', '--reporters', 'clear-text,json']);
      expect(timeoutMs).toBe(dp.mutationTimeoutMinutes * 60_000);
      expect(resolveBinMock).not.toHaveBeenCalled(); // host spawn inşası yok
      expect(runToolMock).not.toHaveBeenCalled();    // sessiz host-run yok
    });
  });

  it('skor < eşik → fail + critical mutation bulgusu', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/node_modules/@stryker-mutator/core/bin/stryker.js');
    runToolMock.mockResolvedValueOnce(toolOut('Ran 3 tests\n% Mutation score tablosu:\nAll files |  25.00 |   25.00 |'));
    const r = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
    expect(r.status, r.errorMessage).toBe('fail');
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].severity).toBe('critical');
    expect(r.findings[0].category).toBe('mutation');
    expect(r.findings[0].evidence.file).toBe('(mutation-report)');
    expect(r.findings[0].corroborated).toBe(false);
    expect(r.findings[0].suggestion).toContain('25');
  });

  // I1 (final fix wave, spec R3): değişen dosyalarda survived mutant → fail + per-mutant bulgu.
  // Stryker raporu runTool'dan SONRA okunur — unit testte runTool mock'lanır, raporFixture'ı ÖNCE diske yazılır.
  it('skor ≥ eşik AMA değişen dosyada survived mutant → fail + per-mutant bulgu (R3)', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockImplementationOnce(async () => {
      mkdirSync(join(dir, 'reports', 'mutation'), { recursive: true });
      writeFileSync(join(dir, 'reports', 'mutation', 'results.json'), JSON.stringify({
        schemaVersion: '1.0',
        files: {
          'src/a.ts': { language: 'typescript', source: '', mutants: [
            { id: '1', mutatorName: 'ArithmeticOperator', replacement: 'a-b', status: 'Survived', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 20, line: 1 }, start: { column: 10, line: 1 } } },
            { id: '2', mutatorName: 'Block', replacement: '{}', status: 'Killed', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 20, line: 2 }, start: { column: 10, line: 2 } } },
            { id: '4', mutatorName: 'Block', replacement: '{}', status: 'Killed', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 20, line: 3 }, start: { column: 10, line: 3 } } },
            { id: '5', mutatorName: 'Block', replacement: '{}', status: 'Killed', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 20, line: 4 }, start: { column: 10, line: 4 } } },
          ] },
          'src/not-touched.ts': { language: 'typescript', source: '', mutants: [
            { id: '3', mutatorName: 'StringLiteral', replacement: '""', status: 'Survived', static: false, testsCompleted: 0, coveredBy: [], location: { end: { column: 5, line: 3 }, start: { column: 1, line: 3 } } },
          ] },
        },
        thresholds: { high: 80, low: 60, break: 0 },
        projectRoot: dir,
      }));
      return toolOut('mutation score 90.00%\nAll files |  90.00 |');
    });
    const r = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
    expect(r.status, r.errorMessage).toBe('fail'); // R3: survived mutant gate'i düşürür (skor yeterli olsa bile)
    expect(r.findings).toHaveLength(1); // yalnız touched dosyadaki survived — Killed + not-touched hariç
    expect(r.findings[0].category).toBe('mutation');
    expect(r.findings[0].severity).toBe('critical');
    expect(r.findings[0].evidence.file).toBe('src/a.ts');
    expect(r.findings[0].evidence.line).toBe(1);
    // R14 (faz 3 T8): mutant kimliği evidence.mutantId'ye kanıtlanır (şema alanı faz 3 T1'den beri var).
    expect(r.findings[0].evidence.mutantId).toBe('1');
    expect(r.findings[0].suggestion).toContain('Survived'); // kanıt: mutant statüsü + no
    expect(r.findings[0].suggestion).toContain('id 1');
  });

  it('skor ≥ eşik → pass (bulgu yok)', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockResolvedValueOnce(toolOut('mutation score 80.00%\nAll files |  80.00 |   80.00 |'));
    const r = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
    expect(r.status).toBe('pass');
    expect(r.findings).toEqual([]);
  });

  it('stryker çözümlenemez → status error (fail-closed, real durationMs); pipeline da ERROR hükmü verir', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValue(null); // stage iki kez çağrılır (doğrudan + pipeline) — her ikisinde de null
    const stage = new MutationStage(policy());
    const direct = await stage.evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'export const a = 1;' }]));
    expect(direct.status).toBe('error');
    expect(direct.errorMessage).toContain('stryker çözümlenemedi');
    expect(direct.durationMs).toBeGreaterThanOrEqual(0);
    const p = policy();
    p.gates = ['mutation-testing']; // Issue #8: gate kararı policy.gates üzerinden
    p.advisory = [];
    const r = await new ReviewPipeline([stage], p).run(mkCtx(dir, [{ path: 'src/a.ts', content: 'export const a = 1;' }]));
    expect(r.gateFailed).toBe('mutation-testing');
    expect(r.verdicts[0].stage).toBe('mutation-testing');
    expect(r.verdicts[0].status).toBe('error');
    expect(r.verdicts[0].errorMessage).toBeDefined();
  });

  it('killed/truncated koşum → status error (timeout/çıktı taşması fail-closed)', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockResolvedValueOnce({ stdout: 'kısmi çıktı', stderr: '', exitedCleanly: false, killed: true, truncated: false });
    const res = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
    expect(res.status).toBe('error');
    expect(res.errorMessage).toContain('fail-closed');
  });

  it('skor ayrıştırılamaz → status error (stderr tanılı)', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockResolvedValueOnce({ stdout: 'beklenmedik çıktı', stderr: 'EPIPE bir yerde', exitedCleanly: true, killed: false, truncated: false });
    const res = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/a.ts', content: 'x' }]));
    expect(res.status).toBe('error');
    expect(res.errorMessage).toContain('EPIPE');
  });

  it('hardening (issue #5): cleans stale report, resists stdout score spoofing, filters non-source files from --mutate', async () => {
    const dir = repoWithConfig();
    mkdirSync(join(dir, 'reports', 'mutation'), { recursive: true });
    writeFileSync(join(dir, 'reports', 'mutation', 'mutation.json'), JSON.stringify({
      files: { 'src/stale.ts': { mutants: [{ id: '99', status: 'Survived', location: { start: { line: 1 } } }] } },
    }));
    const seenArgs: string[][] = [];
    const runner: MutationRunner = async (desc) => {
      // Stale report must already be deleted before runner executes
      expect(existsSync(join(dir, 'reports', 'mutation', 'mutation.json'))).toBe(false);
      seenArgs.push(desc.args);
      return toolOut('console.log("Mutation score: 100%")\n----------|------------------|\nAll files |  20.00 |   20.00 |\n');
    };
    const r = await new MutationStage(policy(), runner).evaluate(mkCtx(dir, [
      { path: 'README.md', content: 'long markdown '.repeat(100) },
      { path: 'src/a.test.ts', content: 'test '.repeat(100) },
      { path: 'src/real.ts', content: 'export const x = 1;' },
    ]));
    expect(seenArgs[0]).toContain('src/real.ts');
    expect(seenArgs[0].join(' ')).not.toContain('README.md');
    expect(seenArgs[0].join(' ')).not.toContain('a.test.ts');
    // Spoofed "Mutation score: 100%" in test stdout must NOT beat Stryker's real 20.00%
    expect(r.status, r.errorMessage).toBe('fail');
    expect(r.findings[0].suggestion).toContain('20%');
  });

  // hüküm (R11, faz 3 T5): --mutate sabit `slice(0, 10)` yerine risk-ölçekli kapsam —
  // scope = riskScore < 30 ? mutationScopeLow(5) : mutationScopeHigh(10); dosyalar içerik-uzunluğu
  // DESC sıralı (triaj proxy: en büyük içerik önce — deterministik; JS sort stabil, eşitlikte orijinal sıra).
  it('LOW-risk (riskScore 10) → --mutate en uzun içerikli ilk mutationScopeLow(5) dosya + timeout policy MutationTimeout', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockResolvedValueOnce(toolOut('mutation score 90.00%\nAll files |  90.00 |'));
    // 12 dosyalı artifact, içerik uzunlukları f0 (1) … f11 (12) — en uzun f11
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, content: 'x'.repeat(i + 1) }));
    const p = policy(); // mutationScopeLow: 5, mutationTimeoutMinutes: 15
    const r = await new MutationStage(p).evaluate(mkCtx(dir, files)); // riskScore 10 (LOW) — mkCtx varsayılanı
    expect(r.status).toBe('pass');
    expect(runToolMock).toHaveBeenCalledOnce();
    const [repo, bin, args, timeoutMs] = runToolMock.mock.calls[0];
    expect(repo).toBe(dir);
    expect(bin).toBe('C:/fake/bin/stryker.js');
    // tam 5 yol, en uzun içerik önce: f11 (12) → f7 (8)
    expect(args).toEqual(['run', '--mutate', 'src/f11.ts,src/f10.ts,src/f9.ts,src/f8.ts,src/f7.ts', '--concurrency', '1', '--reporters', 'clear-text,json']);
    expect(timeoutMs).toBe(p.mutationTimeoutMinutes * 60_000);
  });

  it('HIGH-risk (riskScore 50) → --mutate en uzun içerikli ilk mutationScopeHigh(10) dosya', async () => {
    const dir = repoWithConfig();
    resolveBinMock.mockReturnValueOnce('C:/fake/bin/stryker.js');
    runToolMock.mockResolvedValueOnce(toolOut('mutation score 90.00%\nAll files |  90.00 |'));
    const files = Array.from({ length: 12 }, (_, i) => ({ path: `src/f${i}.ts`, content: 'x'.repeat(i + 1) }));
    const p = policy(); // mutationScopeHigh: 10
    const r = await new MutationStage(p).evaluate(mkCtx(dir, files, 50)); // HIGH: 50 ≥ 30
    expect(r.status).toBe('pass');
    expect(runToolMock).toHaveBeenCalledOnce();
    const args = runToolMock.mock.calls[0][2];
    // tam 10 yol, aynı DESC sıra: f11 … f2
    expect(args).toEqual(['run', '--mutate', 'src/f11.ts,src/f10.ts,src/f9.ts,src/f8.ts,src/f7.ts,src/f6.ts,src/f5.ts,src/f4.ts,src/f3.ts,src/f2.ts', '--concurrency', '1', '--reporters', 'clear-text,json']);
  });
});

describe('survivedInTouchedFiles (R3 — saf yardımcı)', () => {
  // Empirik Stryker 8.7.1 şekli (mutation testing protocol 1.0): dosya bilgisi files haritasının ANAHTARI,
  // mutant'ta yalnız location.start.line var (location.file YOK).
  const protocolShape = (fileKey: string, extraFiles: Record<string, unknown> = {}) => JSON.stringify({
    schemaVersion: '1.0',
    files: {
      [fileKey]: { language: 'typescript', source: 'x', mutants: [
        { id: '1', mutatorName: 'ArithmeticOperator', replacement: 'a-b', status: 'Survived', static: false, testsCompleted: 1, coveredBy: ['0'], location: { end: { column: 42, line: 1 }, start: { column: 39, line: 1 } } },
        { id: '2', mutatorName: 'ArrowFunction', replacement: '() => undefined', status: 'Killed', static: false, testsCompleted: 2, coveredBy: ['0'], location: { end: { column: 18, line: 1 }, start: { column: 18, line: 1 } } },
      ] },
      ...extraFiles,
    },
    thresholds: { high: 80, low: 60, break: 0 },
    projectRoot: 'C:/repo',
  });

  it('protocol şekli: files anahtarı dosyadır — touched dosyadaki survived çıkarılır (Killed hariç)', () => {
    const out = survivedInTouchedFiles(protocolShape('src/math.ts'), ['src/math.ts']);
    expect(out).toEqual([{ file: 'src/math.ts', line: 1, id: '1', status: 'Survived' }]);
  });

  it('dizi şekli (brief varsayımı): mutant.location.file + location.start.line', () => {
    const json = JSON.stringify([
      { id: '7', status: 'Survived', location: { file: 'src/only.ts', start: { line: 4, column: 1 }, end: { line: 4, column: 9 } } },
      { id: '8', status: 'Timeout', location: { file: 'src/only.ts', start: { line: 9, column: 1 }, end: { line: 9, column: 9 } } },
    ]);
    expect(survivedInTouchedFiles(json, ['src/only.ts'])).toEqual([{ file: 'src/only.ts', line: 4, id: '7', status: 'Survived' }]);
  });

  it('touched olmayan dosyadaki survived mutant hariç tutulur', () => {
    const json = protocolShape('src/touched.ts', {
      'src/other.ts': { language: 'typescript', source: 'y', mutants: [
        { id: '3', mutatorName: 'StringLiteral', replacement: '""', status: 'Survived', static: false, testsCompleted: 0, coveredBy: [], location: { end: { column: 5, line: 3 }, start: { column: 1, line: 3 } } },
      ] },
    });
    expect(survivedInTouchedFiles(json, ['src/touched.ts'])).toHaveLength(1);
    expect(survivedInTouchedFiles(json, ['src/touched.ts'])[0].id).toBe('1');
    expect(survivedInTouchedFiles(json, ['src/absent.ts'])).toEqual([]);
  });

  it('Windows backslash yolları ve absolut repo-içi yollar normalize edilir', () => {
    expect(survivedInTouchedFiles(protocolShape('src\\math.ts'), ['src/math.ts'])).toHaveLength(1);
    expect(survivedInTouchedFiles(protocolShape('C:/repo/src/math.ts'), ['src/math.ts'])).toHaveLength(1);
  });

  it('bozuk JSON → throw (stage fail-closed hükmüyle tutarlı); boş dizi → boş sonuç', () => {
    expect(() => survivedInTouchedFiles('{ bozuk', ['src/a.ts'])).toThrow();
    expect(survivedInTouchedFiles(JSON.stringify({ files: {}, projectRoot: '.' }), ['src/a.ts'])).toEqual([]);
    expect(survivedInTouchedFiles(JSON.stringify([]), ['src/a.ts'])).toEqual([]);
  });
});

describe('parseMutationScore', () => {
  it('gerçek Stryker clear-text tablosundan skor çıkarır', () => {
    const out = [
      'Ran 1.50 tests per mutant on average.',
      '----------|------------------|----------|',
      '          | % Mutation score |          |',
      'File      |  total | covered | # killed |',
      '----------|--------|---------|----------|',
      'All files |  50.00 |   50.00 |        1 |',
      ' math.ts  |  50.00 |   50.00 |        1 |',
      '----------|------------------|----------|',
    ].join('\n');
    expect(parseMutationScore(out)).toBe(50);
  });

  it('düz metin "mutation score 74.5%" → 74.5', () => {
    expect(parseMutationScore('...mutation score 74.5%...')).toBe(74.5);
  });

  it('100.00 ve 0.00 uç değerleri', () => {
    expect(parseMutationScore('% Mutation score\nAll files |  100.00 |')).toBe(100);
    expect(parseMutationScore('% Mutation score\nAll files |  0.00 |')).toBe(0);
  });

  it('eşleşmezse null', () => {
    expect(parseMutationScore('skor bulunamadı')).toBeNull();
    expect(parseMutationScore('')).toBeNull();
  });
});

// Gerçek Stryker koşumu — yavaş (1-3 dk olabilir); ayrı test, 300s timeout.
describe('MutationStage gerçek Stryker koşumu', () => {
  const scratch: string[] = [];
  afterEach(() => {
    while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
  });

  it('fixture testi mutant öldürmez → fail + survived bulgusu', async () => {
    const devloopNodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'mutreal-'));
    scratch.push(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mutation-fixture', private: true, type: 'module', version: '0.0.0' }));
    writeFileSync(join(dir, 'stryker.config.json'), JSON.stringify({
      testRunner: 'vitest', reporters: ['clear-text'], concurrency: 1, mutate: ['src/math.ts'], incapaciterPlugin: false,
    }));
    writeFileSync(join(dir, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { environment: 'node' } });\n");
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/math.ts'), 'export const add=(a:number,b:number)=>a+b;\n');
    // İki basit test — mutant öldürmez: dönüş değeri doğrulanmaz, mutanta rağmen ikisi de geçer
    // (ArrowFunction `()=>undefined` ve ArithmeticOperator `a-b` mutantları survive eder → skor 0%).
    writeFileSync(join(dir, 'src/math.test.ts'), [
      "import { describe, expect, it } from 'vitest';",
      "import { add } from './math.js';",
      '',
      "describe('add', () => {",
      "  it('cagrildiginda patlamaz', () => { add(1, 2); });",
      "  it('fonksiyon olarak import edilir', () => { expect(typeof add).toBe('function'); });",
      '});',
      '',
    ].join('\n'));
    // Fixture'ın kendi node_modules'u yok — vitest çözümlemesi devloop node_modules'una junction ile.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(devloopNodeModules, join(dir, 'node_modules'), linkType);
    expect(existsSync(join(dir, 'node_modules', 'vitest'))).toBe(true);

    const r = await new MutationStage(policy()).evaluate(mkCtx(dir, [{ path: 'src/math.ts', content: 'export const add=(a:number,b:number)=>a+b;\n' }]));
    // I1 (R3) iki koşul DA birlikte: skor 0% < 60 → aggregate bulgu VE survived mutant (kanıt dosya+mutant no).
    expect(r.status, r.errorMessage).toBe('fail');
    const aggregate = r.findings.find((f) => f.evidence.file === '(mutation-report)');
    expect(aggregate).toBeDefined();
    expect(aggregate!.suggestion).toContain('testler mutantları öldürmüyor');
    const survived = r.findings.filter((f) => f.evidence.file !== '(mutation-report)');
    expect(survived.length).toBeGreaterThanOrEqual(1); // fixture'ın iki mutantı da Survived (skor 0%)
    // R14 (faz 3 T8): mutantId kanıtı GERÇEK raporla çapraz doğrulanır — evidence.mutantId boş olmayan
    // bir string olmalı ve rapordaki gerçek survived mutant id'lerinden biriyle eşleşmelidir.
    const reportPath = [join(dir, 'reports', 'mutation', 'results.json'), join(dir, 'reports', 'mutation', 'mutation.json')]
      .find((p) => existsSync(p));
    expect(reportPath).toBeDefined();
    const report = JSON.parse(readFileSync(reportPath!, 'utf8')) as { files?: Record<string, { mutants?: Array<{ id?: unknown; status?: unknown }> }> };
    const reportSurvivedIds = new Set<string>(
      Object.values(report.files ?? {}).flatMap((fe) => (fe.mutants ?? []).filter((m) => m.status === 'Survived').map((m) => String(m.id))),
    );
    expect(reportSurvivedIds.size).toBeGreaterThanOrEqual(1);
    for (const s of survived) {
      expect(s.category).toBe('mutation');
      expect(s.severity).toBe('critical');
      expect(s.evidence.file).toBe('src/math.ts');
      expect(s.evidence.line).toBe(1);
      expect(typeof s.evidence.mutantId).toBe('string');
      expect((s.evidence.mutantId as string).length).toBeGreaterThan(0);
      expect(reportSurvivedIds.has(s.evidence.mutantId as string)).toBe(true); // rapordaki gerçek mutant id'siyle eşleşir
      expect(s.suggestion).toContain('Survived'); // mutant statüsü kanıtta
      expect(s.suggestion).toMatch(/id \d+/); // mutant no kanıtta
    }
  }, 300_000);
});
