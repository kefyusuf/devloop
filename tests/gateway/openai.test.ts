import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { OpenAIGateway, GatewayError } from '../../src/gateway/openai.js';
import { loadConfig } from '../../src/config/config.js';

// Mock matris — gerçek API çağrısı yok (fetchImpl enjekte edilir). Fail-closed testi env'i
// geçici bozar; afterEach restore eder (aynı dosyadaki diğer testleri etkilemesin).
const KEY = (process.env.OPENAI_API_KEY ??= 'test-openai-key');

const policy = loadConfig(process.cwd()).policy;
const Schema = z.object({ answer: z.string() });
const api = (text: string, status = 200) => new Response(JSON.stringify({
  choices: [{ message: { content: text } }],
  usage: { prompt_tokens: 100, completion_tokens: 50 },
}), { status });
const noSleep = vi.fn(async () => {});
const sentBody = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body);

afterEach(() => { process.env.OPENAI_API_KEY = KEY; });

describe('OpenAIGateway', () => {
  it('geçerli yanıt + maliyet hesabı (openai oranları)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(api('{"answer":"ok"}'));
    const g = new OpenAIGateway(policy, fetchMock as typeof fetch);
    const r = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(r.data.answer).toBe('ok');
    expect(r.usage.inputTokens).toBe(100);
    expect(r.usage.outputTokens).toBe(50);
    expect(r.usage.costUsd).toBeCloseTo(
      100 / 1000 * policy.llm.openai.costPer1kInput + 50 / 1000 * policy.llm.openai.costPer1kOutput, 6);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
    const sent = sentBody(fetchMock.mock.calls[0]);
    expect(sent.model).toBe(policy.llm.openai.model);
    expect(sent.response_format).toEqual({ type: 'json_object' });
    expect(sent.max_completion_tokens).toBe(policy.llm.openai.maxTokens);
    expect(sent.messages[0].role).toBe('system');
    expect(sent.messages[0].content).toContain('ÇIKTI KURALI');
    expect(sent.messages[1]).toEqual({ role: 'user', content: 'q' });
  });
  it('bozuk JSON → retry → fallback model', async () => {
    // MAX_JSON_RETRIES=2 → primary 3 deneme (tümü bozuk), ardından fallback modelin ilk denemesi
    // başarılı: zincir 4 yanıt — model zinciri [primary, primary, primary, fallback] doğrulanır.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(api('metin'))
      .mockResolvedValueOnce(api('bozuk'))
      .mockResolvedValueOnce(api('yine bozuk'))
      .mockResolvedValueOnce(api('{"answer":"fb"}'));
    const g = new OpenAIGateway(policy, fetchMock as typeof fetch, noSleep);
    expect((await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).data.answer).toBe('fb');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const models = fetchMock.mock.calls.map((c) => sentBody(c).model);
    expect(models).toEqual([policy.llm.openai.model, policy.llm.openai.model, policy.llm.openai.model, policy.llm.openai.fallbackModel]);
  });
  it('fallback da başarısız → GatewayError (son neden mesajı)', async () => {
    const g = new OpenAIGateway(policy, vi.fn().mockResolvedValue(api('bozuk')) as typeof fetch, noSleep);
    const err = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as Error).message).toContain(`(model: ${policy.llm.openai.model})`);
    expect((err as Error).message).toContain('Son neden:');
  });
  it('OPENAI_API_KEY yok → GatewayError (fail-closed)', async () => {
    delete process.env.OPENAI_API_KEY;
    const fetchMock = vi.fn();
    const g = new OpenAIGateway(policy, fetchMock as typeof fetch);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toBeInstanceOf(GatewayError);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' }))
      .rejects.toThrow('OPENAI_API_KEY yok — openai provider seçilemez (fail-closed).');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('model override: req.model body\u2019de kullanılır', async () => {
    const fetchMock = vi.fn().mockResolvedValue(api('{"answer":"ok"}'));
    const g = new OpenAIGateway(policy, fetchMock as typeof fetch);
    await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r', model: 'ozel-openai-model' });
    expect(sentBody(fetchMock.mock.calls[0]).model).toBe('ozel-openai-model');
    const headers = (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers;
    expect(headers.authorization).toMatch(/^Bearer /);
  });
  it('retries 429 and fails fast on 401 without fallback (issue #2)', async () => {
    const retryFetch = vi.fn()
      .mockResolvedValueOnce(new Response('rate limit', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(api('{"answer":"after-429"}'));
    const g1 = new OpenAIGateway(policy, retryFetch as typeof fetch, noSleep);
    expect((await g1.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).data.answer).toBe('after-429');
    expect(retryFetch).toHaveBeenCalledTimes(2);

    const authFetch = vi.fn().mockResolvedValue(new Response('invalid_api_key', { status: 401 }));
    const g2 = new OpenAIGateway(policy, authFetch as typeof fetch, noSleep);
    await expect(g2.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toThrow('HTTP 401');
    expect(authFetch).toHaveBeenCalledTimes(1);
  });
  it('supports strict json_schema, temperature: 0, and rejects refusal/length truncation (issue #7)', async () => {
    const refusalRes = new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'policy refusal' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }), { status: 200 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(refusalRes)
      .mockResolvedValueOnce(api('{"answer":"structured"}'));
    const g = new OpenAIGateway(policy, fetchMock as typeof fetch, noSleep);
    const res = await g.complete({
      system: 's', user: 'q', schema: Schema, runId: 'r', temperature: 0,
      jsonSchema: { name: 'answer_out', schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } },
    });
    expect(res.data.answer).toBe('structured');
    const sent = sentBody(fetchMock.mock.calls[0]);
    expect(sent.temperature).toBe(0);
    expect(sent.response_format.type).toBe('json_schema');
    expect(sent.response_format.json_schema.strict).toBe(true);
  });
});
