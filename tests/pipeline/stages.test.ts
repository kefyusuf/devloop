import { describe, it, expect } from 'vitest';
import { StaticGatesStage } from '../../src/pipeline/stages/staticGates.js';
import { TestGateStage } from '../../src/pipeline/stages/testGate.js';
import { SecretScanStage } from '../../src/pipeline/stages/secretScan.js';
import { AWS_DOC_EXAMPLE, LOWERCASE_FIXTURE } from '../helpers/secrets.js';
import { TypeScriptAdapter, resolveBin, classifyRejection, evaluateTestResult, evaluateStaticTool, spawnTool } from '../../src/adapters/typescript/index.js';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { StackAdapter } from '../../src/adapters/types.js';
import type { ReviewContext } from '../../src/contracts/review.js';

const ctx = (diff = '', files: Array<{ path: string; content: string }> = []): ReviewContext => ({
  taskSpec: { id: 't', description: 'd', acceptanceCriteria: ['a'], filesScope: [] },
  artifact: { diff, intent: 'i', rejectedAlternatives: [], testEvidence: '', files }, repoPath: '.', riskScore: 10,
});

const failingAdapter: StackAdapter = {
  id: 'fake',
  // hüküm: tsconfig.test kapsamı — corroborated Finding şemasında zorunlu alan
  async lint() { return [{ id: 'l1', stage: 's', category: 'lint', severity: 'required', confidence: 1, corroborated: false, evidence: { file: 'a.ts', line: 1 } }]; },
  async typecheck() { return [{ id: 't1', stage: 's', category: 'typecheck', severity: 'critical', confidence: 1, corroborated: false, evidence: { file: 'b.ts' } }]; },
  async runTests() { return { passed: false, output: 'Tests  1 failed | 2 passed (3)', findings: [{ id: 'x', stage: 'tests', category: 'tests', severity: 'critical', confidence: 1, corroborated: false, evidence: { file: '(test-output)' } }] }; },
};
const crashingAdapter: StackAdapter = {
  id: 'crash',
  async lint() { throw new Error('eslint spawn patladı'); },
  async typecheck() { return []; },
  async runTests() { return { passed: true, output: '', findings: [] }; },
};

describe('deterministik stage\'ler', () => {
  it('static-gates: bulgu varsa fail', async () => {
    const r = await new StaticGatesStage(failingAdapter).evaluate(ctx());
    expect(r.status).toBe('fail');
    expect(r.findings).toHaveLength(2);
  });
  it('static-gates: adapter crash → status ERROR (sessiz pass yok)', async () => {
    const r = await new StaticGatesStage(crashingAdapter).evaluate(ctx());
    expect(r.status).toBe('error');
    expect(r.errorMessage).toBeDefined();
    expect(r.findings).toEqual([]);
  });
  it('tests: geçemeyen test → fail', async () => {
    expect((await new TestGateStage(failingAdapter).evaluate(ctx())).status).toBe('fail');
  });
  it('secret-scan: geçerli regex, AWS key → critical fail', async () => {
    const r = await new SecretScanStage().evaluate(ctx(`const k = "${AWS_DOC_EXAMPLE}";`, [{ path: 'src/k.ts', content: 'x' }]));
    expect(r.status).toBe('fail');
    expect(r.findings[0].severity).toBe('critical');
  });
  it('secret-scan: lowercase secret (i flag ile) yakalanır', async () => {
    const r = await new SecretScanStage().evaluate(ctx(`api_key = "${LOWERCASE_FIXTURE}"`, [{ path: 'src/k.ts', content: 'x' }]));
    expect(r.status).toBe('fail');
  });
  it('secret-scan: removing (-) a secret passes; adding (+) modern secrets is caught with exact file & line (issue #4)', async () => {
    const antKey = ['sk', 'ant', 'api03-abcdefghijklmnopqrstuvwx'].join('-');
    const oaKey = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz12'].join('-');
    const ghPat = ['github', 'pat', '11ABCDEF1234567890abcdef123456'].join('_');
    const stripeKey = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrSt'].join('_');
    const pemHeader = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
    const dbUri = ['postgres://admin', 'SuperSecret123@db.internal:5432/app'].join(':');

    const removalDiff = [
      '--- a/src/old.ts',
      '+++ b/src/old.ts',
      '@@ -1,3 +1,2 @@',
      ' export const ok = 1;',
      `-const leaked = "${AWS_DOC_EXAMPLE}";`,
      ' export const done = true;',
    ].join('\n');
    const cleanRes = await new SecretScanStage().evaluate(ctx(removalDiff, []));
    expect(cleanRes.status).toBe('pass');
    expect(cleanRes.findings).toEqual([]);

    const addDiff = [
      '--- a/src/cfg.ts',
      '+++ b/src/cfg.ts',
      '@@ -10,1 +10,7 @@',
      ' const header = 1;',
      `+const a = "${antKey}";`,
      `+const b = "${oaKey}";`,
      `+const c = "${ghPat}";`,
      `+const d = "${stripeKey}";`,
      `+const e = "${pemHeader}";`,
      `+const f = "${dbUri}";`,
    ].join('\n');
    const dirtyRes = await new SecretScanStage().evaluate(ctx(addDiff, []));
    expect(dirtyRes.status).toBe('fail');
    expect(dirtyRes.findings.length).toBeGreaterThanOrEqual(6);
    expect(dirtyRes.findings.every((f) => f.evidence.file === 'src/cfg.ts')).toBe(true);
    const lines = dirtyRes.findings.map((f) => f.evidence.line);
    expect(lines).toEqual(expect.arrayContaining([11, 12, 13, 14, 15, 16]));
  });
});

