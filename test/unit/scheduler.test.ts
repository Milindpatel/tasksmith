import { describe, expect, it } from 'vitest';
import { criticalPathPriority, runDag, type SchedTask } from '../../src/core/scheduler.js';

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    });
  });

const t = (id: string, deps: string[] = [], weight = 1): SchedTask => ({ id, deps, weight });

describe('criticalPathPriority', () => {
  it('sums the heaviest downstream chain', () => {
    const p = criticalPathPriority([t('a', [], 1), t('b', ['a'], 5), t('c', ['a'], 2), t('d', ['b', 'c'], 1)]);
    expect(p.get('d')).toBe(1);
    expect(p.get('b')).toBe(6);
    expect(p.get('c')).toBe(3);
    expect(p.get('a')).toBe(7);
  });
});

describe('runDag', () => {
  it('respects dependencies and the concurrency limit', async () => {
    let running = 0;
    let peak = 0;
    const finished: string[] = [];
    const tasks = [t('a'), t('b'), t('c'), t('d'), t('e', ['a', 'b', 'c', 'd'])];
    const rep = await runDag(
      tasks,
      async (id) => {
        running++;
        peak = Math.max(peak, running);
        await sleep(15);
        running--;
        finished.push(id);
      },
      { concurrency: 2, failFast: true },
    );
    expect(peak).toBe(2);
    expect(rep.maxParallelism).toBe(2);
    expect(finished.at(-1)).toBe('e');
    expect([...rep.results.values()].every((r) => r.status === 'success')).toBe(true);
  });

  it('starts the critical path first', async () => {
    // "z-long" heads a long chain; alphabetical order would start "a-short" first.
    const tasks = [t('a-short', [], 1), t('z-long', [], 1), t('z-tail', ['z-long'], 50)];
    const rep = await runDag(tasks, async () => sleep(1), { concurrency: 1, failFast: true });
    expect(rep.startOrder[0]).toBe('z-long');
  });

  it('fail-fast aborts in-flight work and cancels the rest', async () => {
    const tasks = [t('bad'), t('slow'), t('after', ['bad']), t('later', ['slow'])];
    const rep = await runDag(
      tasks,
      async (id, signal) => {
        if (id === 'bad') {
          await sleep(5);
          throw new Error('boom');
        }
        await sleep(500, signal);
      },
      { concurrency: 2, failFast: true },
    );
    expect(rep.results.get('bad')!.status).toBe('failed');
    expect(rep.results.get('slow')!.status).toBe('cancelled');
    expect(rep.results.get('after')!.status).toBe('cancelled');
    expect(rep.results.get('later')!.status).toBe('cancelled');
  });

  it('continue mode skips only the downstream of a failure', async () => {
    const tasks = [t('bad'), t('ok'), t('after-bad', ['bad']), t('after-after', ['after-bad']), t('after-ok', ['ok'])];
    const rep = await runDag(
      tasks,
      async (id) => {
        if (id === 'bad') throw new Error('boom');
      },
      { concurrency: 3, failFast: false },
    );
    expect(Object.fromEntries([...rep.results].map(([k, v]) => [k, v.status]))).toEqual({
      bad: 'failed',
      ok: 'success',
      'after-bad': 'skipped',
      'after-after': 'skipped',
      'after-ok': 'success',
    });
  });

  it('honours an external abort signal', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    const rep = await runDag([t('a'), t('b', ['a'])], (_id, s) => sleep(1000, s), {
      concurrency: 1,
      failFast: true,
      signal: ac.signal,
    });
    expect(rep.results.get('b')!.status).toBe('cancelled');
  });

  it('validates input', async () => {
    await expect(runDag([t('a')], async () => undefined, { concurrency: 0, failFast: true })).rejects.toThrow(
      RangeError,
    );
    await expect(runDag([t('a', ['x'])], async () => undefined, { concurrency: 1, failFast: true })).rejects.toThrow(
      /unknown task x/,
    );
  });

  it('handles an empty graph', async () => {
    const rep = await runDag([], async () => undefined, { concurrency: 1, failFast: true });
    expect(rep.results.size).toBe(0);
  });
});
