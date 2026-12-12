import { join } from 'node:path';
import { atomicWriteFileSync } from '../util/atomicWrite.js';

export type ShutdownSignal = 'SIGINT' | 'SIGTERM';

export interface SignalTarget {
  on(event: ShutdownSignal, listener: () => void): unknown;
  removeListener(event: ShutdownSignal, listener: () => void): unknown;
}

export interface ShutdownHandlerOptions {
  target?: SignalTarget;
  onForceExit?: (exitCode: number) => void;
  stderr?: (line: string) => void;
}

const SIGNAL_EXIT_CODE: Record<ShutdownSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};

/**
 * Installs shared SIGINT + SIGTERM shutdown handlers.
 * - First signal: writes `<repoDir>/.devloop/STOP` atomically so loops/orchestrator exit cleanly with worktree cleanup.
 * - Second signal: triggers controlled force exit with standard POSIX exit code (130 for SIGINT, 143 for SIGTERM).
 */
export function installShutdownHandlers(repoDir: string, opts: ShutdownHandlerOptions = {}): () => void {
  const target: SignalTarget = opts.target ?? process;
  const onForceExit = opts.onForceExit ?? ((code: number) => { process.exit(code); });
  const stderr = opts.stderr ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  let stopRequested = false;

  const handle = (signal: ShutdownSignal) => {
    if (stopRequested) {
      stderr(`[devloop] Second ${signal} received; forcing immediate exit.`);
      onForceExit(SIGNAL_EXIT_CODE[signal]);
      return;
    }
    stopRequested = true;
    const stopFile = join(repoDir, '.devloop', 'STOP');
    try {
      atomicWriteFileSync(stopFile, `${new Date().toISOString()} signal=${signal}\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr(`[devloop] Warning: failed to write ${stopFile} on ${signal}: ${msg}`);
    }
    stderr(`[devloop] ${signal} received; stopping cleanly after current step (.devloop/STOP written). Send again to force exit.`);
  };

  const onSigint = () => handle('SIGINT');
  const onSigterm = () => handle('SIGTERM');

  target.on('SIGINT', onSigint);
  target.on('SIGTERM', onSigterm);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    target.removeListener('SIGINT', onSigint);
    target.removeListener('SIGTERM', onSigterm);
  };
}
