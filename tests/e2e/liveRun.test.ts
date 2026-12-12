import { describe, it, expect, afterEach, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig, type Policy } from '../../src/config/config.js';
import { createGatewayOrChain } from '../../src/gateway/factory.js';
import { LlmGeneratorBackend } from '../../src/generator/generator.js';
import { LessonMemory } from '../../src/memory/memory.js';
import { Orchestrator, BudgetedGateway } from '../../src/orchestrator/orchestrator.js';
import { createReviewPipeline } from '../../src/pipeline/factory.js';
import { PrReporter } from '../../src/shell/pr.js';
import { VerdictStore, validateChain } from '../../src/store/store.js';
import { queryTyped } from '../helpers/events.js';

export function shouldSkipLiveE2e(env: NodeJS.ProcessEnv): boolean {
  const enabled = env.DEVLOOP_LIVE_E2E === '1';
  const hasKey = Boolean(env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY);
  return !(enabled && hasKey);
}

/**
 * Builds a small, self-contained TypeScript git repository with tsconfig.json,
 * ESLint flat config, Vitest config, and a single tiny task suitable for live
 * end-to-end verification of the core devloop loop.
 */
function initLiveFixtureRepo(scratch: string[]): { repo: string; tasksPath: string } {
  const devloopNodeModules = fileURLToPath(new URL('../../node_modules', import.meta.url));
  const repo = mkdtempSync(join(tmpdir(), 'devloop-live-e2e-'));
  scratch.push(repo);

  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'tests'), { recursive: true });

  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.devloop/\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'devloop-live-fixture',
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { test: 'vitest run' },
  }, null, 2), 'utf8');

  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['src', 'tests'],
  }, null, 2), 'utf8');

  writeFileSync(join(repo, 'eslint.config.js'), [
    "import tseslint from 'typescript-eslint';",
    'export default tseslint.config(',
    "  { ignores: ['node_modules/**', '.devloop/**'] },",
    '  ...tseslint.configs.recommended,',
    ');',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(join(repo, 'vitest.config.ts'), [
    "import { defineConfig } from 'vitest/config';",
    "export default defineConfig({ test: { include: ['tests/**/*.test.ts'] } });",
    '',
  ].join('\n'), 'utf8');

  writeFileSync(join(repo, 'src', 'math.ts'), 'export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'utf8');
  writeFileSync(join(repo, 'tests', 'math.test.ts'), [
    "import { describe, it, expect } from 'vitest';",
    "import { add } from '../src/math.js';",
    '',
    "describe('math', () => {",
    "  it('adds two numbers', () => {",
    '    expect(add(2, 3)).toBe(5);',
    '  });',
    '});',
    '',
  ].join('\n'), 'utf8');

  const tasksPath = join(repo, 'tasks.json');
  writeFileSync(tasksPath, JSON.stringify([
    {
      id: 'add-multiply',
      description: 'Add a `multiply(a: number, b: number): number` function to `src/math.ts` and unit tests for it in `tests/math.test.ts`.',
      acceptanceCriteria: [
        'src/math.ts exports multiply(a: number, b: number): number returning a * b',
        'tests/math.test.ts tests multiply(3, 4) === 12 and multiply(0, 5) === 0',
        'eslint, tsc, and vitest all pass',
      ],
      filesScope: ['src/math.ts', 'tests/math.test.ts'],
    },
  ], null, 2), 'utf8');

  // Symlink devloop's node_modules so ESLint flat config, TypeScript, and Vitest resolve
  // both at repo root and from nested git worktrees under .devloop/worktrees/.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(devloopNodeModules, join(repo, 'node_modules'), linkType);

  execSync('git init -b main && git config user.email devloop@example.com && git config user.name devloop && git add . && git commit -m "init fixture"', { cwd: repo });
  return { repo, tasksPath };
}

describe('Issue #12 live e2e gate predicate & fixture repo (offline)', () => {
  const scratch: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
  });

  it('skips when DEVLOOP_LIVE_E2E or API keys are absent, and enables when DEVLOOP_LIVE_E2E=1 + a key is set', () => {
    expect(shouldSkipLiveE2e({})).toBe(true);
    expect(shouldSkipLiveE2e({ DEVLOOP_LIVE_E2E: '1' })).toBe(true);
    expect(shouldSkipLiveE2e({ ANTHROPIC_API_KEY: 'sk-ant-test' })).toBe(true);
    expect(shouldSkipLiveE2e({ DEVLOOP_LIVE_E2E: '1', ANTHROPIC_API_KEY: 'sk-ant-test' })).toBe(false);
    expect(shouldSkipLiveE2e({ DEVLOOP_LIVE_E2E: '1', OPENAI_API_KEY: 'sk-test' })).toBe(false);
  });

  it('fixture repo passes real TypeScriptAdapter (eslint + tsc + vitest) inside Orchestrator worktree', async () => {
    const { repo, tasksPath } = initLiveFixtureRepo(scratch);
    const base = loadConfig(process.cwd()).policy;
    const policy: Policy = { ...base, advisory: [] };
    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    const pipeline = createReviewPipeline({ policy, repoPath: repo, includeAdvisory: false });

    const stubBackend = {
      id: 'stub-e2e',
      generate: vi.fn(async () => ({
        diff: '',
        intent: 'Add multiply function and unit tests',
        rejectedAlternatives: ['inline lambda'],
        testEvidence: 'vitest',
        files: [
          {
            path: 'src/math.ts',
            content: 'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function multiply(a: number, b: number): number {\n  return a * b;\n}\n',
          },
          {
            path: 'tests/math.test.ts',
            content: [
              "import { describe, it, expect } from 'vitest';",
              "import { add, multiply } from '../src/math.js';",
              '',
              "describe('math', () => {",
              "  it('adds two numbers', () => { expect(add(2, 3)).toBe(5); });",
              "  it('multiplies two numbers', () => { expect(multiply(3, 4)).toBe(12); expect(multiply(0, 5)).toBe(0); });",
              '});',
              '',
            ].join('\n'),
          },
        ],
      })),
    };

    const summary = await new Orchestrator({
      store,
      backend: stubBackend,
      pipeline,
      gateway: { complete: vi.fn(async () => ({ data: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } })) } as never,
      policy,
      repoPath: repo,
      pr: new PrReporter(repo, vi.fn(async () => { throw new Error('offline fixture no remote'); })),
    }).run(tasksPath);

    expect(summary.aborted).toBeUndefined();
    expect(summary.blocked).toEqual([]);
    expect(summary.prs).toHaveLength(1);
    expect(validateChain(store.readAll()).ok).toBe(true);
    const reportPath = join(repo, '.devloop', 'reports', 'add-multiply.md');
    expect(existsSync(reportPath)).toBe(true);
    expect(readFileSync(reportPath, 'utf8')).toContain('Add multiply function');
  }, 60_000);
});

