import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HashManifest } from './hash.js';

/** Smoothing factor for duration estimates: recent runs matter more, outliers fade. */
export const EWMA_ALPHA = 0.3;

export function ewma(prev: number | undefined, sample: number, alpha = EWMA_ALPHA): number {
  return prev === undefined ? sample : alpha * sample + (1 - alpha) * prev;
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, file);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

const safeName = (id: string) => encodeURIComponent(id).replace(/%/g, '_');

/**
 * Per-checkout state under .tasksmith/state: duration history (feeds critical-path
 * scheduling) and the last manifest per task (feeds `tsm why`).
 */
export class RunState {
  private history: Record<string, number> | null = null;
  constructor(readonly dir: string) {}

  private get historyFile() {
    return path.join(this.dir, 'history.json');
  }

  async durations(): Promise<Record<string, number>> {
    if (!this.history) this.history = (await readJson<Record<string, number>>(this.historyFile)) ?? {};
    return this.history;
  }

  async recordDurations(samples: Record<string, number>): Promise<void> {
    const h = { ...(await this.durations()) };
    for (const [id, ms] of Object.entries(samples)) h[id] = Math.round(ewma(h[id], ms));
    this.history = h;
    await writeJsonAtomic(this.historyFile, h);
  }

  async lastManifest(id: string): Promise<HashManifest | null> {
    return readJson<HashManifest>(path.join(this.dir, 'manifests', `${safeName(id)}.json`));
  }

  async saveManifest(id: string, m: HashManifest): Promise<void> {
    await writeJsonAtomic(path.join(this.dir, 'manifests', `${safeName(id)}.json`), m);
  }

  async saveRunSummary(summary: { runId: string }): Promise<string> {
    const file = path.join(this.dir, 'runs', `${summary.runId}.json`);
    await writeJsonAtomic(file, summary);
    return file;
  }
}
