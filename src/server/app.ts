import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BlobStore, PayloadTooLargeError } from './blobs.js';
import { DASHBOARD_HTML } from './dashboard.js';
import type { MetaStore } from './store.js';

export interface TokenGrant {
  team: string;
  token: string;
  access: 'rw' | 'ro';
}

/** "team:token[:rw|ro],team2:token2" -> grants. Read-only tokens are for untrusted (fork PR) CI. */
export function parseTokens(spec: string): TokenGrant[] {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [team, token, access = 'rw'] = entry.split(':');
      if (!team || !token || token.length < 8 || (access !== 'rw' && access !== 'ro')) {
        throw new Error(
          `invalid token entry "${entry.replace(/:.*/, ':***')}" (want team:token[:rw|ro], token >= 8 chars)`,
        );
      }
      return { team, token, access };
    });
}

export interface ServerOptions {
  store: MetaStore;
  blobs: BlobStore;
  tokens: TokenGrant[];
  /** Per-team storage budget; least-recently-used artifacts are evicted beyond it. */
  teamQuotaBytes: number;
  maxArtifactBytes: number;
  /** Reject unsigned uploads (recommended when clients share a signing key). */
  requireSignature?: boolean;
}

const HASH_RE = /^[a-f0-9]{64}$/;
const SIG_RE = /^[a-f0-9]{64}$/;

const runSchema = z.object({
  runId: z.string().uuid(),
  startedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
  totals: z.object({
    tasks: z.number().int().nonnegative(),
    executed: z.number().int().nonnegative(),
    cached: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    savedMs: z.number().nonnegative(),
  }),
});

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

async function readJson(req: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function createServer(opts: ServerOptions): http.Server {
  const { store, blobs } = opts;

  const authenticate = (req: http.IncomingMessage): TokenGrant => {
    const h = req.headers.authorization ?? '';
    const m = /^Bearer (.+)$/.exec(h);
    if (!m) throw new HttpError(401, 'missing bearer token');
    // Compare against every grant (no early exit) to keep timing independent of which matched.
    let found: TokenGrant | undefined;
    for (const g of opts.tokens) if (safeEqual(g.token, m[1]!)) found = g;
    if (!found) throw new HttpError(401, 'invalid token');
    return found;
  };

  const evict = async (team: string) =>
    store.withTeamLock(team, async () => {
      let usage = await store.usage(team);
      let evicted = 0;
      while (usage > opts.teamQuotaBytes) {
        const batch = await store.lru(team, 50);
        if (!batch.length) break;
        for (const a of batch) {
          if (usage <= opts.teamQuotaBytes) break;
          await store.delete(team, a.hash);
          await blobs.delete(team, a.hash);
          usage -= a.size;
          evicted++;
        }
      }
      return evicted;
    });

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (url.pathname === '/' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(DASHBOARD_HTML);
    }

    const art = /^\/v1\/artifacts\/([^/]+)$/.exec(url.pathname);
    if (art) {
      const grant = authenticate(req);
      const hash = art[1]!;
      if (!HASH_RE.test(hash)) throw new HttpError(400, 'artifact id must be a sha256 hex digest');

      if (method === 'GET' || method === 'HEAD') {
        const rec = await store.get(grant.team, hash);
        const blob = rec ? await blobs.open(grant.team, hash) : null;
        if (!rec || !blob) {
          await store.countLookup(grant.team, false);
          return send(res, 404, { error: 'not found' });
        }
        await Promise.all([store.touch(grant.team, hash), store.countLookup(grant.team, true)]);
        const headers: Record<string, string> = {
          'content-type': 'application/octet-stream',
          'content-length': String(blob.size),
          'cache-control': 'private, max-age=31536000, immutable',
        };
        if (rec.signature) headers['x-tsm-signature'] = rec.signature;
        res.writeHead(200, headers);
        if (method === 'HEAD') {
          blob.stream.destroy();
          return res.end();
        }
        blob.stream.pipe(res);
        return;
      }

      if (method === 'PUT') {
        if (grant.access !== 'rw') throw new HttpError(403, 'token is read-only');
        const sig = req.headers['x-tsm-signature'];
        const signature = typeof sig === 'string' ? sig : null;
        if (signature && !SIG_RE.test(signature)) throw new HttpError(400, 'malformed x-tsm-signature');
        if (opts.requireSignature && !signature) throw new HttpError(400, 'signed uploads required');
        const declared = Number(req.headers['content-length'] ?? NaN);
        if (Number.isFinite(declared) && declared > opts.maxArtifactBytes) {
          throw new HttpError(413, `artifact exceeds ${opts.maxArtifactBytes} bytes`);
        }
        // Content-addressed + write-once: an existing artifact is never replaced (anti-poisoning).
        if (await store.get(grant.team, hash)) {
          req.resume();
          return send(res, 200, { status: 'exists' });
        }
        let staged;
        try {
          staged = await blobs.stage(req, opts.maxArtifactBytes);
        } catch (e) {
          if (e instanceof PayloadTooLargeError) throw new HttpError(413, e.message);
          throw e;
        }
        const inserted = await store.insert({ team: grant.team, hash, size: staged.size, signature });
        if (!inserted) {
          await blobs.discard(staged);
          return send(res, 200, { status: 'exists' });
        }
        await blobs.commit(staged, grant.team, hash);
        const evicted = (await evict(grant.team)) ?? 0;
        return send(res, 201, { status: 'stored', size: staged.size, evicted });
      }
      throw new HttpError(405, 'method not allowed');
    }

    if (url.pathname === '/v1/runs' && method === 'POST') {
      const grant = authenticate(req);
      const parsed = runSchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, `invalid run summary: ${parsed.error.issues[0]?.message}`);
      const r = parsed.data;
      await store.recordRun({
        runId: r.runId,
        team: grant.team,
        startedAt: r.startedAt,
        durationMs: r.durationMs,
        tasks: r.totals.tasks,
        executed: r.totals.executed,
        cached: r.totals.cached,
        failed: r.totals.failed,
        savedMs: Math.round(r.totals.savedMs),
      });
      return send(res, 202, { ok: true });
    }

    if (url.pathname === '/v1/stats' && method === 'GET') {
      const grant = authenticate(req);
      return send(res, 200, { team: grant.team, quotaBytes: opts.teamQuotaBytes, ...(await store.stats(grant.team)) });
    }

    throw new HttpError(404, 'not found');
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) {
        req.resume();
        send(res, e.status, { error: e.message }, e.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      } else {
        console.error('[tsm-cache-server]', e);
        send(res, 500, { error: 'internal error' });
      }
    });
  });
}
