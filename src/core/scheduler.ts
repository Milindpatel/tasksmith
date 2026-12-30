export interface SchedTask {
  id: string;
  deps: string[];
  /** Estimated duration (ms) used for critical-path priority. */
  weight: number;
}

export type Outcome = 'success' | 'failed' | 'skipped' | 'cancelled';

export interface TaskResult {
  status: Outcome;
  error?: Error;
}

export interface ScheduleOptions {
  concurrency: number;
  /** Stop launching new work and abort in-flight tasks on the first failure. */
  failFast: boolean;
  signal?: AbortSignal;
}

export interface ScheduleReport {
  results: Map<string, TaskResult>;
  startOrder: string[];
  maxParallelism: number;
}

/**
 * Bottom level of each node: its own weight plus the heaviest chain of work that
 * depends on it. Scheduling the highest bottom-level ready task first is the
 * classic list-scheduling heuristic for minimising makespan — it starts the
 * critical path as early as possible instead of in alphabetical order.
 */
export function criticalPathPriority(tasks: SchedTask[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const dependents = new Map<string, string[]>();
  for (const t of tasks) dependents.set(t.id, []);
  for (const t of tasks) for (const d of t.deps) dependents.get(d)?.push(t.id);
  const memo = new Map<string, number>();
  const level = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let best = 0;
    for (const c of dependents.get(id) ?? []) best = Math.max(best, level(c));
    const v = (byId.get(id)?.weight ?? 0) + best;
    memo.set(id, v);
    return v;
  };
  for (const t of tasks) level(t.id);
  return memo;
}

export async function runDag(
  tasks: SchedTask[],
  run: (id: string, signal: AbortSignal) => Promise<void>,
  opts: ScheduleOptions,
): Promise<ScheduleReport> {
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new RangeError('concurrency must be a positive integer');
  }
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    for (const d of t.deps) if (!ids.has(d)) throw new Error(`${t.id} depends on unknown task ${d}`);
  }

  const priority = criticalPathPriority(tasks);
  const remainingDeps = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const t of tasks) {
    remainingDeps.set(t.id, t.deps.length);
    dependents.set(t.id, []);
  }
  for (const t of tasks) for (const d of t.deps) dependents.get(d)!.push(t.id);

  const results = new Map<string, TaskResult>();
  const startOrder: string[] = [];
  const ready: string[] = tasks.filter((t) => t.deps.length === 0).map((t) => t.id);
  const abort = new AbortController();
  const onOuterAbort = () => abort.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  let running = 0;
  let maxParallelism = 0;
  let stopping = false;

  const skipDownstream = (id: string) => {
    const stack = [...dependents.get(id)!];
    while (stack.length) {
      const n = stack.pop()!;
      if (results.has(n)) continue;
      results.set(n, { status: 'skipped' });
      stack.push(...dependents.get(n)!);
    }
  };

  await new Promise<void>((resolve) => {
    const pump = () => {
      if (abort.signal.aborted) stopping = true;
      while (!stopping && running < opts.concurrency && ready.length) {
        ready.sort((a, b) => priority.get(b)! - priority.get(a)! || a.localeCompare(b));
        const id = ready.shift()!;
        if (results.has(id)) continue;
        running++;
        maxParallelism = Math.max(maxParallelism, running);
        startOrder.push(id);
        void run(id, abort.signal).then(
          () => finish(id, { status: 'success' }),
          (err: unknown) => {
            const error = err instanceof Error ? err : new Error(String(err));
            finish(id, { status: abort.signal.aborted && stopping ? 'cancelled' : 'failed', error });
          },
        );
      }
      if (running === 0 && (stopping || ready.length === 0)) {
        for (const t of tasks) if (!results.has(t.id)) results.set(t.id, { status: 'cancelled' });
        resolve();
      }
    };

    const finish = (id: string, r: TaskResult) => {
      running--;
      results.set(id, r);
      if (r.status === 'success') {
        for (const c of dependents.get(id)!) {
          const left = remainingDeps.get(c)! - 1;
          remainingDeps.set(c, left);
          if (left === 0 && !results.has(c)) ready.push(c);
        }
      } else if (r.status === 'failed') {
        if (opts.failFast) {
          stopping = true;
          abort.abort(new Error(`aborted: ${id} failed`));
        } else {
          skipDownstream(id);
        }
      }
      pump();
    };

    pump();
  });

  opts.signal?.removeEventListener('abort', onOuterAbort);
  return { results, startOrder, maxParallelism };
}
