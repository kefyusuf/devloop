import { describe, it, expect, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { DEFAULT_MODELS, ANTHROPIC_MODEL_FORMAT, OPENAI_MODEL_FORMAT } from '../../src/config/models.js';
import { validateConfiguredModels, assertConfiguredModelsValid, ModelValidationError } from '../../src/gateway/modelCheck.js';

describe('default model IDs and format pinning (issue #11)', () => {
  it('DEFAULT_MODELS and root policy.yaml match valid provider model ID formats', () => {
    expect(DEFAULT_MODELS.anthropic.model).toMatch(ANTHROPIC_MODEL_FORMAT);
    expect(DEFAULT_MODELS.anthropic.fallbackModel).toMatch(ANTHROPIC_MODEL_FORMAT);
    expect(DEFAULT_MODELS.anthropic.fallbackModel).not.toBe('claude-haiku-3-5');
    expect(DEFAULT_MODELS.openai.model).toMatch(OPENAI_MODEL_FORMAT);
    expect(DEFAULT_MODELS.openai.fallbackModel).toMatch(OPENAI_MODEL_FORMAT);

    const { policy } = loadConfig(process.cwd());
    expect(policy.llm.model).toMatch(ANTHROPIC_MODEL_FORMAT);
    expect(policy.llm.fallbackModel).toMatch(ANTHROPIC_MODEL_FORMAT);
    expect(policy.llm.fallbackModel).toBe(DEFAULT_MODELS.anthropic.fallbackModel);
    expect(policy.llm.openai.model).toMatch(OPENAI_MODEL_FORMAT);
    expect(policy.llm.openai.fallbackModel).toMatch(OPENAI_MODEL_FORMAT);
  });
});

describe('validateConfiguredModels / assertConfiguredModelsValid (issue #11)', () => {
  const basePolicy = loadConfig(process.cwd()).policy;

  it('skips remote check when no API key is present', async () => {
    const fetchMock = vi.fn();
    const res = await validateConfiguredModels(basePolicy, { fetchImpl: fetchMock as typeof fetch, env: {} });
    expect(res).toEqual({ checked: false, missing: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes when Anthropic /v1/models contains exact IDs or dated snapshot aliases', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({
      data: [
        { id: 'claude-sonnet-4-5-20250929' },
        { id: 'claude-haiku-4-5-20251001' },
      ],
    }), { status: 200 }));
    const res = await validateConfiguredModels(basePolicy, {
      fetchImpl: fetchMock as typeof fetch,
      env: { ANTHROPIC_API_KEY: 'test-ant-key' },
    });
    expect(res).toEqual({ checked: true, missing: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.anthropic.com/v1/models');
  });

  it('reports invalid fallback model like claude-haiku-3-5 clearly via ModelValidationError', async () => {
    const badPolicy = { ...basePolicy, llm: { ...basePolicy.llm, fallbackModel: 'claude-haiku-3-5' } };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'claude-sonnet-4-5-20250929' },
        { id: 'claude-3-5-haiku-20241022' },
        { id: 'claude-haiku-4-5-20251001' },
      ],
    }), { status: 200 }));
    await expect(assertConfiguredModelsValid(badPolicy, {
      fetchImpl: fetchMock as typeof fetch,
      env: { ANTHROPIC_API_KEY: 'test-ant-key' },
    })).rejects.toThrow(ModelValidationError);
    await expect(assertConfiguredModelsValid(badPolicy, {
      fetchImpl: fetchMock as typeof fetch,
      env: { ANTHROPIC_API_KEY: 'test-ant-key' },
    })).rejects.toThrow(/claude-haiku-3-5/);
  });

  it('validates OpenAI models when provider is openai or crossProviderFallback is enabled', async () => {
    const openaiPolicy = {
      ...basePolicy,
      llm: { ...basePolicy.llm, provider: 'openai' as const, openai: { ...basePolicy.llm.openai, fallbackModel: 'gpt-nonexistent' } },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'gpt-4.1' }, { id: 'gpt-4.1-mini' }],
    }), { status: 200 }));
    await expect(assertConfiguredModelsValid(openaiPolicy, {
      fetchImpl: fetchMock as typeof fetch,
      env: { OPENAI_API_KEY: 'test-oa-key' },
    })).rejects.toThrow(/gpt-nonexistent/);
  });
});
