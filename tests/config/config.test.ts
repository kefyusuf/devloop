import { describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const POLICY = `version: 1
gates: [static-gates, tests]
advisory: [llm-ensemble]   # hüküm: eski 'llm-reviewer' policy adı T4 ile llm-ensemble oldu (assembly R2)
authorizedSkips: []
maxFixTours: 2
maxIterations: 5
budgetUsd: 1.0
wallClockMinutes: 10
risk: { weights: { diffSize: 0.3, testDiff: 0.5, scopePaths: 0.2 } }
llm: { provider: anthropic, model: m1, fallbackModel: m2, maxTokens: 1024, costPer1kInput: 0.001, costPer1kOutput: 0.002 }
`;

function tmpDir(): string {
  const dir = join(tmpdir(), `devloop-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'policy.yaml'), POLICY);
  return dir;
}

describe('loadConfig', () => {
  it('policy.yaml yükler; authorizedSkips dahil', () => {
    const { policy } = loadConfig(tmpDir());
    expect(policy.gates).toEqual(['static-gates', 'tests']);
    expect(policy.authorizedSkips).toEqual([]);
    expect(policy.maxFixTours).toBe(2);
  });
  it('geçersiz policy reddedilir (zod)', () => {
    const dir = tmpDir();
    writeFileSync(join(dir, 'policy.yaml'), 'version: "duz-metin"\n');
    expect(() => loadConfig(dir)).toThrow();
  });
  it('eksik policy.yaml → varsayılanlar (mutation-testing yetkili skip)', () => {
    const dir = join(tmpdir(), `devloop-empty-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const { policy } = loadConfig(dir);
    expect(policy.maxFixTours).toBe(3);
    expect(policy.authorizedSkips).toEqual(['mutation-testing']);
  });
});

const POLICY3 = `version: 1
gates: [static-gates, tests]
advisory: [llm-ensemble]
authorizedSkips: []
maxFixTours: 2
maxIterations: 5
budgetUsd: 1.0
wallClockMinutes: 10
risk: { weights: { diffSize: 0.3, testDiff: 0.5, scopePaths: 0.2 } }
llm: { provider: anthropic, model: m1, fallbackModel: m2, maxTokens: 1024, costPer1kInput: 0.001, costPer1kOutput: 0.002 }
`;

