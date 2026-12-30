import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import picomatch from 'picomatch';
import { ALWAYS_IGNORED, toPosix } from './files.js';
import { ConfigError, formatZodError, packageOverrideSchema, type Config, type PackageOverride } from './config.js';

export interface WorkspacePackage {
  name: string;
  /** Absolute directory. */
  dir: string;
  /** Posix path relative to the repo root, e.g. "packages/ui". */
  relDir: string;
  scripts: Record<string, string>;
  /** Names of other workspace packages this one depends on (any dependency field). */
  workspaceDeps: string[];
  override: PackageOverride;
}

export interface Workspace {
  root: string;
  config: Config;
  packages: Map<string, WorkspacePackage>;
}

interface RawPackageJson {
  name?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  tasksmith?: unknown;
}

/** Expand workspace globs ("packages/*", "apps/**") into directories containing a package.json. */
async function findPackageDirs(root: string, patterns: string[]): Promise<string[]> {
  const isMatch = picomatch(patterns);
  const found: string[] = [];
  async function walk(abs: string, rel: string, depth: number): Promise<void> {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || ALWAYS_IGNORED.has(e.name)) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(abs, e.name);
      if (isMatch(childRel)) {
        try {
          if ((await stat(path.join(childAbs, 'package.json'))).isFile()) found.push(childAbs);
        } catch {
          /* not a package */
        }
      }
      await walk(childAbs, childRel, depth + 1);
    }
  }
  await walk(root, '', 0);
  return found.sort();
}

export async function loadWorkspace(root: string, config: Config): Promise<Workspace> {
  const dirs = await findPackageDirs(root, config.workspaces);
  const raw: Array<{ dir: string; pkg: RawPackageJson }> = [];
  for (const dir of dirs) {
    const file = path.join(dir, 'package.json');
    let pkg: RawPackageJson;
    try {
      pkg = JSON.parse(await readFile(file, 'utf8')) as RawPackageJson;
    } catch (e) {
      throw new ConfigError(`Cannot parse ${file}: ${(e as Error).message}`);
    }
    if (typeof pkg.name !== 'string' || !pkg.name) {
      throw new ConfigError(`${file} has no "name" field`);
    }
    raw.push({ dir, pkg });
  }

  const names = new Set<string>();
  for (const { dir, pkg } of raw) {
    const name = pkg.name as string;
    if (names.has(name)) throw new ConfigError(`Duplicate package name "${name}" (at ${dir})`);
    names.add(name);
  }

  const packages = new Map<string, WorkspacePackage>();
  for (const { dir, pkg } of raw) {
    const name = pkg.name as string;
    const depFields = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies];
    const deps = new Set<string>();
    for (const field of depFields) {
      for (const dep of Object.keys(field ?? {})) {
        if (names.has(dep) && dep !== name) deps.add(dep);
      }
    }
    const scripts: Record<string, string> = {};
    for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
      if (typeof v === 'string') scripts[k] = v;
    }
    const ov = packageOverrideSchema.safeParse(pkg.tasksmith ?? {});
    if (!ov.success) {
      throw new ConfigError(`Invalid "tasksmith" block in ${dir}/package.json:\n${formatZodError(ov.error)}`);
    }
    packages.set(name, {
      name,
      dir,
      relDir: toPosix(path.relative(root, dir)),
      scripts,
      workspaceDeps: [...deps].sort(),
      override: ov.data,
    });
  }
  return { root, config, packages };
}

/** Reverse adjacency: package -> packages that depend on it (directly). */
export function dependentsMap(ws: Workspace): Map<string, Set<string>> {
  const rev = new Map<string, Set<string>>();
  for (const name of ws.packages.keys()) rev.set(name, new Set());
  for (const p of ws.packages.values()) {
    for (const d of p.workspaceDeps) rev.get(d)!.add(p.name);
  }
  return rev;
}

/** Transitive closure over a relation, starting from `seeds` (seeds included). */
export function closure(seeds: Iterable<string>, next: (n: string) => Iterable<string>): Set<string> {
  const seen = new Set<string>();
  const stack = [...seeds];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const m of next(n)) if (!seen.has(m)) stack.push(m);
  }
  return seen;
}

/** Map changed repo-relative file paths to the packages that own them (deepest dir wins). */
export function packagesForFiles(ws: Workspace, files: string[]): Set<string> {
  const byDepth = [...ws.packages.values()].sort((a, b) => b.relDir.length - a.relDir.length);
  const owners = new Set<string>();
  for (const f of files) {
    const posix = toPosix(f);
    const owner = byDepth.find((p) => posix === p.relDir || posix.startsWith(`${p.relDir}/`));
    if (owner) owners.add(owner.name);
  }
  return owners;
}
