import { mkdir, readFile, stat, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * A tiny, dependency-free archive format for task outputs:
 *
 *   magic "TSMA" | u8 version | u32 entryCount
 *   per entry: u16 pathLen | path (utf8, posix, relative) | u32 mode | u64 size | bytes
 *
 * The whole thing is gzipped. It exists (rather than tar) so that extraction can
 * enforce a strict safety policy in ~40 lines: no absolute paths, no "..", no
 * symlinks, bounded entry count and size.
 */
const MAGIC = Buffer.from('TSMA');
const VERSION = 1;
export const MAX_ENTRIES = 100_000;
export const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;

export class ArchiveError extends Error {
  override name = 'ArchiveError';
}

export interface ArchiveEntry {
  path: string;
  mode: number;
  data: Buffer;
}

export function assertSafeRelative(p: string): void {
  if (!p || p.includes('\0')) throw new ArchiveError(`invalid entry path ${JSON.stringify(p)}`);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\')) {
    throw new ArchiveError(`absolute or non-posix entry path rejected: ${p}`);
  }
  if (p.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new ArchiveError(`path traversal rejected: ${p}`);
  }
}

export function encodeArchive(entries: ArchiveEntry[]): Buffer {
  const parts: Buffer[] = [MAGIC, Buffer.from([VERSION])];
  const count = Buffer.alloc(4);
  count.writeUInt32BE(entries.length);
  parts.push(count);
  for (const e of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    assertSafeRelative(e.path);
    const p = Buffer.from(e.path, 'utf8');
    const header = Buffer.alloc(2 + p.length + 4 + 8);
    header.writeUInt16BE(p.length, 0);
    p.copy(header, 2);
    header.writeUInt32BE(e.mode & 0o777, 2 + p.length);
    header.writeBigUInt64BE(BigInt(e.data.length), 6 + p.length);
    parts.push(header, e.data);
  }
  return gzipSync(Buffer.concat(parts), { level: 6 });
}

export function decodeArchive(buf: Buffer): ArchiveEntry[] {
  let raw: Buffer;
  try {
    raw = gunzipSync(buf, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (e) {
    throw new ArchiveError(`corrupt archive: ${(e as Error).message}`);
  }
  if (raw.length < 9 || !raw.subarray(0, 4).equals(MAGIC)) throw new ArchiveError('bad magic');
  if (raw[4] !== VERSION) throw new ArchiveError(`unsupported archive version ${raw[4]}`);
  const n = raw.readUInt32BE(5);
  if (n > MAX_ENTRIES) throw new ArchiveError(`too many entries (${n})`);
  let off = 9;
  const need = (k: number) => {
    if (off + k > raw.length) throw new ArchiveError('truncated archive');
  };
  const out: ArchiveEntry[] = [];
  for (let i = 0; i < n; i++) {
    need(2);
    const plen = raw.readUInt16BE(off);
    off += 2;
    need(plen + 12);
    const p = raw.subarray(off, off + plen).toString('utf8');
    off += plen;
    const mode = raw.readUInt32BE(off);
    off += 4;
    const size = Number(raw.readBigUInt64BE(off));
    off += 8;
    need(size);
    assertSafeRelative(p);
    out.push({ path: p, mode, data: Buffer.from(raw.subarray(off, off + size)) });
    off += size;
  }
  if (off !== raw.length) throw new ArchiveError('trailing bytes after last entry');
  return out;
}

export async function packFiles(baseDir: string, relPaths: string[]): Promise<Buffer> {
  const entries: ArchiveEntry[] = [];
  for (const rel of relPaths) {
    const abs = path.join(baseDir, rel);
    const [data, st] = await Promise.all([readFile(abs), stat(abs)]);
    entries.push({ path: rel, mode: st.mode & 0o777, data });
  }
  return encodeArchive(entries);
}

/** Extract into `baseDir`, double-checking each resolved path stays inside it. */
export async function unpackFiles(baseDir: string, archive: Buffer): Promise<string[]> {
  const root = path.resolve(baseDir);
  const written: string[] = [];
  for (const e of decodeArchive(archive)) {
    const dest = path.resolve(root, e.path);
    if (dest !== root && !dest.startsWith(root + path.sep)) {
      throw new ArchiveError(`entry escapes destination: ${e.path}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, e.data);
    await chmod(dest, e.mode || 0o644);
    written.push(e.path);
  }
  return written;
}
