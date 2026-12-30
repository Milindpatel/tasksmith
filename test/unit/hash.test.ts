import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../../src/core/config.js';
import { canonicalJson, describeChange, diffManifests, hashGraph } from '../../src/core/hash.js';
import { buildTaskGraph } from '../../src/core/taskGraph.js';
import { loadWorkspace } from '../../src/core/workspace.js';
import { cleanup, makeFixtureRepo } from '../helpers.js';

let root: string;
beforeEach(async () => {
  root = await makeFixtureRepo();
});
afterEach(() => cleanup(root));

async function hashes(env: NodeJS.ProcessEnv = {}) {
  const ws = await loadWorkspace(root, await loadConfig(root));
  const g = buildTaskGraph(ws, { tasks: ['build', 'test'] });
  return hashGraph(ws, g, { env });
}

describe('canonicalJson', () => {
  it('is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"x":1,"y":2}]},"b":1}',
    );
  });
});

describe('hashGraph', () => {
  it('is deterministic', async () => {
    const a = await hashes();
    const b = await hashes();
    for (const [id, h] of a) expect(b.get(id)!.hash).toBe(h.hash);
  });

  it('propagates an upstream input change to every dependent (Merkle property)', async () => {
    const before = await hashes();
    await writeFile(path.join(root, 'packages/utils/src/index.txt'), 'utils-v2');
    const after = await hashes();
    for (const id of ['@demo/utils#build', '@demo/web#build', '@demo/api#build', '@demo/web#test']) {
      expect(after.get(id)!.hash, id).not.toBe(before.get(id)!.hash);
    }
  });

  it('leaves unrelated packages untouched', async () => {
    const before = await hashes();
    await writeFile(path.join(root, 'apps/web/src/app.txt'), 'web-v2');
    const after = await hashes();
    expect(after.get('@demo/utils#build')!.hash).toBe(before.get('@demo/utils#build')!.hash);
    expect(after.get('@demo/api#build')!.hash).toBe(before.get('@demo/api#build')!.hash);
    expect(after.get('@demo/web#build')!.hash).not.toBe(before.get('@demo/web#build')!.hash);
  });

  it('ignores declared outputs and files outside inputs', async () => {
    const before = await hashes();
    await mkdir(path.join(root, 'apps/web/dist'), { recursive: true });
    await writeFile(path.join(root, 'apps/web/dist/out.txt'), 'generated');
    await writeFile(path.join(root, 'apps/web/NOTES.md'), 'not an input');
    const after = await hashes();
    expect(after.get('@demo/web#build')!.hash).toBe(before.get('@demo/web#build')!.hash);
  });

  it('includes env vars by hashed value only', async () => {
    const a = await hashes({ BUILD_MODE: 'production-secret-value' });
    const b = await hashes({ BUILD_MODE: 'dev' });
    expect(a.get('@demo/utils#build')!.hash).not.toBe(b.get('@demo/utils#build')!.hash);
    expect(JSON.stringify(a.get('@demo/utils#build')!.manifest)).not.toContain('production-secret-value');
    // test doesn't declare BUILD_MODE, but depends on build, so it changes via the dep hash
    expect(a.get('@demo/web#test')!.hash).not.toBe(b.get('@demo/web#test')!.hash);
  });

  it('global inputs and global env affect every task', async () => {
    const before = await hashes();
    await writeFile(path.join(root, 'tsconfig.base.json'), '{"strict":true}');
    const after = await hashes();
    for (const [id, h] of after) expect(h.hash, id).not.toBe(before.get(id)!.hash);
    const withEnv = await hashes({ CI_GLOBAL: '1' });
    for (const [id, h] of withEnv) expect(h.hash, id).not.toBe(after.get(id)!.hash);
  });
});

describe('diffManifests', () => {
  it('explains exactly what changed', async () => {
    const before = await hashes();
    await writeFile(path.join(root, 'packages/utils/src/index.txt'), 'utils-v2');
    await writeFile(path.join(root, 'packages/utils/src/new.txt'), 'x');
    const after = await hashes({ BUILD_MODE: 'prod' });

    const utils = diffManifests(before.get('@demo/utils#build')!.manifest, after.get('@demo/utils#build')!.manifest);
    expect(utils.map((c) => `${c.kind}:${c.key}`)).toEqual([
      'input-changed:src/index.txt',
      'input-added:src/new.txt',
      'env-changed:BUILD_MODE',
    ]);
    const web = diffManifests(before.get('@demo/web#build')!.manifest, after.get('@demo/web#build')!.manifest);
    expect(web.map((c) => c.kind)).toEqual(['env-changed', 'dependency-changed']);
    expect(describeChange(web[1]!)).toMatch(/^~ upstream @demo\/utils#build/);
    expect(describeChange(utils[2]!)).toContain('unset -> set');
  });
});
