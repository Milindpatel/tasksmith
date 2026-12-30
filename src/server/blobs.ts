import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

export class PayloadTooLargeError extends Error {
  override name = 'PayloadTooLargeError';
}

export interface StagedBlob {
  tmp: string;
  size: number;
}

/**
 * Filesystem blob store. Uploads stream to a temp file (never buffered whole in
 * memory). The temp file is only renamed into place after the metadata row wins
 * the write-once insert, so readers never see a partial artifact and a racing
 * second upload can never replace the first.
 */
export class BlobStore {
  constructor(readonly dir: string) {}

  private file(team: string, hash: string): string {
    return path.join(this.dir, encodeURIComponent(team), hash.slice(0, 2), hash);
  }

  async stage(body: Readable, maxBytes: number): Promise<StagedBlob> {
    const tmpDir = path.join(this.dir, '.staging');
    await mkdir(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, randomUUID());
    let size = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(tmp);
        body.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            body.unpipe(out);
            out.destroy();
            reject(new PayloadTooLargeError(`artifact exceeds ${maxBytes} bytes`));
          }
        });
        body.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        body.pipe(out);
      });
      return { tmp, size };
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async commit(staged: StagedBlob, team: string, hash: string): Promise<void> {
    const dest = this.file(team, hash);
    await mkdir(path.dirname(dest), { recursive: true });
    await rename(staged.tmp, dest);
  }

  async discard(staged: StagedBlob): Promise<void> {
    await rm(staged.tmp, { force: true });
  }

  async open(team: string, hash: string): Promise<{ stream: Readable; size: number } | null> {
    const f = this.file(team, hash);
    try {
      const st = await stat(f);
      return { stream: createReadStream(f), size: st.size };
    } catch {
      return null;
    }
  }

  async delete(team: string, hash: string): Promise<void> {
    await rm(this.file(team, hash), { force: true });
  }
}
