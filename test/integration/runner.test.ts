import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { run, why, type RunSummary } from '../../src/core/runner.js';
import { main } from '../../src/cli/index.js';
import { BlobStore } from '../../src/server/blobs.js';
import { createServer, parseTokens } from '../../src/server/app.js';
import { MemoryStore } from '../../src/server/store.js';
import { cleanup, copyRepo, executions, makeFixtureRepo, tmpDir } from '../helpers.js';

let root: string;
beforeEach(async () => {
  root = await makeFixtureRepo();
});
afterEach(() => cleanup(root));

const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, REPO_ROOT: root, ...extra });
const statuses = (s: RunSummary) => Object.fromEntries(s.tasks.map((t) => [t.id, t.status]));

describe('runner', () => {
  it('executes in dependency order, then serves everything from cache', async () => {
    const first = await run({ root, tasks: ['build'], env: env() });
    expect(first.ok).toBe(true);
    expect(first.totals.executed).toBe(3);
    const order = await executions(root);
    expect(order.indexOf('@demo/utils#build')).toBe(0);
    expect(order).toHaveLength(3);

    const second = await run({ root, tasks: ['build'], env: env() });
    expect(second.totals).toMatchObject({ executed: 0, cached: 3 });
    expect(second.totals.savedMs).toBeGreaterThan(0);
    expect(await executions(root)).toHaveLength(3); // nothing ran again
  });

  it('restores outputs and replays logs on a cache hit', async () => {
    await run({ root, tasks: ['build'], env: env() });
    await rm(path.join(root, 'apps/web/dist'), { recursive: true });
    const lines: string[] = [];
    const s = await run({
      root,
      tasks: ['build'],
      env: env(),
      logger: { info: () => undefined, task: (id, t) => lines.push(`${id}: ${t}`) },
    });
    expect(statuses(s)['@demo/web#build']).toBe('hit-local');
    expect(await readFile(path.join(root, 'apps/web/dist/out.txt'), 'utf8')).toBe('@demo/web::web-v1');
    expect(lines.some((l) => l.includes('@demo/web#build: built @demo/web'))).toBe(true);
  });

  it('rebuilds exactly the affected subgraph and explains why', async () => {
    await run({ root, tasks: ['build'], env: env() });
    await writeFile(path.join(root, 'apps/web/src/app.txt'), 'web-v2');
    const s = await run({ root, tasks: ['build'], env: env() });
    expect(statuses(s)).toEqual({
      '@demo/utils#build': 'hit-local',
      '@demo/api#build': 'hit-local',
      '@demo/web#build': 'executed',
    });
    expect(s.tasks.find((t) => t.id === '@demo/web#build')!.missReasons).toEqual([
      expect.stringMatching(/^~ input src\/app.txt/),
    ]);

    await writeFile(path.join(root, 'packages/utils/src/index.txt'), 'utils-v2');
    const s2 = await run({ root, tasks: ['build'], env: env() });
    expect(s2.totals.executed).toBe(3);
    expect(s2.tasks.find((t) => t.id === '@demo/api#build')!.missReasons).toEqual([
      expect.stringMatching(/^~ upstream @demo\/utils#build/),
    ]);
  });

  it('treats declared env vars as inputs', async () => {
    await run({ root, tasks: ['build'], filters: ['@demo/utils'], env: env() });
    const s = await run({ root, tasks: ['build'], filters: ['@demo/utils'], env: env({ BUILD_MODE: 'prod' }) });
    expect(statuses(s)['@demo/utils#build']).toBe('executed');
    expect(await readFile(path.join(root, 'packages/utils/dist/out.txt'), 'utf8')).toBe('@demo/utils:prod:utils-v1');
  });

  it('never caches tasks with cache: false', async () => {
    await run({ root, tasks: ['lint'], env: env() });
    const s = await run({ root, tasks: ['lint'], env: env() });
    expect(statuses(s)['@demo/web#lint']).toBe('executed');
  });

  it('fail-fast stops the run; failures are never cached', async () => {
    const s = await run({ root, tasks: ['test'], env: env({ FAIL_TEST: '1' }), concurrency: 1 });
    expect(s.ok).toBe(false);
    expect(s.totals.failed).toBe(1);
    expect(s.tasks.find((t) => t.status === 'failed')!.error).toMatch(/exited with code 1/);
    const again = await run({ root, tasks: ['test'], env: env({ FAIL_TEST: '1' }), concurrency: 1 });
    expect(again.totals.failed).toBe(1); // re-executed, not replayed from cache
  });

  it('--continue keeps independent work going', async () => {
    await writeFile(
      path.join(root, 'packages/utils/package.json'),
      JSON.stringify({ name: '@demo/utils', scripts: { build: 'node -e "process.exit(2)"' } }),
    );
    const s = await run({ root, tasks: ['build'], env: env(), failFast: false });
    expect(statuses(s)).toEqual({
      '@demo/utils#build': 'failed',
      '@demo/api#build': 'skipped',
      '@demo/web#build': 'skipped',
    });
  });

  it('dry-run predicts hits without executing', async () => {
    const before = await run({ root, tasks: ['build'], env: env(), dryRun: true });
    expect(before.tasks.every((t) => t.status === 'would-run')).toBe(true);
    expect(await executions(root)).toHaveLength(0);
    await run({ root, tasks: ['build'], env: env() });
    const after = await run({ root, tasks: ['build'], env: env(), dryRun: true });
    expect(after.tasks.every((t) => t.status === 'would-hit')).toBe(true);
  });

  it('--force bypasses cache reads', async () => {
    await run({ root, tasks: ['build'], env: env() });
    const s = await run({ root, tasks: ['build'], env: env(), force: true });
    expect(s.totals.executed).toBe(3);
  });

  it('why() reports what changed since the last run', async () => {
    await run({ root, tasks: ['build'], env: env() });
    expect((await why(root, '@demo/web#build', env())).changes).toEqual([]);
    await writeFile(path.join(root, 'apps/web/src/extra.txt'), 'x');
    const w = await why(root, '@demo/web#build', env());
    expect(w.changes!.map((c) => `${c.kind}:${c.key}`)).toEqual(['input-added:src/extra.txt']);
  });

  it('--affected runs only packages changed since a git ref', async () => {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    await writeFile(path.join(root, 'apps/api/src/server.txt'), 'api-v2');
    const s = await run({ root, tasks: ['build'], env: env(), affectedSince: 'main' });
    // api changed; utils is pulled in as a dependency of api#build, web is untouched.
    expect(Object.keys(statuses(s)).sort()).toEqual(['@demo/api#build', '@demo/utils#build']);
  });
});

describe('remote cache end-to-end', () => {
  let server: http.Server;
  let url: string;
  let blobDir: string;
  const TOKEN = 'ci-token-123';

  beforeAll(async () => {
    blobDir = await tmpDir('tsm-blobs-');
    server = createServer({
      store: new MemoryStore(),
      blobs: new BlobStore(blobDir),
      tokens: parseTokens(`acme:${TOKEN}:rw`),
      teamQuotaBytes: 1e9,
      maxArtifactBytes: 1e8,
      requireSignature: true,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await cleanup(blobDir);
  });

  it('a fresh clone gets remote hits with outputs restored', async () => {
    const remote = { url, token: TOKEN, signingKey: 'shared-hmac-key' };
    const a = await run({ root, tasks: ['build'], env: env(), remote });
    expect(a.totals.executed).toBe(3);

    const clone = await copyRepo(root);
    try {
      const b = await run({ root: clone, tasks: ['build'], env: { ...env(), REPO_ROOT: clone }, remote });
      expect(b.tasks.every((t) => t.status === 'hit-remote')).toBe(true);
      expect(await readFile(path.join(clone, 'apps/web/dist/out.txt'), 'utf8')).toBe('@demo/web::web-v1');
      expect(await executions(clone)).toHaveLength(0);

      // A client with the wrong signing key refuses the artifacts and rebuilds.
      const clone2 = await copyRepo(root);
      const c = await run({
        root: clone2,
        tasks: ['build'],
        env: { ...env(), REPO_ROOT: clone2 },
        remote: { ...remote, signingKey: 'attacker-key' },
      });
      expect(c.totals.executed).toBe(3);
      await cleanup(clone2);

      const stats = (await (
        await fetch(`${url}/v1/stats`, { headers: { authorization: `Bearer ${TOKEN}` } })
      ).json()) as {
        recentRuns: unknown[];
        uploads: number;
      };
      expect(stats.recentRuns.length).toBeGreaterThanOrEqual(2);
      expect(stats.uploads).toBe(3);
    } finally {
      await cleanup(clone);
    }
  });

  it('a dead remote degrades to local-only without failing the build', async () => {
    const s = await run({
      root,
      tasks: ['build'],
      env: env(),
      remote: { url: 'http://127.0.0.1:1', token: TOKEN },
    });
    expect(s.ok).toBe(true);
    expect(s.totals.executed).toBe(3);
  });
});

describe('cli', () => {
  const capture = () => {
    let text = '';
    const stream = { write: (s: string) => ((text += s), true) } as unknown as NodeJS.WritableStream;
    return { stream, text: () => text };
  };

  it('runs, prints a summary and exits 0', async () => {
    process.env.REPO_ROOT = root;
    const out = capture();
    expect(await main(['run', 'build', '--root', root], out.stream as never, out.stream as never)).toBe(0);
    expect(out.text()).toMatch(/Tasks: 3\s+executed: 3/);
    const out2 = capture();
    await main(['run', 'build', '--root', root, '--json'], out2.stream as never, capture().stream as never);
    expect((JSON.parse(out2.text()) as RunSummary).totals.cached).toBe(3);
  });

  it('prints graphs, hashes and cache stats', async () => {
    const out = capture();
    await main(['graph', 'build', '--root', root], out.stream as never);
    expect(out.text()).toContain('_demo_utils_build --> _demo_web_build');
    const h = capture();
    await main(['hash', 'build', '--root', root], h.stream as never);
    expect(h.text().trim().split('\n')).toHaveLength(3);
    const c = capture();
    await main(['cache', 'stats', '--root', root], c.stream as never);
    expect(c.text()).toMatch(/entries: \d+/);
  });

  it('rejects bad arguments', async () => {
    await expect(main(['run', '--root', root])).rejects.toThrow(/at least one task/);
    await expect(main(['run', 'build', '-c', '0', '--root', root])).rejects.toThrow(/concurrency/);
    const err = capture();
    expect(await main(['bogus'], capture().stream as never, err.stream as never)).toBe(1);
  });
});
