/**
 * Single source of truth for default LLM model IDs and provider format validators.
 * Anthropic aliases (e.g. `claude-sonnet-4-5`, `claude-haiku-4-5`) resolve to official dated
 * snapshots (`claude-sonnet-4-5-20250929`, `claude-haiku-4-5-20251001`) in the Anthropic API.
 */
export const DEFAULT_MODELS = {
  anthropic: {
    model: 'claude-sonnet-4-5',
    fallbackModel: 'claude-haiku-4-5',
  },
  openai: {
    model: 'gpt-4.1',
    fallbackModel: 'gpt-4.1-mini',
  },
} as const;

export const ANTHROPIC_MODEL_FORMAT =
  /^(?:claude-(?:opus|sonnet|haiku)-4(?:-[0-9]+)?(?:-\d{8})?|claude-3-(?:5|7)-(?:opus|sonnet|haiku)(?:-\d{8}|-latest)?)$/;

export const OPENAI_MODEL_FORMAT =
  /^(?:gpt-[a-z0-9._-]+|o[1-9][a-z0-9._-]*|chatgpt-[a-z0-9._-]+)$/i;
