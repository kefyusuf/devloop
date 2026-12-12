import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { Policy } from '../config/config.js';
import { safeEnv } from './safeEnv.js';

const run = promisify(execFile);

export type AsyncExecProbe = (
  file: string,
  args: string[],
  opts: { timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * R13 + Issue #3: Docker availability probe using a strictly typed async exec contract.
 * Fails closed to `false` on any daemon/CLI/timeout error without leaking exceptions.
 */
export async function dockerAvailable(probe: AsyncExecProbe = run): Promise<boolean> {
  try {
    await probe('docker', ['info'], { timeout: 15_000 });
    return true;
  } catch { return false; }
}

/**
 * Best-effort orphan container cleanup (`docker rm -f <containerName>`) after timeout or abort.
 */
export async function cleanupDockerContainer(containerName: string, probe: AsyncExecProbe = run): Promise<void> {
  if (!containerName || containerName.startsWith('-')) return;
  try {
    await probe('docker', ['rm', '-f', containerName], { timeout: 10_000 });
  } catch { /* container may already be removed */ }
}

/** Safe runtime environment variables forwarded to the offline sandbox via valueless `-e KEY`. */
const SANDBOX_RUNTIME_ENV_KEYS = new Set(['NODE_ENV', 'CI', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL']);

export interface DockerizeSpawnArgs {
  repoPath: string;
  originalRepoPath?: string;
  policy: Policy;
  bin: string;
  toolArgs: string[];
  containerName?: string;
  posixUidGid?: string;
}

export interface DockerizeSpawnResult {
  cmd: string;
  args: string[];
  containerName?: string;
}

/**
 * R13 + R20 + Issue #3 (CIS Docker Benchmark hardening):
 * - host mode: returns `{ cmd: bin, args: toolArgs }` unchanged.
 * - docker mode: builds hardened `docker run` invocation with:
 *   `--rm`, `--init`, unique `--name`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`,
 *   `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,size=256m`, `--memory`, `--cpus`, `--pids-limit`,
 *   POSIX `--user <uid>:<gid>`, `--network none`, read-only `node_modules` mount, and valueless
 *   `-e KEY` forwarding only safe runtime vars (no secret values in argv, no GIT/SSH vars).
 */
export function dockerizeSpawn(args: DockerizeSpawnArgs): DockerizeSpawnResult {
  const { policy, bin, toolArgs, repoPath, originalRepoPath } = args;
  if (policy.sandbox.mode !== 'docker') return { cmd: bin, args: toolArgs };

  const image = policy.sandbox.image;
  if (!image || image.trimStart().startsWith('-') || /\s/.test(image)) {
    throw new Error(`Geçersiz sandbox.image: ${image}`);
  }

  const containerName = args.containerName ?? `devloop-${randomUUID().slice(0, 12)}`;
  const memory = policy.sandbox.memory ?? '2g';
  const cpus = policy.sandbox.cpus ?? '2';
  const pidsLimit = policy.sandbox.pidsLimit ?? 256;

  const dockerArgs = [
    'run',
    '--rm',
    '--init',
    '--name', containerName,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m',
    '--memory', memory,
    '--cpus', cpus,
    '--pids-limit', String(pidsLimit),
  ];

  const uidGid = args.posixUidGid
    ?? (typeof process.getuid === 'function' && typeof process.getgid === 'function'
      ? `${process.getuid()}:${process.getgid()}`
      : undefined);
  if (uidGid) {
    dockerArgs.push('--user', uidGid);
  }

  dockerArgs.push('-v', `${repoPath.replaceAll('\\', '/')}:/workspace`);
  if (originalRepoPath !== undefined) {
    dockerArgs.push('-v', `${originalRepoPath.replaceAll('\\', '/')}/node_modules:/workspace/node_modules:ro`);
  }

  dockerArgs.push('-w', '/workspace');

  // Valueless `-e KEY` inherits the value from execFile's filtered `safeEnv()` without exposing it in argv.
  const envFlags = Object.keys(safeEnv())
    .filter((key) => SANDBOX_RUNTIME_ENV_KEYS.has(key.toUpperCase()))
    .flatMap((key) => ['-e', key]);
  dockerArgs.push(...envFlags);

  dockerArgs.push('--network', 'none', image, 'npx', ...toolArgs);
  return { cmd: 'docker', args: dockerArgs, containerName };
}
