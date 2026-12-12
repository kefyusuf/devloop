export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type LogFormat = 'human' | 'json';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface LoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  runId?: string;
  context?: Record<string, unknown>;
  write?: (line: string) => void;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(extra: Record<string, unknown>): Logger;
}

function parseLevel(raw: string | undefined): LogLevel {
  const v = raw?.trim().toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error' || v === 'silent') return v;
  return 'info';
}

function parseFormat(raw: string | undefined): LogFormat {
  return raw?.trim().toLowerCase() === 'json' ? 'json' : 'human';
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? parseLevel(process.env.LOG_LEVEL);
  const format = opts.format ?? parseFormat(process.env.LOG_FORMAT);
  const baseContext: Record<string, unknown> = {
    ...(opts.runId ? { runId: opts.runId } : {}),
    ...(opts.context ?? {}),
  };
  const write = opts.write ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  const emit = (lvl: Exclude<LogLevel, 'silent'>, msg: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_RANK[lvl] < LEVEL_RANK[level]) return;
    const ts = new Date().toISOString();
    const merged: Record<string, unknown> = { ...baseContext, ...(fields ?? {}) };
    if (format === 'json') {
      write(JSON.stringify({ ts, level: lvl, msg, ...merged }));
      return;
    }
    const runTag = typeof merged.runId === 'string' ? `[${merged.runId}] ` : '';
    const extraPairs = Object.entries(merged)
      .filter(([k]) => k !== 'runId')
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
    const suffix = extraPairs ? ` ${extraPairs}` : '';
    write(`${ts} ${lvl.toUpperCase()} ${runTag}${msg}${suffix}`);
  };

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (extra) => createLogger({
      level,
      format,
      write,
      context: { ...baseContext, ...extra },
    }),
  };
}
