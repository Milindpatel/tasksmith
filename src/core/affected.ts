import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import picomatch from 'picomatch';
import { closure, dependentsMap, packagesForFiles, type Workspace } from './workspace.js';

const run = promisify(execFile);

export class GitError extends Error {
  override name = 'GitError';
}

/** Files changed between `base` and the working tree (committed, staged, unstaged and untracked). */
export async function changedFiles(root: string, base: string): Promise<string[]> {
  if (!/^[\w./~^@{}-]+$/.test(base)) throw new GitError(`refusing suspicious git ref "${base}"`);
  const git = async (...args: string[]) => {
    try {
      const { stdout } = await run('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
      return stdout.split('\n').filter(Boolean);
    } catch (e) {
      throw new GitError(`git ${args.join(' ')} failed: ${(e as Error).message.split('\n')[0]}`);
    }
  };
  const [mergeBase] = await git('merge-base', base, 'HEAD');
  const committed = await git('diff', '--name-only', `${mergeBase}`, '--');
  const untracked = await git('ls-files', '--others', '--exclude-standard');
  return [...new Set([...committed, ...untracked])].sort();
}

export interface AffectedResult {
  changed: string[];
  /** Packages that own a changed file. */
  direct: Set<string>;
  /** direct + everything that (transitively) depends on them. */
  affected: Set<string>;
  /** True when a global input changed, which affects every package. */
  global: boolean;
}

export function affectedPackages(ws: Workspace, changed: string[]): AffectedResult {
  const isGlobal = ws.config.globalInputs.length ? picomatch(ws.config.globalInputs, { dot: true }) : null;
  const global = !!isGlobal && changed.some((f) => isGlobal(f));
  const direct = packagesForFiles(ws, changed);
  const rev = dependentsMap(ws);
  const affected = global ? new Set(ws.packages.keys()) : closure(direct, (n) => rev.get(n) ?? []);
  return { changed, direct, affected, global };
}

/** `--filter` syntax: "name", "@scope/*" globs, "...name" (name + its dependents), "name..." (name + its deps). */
export function applyFilters(ws: Workspace, filters: string[]): Set<string> {
  const rev = dependentsMap(ws);
  const out = new Set<string>();
  for (const raw of filters) {
    let f = raw;
    const withDependents = f.startsWith('...');
    if (withDependents) f = f.slice(3);
    const withDeps = f.endsWith('...');
    if (withDeps) f = f.slice(0, -3);
    const isMatch = picomatch(f);
    const base = [...ws.packages.keys()].filter((n) => isMatch(n));
    if (base.length === 0) throw new Error(`--filter "${raw}" matched no packages`);
    let set = new Set(base);
    if (withDependents) set = closure(set, (n) => rev.get(n) ?? []);
    if (withDeps) set = closure(set, (n) => ws.packages.get(n)?.workspaceDeps ?? []);
    for (const n of set) out.add(n);
  }
  return out;
}
