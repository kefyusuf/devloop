import type { Policy } from '../config/config.js';
import { sanitizeErrorBody } from './retry.js';

export class ModelValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelValidationError';
  }
}

export interface ModelCheckOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface ModelCheckResult {
  checked: boolean;
  missing: Array<{ provider: 'anthropic' | 'openai'; model: string }>;
}

function modelMatchesAvailable(configured: string, availableIds: readonly string[]): boolean {
  return availableIds.some((id) => id === configured || id.startsWith(`${configured}-`));
}

async function fetchProviderModels(
  provider: 'anthropic' | 'openai',
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const res = provider === 'anthropic'
    ? await fetchImpl('https://api.anthropic.com/v1/models', {
      method: 'GET',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal,
    })
    : await fetchImpl('https://api.openai.com/v1/models', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
      signal,
    });

  if (!res.ok) {
    const snippet = sanitizeErrorBody(await res.text().catch(() => ''));
    throw new ModelValidationError(
      `${provider} model listesi alınamadı (HTTP ${res.status}${snippet ? `: ${snippet}` : ''})`,
    );
  }
  const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
  if (!Array.isArray(body?.data)) {
    throw new ModelValidationError(`${provider} /v1/models yanıtı geçersiz biçimde`);
  }
  return body.data.map((entry) => entry?.id).filter((id): id is string => typeof id === 'string');
}

/**
 * Validates configured primary and fallback model IDs against active providers' `/v1/models`
 * endpoints whenever API keys are present in `env`. Returns `{ checked: false, missing: [] }`
 * when no active provider key is configured.
 */
export async function validateConfiguredModels(
  policy: Policy,
  opts: ModelCheckOptions = {},
): Promise<ModelCheckResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? Math.min(15_000, policy.llm.timeoutMs ?? 15_000);

  const primary = policy.llm.provider;
  const other: 'anthropic' | 'openai' = primary === 'anthropic' ? 'openai' : 'anthropic';
  const providers: Array<'anthropic' | 'openai'> = policy.llm.crossProviderFallback
    ? [primary, other]
    : [primary];

  let checked = false;
  const missing: Array<{ provider: 'anthropic' | 'openai'; model: string }> = [];

  for (const provider of providers) {
    const apiKey = provider === 'anthropic' ? (env.ANTHROPIC_API_KEY ?? '') : (env.OPENAI_API_KEY ?? '');
    if (!apiKey) continue;
    checked = true;
    const available = await fetchProviderModels(provider, apiKey, fetchImpl, timeoutMs);
    const configured = provider === 'anthropic'
      ? [...new Set([policy.llm.model, policy.llm.fallbackModel])]
      : [...new Set([policy.llm.openai.model, policy.llm.openai.fallbackModel])];
    for (const model of configured) {
      if (!modelMatchesAvailable(model, available)) {
        missing.push({ provider, model });
      }
    }
  }

  return { checked, missing };
}

/** Fails closed with a clear ModelValidationError before a run starts if any configured model ID is invalid. */
export async function assertConfiguredModelsValid(
  policy: Policy,
  opts: ModelCheckOptions = {},
): Promise<ModelCheckResult> {
  const result = await validateConfiguredModels(policy, opts);
  if (result.missing.length > 0) {
    const detail = result.missing.map((m) => `${m.provider}:${m.model}`).join(', ');
    throw new ModelValidationError(
      `Geçersiz veya API tarafından desteklenmeyen model kimliği: ${detail}. policy.yaml llm model/fallbackModel ayarlarını kontrol edin.`,
    );
  }
  return result;
}
