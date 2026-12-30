import { spawn } from 'node:child_process';
import path from 'node:path';

export interface ExecOptions {
  cwd: string;
  command: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
  /** Cap on captured log bytes stored in the cache entry. */
  maxLogBytes?: number;
}

export interface ExecResult {
  exitCode: number;
  logs: string;
  durationMs: number;
}

export class TaskFailedError extends Error {
  override name = 'TaskFailedError';
  constructor(
    message: string,
    readonly exitCode: number,
    readonly logs: string,
  ) {
    super(message);
  }
}

/**
 * Run a package script through the shell, with the package's node_modules/.bin and
 * the repo's on PATH (what `npm run` would do). The child gets its own process group
 * so cancellation kills the whole tree, not just the shell.
 */
export function execTask(opts: ExecOptions, repoRoot: string): Promise<ExecResult> {
  const started = Date.now();
  const maxLog = opts.maxLogBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Error('aborted before start'));
      return;
    }
    const binPath = [
      path.join(opts.cwd, 'node_modules', '.bin'),
      path.join(repoRoot, 'node_modules', '.bin'),
      opts.env.PATH ?? '',
    ].join(path.delimiter);
    const child = spawn(opts.command, {
      cwd: opts.cwd,
      shell: true,
      env: { ...opts.env, PATH: binPath, FORCE_COLOR: opts.env.FORCE_COLOR ?? '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let logs = '';
    let truncated = false;
    const onData = (buf: Buffer) => {
      const s = buf.toString('utf8');
      opts.onOutput?.(s);
      if (logs.length < maxLog) logs += s;
      else truncated = true;
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const kill = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    };
    opts.signal.addEventListener('abort', kill, { once: true });

    child.on('error', (err) => {
      opts.signal.removeEventListener('abort', kill);
      reject(err);
    });
    child.on('close', (code, sig) => {
      opts.signal.removeEventListener('abort', kill);
      if (truncated) logs += '\n[tasksmith: log truncated]\n';
      const durationMs = Date.now() - started;
      const exitCode = code ?? (sig ? 128 : 1);
      if (opts.signal.aborted) {
        reject(new Error(`cancelled (${sig ?? `exit ${exitCode}`})`));
      } else if (exitCode !== 0) {
        reject(new TaskFailedError(`command exited with code ${exitCode}`, exitCode, logs));
      } else {
        resolve({ exitCode, logs, durationMs });
      }
    });
  });
}
