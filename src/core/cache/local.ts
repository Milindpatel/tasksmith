import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { decodeEntry, encodeEntry, HASH_RE, type CacheBackend, type CacheEntry } from './types.js';

export interface LocalCacheStats {
  entries: number;
  bytes: number;
}

/**
 * Content-addressed cache on the local disk. One file per entry, named by hash and
 * sharded by the first two hex chars. Writes are atomic (temp + rename) so a killed
 * process can never leave a half-written entry that later "hits". Recency for LRU
 * eviction is tracked with the file mtime, bumped on every read.
 */
export class LocalCache implements CacheBackend {
  readonly name = 'local';
  constructor(
    readonly dir: string,
    readonly maxBytes = Number.POSITIVE_INFINITY,
  ) {}

  private file(hash: string): string {
    if (!HASH_RE.test(hash)) throw new Error(`invalid cache key ${hash}`);
    return path.join(this.dir, hash.slice(0, 2), `${hash}.tsm`);
  }

  async get(hash: string): Promise<CacheEntry | null> {
    const f = this.file(hash);
    let buf: Buffer;
    try {
      buf = await readFile(f);
    } catch {
      return null;
    }
    try {
      const entry = decodeEntry(buf, hash);
      const now = new Date();
      await utimes(f, now, now).catch(() => undefined);
      return entry;
    } catch {
      // Corrupt entry: drop it and treat as a miss rather than failing the build.
      await rm(f, { force: true });
      return null;
    }
  }

  async put(entry: CacheEntry): Promise<void> {
    const f = this.file(entry.meta.hash);
    await mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${randomUUID()}.tmp`;
    await writeFile(tmp, encodeEntry(entry));
    await rename(tmp, f);
  }

  private async list(): Promise<Array<{ file: string; size: number; mtimeMs: number }>> {
    const out: Array<{ file: string; size: number; mtimeMs: number }> = [];
    let shards: string[];
    try {
      shards = await readdir(this.dir);
    } catch {
      return out;
    }
    for (const shard of shards) {
      let names: string[];
      try {
        names = await readdir(path.join(this.dir, shard));
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith('.tsm')) continue;
        const file = path.join(this.dir, shard, n);
        try {
          const st = await stat(file);
          out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          /* raced with another prune */
        }
      }
    }
    return out;
  }

  async stats(): Promise<LocalCacheStats> {
    const all = await this.list();
    return { entries: all.length, bytes: all.reduce((s, e) => s + e.size, 0) };
  }

  /** Evict least-recently-used entries until total size <= budget. Returns evicted count. */
  async prune(budget = this.maxBytes): Promise<number> {
    const all = await this.list();
    let total = all.reduce((s, e) => s + e.size, 0);
    if (total <= budget) return 0;
    all.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let evicted = 0;
    for (const e of all) {
      if (total <= budget) break;
      await rm(e.file, { force: true });
      total -= e.size;
      evicted++;
    }
    return evicted;
  }
}
