import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError, loadConfig, mergeTaskDef, parseConfig, taskDefSchema } from '../../src/core/config.js';
import { applyFilters, affectedPackages } from '../../src/core/affected.js';
import { buildTaskGraph, GraphError, renderGraph, topoSort } from '../../src/core/taskGraph.js';
import { loadWorkspace, packagesForFiles, type Workspace } from '../../src/core/workspace.js';
import { cleanup, makeFixtureRepo, tmpDir, writeTree } from '../helpers.js';

let root: string;
let ws: Workspace;

beforeAll(async () => {
  root = await makeFixtureRepo();
  ws = await loadWorkspace(root, await loadConfig(root));
});
afterAll(() => cleanup(root));

describe('config', () => {
  it('applies defaults', () => {
    const c = parseConfig({ workspaces: ['packages/*'], tasks: { build: {} } });
    expect(c.tasks.build).toEqual({ dependsOn: [], inputs: ['**/*'], outputs: [], env: [], cache: true });
    expect(c.cacheDir).toBe('.tasksmith/cache');
  });

  it('reports every invalid field with its path', () => {
    expect(() =>
      parseConfig({ workspaces: [], tasks: { build: { env: ['bad-name'], dependsOn: ['#x'] }, extra: 1 } }),
    ).toThrowError(ConfigError);
    try {
      parseConfig({ workspaces: [], tasks: { build: { env: ['bad-name'] } } });
    } catch (e) {
      expect((e as Error).message).toMatch(/workspaces/);
      expect((e as Error).message).toMatch(/tasks\.build\.env\.0/);
    }
  });

  it('rejects unknown keys (typos should not be silently ignored)', () => {
    expect(() => parseConfig({ workspaces: ['a'], tasks: { build: { output: ['dist/**'] } } })).toThrow(
      /Unrecognized key/i,
    );
  });

  it('merges package overrides field by field', () => {
    const base = taskDefSchema.parse({ outputs: ['dist/**'], env: ['A'] });
    expect(mergeTaskDef(base, { outputs: ['build/**'] })).toEqual({ ...base, outputs: ['build/**'] });
  });

  it('gives a clear error for a missing or malformed config', async () => {
    const d = await tmpDir();
    await expect(loadConfig(d)).rejects.toThrow(/No tasksmith.json/);
    await writeFile(path.join(d, 'tasksmith.json'), '{nope');
    await expect(loadConfig(d)).rejects.toThrow(/not valid JSON/);
    await cleanup(d);
  });
});

describe('workspace', () => {
  it('discovers packages and their workspace dependencies only', () => {
    expect([...ws.packages.keys()].sort()).toEqual(['@demo/api', '@demo/types', '@demo/utils', '@demo/web']);
    expect(ws.packages.get('@demo/web')!.workspaceDeps).toEqual(['@demo/types']); // react ignored
    expect(ws.packages.get('@demo/api')!.workspaceDeps).toEqual(['@demo/utils']); // devDependencies count
    expect(ws.packages.get('@demo/web')!.relDir).toBe('apps/web');
  });

  it('rejects duplicate package names', async () => {
    const d = await tmpDir();
    await writeTree(d, {
      'tasksmith.json': JSON.stringify({ workspaces: ['p/*'], tasks: { build: {} } }),
      'p/a/package.json': '{"name":"x"}',
      'p/b/package.json': '{"name":"x"}',
    });
    await expect(loadWorkspace(d, await loadConfig(d))).rejects.toThrow(/Duplicate package name "x"/);
    await cleanup(d);
  });

  it('maps changed files to the owning package', () => {
    expect([...packagesForFiles(ws, ['apps/web/src/app.txt', 'README.md', 'packages/utils/x'])].sort()).toEqual([
      '@demo/utils',
      '@demo/web',
    ]);
  });

  it('computes affected packages through reverse dependencies', () => {
    const r = affectedPackages(ws, ['packages/utils/src/index.txt']);
    expect([...r.affected].sort()).toEqual(['@demo/api', '@demo/types', '@demo/utils', '@demo/web']);
    expect(affectedPackages(ws, ['apps/web/src/app.txt']).affected).toEqual(new Set(['@demo/web']));
    expect(affectedPackages(ws, ['tsconfig.base.json']).global).toBe(true);
  });

  it('supports filter syntax', () => {
    expect(applyFilters(ws, ['@demo/web'])).toEqual(new Set(['@demo/web']));
    expect(applyFilters(ws, ['@demo/web...'])).toEqual(new Set(['@demo/web', '@demo/types', '@demo/utils']));
    expect(applyFilters(ws, ['...@demo/utils']).size).toBe(4);
    expect(applyFilters(ws, ['@demo/a*'])).toEqual(new Set(['@demo/api']));
    expect(() => applyFilters(ws, ['nope'])).toThrow(/matched no packages/);
  });
});