function tmpDir3(): string {
  const dir = join(tmpdir(), `devloop-test3-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'policy.yaml'), POLICY3);
  return dir;
}

describe('faz 3 policy alanları', () => {
  it('varsayılanlar: l3MinGoldenTasks=50, ciEnsembleRiskThreshold=20, mutationScope 5/10, sandbox host, openai blok', () => {
    const { policy } = loadConfig(join(tmpdir(), `devloop-p3-${Date.now()}`));
    expect(policy.l3MinGoldenTasks).toBe(50);
    expect(policy.ciEnsembleRiskThreshold).toBe(20);
    expect(policy.mutationScopeLow).toBe(5);
    expect(policy.mutationScopeHigh).toBe(10);
    expect(policy.sandbox.mode).toBe('host');
    expect(policy.sandbox.image).toBe('node:20-bookworm-slim');
    expect(policy.llm.provider).toBe('anthropic');
    expect(policy.llm.openai.model).toBe('gpt-4.1');
    expect(policy.llm.openai.costPer1kOutput).toBe(0.01);
  });
  it('provider openai kabul edilir; sandbox.mode docker kabul edilir', () => {
    const dir = tmpDir3();
    writeFileSync(join(dir, 'policy.yaml'), [
      'version: 1', 'gates: [static-gates]', 'advisory: []', 'authorizedSkips: []',
      'maxFixTours: 2', 'maxIterations: 5', 'budgetUsd: 1.0', 'wallClockMinutes: 10',
      'risk: { weights: { diffSize: 0.3, testDiff: 0.5, scopePaths: 0.2 } }',
      'llm: { provider: openai, model: m, fallbackModel: m2, maxTokens: 100, costPer1kInput: 0, costPer1kOutput: 0,',
      '      openai: { model: gpt-x, fallbackModel: gpt-mini, maxTokens: 100, costPer1kInput: 0, costPer1kOutput: 0 } }',
      'sandbox: { mode: docker, image: node:20 }',
    ].join('\n'));
    const { policy } = loadConfig(dir);
    expect(policy.llm.provider).toBe('openai');
    expect(policy.sandbox.mode).toBe('docker');
  });
});

describe('faz 2 policy alanları', () => {
  it('varsayılanlar: ensembleRiskThreshold=40, mutationScoreThreshold=60, mutationTimeoutMinutes=15, backoffMs=500, l2MinDecisions=100', () => {
    const { policy } = loadConfig(join(tmpdir(), `devloop-p2-${Date.now()}`));
    expect(policy.ensembleRiskThreshold).toBe(40);
    expect(policy.mutationScoreThreshold).toBe(60);
    expect(policy.mutationTimeoutMinutes).toBe(15);
    expect(policy.llm.backoffMs).toBe(500);
    expect(policy.l2MinDecisions).toBe(100);
    // hüküm: final fix wave (review Minor #1) — mutation-testing gate'tir (spec R3); DEFAULT_POLICY'de
    // advisory'den gates'e taşındı. authorizedSkips unchanged → config-less/stryker'sız repo skip eder.
    expect(policy.gates).toEqual(['risk-triage', 'static-gates', 'tests', 'secret-scan', 'mutation-testing']);
    expect(policy.advisory).toEqual(['llm-ensemble']);
    expect(policy.authorizedSkips).toEqual(['mutation-testing']);
  });
});

// R22 (faz 4 T3): policy çapraz değişken invariant — mutationScopeLow mutationScopeHigh'dan
// küçük olmalı (mutation stage low-risk'te Low, yüksek riskte High kullanır; eşit/ters aralık
// geçersiz politikadır).
describe('mutationScope invariant (R22 superRefine)', () => {
  function tmpDirWithScopes(low: number, high: number): string {
    const dir = tmpDir(); // POLICY şablonu policy.yaml olarak yazılır
    writeFileSync(join(dir, 'policy.yaml'), POLICY + `mutationScopeLow: ${low}\nmutationScopeHigh: ${high}\n`);
    return dir;
  }
  it('scopeLow > scopeHigh → reddedilir', () => {
    expect(() => loadConfig(tmpDirWithScopes(10, 5))).toThrow(/mutationScopeLow/);
  });
  it('scopeLow === scopeHigh → reddedilir (sınır < ile zorlanır)', () => {
    expect(() => loadConfig(tmpDirWithScopes(10, 10))).toThrow(/mutationScopeLow/);
  });
  it('scopeLow < scopeHigh → kabul edilir', () => {
    const { policy } = loadConfig(tmpDirWithScopes(3, 7));
    expect(policy.mutationScopeLow).toBe(3);
    expect(policy.mutationScopeHigh).toBe(7);
  });
});

describe('sandbox.image argument injection validation (issue #1)', () => {
  function tmpDirWithImage(imageYaml: string): string {
    const dir = tmpDir();
    writeFileSync(join(dir, 'policy.yaml'), POLICY + `sandbox: { mode: docker, image: ${imageYaml} }\n`);
    return dir;
  }

  it('rejects sandbox.image starting with "-" or containing whitespace or empty', () => {
    for (const bad of ['"--privileged"', '"-v"', '" --cap-add=ALL"', '"node:20 --privileged"', '""']) {
      expect(() => loadConfig(tmpDirWithImage(bad)), bad).toThrow();
    }
  });

  it('accepts valid OCI image references', () => {
    const { policy } = loadConfig(tmpDirWithImage('"ghcr.io/org/devloop-node:20.1-slim@sha256:abcdef012345"'));
    expect(policy.sandbox.image).toBe('ghcr.io/org/devloop-node:20.1-slim@sha256:abcdef012345');
  });
});

describe('Policy strictness, bounds, empty YAML, and provider apiKeyEnvVar (issue #8)', () => {
  it('rejects unknown keys in policy.yaml (.strict())', () => {
    const dir = tmpDir();
    writeFileSync(join(dir, 'policy.yaml'), POLICY + 'unknownTypoKey: 123\n');
    expect(() => loadConfig(dir)).toThrow();
  });

  it('rejects negative risk.weights and negative llm.costPer1kInput/Output', () => {
    const dir1 = tmpDir();
    writeFileSync(join(dir1, 'policy.yaml'), POLICY.replace('diffSize: 0.3', 'diffSize: -0.1'));
    expect(() => loadConfig(dir1)).toThrow();

    const dir2 = tmpDir();
    writeFileSync(join(dir2, 'policy.yaml'), POLICY.replace('costPer1kInput: 0.001', 'costPer1kInput: -0.001'));
    expect(() => loadConfig(dir2)).toThrow();
  });

  it('returns OPENAI_API_KEY as apiKeyEnvVar when provider is openai and rejects empty policy.yaml cleanly', () => {
    const dir = tmpDir();
    writeFileSync(join(dir, 'policy.yaml'), POLICY.replace('provider: anthropic', 'provider: openai'));
    const loaded = loadConfig(dir);
    expect(loaded.config.apiKeyEnvVar).toBe('OPENAI_API_KEY');

    const emptyDir = tmpDir();
    writeFileSync(join(emptyDir, 'policy.yaml'), '# only a comment\n');
    expect(() => loadConfig(emptyDir)).toThrow();
  });
});
