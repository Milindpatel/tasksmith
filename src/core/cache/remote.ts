import { decodeEntry, encodeEntry, IntegrityError, sign, verify, type CacheBackend, type CacheEntry } from './types.js';

export interface RemoteCacheOptions {
  url: string;
  token: string;
  /** Shared HMAC key: artifacts are signed on upload and verified on download. */
  signingKey?: string;
  timeoutMs?: number;
  /** Consecutive transport failures before the remote is disabled for the rest of the run. */
  maxFailures?: number;
  /** Read-only clients (e.g. untrusted PR builds) can download but never upload. */
  readOnly?: boolean;
  fetchImpl?: typeof fetch;
}

export interface RemoteStats {
  hits: number;
  misses: number;
  uploads: number;
  errors: number;
  integrityFailures: number;
  disabled: boolean;
}

/**
 * HTTP client for the tasksmith cache server. A remote cache must never make a
 * build *fail* — every transport error degrades to a miss, and after a few in a
 * row a circuit breaker stops talking to the server for the rest of the run so a
 * dead cache doesn't add a timeout to every task.
 */
export class RemoteCache implements CacheBackend {
  readonly name = 'remote';
  readonly stats: RemoteStats = {
    hits: 0,
    misses: 0,
    uploads: 0,
    errors: 0,
    integrityFailures: 0,
    disabled: false,
  };
  private consecutiveFailures = 0;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: RemoteCacheOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.opts.token}`, ...extra };
  }

  private async request(path: string, init: RequestInit): Promise<Response | null> {
    if (this.stats.disabled) return null;
    try {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        ...init,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
      if (res.status >= 500) throw new Error(`server error ${res.status}`);
      this.consecutiveFailures = 0;
      return res;
    } catch {
      this.stats.errors++;
      if (++this.consecutiveFailures >= (this.opts.maxFailures ?? 3)) this.stats.disabled = true;
      return null;
    }
  }

  async get(hash: string): Promise<CacheEntry | null> {
    const res = await this.request(`/v1/artifacts/${hash}`, { headers: this.headers() });
    if (!res || res.status !== 200) {
      if (res) await res.body?.cancel();
      this.stats.misses++;
      return null;
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (this.opts.signingKey && !verify(this.opts.signingKey, body, res.headers.get('x-tsm-signature'))) {
      this.stats.integrityFailures++;
      this.stats.misses++;
      return null;
    }
    try {
      const entry = decodeEntry(body, hash);
      this.stats.hits++;
      return entry;
    } catch (e) {
      if (e instanceof IntegrityError) this.stats.integrityFailures++;
      this.stats.misses++;
      return null;
    }
  }

  async put(entry: CacheEntry): Promise<void> {
    if (this.opts.readOnly) return;
    const body = encodeEntry(entry);
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
    if (this.opts.signingKey) headers['x-tsm-signature'] = sign(this.opts.signingKey, body);
    const res = await this.request(`/v1/artifacts/${entry.meta.hash}`, {
      method: 'PUT',
      headers: this.headers(headers),
      body,
    });
    if (res) {
      await res.body?.cancel();
      if (res.ok) this.stats.uploads++;
    }
  }

  /** Fire-and-forget telemetry for the dashboard. */
  async reportRun(summary: unknown): Promise<void> {
    const res = await this.request('/v1/runs', {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(summary),
    });
    await res?.body?.cancel();
  }
}

/**
 * Local first, then remote. A remote hit is written through to local so the next
 * run on this machine doesn't need the network.
 */
export class TieredCache implements CacheBackend {
  readonly name = 'tiered';
  constructor(
    private readonly local: CacheBackend,
    private readonly remote?: CacheBackend,
  ) {}

  async lookup(hash: string): Promise<{ entry: CacheEntry; source: 'local' | 'remote' } | null> {
    const l = await this.local.get(hash);
    if (l) return { entry: l, source: 'local' };
    if (!this.remote) return null;
    const r = await this.remote.get(hash);
    if (!r) return null;
    await this.local.put(r);
    return { entry: r, source: 'remote' };
  }

  async get(hash: string): Promise<CacheEntry | null> {
    return (await this.lookup(hash))?.entry ?? null;
  }

  async put(entry: CacheEntry): Promise<void> {
    await this.local.put(entry);
    if (this.remote) await this.remote.put(entry);
  }
}
