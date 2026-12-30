import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import { BlobStore } from '../../src/server/blobs.js';
import { createServer, parseTokens } from '../../src/server/app.js';
import { MemoryStore, PgStore, type MetaStore } from '../../src/server/store.js';
import { sha256 } from '../../src/core/files.js';
import { cleanup, tmpDir } from '../helpers.js';

const DATABASE_URL = process.env.DATABASE_URL;

const stores: Array<[string, () => Promise<MetaStore>]> = [['memory', async () => new MemoryStore()]];
if (DATABASE_URL) {
  stores.push([
    'postgres',
    async () => {
      const s = new PgStore(DATABASE_URL);
      await s.init();
      await s.pool.query('TRUNCATE tsm_artifacts, tsm_counters, tsm_runs');
      return s;
    },
  ]);
}

describe('parseTokens', () => {
  it('parses grants and rejects weak or malformed ones', () => {
    expect(parseTokens('acme:abcdefgh, acme:ro-token-1:ro')).toEqual([
      { team: 'acme', token: 'abcdefgh', access: 'rw' },
      { team: 'acme', token: 'ro-token-1', access: 'ro' },
    ]);
    expect(() => parseTokens('acme:short')).toThrow(/token >= 8/);
    expect(() => parseTokens('acme:abcdefgh:admin')).toThrow();
  });
});

