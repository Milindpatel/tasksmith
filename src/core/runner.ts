import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { packFiles, unpackFiles } from './archive.js';
import { LocalCache } from './cache/local.js';
import { RemoteCache, TieredCache } from './cache/remote.js';
import type { CacheEntry } from './cache/types.js';
import { loadConfig } from './config.js';
import { execTask, TaskFailedError } from './executor.js';
import { FileHasher, globFiles } from './files.js';
import { describeChange, diffManifests, hashGraph, type HashedTask } from './hash.js';
import { affectedPackages, applyFilters, changedFiles } from './affected.js';
import { runDag } from './scheduler.js';
import { RunState } from './state.js';
import { buildTaskGraph, type TaskGraph } from './taskGraph.js';
import { loadWorkspace, type Workspace } from './workspace.js';

export type TaskStatus =
  'hit-local' | 'hit-remote' | 'executed' | 'failed' | 'skipped' | 'cancelled' | 'would-run' | 'would-hit';

export interface TaskSummary {
  id: string;
  pkg: string;
  task: string;
  hash: string;
  status: TaskStatus;
  durationMs: number;
  /** For cache hits: how long the original execution took (time saved). */
  savedMs: number;
  missReasons?: string[];
  error?: string;
}

export interface RunSummary {
  runId: string;
  startedAt: string;
  durationMs: number;
  tasks: TaskSummary[];
  totals: {
    tasks: number;
    executed: number;
    cached: number;
    failed: number;
    skipped: number;
    cancelled: number;
    savedMs: number;
  };
  ok: boolean;
}

export interface Logger {
  info(msg: string): void;
  task(id: string, text: string): void;
}

export const silentLogger: Logger = { info: () => undefined, task: () => undefined };

export const consoleLogger = (stream: NodeJS.WritableStream = process.stdout): Logger => ({
  info: (msg) => stream.write(`${msg}\n`),
  task: (id, text) => {
    for (const line of text.split(/\r?\n/)) if (line) stream.write(`${id}: ${line}\n`);
  },
});

export interface RunOptions {
  root: string;
  tasks: string[];
  filters?: string[];
  /** Git ref: only run in packages changed since it (plus their dependents). */
  affectedSince?: string;
  concurrency?: number;
  failFast?: boolean;
  dryRun?: boolean;
  /** Skip cache reads (still writes fresh results). */
  force?: boolean;
  remote?: { url: string; token: string; signingKey?: string; readOnly?: boolean };
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  signal?: AbortSignal;
}

export interface PreparedRun {
  ws: Workspace;
  graph: TaskGraph;
  hashed: Map<string, HashedTask>;
}

export async function prepare(
  opts: Pick<RunOptions, 'root' | 'tasks' | 'filters' | 'affectedSince' | 'env'>,
): Promise<PreparedRun> {
  const config = await loadConfig(opts.root);
  const ws = await loadWorkspace(opts.root, config);
  let packages: Set<string> | undefined;
  if (opts.filters?.length) packages = applyFilters(ws, opts.filters);
  if (opts.affectedSince) {
    const aff = affectedPackages(ws, await changedFiles(opts.root, opts.affectedSince)).affected;
    packages = packages ? new Set([...packages].filter((p) => aff.has(p))) : aff;
  }
  const graph = buildTaskGraph(ws, { tasks: opts.tasks, packages });
  const hashed = await hashGraph(ws, graph, { env: opts.env, hasher: new FileHasher() });
  return { ws, graph, hashed };
}

