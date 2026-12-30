import path from 'node:path';
import { FileHasher, globFiles, sha256 } from './files.js';
import type { TaskGraph, TaskNode } from './taskGraph.js';
import type { Workspace } from './workspace.js';

/** Bump when the hashing scheme changes so old cache entries can never collide. */
export const HASH_SCHEMA = 1;

/**
 * Everything that contributes to a task's identity. The hash is the sha256 of its
 * canonical JSON form; the manifest itself is stored with the cache entry so a later
 * miss can be *explained* by diffing manifests.
 */
export interface HashManifest {
  schema: number;
  task: string;
  pkg: string;
  command: string;
  definition: { inputs: string[]; outputs: string[]; env: string[] };
  inputs: Record<string, string>;
  env: Record<string, string | null>;
  global: Record<string, string>;
  deps: Record<string, string>;
}

/** JSON with sorted object keys at every level — stable across insertion orders. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function hashManifest(m: HashManifest): string {
  return sha256(canonicalJson(m));
}

/** Env values are hashed, never stored, so secrets don't leak into cache metadata. */
export function envFingerprint(names: string[], env: NodeJS.ProcessEnv): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const n of [...names].sort()) {
    const v = env[n];
    out[n] = v === undefined ? null : sha256(`${n}=${v}`).slice(0, 32);
  }
  return out;
}

export interface HashedTask {
  node: TaskNode;
  hash: string;
  manifest: HashManifest;
}

export interface HashOptions {
  env?: NodeJS.ProcessEnv;
  hasher?: FileHasher;
}

async function hashFileSet(baseDir: string, patterns: string[], hasher: FileHasher) {
  const files = await globFiles(baseDir, { patterns });
  const out: Record<string, string> = {};
  await Promise.all(
    files.map(async (f) => {
      out[f] = await hasher.hash(path.join(baseDir, f));
    }),
  );
  return out;
}

/**
 * Hash every task in topological order. A task's hash folds in the hashes of its
 * dependencies, so any upstream change invalidates everything downstream — the
 * Merkle property that makes cache hits safe.
 */
export async function hashGraph(
  ws: Workspace,
  graph: TaskGraph,
  opts: HashOptions = {},
): Promise<Map<string, HashedTask>> {
  const env = opts.env ?? process.env;
  const hasher = opts.hasher ?? new FileHasher();
  const global = await hashFileSet(ws.root, ws.config.globalInputs, hasher);
  const globalEnv = envFingerprint(ws.config.globalEnv, env);
  for (const [k, v] of Object.entries(globalEnv)) global[`env:${k}`] = v ?? 'unset';

  const result = new Map<string, HashedTask>();
  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    const pkg = ws.packages.get(node.pkg)!;
    // Declared outputs are never inputs, otherwise a build would invalidate itself.
    const inputPatterns = [...node.def.inputs, ...node.def.outputs.map((o) => `!${o}`)];
    const inputs = await hashFileSet(pkg.dir, inputPatterns, hasher);
    const deps: Record<string, string> = {};
    for (const d of node.deps) deps[d] = result.get(d)!.hash;
    const manifest: HashManifest = {
      schema: HASH_SCHEMA,
      task: node.task,
      pkg: node.pkg,
      command: node.command,
      definition: {
        inputs: node.def.inputs,
        outputs: node.def.outputs,
        env: [...node.def.env].sort(),
      },
      inputs,
      env: envFingerprint(node.def.env, env),
      global,
      deps,
    };
    result.set(id, { node, hash: hashManifest(manifest), manifest });
  }
  return result;
}

export type ChangeKind =
  | 'schema'
  | 'command'
  | 'definition'
  | 'input-added'
  | 'input-removed'
  | 'input-changed'
  | 'env-changed'
  | 'global-changed'
  | 'dependency-changed';

export interface ManifestChange {
  kind: ChangeKind;
  key: string;
  before?: string | null;
  after?: string | null;
}

function diffRecord(
  a: Record<string, string | null>,
  b: Record<string, string | null>,
  kinds: { added: ChangeKind; removed: ChangeKind; changed: ChangeKind },
): ManifestChange[] {
  const out: ManifestChange[] = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of [...keys].sort()) {
    const inA = k in a;
    const inB = k in b;
    if (inA && !inB) out.push({ kind: kinds.removed, key: k, before: a[k] });
    else if (!inA && inB) out.push({ kind: kinds.added, key: k, after: b[k] });
    else if (a[k] !== b[k]) out.push({ kind: kinds.changed, key: k, before: a[k], after: b[k] });
  }
  return out;
}

/** Explain why `next` produced a different hash than `prev` — the "why did this miss?" report. */
export function diffManifests(prev: HashManifest, next: HashManifest): ManifestChange[] {
  const changes: ManifestChange[] = [];
  if (prev.schema !== next.schema) {
    changes.push({ kind: 'schema', key: 'schema', before: String(prev.schema), after: String(next.schema) });
  }
  if (prev.command !== next.command) {
    changes.push({ kind: 'command', key: 'command', before: prev.command, after: next.command });
  }
  if (canonicalJson(prev.definition) !== canonicalJson(next.definition)) {
    changes.push({
      kind: 'definition',
      key: 'definition',
      before: canonicalJson(prev.definition),
      after: canonicalJson(next.definition),
    });
  }
  changes.push(
    ...diffRecord(prev.inputs, next.inputs, {
      added: 'input-added',
      removed: 'input-removed',
      changed: 'input-changed',
    }),
    ...diffRecord(prev.env, next.env, {
      added: 'env-changed',
      removed: 'env-changed',
      changed: 'env-changed',
    }),
    ...diffRecord(prev.global, next.global, {
      added: 'global-changed',
      removed: 'global-changed',
      changed: 'global-changed',
    }),
    ...diffRecord(prev.deps, next.deps, {
      added: 'dependency-changed',
      removed: 'dependency-changed',
      changed: 'dependency-changed',
    }),
  );
  return changes;
}

export function describeChange(c: ManifestChange): string {
  const short = (v: string | null | undefined) => (v == null ? 'unset' : v.slice(0, 10));
  switch (c.kind) {
    case 'input-added':
      return `+ input ${c.key}`;
    case 'input-removed':
      return `- input ${c.key}`;
    case 'input-changed':
      return `~ input ${c.key} (${short(c.before)} -> ${short(c.after)})`;
    case 'env-changed':
      return `~ env ${c.key} (${c.before == null ? 'unset' : 'set'} -> ${c.after == null ? 'unset' : 'set'}, value changed)`;
    case 'dependency-changed':
      return `~ upstream ${c.key} (${short(c.before)} -> ${short(c.after)})`;
    case 'global-changed':
      return `~ global ${c.key}`;
    case 'command':
      return `~ command "${c.before}" -> "${c.after}"`;
    default:
      return `~ ${c.kind} ${c.before ?? ''} -> ${c.after ?? ''}`;
  }
}
