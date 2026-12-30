import { createHmac, timingSafeEqual } from 'node:crypto';
import type { HashManifest } from '../hash.js';

export interface CacheMeta {
  hash: string;
  pkg: string;
  task: string;
  durationMs: number;
  createdAt: string;
  outputs: string[];
  /** Captured stdout+stderr, replayed on a hit so cached runs look like real ones. */
  logs: string;
  manifest: HashManifest;
}

export interface CacheEntry {
  meta: CacheMeta;
  archive: Buffer;
}

export interface CacheBackend {
  readonly name: string;
  get(hash: string): Promise<CacheEntry | null>;
  put(entry: CacheEntry): Promise<void>;
}

export const HASH_RE = /^[a-f0-9]{64}$/;

export class IntegrityError extends Error {
  override name = 'IntegrityError';
}

/** Envelope: u32 metaLen | meta JSON | archive bytes. Single blob = single round trip. */
export function encodeEntry(entry: CacheEntry): Buffer {
  const meta = Buffer.from(JSON.stringify(entry.meta), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(meta.length);
  return Buffer.concat([len, meta, entry.archive]);
}

export function decodeEntry(buf: Buffer, expectedHash?: string): CacheEntry {
  if (buf.length < 4) throw new IntegrityError('cache entry truncated');
  const len = buf.readUInt32BE(0);
  if (4 + len > buf.length) throw new IntegrityError('cache entry truncated');
  let meta: CacheMeta;
  try {
    meta = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) as CacheMeta;
  } catch {
    throw new IntegrityError('cache entry metadata is not valid JSON');
  }
  if (expectedHash && meta.hash !== expectedHash) {
    throw new IntegrityError(`cache entry hash mismatch: wanted ${expectedHash}, got ${meta.hash}`);
  }
  return { meta, archive: Buffer.from(buf.subarray(4 + len)) };
}

export function sign(key: string, body: Buffer): string {
  return createHmac('sha256', key).update(body).digest('hex');
}

export function verify(key: string, body: Buffer, signature: string | null | undefined): boolean {
  if (!signature || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const expected = Buffer.from(sign(key, body), 'hex');
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
