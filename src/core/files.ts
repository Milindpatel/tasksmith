import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import picomatch from 'picomatch';

/** Directories never considered as task inputs or outputs. */
export const ALWAYS_IGNORED = new Set(['node_modules', '.git', '.tasksmith']);

/** Normalise to forward-slash relative paths so hashes match across OSes. */
export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export interface GlobOptions {
  /** Patterns prefixed with "!" exclude. */
  patterns: string[];
  /** Extra directory names to skip entirely while walking. */
  ignoreDirs?: Iterable<string>;
}

export function compileGlobs(patterns: string[]): (rel: string) => boolean {
  const include = patterns.filter((p) => !p.startsWith('!'));
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  const inc = include.length ? picomatch(include, { dot: true }) : () => false;
  const exc = exclude.length ? picomatch(exclude, { dot: true }) : () => false;
  return (rel) => inc(rel) && !exc(rel);
}

/**
 * Walk `dir` and return sorted posix paths (relative to `dir`) matching the patterns.
 * Sorting makes the result — and therefore every hash derived from it — deterministic.
 */
export async function globFiles(dir: string, opts: GlobOptions): Promise<string[]> {
  const match = compileGlobs(opts.patterns);
  const ignore = new Set([...ALWAYS_IGNORED, ...(opts.ignoreDirs ?? [])]);
  const out: string[] = [];
  async function walk(abs: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (ignore.has(e.name)) continue;
        await walk(path.join(abs, e.name), childRel);
      } else if (e.isFile() && match(childRel)) {
        out.push(childRel);
      }
    }
  }
  await walk(dir, '');
  return out.sort();
}

export async function sha256File(file: string): Promise<string> {
  return sha256(await readFile(file));
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Memoises file hashes within a single run. Many tasks in the same package share
 * inputs (build/test/lint all read src/**), so each file is read at most once.
 */
export class FileHasher {
  private memo = new Map<string, Promise<string>>();
  hash(absPath: string): Promise<string> {
    let p = this.memo.get(absPath);
    if (!p) {
      p = sha256File(absPath);
      this.memo.set(absPath, p);
    }
    return p;
  }
  get size(): number {
    return this.memo.size;
  }
}
