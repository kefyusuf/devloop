import { join } from 'node:path';
import { VerdictStore } from '../../store/store.js';
import { LessonMemory } from '../../memory/memory.js';

export interface CliRuntime {
  repoDir: () => string;
  store: () => VerdictStore;
  memory: () => LessonMemory;
}

export function createCliRuntime(workDir: string): CliRuntime {
  const repoDir = () => process.env.DEVLOOP_REPO ?? workDir;
  const store = () => new VerdictStore(join(repoDir(), '.devloop', 'events.jsonl'));
  const memory = () => new LessonMemory(store(), join(repoDir(), '.devloop', 'lessons.md'));
  return { repoDir, store, memory };
}
