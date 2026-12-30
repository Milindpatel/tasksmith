#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { LocalCache } from '../core/cache/local.js';
import { loadConfig } from '../core/config.js';
import { describeChange } from '../core/hash.js';
import { consoleLogger, prepare, run, why, type RunSummary } from '../core/runner.js';
import { renderGraph } from '../core/taskGraph.js';

const HELP = `tsm — monorepo task runner with content-addressed caching

Usage:
  tsm run <task...> [options]     Run tasks across the workspace
  tsm graph <task...> [--format mermaid|dot|json] [--filter ...]
  tsm why <package>#<task>        Explain why a task's hash changed since its last run
  tsm hash <task...>              Print task hashes without running anything
  tsm cache stats|prune [--max-bytes N]

Run options:
  -F, --filter <expr>       Package filter (repeatable): name, glob, ...name (with dependents), name... (with deps)
  --affected <git-ref>      Only packages changed since <git-ref>, plus their dependents
  -c, --concurrency <n>     Parallel tasks (default: 4)
  --continue                Keep going after a failure (skip only downstream tasks)
  --dry-run                 Show the plan and predicted cache hits, run nothing
  --force                   Ignore cache reads (results are still cached)
  --json                    Print the run summary as JSON
  --root <dir>              Repository root (default: cwd)

Remote cache (env): TSM_REMOTE_URL, TSM_TOKEN, TSM_SIGNING_KEY, TSM_REMOTE_READ_ONLY=1
`;

const fmtMs = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

function printSummary(s: RunSummary, out: NodeJS.WritableStream) {
  out.write('\n');
  for (const t of s.tasks) {
    const extra = t.savedMs ? ` (saved ${fmtMs(t.savedMs)})` : '';
    out.write(`  ${t.status.padEnd(10)} ${t.id.padEnd(32)} ${t.hash.slice(0, 12)} ${fmtMs(t.durationMs)}${extra}\n`);
  }
  const { totals } = s;
  out.write(
    `\n Tasks: ${totals.tasks}  executed: ${totals.executed}  cached: ${totals.cached}  failed: ${totals.failed}` +
      `  skipped: ${totals.skipped}  cancelled: ${totals.cancelled}\n` +
      ` Time:  ${fmtMs(s.durationMs)}  (cache saved ~${fmtMs(totals.savedMs)})\n`,
  );
}

export async function main(argv: string[], out = process.stdout, err = process.stderr): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    out.write(HELP);
    return cmd ? 0 : 1;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      filter: { type: 'string', short: 'F', multiple: true },
      affected: { type: 'string' },
      concurrency: { type: 'string', short: 'c' },
      continue: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
      format: { type: 'string' },
      root: { type: 'string' },
      'max-bytes': { type: 'string' },
    },
  });
  const root = path.resolve(values.root ?? process.cwd());

  switch (cmd) {
    case 'run': {
      if (!positionals.length) throw new Error('tsm run: expected at least one task name');
      const concurrency = values.concurrency ? Number(values.concurrency) : 4;
      if (!Number.isInteger(concurrency) || concurrency < 1)
        throw new Error('--concurrency must be a positive integer');
      const remote = process.env.TSM_REMOTE_URL
        ? {
            url: process.env.TSM_REMOTE_URL,
            token: process.env.TSM_TOKEN ?? '',
            signingKey: process.env.TSM_SIGNING_KEY || undefined,
            readOnly: process.env.TSM_REMOTE_READ_ONLY === '1',
          }
        : undefined;
      const ac = new AbortController();
      const onSig = () => ac.abort(new Error('interrupted'));
      process.once('SIGINT', onSig);
      const summary = await run({
        root,
        tasks: positionals,
        filters: values.filter,
        affectedSince: values.affected,
        concurrency,
        failFast: !values.continue,
        dryRun: values['dry-run'],
        force: values.force,
        remote,
        logger: values.json ? consoleLogger(err) : consoleLogger(out),
        signal: ac.signal,
      });
      process.off('SIGINT', onSig);
      if (values.json) out.write(`${JSON.stringify(summary, null, 2)}\n`);
      else {
        printSummary(summary, out);
        if (values['dry-run']) {
          for (const t of summary.tasks) {
            if (t.missReasons?.length)
              out.write(`\n ${t.id} would run because:\n${t.missReasons.map((r) => `   ${r}`).join('\n')}\n`);
          }
        }
      }
      return summary.ok ? 0 : 1;
    }
    case 'graph': {
      if (!positionals.length) throw new Error('tsm graph: expected at least one task name');
      const { graph } = await prepare({ root, tasks: positionals, filters: values.filter });
      const format = values.format ?? 'mermaid';
      if (format === 'json') {
        const obj = Object.fromEntries(graph.order.map((id) => [id, graph.nodes.get(id)!.deps]));
        out.write(`${JSON.stringify(obj, null, 2)}\n`);
      } else if (format === 'mermaid' || format === 'dot') {
        out.write(`${renderGraph(graph, format)}\n`);
      } else throw new Error(`unknown --format "${format}"`);
      return 0;
    }
    case 'hash': {
      const { graph, hashed } = await prepare({ root, tasks: positionals, filters: values.filter });
      for (const id of graph.order) out.write(`${hashed.get(id)!.hash}  ${id}\n`);
      return 0;
    }
    case 'why': {
      const id = positionals[0];
      if (!id) throw new Error('tsm why: expected <package>#<task>');
      const res = await why(root, id);
      out.write(`${id} current hash ${res.hash}\n`);
      if (!res.previous) out.write('  no previous run recorded for this task\n');
      else if (!res.changes?.length) out.write('  unchanged since the last run: this will be a cache hit\n');
      else for (const c of res.changes) out.write(`  ${describeChange(c)}\n`);
      return 0;
    }
    case 'cache': {
      const config = await loadConfig(root);
      const local = new LocalCache(path.resolve(root, config.cacheDir), config.maxLocalCacheBytes);
      if (positionals[0] === 'stats') {
        const s = await local.stats();
        out.write(`entries: ${s.entries}\nbytes:   ${s.bytes}\nbudget:  ${config.maxLocalCacheBytes}\n`);
        return 0;
      }
      if (positionals[0] === 'prune') {
        const budget = values['max-bytes'] ? Number(values['max-bytes']) : config.maxLocalCacheBytes;
        if (!Number.isFinite(budget) || budget < 0) throw new Error('--max-bytes must be a non-negative number');
        out.write(`evicted ${await local.prune(budget)} entries\n`);
        return 0;
      }
      throw new Error('tsm cache: expected "stats" or "prune"');
    }
    default:
      err.write(`unknown command "${cmd}"\n\n${HELP}`);
      return 1;
  }
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (isEntrypoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`tsm: ${(e as Error).message}\n`);
      process.exit(2);
    },
  );
}
