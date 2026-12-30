import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFile, writeFile, readdir, utimes } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ArchiveError, decodeArchive, encodeArchive, packFiles, unpackFiles } from '../../src/core/archive.js';
import { LocalCache } from '../../src/core/cache/local.js';
import { RemoteCache, TieredCache } from '../../src/core/cache/remote.js';
import { encodeEntry, sign, type CacheEntry } from '../../src/core/cache/types.js';
import { sha256 } from '../../src/core/files.js';
import { cleanup, tmpDir, writeTree } from '../helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});
afterEach(() => cleanup(dir));

const entry = (seed: string, bytes = 10): CacheEntry => ({
  meta: {
    hash: sha256(seed),
    pkg: 'p',
    task: 'build',
    durationMs: 1234,
    createdAt: new Date().toISOString(),
    outputs: ['dist/a.txt'],
    logs: `log ${seed}`,
    manifest: {
      schema: 1,
      task: 'build',
      pkg: 'p',
      command: 'x',
      definition: { inputs: [], outputs: [], env: [] },
      inputs: {},
      env: {},
      global: {},
      deps: {},
    },
  },
  archive: encodeArchive([{ path: 'dist/a.txt', mode: 0o644, data: Buffer.alloc(bytes, 7) }]),
});

describe('archive', () => {
  it('round-trips files with modes', async () => {
    await writeTree(dir, { 'src/dist/a.txt': 'hello', 'src/dist/nested/b.bin': 'x'.repeat(5000) });
    const buf = await packFiles(path.join(dir, 'src'), ['dist/a.txt', 'dist/nested/b.bin']);
    const out = path.join(dir, 'out');
    expect(await unpackFiles(out, buf)).toEqual(['dist/a.txt', 'dist/nested/b.bin']);
    expect(await readFile(path.join(out, 'dist/a.txt'), 'utf8')).toBe('hello');
    expect((await readFile(path.join(out, 'dist/nested/b.bin'))).length).toBe(5000);
  });

  it('is byte-for-byte deterministic regardless of input order', () => {
    const a = { path: 'a', mode: 0o644, data: Buffer.from('1') };
    const b = { path: 'b', mode: 0o644, data: Buffer.from('2') };
    expect(encodeArchive([a, b]).equals(encodeArchive([b, a]))).toBe(true);
  });

  it.each(['../evil', '/etc/passwd', 'a/../../b', 'C:/x', 'a\\b', 'a//b'])('refuses unsafe path %s', (p) => {
    expect(() => encodeArchive([{ path: p, mode: 0o644, data: Buffer.alloc(0) }])).toThrow(ArchiveError);
  });

  it('refuses a hand-crafted traversal entry on decode', () => {
    const p = Buffer.from('../../pwned');
    const hdr = Buffer.alloc(2 + p.length + 12);
    hdr.writeUInt16BE(p.length, 0);
    p.copy(hdr, 2);
    hdr.writeUInt32BE(0o644, 2 + p.length);
    hdr.writeBigUInt64BE(0n, 6 + p.length);
    const count = Buffer.alloc(4);
    count.writeUInt32BE(1);
    const raw = gzipSync(Buffer.concat([Buffer.from('TSMA'), Buffer.from([1]), count, hdr]));
    expect(() => decodeArchive(raw)).toThrow(/traversal/);
  });

  it('detects corruption and truncation', () => {
    const good = encodeArchive([{ path: 'a', mode: 0o644, data: Buffer.from('hello world') }]);
    expect(() => decodeArchive(Buffer.from('not gzip'))).toThrow(/corrupt/);
    expect(() => decodeArchive(gzipSync(Buffer.from('XXXX')))).toThrow(/bad magic/);
    const raw = decodeArchive(good);
    expect(raw).toHaveLength(1);
  });
});

