import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { AnthropicGateway, GatewayError } from '../../src/gateway/gateway.js';
import { extractJson } from '../../src/gateway/extractJson.js';
import { loadConfig } from '../../src/config/config.js';

process.env.ANTHROPIC_API_KEY ??= 'test-key';

const policy = loadConfig(process.cwd()).policy;
const Schema = z.object({ answer: z.string() });
const api = (text: string, status = 200) => new Response(JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 50 } }), { status });

describe('AnthropicGateway', () => {
  it('geçerli yanıt + maliyet hesabı', async () => {
    const g = new AnthropicGateway(policy, vi.fn().mockResolvedValue(api('{"answer":"ok"}')) as typeof fetch);
    const r = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(r.data.answer).toBe('ok');
    expect(r.usage.costUsd).toBeCloseTo(100 / 1000 * policy.llm.costPer1kInput + 50 / 1000 * policy.llm.costPer1kOutput, 6);
  });
  it('bozuk JSON → retry → fallback model', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(api('metin')).mockResolvedValueOnce(api('bozuk')).mockResolvedValueOnce(api('{"answer":"fb"}'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch);
    expect((await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).data.answer).toBe('fb');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('fallback da başarısız → GatewayError', async () => {
    const g = new AnthropicGateway(policy, vi.fn().mockResolvedValue(api('bozuk')) as typeof fetch);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toBeInstanceOf(GatewayError);
  });
  it('API 500 → GatewayError', async () => {
    const g = new AnthropicGateway(policy, vi.fn().mockResolvedValue(api('x', 500)) as typeof fetch);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toBeInstanceOf(GatewayError);
  });
  it('ağ hatası → GatewayError (ham TypeError değil)', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toBeInstanceOf(GatewayError);
    expect(fetchMock).toHaveBeenCalledTimes(6); // 2 model × (2 retry + 1)
  });
  it('transport hatası → retry → başarı', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(api('{"answer":"ok"}'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch);
    expect((await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).data.answer).toBe('ok');
  });
  it('model override: override primary olur, fallback fallback kalır', async () => {
    const fetchMock = vi.fn().mockResolvedValue(api('{"answer":"ok"}'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch);
    await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r', model: 'ozel-model' });
    const sent = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(sent.model).toBe('ozel-model');
  });
  it('retry denemeleri arasında exponential backoff + full jitter uygulanır (cap 4s)', async () => {
    const sleeps: number[] = [];
    const sleepImpl = vi.fn(async (ms: number) => { sleeps.push(ms); });
    const fetchMock = vi.fn().mockResolvedValue(api('bozuk'));
    // Fixed random=0.5 makes exponential full jitter deterministic: floor(0.5 * 500)=250, floor(0.5 * 1000)=500
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch, sleepImpl, () => 0.5);
    await expect(g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' })).rejects.toBeInstanceOf(GatewayError);
    expect(sleeps).toEqual([250, 500, 250, 500]);
  });

  it('aborts hanging fetch after policy.llm.timeoutMs and falls back (issue #2)', async () => {
    const fastPolicy = { ...policy, llm: { ...policy.llm, timeoutMs: 30, backoffMs: 1 } };
    let calls = 0;
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
        });
      }
      return Promise.resolve(api('{"answer":"recovered"}'));
    });
    const g = new AnthropicGateway(fastPolicy, fetchMock as typeof fetch, async () => {});
    const res = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(res.data.answer).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('retries 429 honoring Retry-After and retries 503 on same model (issue #2)', async () => {
    const sleeps: number[] = [];
    const res429 = new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
    const res503 = new Response('unavailable', { status: 503 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(res429)
      .mockResolvedValueOnce(res503)
      .mockResolvedValueOnce(api('{"answer":"ok-after-retry"}'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch, async (ms) => { sleeps.push(ms); }, () => 0.5);
    const res = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(res.data.answer).toBe('ok-after-retry');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps[0]).toBe(1000); // Retry-After: 1s
    expect(sleeps[1]).toBe(500);  // attempt 1 -> floor(0.5 * 1000)
    // All 3 attempts stayed on primary model
    const models = fetchMock.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body).model);
    expect(models).toEqual([policy.llm.model, policy.llm.model, policy.llm.model]);
  });

  it('fails fast on 401 and 400 without retrying or trying fallbackModel, with sanitized body (issue #2)', async () => {
    for (const status of [400, 401, 403]) {
      const fetchMock = vi.fn().mockResolvedValue(new Response(`bad request with key sk-ant-secret123456789012`, { status }));
      const g = new AnthropicGateway(policy, fetchMock as typeof fetch, async () => {});
      const err = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' }).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(GatewayError);
      expect((err as Error).message).toContain(`HTTP ${status}`);
      expect((err as Error).message).toContain('bad request');
      expect((err as Error).message).not.toContain('sk-ant-secret123456789012');
      expect(fetchMock, String(status)).toHaveBeenCalledTimes(1);
    }
  });

  it('extractJson handles prefix brackets [Note] {...} and embedded code fences inside JSON strings (issue #7)', () => {
    expect(extractJson('[Note] Here is the payload: {"answer":"ok"}')).toEqual({ answer: 'ok' });
    const withFence = '{"code":"```ts\\nconst x = 1;\\n```","answer":"ok"}';
    expect(extractJson(`\`\`\`json\n${withFence}\n\`\`\``)).toEqual({
      code: '```ts\nconst x = 1;\n```',
      answer: 'ok',
    });
  });

  it('FinOps: uses fallback model pricing and accumulates tokens/cost from failed parse attempts (issue #7)', async () => {
    const pricedPolicy = {
      ...policy,
      llm: {
        ...policy.llm,
        costPer1kInput: 0.01,
        costPer1kOutput: 0.03,
        fallbackCostPer1kInput: 0.001,
        fallbackCostPer1kOutput: 0.005,
        backoffMs: 1,
      },
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(api('bad-1')) // primary attempt 0: 100 in, 50 out
      .mockResolvedValueOnce(api('bad-2')) // primary attempt 1: 100 in, 50 out
      .mockResolvedValueOnce(api('bad-3')) // primary attempt 2: 100 in, 50 out
      .mockResolvedValueOnce(api('{"answer":"from-fallback"}')); // fallback attempt 0: 100 in, 50 out
    const g = new AnthropicGateway(pricedPolicy, fetchMock as typeof fetch, async () => {});
    const res = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(res.data.answer).toBe('from-fallback');
    expect(res.usage.inputTokens).toBe(400);
    expect(res.usage.outputTokens).toBe(200);
    const expectedCost = 3 * ((100 / 1000) * 0.01 + (50 / 1000) * 0.03)
      + 1 * ((100 / 1000) * 0.001 + (50 / 1000) * 0.005);
    expect(res.usage.costUsd).toBeCloseTo(expectedCost, 6);
  });

  it('treats stop_reason="max_tokens" as truncated output and retries (issue #7)', async () => {
    const truncated = new Response(JSON.stringify({
      content: [{ type: 'text', text: '{"answer":"partial"}' }],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 50, output_tokens: 50 },
    }), { status: 200 });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(truncated)
      .mockResolvedValueOnce(api('{"answer":"complete"}'));
    const g = new AnthropicGateway(policy, fetchMock as typeof fetch, async () => {});
    const res = await g.complete({ system: 's', user: 'q', schema: Schema, runId: 'r' });
    expect(res.data.answer).toBe('complete');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
