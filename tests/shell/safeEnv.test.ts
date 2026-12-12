import { describe, it, expect, afterEach, vi } from 'vitest';
import { safeEnv } from '../../src/shell/safeEnv.js';

describe('safeEnv', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('excludes secrets (ANTHROPIC_API_KEY, GIT_HTTP_EXTRAHEADER, GIT_TOKEN, GIT_PASSWORD, SSH_PRIVATE_KEY) while allowing safe footprint', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-secret');
    vi.stubEnv('OPENAI_API_KEY', 'sk-proj-secret');
    vi.stubEnv('GIT_HTTP_EXTRAHEADER', 'AUTHORIZATION: basic dXNlcjpwYXNz');
    vi.stubEnv('GIT_TOKEN', 'ghp_secret1234567890');
    vi.stubEnv('GIT_PASSWORD', 'super-secret');
    vi.stubEnv('SSH_PRIVATE_KEY', '-----BEGIN OPENSSH PRIVATE KEY-----');
    vi.stubEnv('GIT_DIR', 'C:/tmp/fake-git-dir');
    vi.stubEnv('GIT_AUTHOR_NAME', 'Devloop Bot');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '0');
    vi.stubEnv('SSH_AUTH_SOCK', 'fake-sock');
    vi.stubEnv('TMPDIR', '/tmp');
    vi.stubEnv('LANG', 'C.UTF-8');
    vi.stubEnv('LC_ALL', 'C.UTF-8');
    vi.stubEnv('PATHEXT', '.COM;.EXE');

    const env = safeEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GIT_HTTP_EXTRAHEADER).toBeUndefined();
    expect(env.GIT_TOKEN).toBeUndefined();
    expect(env.GIT_PASSWORD).toBeUndefined();
    expect(env.SSH_PRIVATE_KEY).toBeUndefined();

    expect(env.PATH).toBeDefined();
    expect(env.GIT_DIR).toBe('C:/tmp/fake-git-dir');
    expect(env.GIT_AUTHOR_NAME).toBe('Devloop Bot');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.SSH_AUTH_SOCK).toBe('fake-sock');
    expect(env.TMPDIR).toBe('/tmp');
    expect(env.LANG).toBe('C.UTF-8');
    expect(env.LC_ALL).toBe('C.UTF-8');
    expect(env.PATHEXT).toBe('.COM;.EXE');
  });
});