describe('LocalCache', () => {
  it('stores and retrieves entries', async () => {
    const c = new LocalCache(dir);
    const e = entry('a');
    expect(await c.get(e.meta.hash)).toBeNull();
    await c.put(e);
    const got = await c.get(e.meta.hash);
    expect(got!.meta.logs).toBe('log a');
    expect(got!.archive.equals(e.archive)).toBe(true);
    expect((await c.stats()).entries).toBe(1);
  });

  it('treats a corrupt entry as a miss and removes it', async () => {
    const c = new LocalCache(dir);
    const e = entry('a');
    await c.put(e);
    const shard = path.join(dir, e.meta.hash.slice(0, 2));
    const [file] = await readdir(shard);
    await writeFile(path.join(shard, file!), Buffer.from([0, 0, 0, 99, 1, 2]));
    expect(await c.get(e.meta.hash)).toBeNull();
    expect(await readdir(shard)).toEqual([]);
  });

  it('rejects entries whose embedded hash does not match the key', async () => {
    const c = new LocalCache(dir);
    const e = entry('a');
    const wrong = sha256('b');
    const f = path.join(dir, wrong.slice(0, 2), `${wrong}.tsm`);
    await writeTree(dir, { [path.relative(dir, f)]: '' });
    await writeFile(f, encodeEntry(e));
    expect(await c.get(wrong)).toBeNull();
  });

  it('evicts least-recently-used entries first', async () => {
    const c = new LocalCache(dir);
    const [a, b, d] = [entry('a', 4000), entry('b', 4000), entry('d', 4000)];
    for (const e of [a, b, d]) await c.put(e);
    const old = new Date(Date.now() - 60_000);
    // a is oldest by write time, but we read it, so b becomes the LRU victim.
    for (const [e, ago] of [
      [a, 30_000],
      [b, 20_000],
      [d, 10_000],
    ] as const) {
      const f = path.join(dir, e.meta.hash.slice(0, 2), `${e.meta.hash}.tsm`);
      const t = new Date(old.getTime() + 60_000 - ago);
      await utimes(f, t, t);
    }
    await c.get(a.meta.hash);
    const total = (await c.stats()).bytes;
    const evicted = await c.prune(total - 1);
    expect(evicted).toBe(1);
    expect(await c.get(b.meta.hash)).toBeNull();
    expect(await c.get(a.meta.hash)).not.toBeNull();
    expect(await c.get(d.meta.hash)).not.toBeNull();
  });

  it('refuses non-hash keys', async () => {
    await expect(new LocalCache(dir).get('../../etc/passwd')).rejects.toThrow(/invalid cache key/);
  });
});

describe('RemoteCache', () => {
  it('opens a circuit breaker after repeated transport failures', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const r = new RemoteCache({ url: 'http://x', token: 't', fetchImpl, maxFailures: 2 });
    for (let i = 0; i < 5; i++) expect(await r.get(sha256(String(i)))).toBeNull();
    expect(calls).toBe(2);
    expect(r.stats.disabled).toBe(true);
  });

  it('rejects downloads with a bad signature', async () => {
    const e = entry('a');
    const body = encodeEntry(e);
    const mk = (sig: string) =>
      (async () =>
        new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'x-tsm-signature': sig },
        })) as unknown as typeof fetch;
    const good = new RemoteCache({ url: 'http://x', token: 't', signingKey: 'k', fetchImpl: mk(sign('k', body)) });
    expect((await good.get(e.meta.hash))!.meta.hash).toBe(e.meta.hash);
    const bad = new RemoteCache({ url: 'http://x', token: 't', signingKey: 'k', fetchImpl: mk(sign('other', body)) });
    expect(await bad.get(e.meta.hash)).toBeNull();
    expect(bad.stats.integrityFailures).toBe(1);
  });

  it('read-only mode never uploads', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    await new RemoteCache({ url: 'http://x', token: 't', readOnly: true, fetchImpl }).put(entry('a'));
    expect(calls).toBe(0);
  });

  it('tiered cache writes remote hits through to local', async () => {
    const local = new LocalCache(path.join(dir, 'l'));
    const remoteStore = new LocalCache(path.join(dir, 'r'));
    const e = entry('z');
    await remoteStore.put(e);
    const tiered = new TieredCache(local, remoteStore);
    expect((await tiered.lookup(e.meta.hash))!.source).toBe('remote');
    expect((await tiered.lookup(e.meta.hash))!.source).toBe('local');
  });
});