describe('task graph', () => {
  it('expands ^build through script-less packages', () => {
    const g = buildTaskGraph(ws, { tasks: ['build'], packages: ['@demo/web'] });
    expect([...g.nodes.keys()].sort()).toEqual(['@demo/utils#build', '@demo/web#build']);
    expect(g.nodes.get('@demo/web#build')!.deps).toEqual(['@demo/utils#build']);
    expect(g.order.indexOf('@demo/utils#build')).toBeLessThan(g.order.indexOf('@demo/web#build'));
  });

  it('wires same-package dependencies (test -> build)', () => {
    const g = buildTaskGraph(ws, { tasks: ['test'] });
    expect(g.nodes.get('@demo/web#test')!.deps).toEqual(['@demo/web#build']);
    expect(g.nodes.has('@demo/api#test')).toBe(false); // no script
    expect(g.nodes.has('@demo/web#build')).toBe(true); // pulled in
  });

  it('throws for undefined tasks and unknown packages', () => {
    expect(() => buildTaskGraph(ws, { tasks: ['deploy'] })).toThrow(GraphError);
    expect(() => buildTaskGraph(ws, { tasks: ['build'], packages: ['ghost'] })).toThrow(/Unknown package/);
  });

  it('detects cycles and reports the path', () => {
    const nodes = new Map([
      ['a', { deps: ['b'] }],
      ['b', { deps: ['c'] }],
      ['c', { deps: ['a'] }],
    ]);
    expect(() => topoSort(nodes)).toThrow('Task cycle detected: a -> b -> c -> a');
  });

  it('detects cycles created by explicit pkg#task references', async () => {
    const d = await tmpDir();
    await writeTree(d, {
      'tasksmith.json': JSON.stringify({
        workspaces: ['p/*'],
        tasks: { build: { dependsOn: ['^build'] }, gen: { dependsOn: ['b#build'] } },
      }),
      'p/a/package.json': JSON.stringify({ name: 'a', scripts: { build: 'x' } }),
      'p/b/package.json': JSON.stringify({
        name: 'b',
        dependencies: { a: '*' },
        scripts: { build: 'x' },
        tasksmith: { tasks: { build: { dependsOn: ['^build', 'a#gen'] } } },
      }),
    });
    await writeTree(d, {
      'p/a/package.json': JSON.stringify({ name: 'a', scripts: { build: 'x', gen: 'y' } }),
    });
    const w = await loadWorkspace(d, await loadConfig(d));
    expect(() => buildTaskGraph(w, { tasks: ['build'] })).toThrow(/cycle/);
    await cleanup(d);
  });

  it('renders mermaid and dot', () => {
    const g = buildTaskGraph(ws, { tasks: ['build'], packages: ['@demo/web'] });
    const m = renderGraph(g, 'mermaid');
    expect(m).toContain('graph LR');
    expect(m).toContain('_demo_utils_build --> _demo_web_build');
    expect(renderGraph(g, 'dot')).toContain('"@demo/utils#build" -> "@demo/web#build";');
  });
});