// Issue #12: Gated live end-to-end test.
// Runs ONLY when DEVLOOP_LIVE_E2E=1 AND (ANTHROPIC_API_KEY or OPENAI_API_KEY) is set.
// Exercises the full real loop: Orchestrator -> LlmGeneratorBackend -> real LLM API ->
// git worktree -> real eslint/tsc/vitest/secret-scan -> real LLM ensemble -> local report.
describe.skipIf(shouldSkipLiveE2e(process.env))('Issue #12: live end-to-end devloop run (DEVLOOP_LIVE_E2E=1 + API key)', () => {
  const scratch: string[] = [];
  afterEach(() => {
    while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
  });

  it('runs a tiny real task end-to-end against a real TypeScript fixture repo and reports measured metrics', async () => {
    const { repo, tasksPath } = initLiveFixtureRepo(scratch);
    const base = loadConfig(process.cwd()).policy;
    const provider: 'anthropic' | 'openai' = process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openai';
    const policy: Policy = {
      ...base,
      budgetUsd: 0.5,
      maxFixTours: 2,
      wallClockMinutes: 5,
      llm: { ...base.llm, provider },
    };

    const store = new VerdictStore(join(repo, '.devloop', 'events.jsonl'));
    const memory = new LessonMemory(store, join(repo, '.devloop', 'lessons.md'));
    const gateway = new BudgetedGateway(createGatewayOrChain(policy), policy.budgetUsd, () => {});
    const pipeline = createReviewPipeline({ policy, repoPath: repo, gateway, reviewerLessons: memory, includeAdvisory: true });
    const orchestrator = new Orchestrator({
      store,
      backend: new LlmGeneratorBackend(gateway, memory),
      pipeline,
      gateway,
      policy,
      repoPath: repo,
      pr: new PrReporter(repo),
    });

    const t0 = Date.now();
    const summary = await orchestrator.run(tasksPath);
    const wallClockMs = Date.now() - t0;

    const verdicts = queryTyped(store, { type: 'StageVerdict' }).map((e) => `${e.payload.stage}:${e.payload.status}`);
    const findings = queryTyped(store, { type: 'FindingEmitted' });
    const artifacts = queryTyped(store, { type: 'ArtifactProduced' });
    const reportPath = join(repo, '.devloop', 'reports', 'add-multiply.md');

    console.info(JSON.stringify({
      liveE2eMetrics: {
        provider,
        taskId: 'add-multiply',
        jsonParseSuccess: artifacts.length > 0,
        fixTours: artifacts.length,
        gateResults: verdicts,
        ensembleFindings: findings.filter((f) => f.actor.startsWith('llm-')).length,
        costUsd: gateway.spent,
        wallClockMs,
        prCreated: summary.prs.length === 1,
        reportExists: existsSync(reportPath),
      },
    }, null, 2));

    expect(summary.aborted).toBeUndefined();
    expect(summary.prs).toHaveLength(1);
    expect(gateway.spent).toBeGreaterThan(0);
    expect(validateChain(store.readAll()).ok).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
  }, 180_000);
});