describe.each(stores)('cache server (%s store)', (_name, makeStore) => {
  let server: http.Server;
  let base: string;
  let store: MetaStore;
  let dataDir: string;
  const RW = 'acme-rw-token';
  const RO = 'acme-ro-token';
  const OTHER = 'globex-rw-token';

  beforeAll(async () => {
    store = await makeStore();
    dataDir = await tmpDir('tsm-blobs-');
    server = createServer({
      store,
      blobs: new BlobStore(dataDir),
      tokens: parseTokens(`acme:${RW}:rw,acme:${RO}:ro,globex:${OTHER}:rw`),
      teamQuotaBytes: 10_000,
      maxArtifactBytes: 6_000,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await store.close();
    await cleanup(dataDir);
  });

  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  const put = (hash: string, body: Buffer, token = RW, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/artifacts/${hash}`, { method: 'PUT', headers: { ...auth(token), ...headers }, body });
  const get = (hash: string, token = RW) => fetch(`${base}/v1/artifacts/${hash}`, { headers: auth(token) });

  it('serves health and dashboard without auth', async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const dash = await fetch(`${base}/`);
    expect(dash.headers.get('content-type')).toMatch(/text\/html/);
    expect(await dash.text()).toContain('tasksmith remote cache');
  });

  it('requires a valid bearer token', async () => {
    const h = sha256('x');
    expect((await fetch(`${base}/v1/artifacts/${h}`)).status).toBe(401);
    expect((await get(h, 'wrong-token-123')).status).toBe(401);
  });

  it('validates the artifact id', async () => {
    expect((await get('not-a-hash')).status).toBe(400);
    expect((await get('../../etc/passwd')).status).toBe(404);
  });

  it('stores and serves artifacts with their signature', async () => {
    const h = sha256('art-1');
    const body = Buffer.from('payload-1');
    const sig = sha256('pretend-hmac');
    const res = await put(h, body, RW, { 'x-tsm-signature': sig });
    expect(res.status).toBe(201);
    const g = await get(h);
    expect(g.status).toBe(200);
    expect(g.headers.get('x-tsm-signature')).toBe(sig);
    expect(Buffer.from(await g.arrayBuffer()).toString()).toBe('payload-1');
    const head = await fetch(`${base}/v1/artifacts/${h}`, { method: 'HEAD', headers: auth(RW) });
    expect(head.status).toBe(200);
  });

  it('is write-once: a second upload cannot replace an artifact', async () => {
    const h = sha256('art-2');
    expect((await put(h, Buffer.from('original'))).status).toBe(201);
    const again = await put(h, Buffer.from('poisoned'));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: 'exists' });
    expect(await (await get(h)).text()).toBe('original');
  });

  it('read-only tokens can download but not upload', async () => {
    const h = sha256('art-3');
    expect((await put(h, Buffer.from('x'), RO)).status).toBe(403);
    await put(h, Buffer.from('x'), RW);
    expect((await get(h, RO)).status).toBe(200);
  });

  it('isolates teams', async () => {
    const h = sha256('art-4');
    await put(h, Buffer.from('acme-only'));
    expect((await get(h, OTHER)).status).toBe(404);
  });

  it('rejects oversized artifacts and malformed signatures', async () => {
    expect((await put(sha256('big'), Buffer.alloc(7_000))).status).toBe(413);
    expect((await put(sha256('sig'), Buffer.from('x'), RW, { 'x-tsm-signature': 'zz' })).status).toBe(400);
    expect((await get(sha256('big'))).status).toBe(404);
  });

  it('evicts least-recently-used artifacts beyond the team quota', async () => {
    const team = 'globex';
    const hs = ['e1', 'e2', 'e3'].map((s) => sha256(s));
    for (const h of hs) expect((await put(h, Buffer.alloc(4_000, 1), OTHER)).status).toBe(201);
    // 12k > 10k quota: the LRU (e1) went when e3 arrived.
    expect((await get(hs[0]!, OTHER)).status).toBe(404);
    expect((await get(hs[1]!, OTHER)).status).toBe(200); // touch e2 -> now e3 is LRU
    const r = await put(sha256('e4'), Buffer.alloc(4_000, 1), OTHER);
    expect(((await r.json()) as { evicted: number }).evicted).toBe(1);
    expect((await get(hs[2]!, OTHER)).status).toBe(404);
    expect((await get(hs[1]!, OTHER)).status).toBe(200);
    expect(await store.usage(team)).toBeLessThanOrEqual(10_000);
  });

  it('records runs (idempotently) and reports stats', async () => {
    const run = {
      runId: randomUUID(),
      startedAt: new Date().toISOString(),
      durationMs: 1500,
      totals: { tasks: 4, executed: 1, cached: 3, failed: 0, savedMs: 9000 },
    };
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${base}/v1/runs`, {
        method: 'POST',
        headers: { ...auth(RW), 'content-type': 'application/json' },
        body: JSON.stringify(run),
      });
      expect(r.status).toBe(202);
    }
    const bad = await fetch(`${base}/v1/runs`, { method: 'POST', headers: auth(RW), body: '{"runId":"x"}' });
    expect(bad.status).toBe(400);
    const stats = (await (await fetch(`${base}/v1/stats`, { headers: auth(RW) })).json()) as {
      team: string;
      hits: number;
      misses: number;
      hitRate: number;
      savedMs: number;
      recentRuns: unknown[];
      artifacts: number;
    };
    expect(stats.team).toBe('acme');
    expect(stats.recentRuns).toHaveLength(1);
    expect(stats.savedMs).toBe(9000);
    expect(stats.hits).toBeGreaterThan(0);
    expect(stats.misses).toBeGreaterThan(0);
    expect(stats.hitRate).toBeGreaterThan(0);
    expect(stats.artifacts).toBeGreaterThan(0);
  });

  it('returns 405/404 for unknown routes', async () => {
    expect((await fetch(`${base}/v1/artifacts/${sha256('m')}`, { method: 'DELETE', headers: auth(RW) })).status).toBe(
      405,
    );
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});

describe.runIf(DATABASE_URL)('PgStore concurrency', () => {
  it('only one concurrent uploader wins a write-once race', async () => {
    const s = new PgStore(DATABASE_URL!);
    await s.init();
    const h = sha256(`race-${randomUUID()}`);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => s.insert({ team: 'race', hash: h, size: 1, signature: null })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    await s.close();
  });

  it('team eviction lock is exclusive across connections', async () => {
    const a = new PgStore(DATABASE_URL!);
    const b = new PgStore(DATABASE_URL!);
    let inner: unknown = 'unset';
    const outer = await a.withTeamLock('lock-team', async () => {
      inner = await b.withTeamLock('lock-team', async () => 'acquired');
      return 'outer';
    });
    expect(outer).toBe('outer');
    expect(inner).toBeNull();
    expect(await b.withTeamLock('lock-team', async () => 'free')).toBe('free');
    await Promise.all([a.close(), b.close()]);
  });
});