export async function run(opts: RunOptions): Promise<RunSummary> {
  const started = Date.now();
  const log = opts.logger ?? silentLogger;
  const env = opts.env ?? process.env;
  const { ws, graph, hashed } = await prepare(opts);

  const tsmDir = path.join(ws.root, '.tasksmith');
  const local = new LocalCache(path.resolve(ws.root, ws.config.cacheDir), ws.config.maxLocalCacheBytes);
  const remote = opts.remote ? new RemoteCache(opts.remote) : undefined;
  const cache = new TieredCache(local, remote);
  const state = new RunState(path.join(tsmDir, 'state'));
  const durations = await state.durations();

  const summaries = new Map<string, TaskSummary>();
  const newDurations: Record<string, number> = {};

  const missReasons = async (h: HashedTask): Promise<string[] | undefined> => {
    const prev = await state.lastManifest(h.node.id);
    if (!prev) return ['no previous run recorded'];
    const changes = diffManifests(prev, h.manifest);
    return changes.length ? changes.slice(0, 20).map(describeChange) : undefined;
  };

  const runOne = async (id: string, signal: AbortSignal): Promise<void> => {
    const h = hashed.get(id)!;
    const { node } = h;
    const pkg = ws.packages.get(node.pkg)!;
    const base: Omit<TaskSummary, 'status' | 'durationMs' | 'savedMs'> = {
      id,
      pkg: node.pkg,
      task: node.task,
      hash: h.hash,
    };
    const t0 = Date.now();
    const cacheable = node.def.cache;

    if (opts.dryRun) {
      const hit = cacheable && !opts.force && ((await local.get(h.hash)) ?? (await remote?.get(h.hash)));
      summaries.set(id, {
        ...base,
        status: hit ? 'would-hit' : 'would-run',
        durationMs: 0,
        savedMs: hit ? hit.meta.durationMs : 0,
        missReasons: hit ? undefined : await missReasons(h),
      });
      return;
    }

    if (cacheable && !opts.force) {
      const found = await cache.lookup(h.hash);
      if (found) {
        await unpackFiles(pkg.dir, found.entry.archive);
        log.task(id, `cache hit (${found.source}) ${h.hash.slice(0, 12)}, replaying logs`);
        if (found.entry.meta.logs) log.task(id, found.entry.meta.logs);
        await state.saveManifest(id, h.manifest);
        summaries.set(id, {
          ...base,
          status: found.source === 'local' ? 'hit-local' : 'hit-remote',
          durationMs: Date.now() - t0,
          savedMs: found.entry.meta.durationMs,
        });
        return;
      }
    }

    const reasons = cacheable ? await missReasons(h) : ['caching disabled for this task'];
    log.task(id, `cache miss ${h.hash.slice(0, 12)}, executing: ${node.command}`);
    for (const r of reasons ?? []) log.task(id, `  ${r}`);
    try {
      const res = await execTask(
        {
          cwd: pkg.dir,
          command: node.command,
          env: { ...env, TSM_TASK: id, TSM_HASH: h.hash },
          signal,
          onOutput: (s) => log.task(id, s),
        },
        ws.root,
      );
      newDurations[id] = res.durationMs;
      if (cacheable) {
        const outputs = node.def.outputs.length ? await globFiles(pkg.dir, { patterns: node.def.outputs }) : [];
        const entry: CacheEntry = {
          meta: {
            hash: h.hash,
            pkg: node.pkg,
            task: node.task,
            durationMs: res.durationMs,
            createdAt: new Date().toISOString(),
            outputs,
            logs: res.logs,
            manifest: h.manifest,
          },
          archive: await packFiles(pkg.dir, outputs),
        };
        await cache.put(entry);
      }
      await state.saveManifest(id, h.manifest);
      summaries.set(id, { ...base, status: 'executed', durationMs: Date.now() - t0, savedMs: 0, missReasons: reasons });
    } catch (e) {
      const err = e as Error;
      summaries.set(id, {
        ...base,
        status: signal.aborted && !(e instanceof TaskFailedError) ? 'cancelled' : 'failed',
        durationMs: Date.now() - t0,
        savedMs: 0,
        missReasons: reasons,
        error: err.message,
      });
      log.task(id, `ERROR ${err.message}`);
      throw err;
    }
  };

  const report = await runDag(
    graph.order.map((id) => ({
      id,
      deps: graph.nodes.get(id)!.deps,
      weight: durations[id] ?? 1000,
    })),
    runOne,
    {
      concurrency: opts.dryRun ? 64 : (opts.concurrency ?? 4),
      failFast: opts.failFast ?? true,
      signal: opts.signal,
    },
  );

  const tasks: TaskSummary[] = graph.order.map((id) => {
    const s = summaries.get(id);
    const r = report.results.get(id)!;
    if (s) return r.status === 'cancelled' && s.status !== 'failed' ? { ...s, status: 'cancelled' } : s;
    const h = hashed.get(id)!;
    return {
      id,
      pkg: h.node.pkg,
      task: h.node.task,
      hash: h.hash,
      status: r.status === 'skipped' ? 'skipped' : 'cancelled',
      durationMs: 0,
      savedMs: 0,
    };
  });

  const count = (...st: TaskStatus[]) => tasks.filter((t) => st.includes(t.status)).length;
  const summary: RunSummary = {
    runId: randomUUID(),
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    tasks,
    totals: {
      tasks: tasks.length,
      executed: count('executed'),
      cached: count('hit-local', 'hit-remote'),
      failed: count('failed'),
      skipped: count('skipped'),
      cancelled: count('cancelled'),
      savedMs: tasks.reduce((s, t) => s + t.savedMs, 0),
    },
    ok: count('failed', 'cancelled', 'skipped') === 0,
  };

  if (!opts.dryRun) {
    await state.recordDurations(newDurations);
    await state.saveRunSummary(summary);
    await local.prune().catch(() => 0);
    if (remote) await remote.reportRun(summary);
  }
  return summary;
}

/** `tsm why <pkg#task>`: explain what changed since the last recorded run of a task. */
export async function why(root: string, id: string, env?: NodeJS.ProcessEnv) {
  const [pkg, task] = id.split('#');
  if (!pkg || !task) throw new Error(`expected <package>#<task>, got "${id}"`);
  const { hashed } = await prepare({ root, tasks: [task], filters: [pkg], env });
  const h = hashed.get(id);
  if (!h) throw new Error(`${id} is not part of the task graph (no "${task}" script in ${pkg}?)`);
  const state = new RunState(path.join(root, '.tasksmith', 'state'));
  const prev = await state.lastManifest(id);
  return { hash: h.hash, previous: prev, changes: prev ? diffManifests(prev, h.manifest) : null };
}
