import { mkdtemp, mkdir, readFile, rm, writeFile, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

export async function tmpDir(prefix = 'tsm-'): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function cleanup(...dirs: string[]): Promise<void> {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
}

export async function copyRepo(from: string): Promise<string> {
  const to = await tmpDir('tsm-clone-');
  await cp(from, to, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}.tasksmith`) && !src.includes(`${path.sep}dist`),
  });
  await rm(path.join(to, 'executions.log'), { force: true });
  return to;
}

export async function executions(root: string): Promise<string[]> {
  try {
    return (await readFile(path.join(root, 'executions.log'), 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

const BUILD_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')).name;
fs.mkdirSync('dist', { recursive: true });
const src = fs.readdirSync('src').sort().map((f) => fs.readFileSync(path.join('src', f), 'utf8')).join('');
fs.writeFileSync('dist/out.txt', pkg + ':' + (process.env.BUILD_MODE ?? '') + ':' + src);
fs.appendFileSync(path.join(process.env.REPO_ROOT, 'executions.log'), process.env.TSM_TASK + '\\n');
console.log('built ' + pkg);
`;

const TEST_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
fs.appendFileSync(path.join(process.env.REPO_ROOT, 'executions.log'), process.env.TSM_TASK + '\\n');
if (!fs.existsSync('dist/out.txt')) { console.error('dist missing'); process.exit(3); }
if (process.env.FAIL_TEST === '1') { console.error('boom'); process.exit(1); }
console.log('tests passed');
`;

/**
 * utils (build, test) <- types (no scripts: pass-through) <- web (build, test)
 *                     <- api (build, slow)
 */
export function fixtureFiles(): Record<string, string> {
  return {
    'tasksmith.json': JSON.stringify(
      {
        workspaces: ['packages/*', 'apps/*'],
        globalInputs: ['tsconfig.base.json'],
        globalEnv: ['CI_GLOBAL'],
        tasks: {
          build: {
            dependsOn: ['^build'],
            inputs: ['src/**', 'package.json'],
            outputs: ['dist/**'],
            env: ['BUILD_MODE'],
          },
          test: { dependsOn: ['build'], inputs: ['src/**', 'test/**'], env: ['FAIL_TEST'] },
          lint: { cache: false },
        },
      },
      null,
      2,
    ),
    'tsconfig.base.json': '{}',
    'scripts/build.mjs': BUILD_SCRIPT,
    'scripts/test.mjs': TEST_SCRIPT,
    'packages/utils/package.json': JSON.stringify({
      name: '@demo/utils',
      scripts: { build: 'node ../../scripts/build.mjs', test: 'node ../../scripts/test.mjs' },
    }),
    'packages/utils/src/index.txt': 'utils-v1',
    'packages/types/package.json': JSON.stringify({
      name: '@demo/types',
      dependencies: { '@demo/utils': 'workspace:*' },
    }),
    'apps/web/package.json': JSON.stringify({
      name: '@demo/web',
      dependencies: { '@demo/types': 'workspace:*', react: '^19.0.0' },
      scripts: { build: 'node ../../scripts/build.mjs', test: 'node ../../scripts/test.mjs', lint: 'echo lint ok' },
    }),
    'apps/web/src/app.txt': 'web-v1',
    'apps/api/package.json': JSON.stringify({
      name: '@demo/api',
      devDependencies: { '@demo/utils': 'workspace:*' },
      scripts: { build: 'node ../../scripts/build.mjs' },
    }),
    'apps/api/src/server.txt': 'api-v1',
  };
}

export async function makeFixtureRepo(): Promise<string> {
  const dir = await tmpDir('tsm-repo-');
  await writeTree(dir, fixtureFiles());
  return dir;
}