describe('resolveBin (R3 eki: kapsam altı package-root fallback)', () => {
  const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url)); // devloop node_modules'u burada
  it('skoplu paket: @stryker-mutator/core bin alt yolu kök çözümlemesiyle bulunur', () => {
    const found = resolveBin(worktreeRoot, '@stryker-mutator/core/bin/stryker.js');
    expect(found).not.toBeNull();
    expect(found).toContain(join('@stryker-mutator', 'core', 'bin', 'stryker.js'));
    expect(found!.toLowerCase().endsWith('stryker.js')).toBe(true);
  });
  it('skoplu paket: exports haritası dışı ama diskte olmayan alt yol → null', () => {
    expect(resolveBin(worktreeRoot, '@stryker-mutator/core/bin/olmayan-dosya.js')).toBeNull();
  });
});

describe('TypeScriptAdapter gerçek koşum (gerçek araç zinciri — tsc)', () => {
  it('bilinçli tip hatasını critical bulguya çevirir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsad-'));
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ['*.ts'] }));
    writeFileSync(join(dir, 'bad.ts'), 'const n: number = "yazı";\n');
    const findings = await new TypeScriptAdapter().typecheck(dir);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].severity).toBe('critical');
  });
  it('temiz dosya → boş bulgu', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsok-'));
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ['*.ts'] }));
    writeFileSync(join(dir, 'ok.ts'), 'export const a: number = 1;\n');
    expect(await new TypeScriptAdapter().typecheck(dir)).toEqual([]);
  });
  it('araç hiçbir yerde çözümlenemezse throw eder (sessiz pass yok — A6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsbin-'));
    expect(resolveBin(dir, 'boyle-bir-paket-yok/bogus.js')).toBeNull();
    // hüküm (final review C2): eslint artık devloop devDependency — resolveBin devloop node_modules'undan
    // bulur; ama temp repo'da eslint.config yok → nonzero exit + stdout boş → runTool fatal throw.
    // Sessiz pass yine yok; adapter throw → stage 'error'.
    await expect(new TypeScriptAdapter().lint(dir)).rejects.toThrow();
  });
});

describe('A6 saf sınıflandırıcılar', () => {
  it('classifyRejection: timeout-kill, ENOBUFS, ERR_CHILD_PROCESS_STDIO_MAXBUFFER ve stdout-yok → fatal', () => {
    expect(classifyRejection({ killed: true, signal: 'SIGTERM' })).toBe('fatal');
    expect(classifyRejection({ code: 'ENOBUFS', stdout: 'x' })).toBe('fatal');
    expect(classifyRejection({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: 'x' })).toBe('fatal');
    expect(classifyRejection({})).toBe('fatal');
  });
  it('spawnTool detects real ERR_CHILD_PROCESS_STDIO_MAXBUFFER as truncated: true (issue #2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maxbuf-'));
    const out = await spawnTool(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], dir, 10_000, 64);
    expect(out.truncated).toBe(true);
    expect(out.exitedCleanly).toBe(false);
  });
  it('classifyRejection: normal nonzero exit → nonzero', () => {
    expect(classifyRejection({ code: 1, stdout: 'x' })).toBe('nonzero');
  });
  it('evaluateTestResult: exit ≠ 0 ama özet geçiyor → fail-closed', () => {
    const r = evaluateTestResult('Tests  3 passed (3)', '', false);
    expect(r.passed).toBe(false);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].severity).toBe('critical');
    expect(r.findings[0].category).toBe('tests');
  });
  it('evaluateTestResult: exit 0 + geçen özet → pass', () => {
    const r = evaluateTestResult('Tests  3 passed (3)', '', true);
    expect(r.passed).toBe(true);
    expect(r.findings).toEqual([]);
  });
  it('evaluateTestResult: başarısız özet → fail (davranış değişmez)', () => {
    expect(evaluateTestResult('Tests  2 failed | 3 passed (5)', 'out', true).passed).toBe(false);
  });
  it('evaluateStaticTool (I8): nonzero exit + ayrıştırılabilir bulgu yok → throw (fail-closed)', () => {
    expect(evaluateStaticTool('ayrıştırılamaz çıktı', false, [])).toBe('throw');
    expect(evaluateStaticTool('', false, [])).toBe('throw');
  });
  it('evaluateStaticTool (I8): nonzero exit + bulgu var → normal hata yolu (throw yok)', () => {
    const finding = { id: 'f', stage: 'static-gates', category: 'lint', severity: 'required', confidence: 1, evidence: { file: 'a.ts', line: 1 } };
    expect(evaluateStaticTool('json çıktı', false, [finding])).toBe('pass');
  });
  it('evaluateStaticTool (I8): exit 0 → pass (bulgu olsun olmasın)', () => {
    expect(evaluateStaticTool('', true, [])).toBe('pass');
    expect(evaluateStaticTool('[{}]', true, [{}])).toBe('pass');
  });
});
