/**
 * I2 (final review) + Issue #3 (P1 Security):
 * Narrow secret-free allowlist for child processes (git, gh, eslint/tsc/vitest/docker).
 * Wildcard GIT_* / SSH_* prefixes are intentionally disallowed so CI credentials such as
 * GIT_HTTP_EXTRAHEADER, GIT_TOKEN, GIT_PASSWORD, and SSH_PRIVATE_KEY never leak.
 */
const ALLOWED = new Set([
  // OS / runtime essentials
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES',
  'LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_ENV', 'NO_COLOR',
  // Safe, non-secret Git & SSH identity/socket metadata
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'SSH_AUTH_SOCK',
]);

export function safeEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALLOWED.has(key.toUpperCase())) out[key] = value;
  }
  return out;
}
