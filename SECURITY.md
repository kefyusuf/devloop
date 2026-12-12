# Security Policy

## Scope & Threat Model

`devloop` is designed for **trusted repositories only**. It operates on a target repository using isolated git worktrees and deterministic quality gates before opening pull requests for human review.

Key security controls enforced by `devloop`:

- **Write surface containment & denylist (`src/generator/apply.ts`, `src/util/safePath.ts`)**: Generated artifacts cannot write outside the worktree root, follow symlinks (including dangling symlinks), or overwrite protected paths such as `.git/`, `.devloop/`, `.github/workflows/`, `policy.yaml`, `package.json`, `package-lock.json`, `.npmrc`, or test/lint/build configuration files.
- **ID validation (`SafeIdSchema`)**: `taskId`, `draftId`, and `evoId` are strictly validated against traversal or path separator characters before touching the filesystem or git commands.
- **Secret-free child environments (`src/shell/safeEnv.ts`)**: Spawned tools (`git`, `gh`, `eslint`, `tsc`, `vitest`, `stryker`) receive a narrow allowlist of environment variables; LLM API keys, `GIT_HTTP_EXTRAHEADER`, `GIT_TOKEN`, and `SSH_PRIVATE_KEY` are never forwarded.
- **CIS-hardened Docker sandbox (`sandbox.mode: docker`)**: When Docker mode is enabled, tool runs use `--init`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=256m`, `--network none`, CPU/memory/PID limits, read-only `node_modules` mounts, valueless `-e KEY` forwarding, and orphan container cleanup on timeout.
- **Secret scanning & prompt boundaries**: `secret-scan` inspects added unified diff lines for high-confidence credentials (Anthropic, OpenAI, GitHub PAT, AWS, Stripe, PEM private keys, DB URIs, JWTs). Sensitive files are excluded from generator repo context, and untrusted inputs (`diff`, `taskSpec`, `lessons`, `playbooks`) are delimited in user prompts rather than injected into system prompts.
- **Human merge gate**: `devloop` opens PRs or local reports; it never merges code automatically and never modifies `main` directly.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities. Instead, report them privately via GitHub Security Advisories on the repository (`Security` -> `Advisories` -> `Report a vulnerability`), including:

1. Affected version or commit SHA
2. Reproduction steps or proof of concept
3. Impact assessment and any suggested remediation
