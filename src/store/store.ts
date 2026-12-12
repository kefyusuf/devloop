import {
  closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync,
  readFileSync, readSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { DevloopEventSchema, makeEnvelope, type DevloopEvent, type EventPayloadMap, type EventType } from '../contracts/events.js';

const STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MS = 10;
const LOCK_MAX_WAIT_MS = 10_000;

export interface StoreReadStats {
  events: DevloopEvent[];
  corruptLineCount: number;
}

export class VerdictStore {
  private writeQueue: Promise<unknown> = Promise.resolve();
  private cacheKey: string | null = null;
  private cachedEvents: DevloopEvent[] = [];
  private cachedIdempotency = new Map<string, DevloopEvent>();
  private lastCorruptCount = 0;

  constructor(private readonly logPath: string) {}

  get corruptLineCount(): number {
    return this.lastCorruptCount;
  }

  /** Kuyruk güvenli mi? Dosya yoksa/boşsa true; son bayt '\n' değilse (yırtık yazım) false. */
  private tailIsClean(): boolean {
    if (!existsSync(this.logPath)) return true;
    let fd: number | undefined;
    try {
      fd = openSync(this.logPath, 'r');
      const size = fstatSync(fd).size;
      if (size === 0) return true;
      const buf = Buffer.alloc(1);
      readSync(fd, buf, 0, 1, size - 1);
      return buf[0] === 0x0a;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private async withFileLock<T>(fn: () => T): Promise<T> {
    mkdirSync(dirname(this.logPath), { recursive: true });
    const lockPath = `${this.logPath}.lock`;
    const deadline = Date.now() + LOCK_MAX_WAIT_MS;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = openSync(lockPath, 'wx');
        try {
          writeSync(fd, `${process.pid}:${Date.now()}\n`);
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        // Stale lock recovery if holder crashed
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`VerdictStore kilit zaman aşımı: ${lockPath}`, { cause: e });
        }
        await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
      }
    }

    try {
      return fn();
    } finally {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }

  private refreshCache(strict = false): StoreReadStats {
    if (!existsSync(this.logPath)) {
      this.cacheKey = null;
      this.cachedEvents = [];
      this.cachedIdempotency.clear();
      this.lastCorruptCount = 0;
      return { events: [], corruptLineCount: 0 };
    }
    const st = statSync(this.logPath);
    const key = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (!strict && this.cacheKey === key) {
      return { events: [...this.cachedEvents], corruptLineCount: this.lastCorruptCount };
    }

    const out: DevloopEvent[] = [];
    const idem = new Map<string, DevloopEvent>();
    let corrupt = 0;
    const lines = readFileSync(this.logPath, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        corrupt++;
        if (strict) throw new Error(`Bozuk JSONL satırı (${this.logPath}:${i + 1})`);
        continue;
      }
      const parsed = DevloopEventSchema.safeParse(raw);
      if (parsed.success) {
        out.push(parsed.data);
        if (parsed.data.idempotencyKey) idem.set(parsed.data.idempotencyKey, parsed.data);
      } else {
        corrupt++;
        if (strict) throw new Error(`Şema dışı JSONL satırı (${this.logPath}:${i + 1})`);
      }
    }
    if (corrupt > 0) {
      process.stderr.write(`[devloop] VerdictStore uyarı: ${corrupt} bozuk/geçersiz JSONL satırı atlandı (${this.logPath})\n`);
    }
    this.cacheKey = key;
    this.cachedEvents = out;
    this.cachedIdempotency = idem;
    this.lastCorruptCount = corrupt;
    return { events: [...out], corruptLineCount: corrupt };
  }

  async append<K extends EventType>(
    type: K, runId: string, taskId: string, actor: string,
    payload: EventPayloadMap[K], idempotencyKey?: string,
  ): Promise<DevloopEvent> {
    const task = async (): Promise<DevloopEvent> => this.withFileLock(() => {
      if (idempotencyKey) {
        this.refreshCache(false);
        const dup = this.cachedIdempotency.get(idempotencyKey);
        if (dup) return dup;
      }
      const candidate = { ...makeEnvelope(runId, taskId, actor, idempotencyKey), type, payload };
      const ev = DevloopEventSchema.parse(candidate);
      mkdirSync(dirname(this.logPath), { recursive: true });
      const data = (this.tailIsClean() ? '' : '\n') + JSON.stringify(ev) + '\n';
      const fd = openSync(this.logPath, 'a');
      try {
        writeSync(fd, data, null, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.cacheKey = null; // invalidate cache so subsequent reads reflect exact file stat
      return ev;
    });
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  readAll(opts?: { strict?: boolean }): DevloopEvent[] {
    return this.refreshCache(opts?.strict ?? false).events;
  }

  readAllWithStats(opts?: { strict?: boolean }): StoreReadStats {
    return this.refreshCache(opts?.strict ?? false);
  }

  events<K extends EventType>(f: { runId?: string; taskId?: string; type: K }): Array<Extract<DevloopEvent, { type: K }>>;
  events(f: { runId?: string; taskId?: string; type?: EventType }): DevloopEvent[];
  events(f: { runId?: string; taskId?: string; type?: EventType }): DevloopEvent[] {
    return this.readAll().filter((e) =>
      (f.runId === undefined || e.run_id === f.runId) &&
      (f.taskId === undefined || e.task_id === f.taskId) &&
      (f.type === undefined || e.type === f.type));
  }

  query<K extends EventType>(f: { runId?: string; taskId?: string; type: K }): Array<Extract<DevloopEvent, { type: K }>>;
  query(f: { runId?: string; taskId?: string; type?: EventType }): DevloopEvent[];
  query(f: { runId?: string; taskId?: string; type?: EventType }): DevloopEvent[] {
    return this.events(f);
  }
}

/**
 * Nedensel bütünlük (A3 + Issue #6):
 * - Tüm parent*EventId referansları gerçek event'lere işaret etmeli
 * - Boş string parent ID ve self-cycle reddedilir
 * - Kronolojik sıra: parent event, child event'ten ÖNCE gelmeli
 * - Aynı run_id: intra-run bağlar (parentTaskEventId, parentArtifactEventId, parentRiskEventId) aynı run_id'de olmalı
 */
export function validateChain(events: DevloopEvent[]): { ok: boolean; errors: string[] } {
  const byId = new Map<string, { event: DevloopEvent; index: number }>();
  for (let i = 0; i < events.length; i++) {
    byId.set(events[i].event_id, { event: events[i], index: i });
  }
  const errors: string[] = [];
  const intraRunFields = new Set(['parentTaskEventId', 'parentArtifactEventId', 'parentRiskEventId']);
  const scalarFields = ['parentTaskEventId', 'parentArtifactEventId', 'parentRiskEventId', 'parentLessonEventId'];
  const arrayFields = ['parentFindingEventIds', 'parentDecisionEventIds'];

  const checkRef = (child: DevloopEvent, childIndex: number, field: string, parent: unknown) => {
    if (parent === undefined) return;
    if (typeof parent !== 'string' || parent.trim().length === 0) {
      errors.push(`${child.event_id.slice(0, 8)} → boş parent (${field})`);
      return;
    }
    if (parent === child.event_id) {
      errors.push(`${child.event_id.slice(0, 8)} → kendi kendine döngü (${field})`);
      return;
    }
    const target = byId.get(parent);
    if (!target) {
      errors.push(`${child.event_id.slice(0, 8)} → eksik parent ${parent}`);
      return;
    }
    if (target.index > childIndex) {
      errors.push(`${child.event_id.slice(0, 8)} → kronoloji hatası: parent ${parent} child'dan sonra`);
    }
    if (intraRunFields.has(field) && target.event.run_id !== child.run_id) {
      errors.push(`${child.event_id.slice(0, 8)} → run_id uyumsuzluğu (${child.run_id} != ${target.event.run_id})`);
    }
  };

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const p = e.payload as Record<string, unknown>;
    for (const k of scalarFields) checkRef(e, i, k, p[k]);
    for (const k of arrayFields) {
      if (Array.isArray(p[k])) {
        for (const x of p[k] as unknown[]) checkRef(e, i, k, x);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
