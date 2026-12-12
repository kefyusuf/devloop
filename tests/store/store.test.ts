import { describe, it, expect } from 'vitest';
import { VerdictStore, validateChain } from '../../src/store/store.js';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// hüküm: tsconfig.test kapsamı (R26h) — append DevloopEvent union döndürür; Envelope daraltması
import { Envelope } from '../helpers/events.js';

const taskSpec = { id: 't1', description: 'd', acceptanceCriteria: ['ok'], filesScope: [] };

describe('VerdictStore', () => {
  it('append → readAll round-trip', async () => {
    const s = new VerdictStore(join(mkdtempSync(join(tmpdir(), 'ds-')), 'events.jsonl'));
    await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: { model: 'm1' } });
    // hüküm: tsconfig.test kapsamı — append çıktısı union; testin yazdığı tip Envelope ile daraltılır
    const picked = await s.append('TaskPicked', 'r1', 't1', 'o', { taskSpec }) as Envelope<'TaskPicked'>;
    expect(picked.payload.taskSpec.id).toBe('t1');
    expect(s.readAll()).toHaveLength(2);
  });

  it('idempotencyKey: ikinci append dup oluşturmaz, mevcutu döndürür', async () => {
    const s = new VerdictStore(join(mkdtempSync(join(tmpdir(), 'ds-')), 'events.jsonl'));
    const a = await s.append('TaskPicked', 'r1', 't1', 'o', { taskSpec }, 'idem-1');
    const b = await s.append('TaskPicked', 'r1', 't1', 'o', { taskSpec }, 'idem-1');
    expect(b.event_id).toBe(a.event_id);
    expect(s.readAll()).toHaveLength(1);
  });

  it('bozuk satır: throw YOK, satır atılır (kayıpsız resume)', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'ds-')), 'events.jsonl');
    const s = new VerdictStore(p);
    await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: {} });
    const raw = readFileSync(p, 'utf8');
    writeFileSync(p, raw + '{ BOZUK\nVE KISMİ }' + '\n');
    expect(() => s.readAll()).not.toThrow();
    expect(s.readAll()).toHaveLength(1);
  });

  it('yırtık kuyruk (newline yok): yeni append sağlam satırı korur, kayıpsız resume', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'ds-')), 'events.jsonl');
    const s = new VerdictStore(p);
    writeFileSync(p, '{"event_id":"torn"'); // torn tail — trailing newline YOK
    await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: {} });
    expect(s.readAll()).toHaveLength(1); // fragment atılır, YENİ event okunur
    await s.append('TaskPicked', 'r1', 't1', 'o', { taskSpec });
    expect(s.readAll()).toHaveLength(2); // ikinci append de temiz sınırda
  });

  it('validateChain: eksik parent yakalanır; sağlam zincir ok der', async () => {
    const s = new VerdictStore(join(mkdtempSync(join(tmpdir(), 'ds-')), 'events.jsonl'));
    const run = await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: {} });
    const good = validateChain(s.readAll());
    expect(good.ok).toBe(true);
    const bad = validateChain([
      { ...run, event_id: 'e1', type: 'ArtifactProduced', payload: { artifact: { diff: '', intent: 'i', rejectedAlternatives: [], testEvidence: '', files: [] }, parentTaskEventId: 'yok-boyle-event' } },
    ] as never);
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toContain('yok-boyle-event');
  });

  it('concurrent appends with same idempotencyKey write only one event (issue #6)', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'ds-conc-')), 'events.jsonl');
    const s = new VerdictStore(p);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => s.append('TaskPicked', 'r1', 't1', 'o', { taskSpec }, 'same-idem-key')),
    );
    expect(new Set(results.map((r) => r.event_id)).size).toBe(1);
    expect(s.readAll()).toHaveLength(1);
  });

  it('reports corruptLineCount instead of silently dropping corrupt JSONL lines (issue #6)', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'ds-corrupt-')), 'events.jsonl');
    const s = new VerdictStore(p);
    await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: {} });
    writeFileSync(p, readFileSync(p, 'utf8') + '{ CORRUPT_LINE\n{"not":"valid-event"}\n');
    const stats = s.readAllWithStats();
    expect(stats.events).toHaveLength(1);
    expect(stats.corruptLineCount).toBe(2);
    expect(s.corruptLineCount).toBe(2);
  });

  it('validateChain detects empty parent ID, self-cycle, out-of-order parent, and cross-run mismatch (issue #6)', async () => {
    const s = new VerdictStore(join(mkdtempSync(join(tmpdir(), 'ds-chain-')), 'events.jsonl'));
    const run = await s.append('RunStarted', 'r1', 't1', 'o', { configSnapshot: {} });
    const art = { diff: '', intent: 'i', rejectedAlternatives: [], testEvidence: '', files: [] };

    const emptyParent = validateChain([
      { ...run, event_id: 'e1', type: 'ArtifactProduced', payload: { artifact: art, parentTaskEventId: '' } },
    ] as never);
    expect(emptyParent.ok).toBe(false);

    const selfCycle = validateChain([
      { ...run, event_id: 'e1', type: 'ArtifactProduced', payload: { artifact: art, parentTaskEventId: 'e1' } },
    ] as never);
    expect(selfCycle.ok).toBe(false);

    const outOfOrder = validateChain([
      { ...run, event_id: 'child', type: 'ArtifactProduced', payload: { artifact: art, parentTaskEventId: 'parent' } },
      { ...run, event_id: 'parent', type: 'TaskPicked', payload: { taskSpec } },
    ] as never);
    expect(outOfOrder.ok).toBe(false);

    const crossRun = validateChain([
      { ...run, run_id: 'run-A', event_id: 'parent', type: 'TaskPicked', payload: { taskSpec } },
      { ...run, run_id: 'run-B', event_id: 'child', type: 'ArtifactProduced', payload: { artifact: art, parentTaskEventId: 'parent' } },
    ] as never);
    expect(crossRun.ok).toBe(false);
  });
});
