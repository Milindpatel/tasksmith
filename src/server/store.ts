import pg from 'pg';

export interface ArtifactRecord {
  team: string;
  hash: string;
  size: number;
  /** Client-produced HMAC, stored verbatim. The server cannot forge it: it never sees the key. */
  signature: string | null;
  createdAt: Date;
  lastAccess: Date;
  hits: number;
}

export interface RunRecord {
  runId: string;
  team: string;
  startedAt: string;
  durationMs: number;
  tasks: number;
  executed: number;
  cached: number;
  failed: number;
  savedMs: number;
}

export interface TeamStats {
  artifacts: number;
  bytes: number;
  hits: number;
  misses: number;
  uploads: number;
  hitRate: number | null;
  savedMs: number;
  recentRuns: RunRecord[];
}

export interface MetaStore {
  init(): Promise<void>;
  get(team: string, hash: string): Promise<ArtifactRecord | null>;
  /** Insert if absent. Returns false when the artifact already existed (write-once). */
  insert(rec: Omit<ArtifactRecord, 'createdAt' | 'lastAccess' | 'hits'>): Promise<boolean>;
  touch(team: string, hash: string): Promise<void>;
  delete(team: string, hash: string): Promise<void>;
  usage(team: string): Promise<number>;
  /** Least recently used first. */
  lru(team: string, limit: number): Promise<ArtifactRecord[]>;
  countLookup(team: string, hit: boolean): Promise<void>;
  recordRun(run: RunRecord): Promise<void>;
  stats(team: string): Promise<TeamStats>;
  /** Run `fn` while holding a per-team mutex (eviction must not race itself). */
  withTeamLock<T>(team: string, fn: () => Promise<T>): Promise<T | null>;
  close(): Promise<void>;
}

/** In-process store for tests and zero-dependency local use. */
export class MemoryStore implements MetaStore {
  private artifacts = new Map<string, ArtifactRecord>();
  private counters = new Map<string, { hits: number; misses: number; uploads: number }>();
  private runs: RunRecord[] = [];
  private locks = new Set<string>();
  private clock = 0;
  private key = (t: string, h: string) => `${t}\0${h}`;
  /** Strictly increasing timestamps so LRU order is deterministic even within one ms. */
  private now(): Date {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock);
  }
  private counter(team: string) {
    let c = this.counters.get(team);
    if (!c) this.counters.set(team, (c = { hits: 0, misses: 0, uploads: 0 }));
    return c;
  }
  async init() {}
  async get(team: string, hash: string) {
    return this.artifacts.get(this.key(team, hash)) ?? null;
  }
  async insert(rec: Omit<ArtifactRecord, 'createdAt' | 'lastAccess' | 'hits'>) {
    const k = this.key(rec.team, rec.hash);
    if (this.artifacts.has(k)) return false;
    const now = this.now();
    this.artifacts.set(k, { ...rec, createdAt: now, lastAccess: now, hits: 0 });
    this.counter(rec.team).uploads++;
    return true;
  }
  async touch(team: string, hash: string) {
    const r = this.artifacts.get(this.key(team, hash));
    if (r) {
      r.lastAccess = this.now();
      r.hits++;
    }
  }
  async delete(team: string, hash: string) {
    this.artifacts.delete(this.key(team, hash));
  }
  async usage(team: string) {
    let s = 0;
    for (const a of this.artifacts.values()) if (a.team === team) s += a.size;
    return s;
  }
  async lru(team: string, limit: number) {
    return [...this.artifacts.values()]
      .filter((a) => a.team === team)
      .sort((a, b) => a.lastAccess.getTime() - b.lastAccess.getTime())
      .slice(0, limit);
  }
  async countLookup(team: string, hit: boolean) {
    const c = this.counter(team);
    if (hit) c.hits++;
    else c.misses++;
  }
  async recordRun(run: RunRecord) {
    if (!this.runs.some((r) => r.runId === run.runId)) this.runs.push(run);
  }
  async stats(team: string): Promise<TeamStats> {
    const mine = [...this.artifacts.values()].filter((a) => a.team === team);
    const c = this.counter(team);
    const runs = this.runs.filter((r) => r.team === team);
    return {
      artifacts: mine.length,
      bytes: mine.reduce((s, a) => s + a.size, 0),
      hits: c.hits,
      misses: c.misses,
      uploads: c.uploads,
      hitRate: c.hits + c.misses ? c.hits / (c.hits + c.misses) : null,
      savedMs: runs.reduce((s, r) => s + r.savedMs, 0),
      recentRuns: runs.slice(-20).reverse(),
    };
  }
  async withTeamLock<T>(team: string, fn: () => Promise<T>) {
    if (this.locks.has(team)) return null;
    this.locks.add(team);
    try {
      return await fn();
    } finally {
      this.locks.delete(team);
    }
  }
  async close() {}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tsm_artifacts (
  team        text        NOT NULL,
  hash        char(64)    NOT NULL,
  size        bigint      NOT NULL CHECK (size >= 0),
  signature   char(64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_access timestamptz NOT NULL DEFAULT now(),
  hits        bigint      NOT NULL DEFAULT 0,
  PRIMARY KEY (team, hash)
);
CREATE INDEX IF NOT EXISTS tsm_artifacts_lru ON tsm_artifacts (team, last_access);
CREATE TABLE IF NOT EXISTS tsm_counters (
  team    text   PRIMARY KEY,
  hits    bigint NOT NULL DEFAULT 0,
  misses  bigint NOT NULL DEFAULT 0,
  uploads bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tsm_runs (
  run_id      uuid        PRIMARY KEY,
  team        text        NOT NULL,
  started_at  timestamptz NOT NULL,
  duration_ms bigint      NOT NULL,
  tasks       int         NOT NULL,
  executed    int         NOT NULL,
  cached      int         NOT NULL,
  failed      int         NOT NULL,
  saved_ms    bigint      NOT NULL
);
CREATE INDEX IF NOT EXISTS tsm_runs_team_time ON tsm_runs (team, started_at DESC);
`;

interface ArtifactRow {
  team: string;
  hash: string;
  size: string;
  signature: string | null;
  created_at: Date;
  last_access: Date;
  hits: string;
}

const toRecord = (r: ArtifactRow): ArtifactRecord => ({
  team: r.team,
  hash: r.hash,
  size: Number(r.size),
  signature: r.signature,
  createdAt: r.created_at,
  lastAccess: r.last_access,
  hits: Number(r.hits),
});

export class PgStore implements MetaStore {
  readonly pool: pg.Pool;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 10 });
  }
  async init() {
    // Serialise concurrent replicas racing to create the schema on boot.
    const c = await this.pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock(727272)');
      await c.query(SCHEMA);
    } finally {
      await c.query('SELECT pg_advisory_unlock(727272)').catch(() => undefined);
      c.release();
    }
  }
  async get(team: string, hash: string) {
    const { rows } = await this.pool.query<ArtifactRow>('SELECT * FROM tsm_artifacts WHERE team = $1 AND hash = $2', [
      team,
      hash,
    ]);
    return rows[0] ? toRecord(rows[0]) : null;
  }
  async insert(rec: Omit<ArtifactRecord, 'createdAt' | 'lastAccess' | 'hits'>) {
    const { rowCount } = await this.pool.query(
      `INSERT INTO tsm_artifacts (team, hash, size, signature) VALUES ($1, $2, $3, $4)
       ON CONFLICT (team, hash) DO NOTHING`,
      [rec.team, rec.hash, rec.size, rec.signature],
    );
    if (rowCount) {
      await this.pool.query(
        `INSERT INTO tsm_counters (team, uploads) VALUES ($1, 1)
         ON CONFLICT (team) DO UPDATE SET uploads = tsm_counters.uploads + 1`,
        [rec.team],
      );
    }
    return (rowCount ?? 0) > 0;
  }
  async touch(team: string, hash: string) {
    await this.pool.query(
      `UPDATE tsm_artifacts SET last_access = clock_timestamp(), hits = hits + 1 WHERE team = $1 AND hash = $2`,
      [team, hash],
    );
  }
  async delete(team: string, hash: string) {
    await this.pool.query('DELETE FROM tsm_artifacts WHERE team = $1 AND hash = $2', [team, hash]);
  }
  async usage(team: string) {
    const { rows } = await this.pool.query<{ s: string | null }>(
      'SELECT sum(size) AS s FROM tsm_artifacts WHERE team = $1',
      [team],
    );
    return Number(rows[0]?.s ?? 0);
  }
  async lru(team: string, limit: number) {
    const { rows } = await this.pool.query<ArtifactRow>(
      'SELECT * FROM tsm_artifacts WHERE team = $1 ORDER BY last_access ASC, hash ASC LIMIT $2',
      [team, limit],
    );
    return rows.map(toRecord);
  }
  async countLookup(team: string, hit: boolean) {
    const col = hit ? 'hits' : 'misses';
    await this.pool.query(
      `INSERT INTO tsm_counters (team, ${col}) VALUES ($1, 1)
       ON CONFLICT (team) DO UPDATE SET ${col} = tsm_counters.${col} + 1`,
      [team],
    );
  }
  async recordRun(r: RunRecord) {
    await this.pool.query(
      `INSERT INTO tsm_runs (run_id, team, started_at, duration_ms, tasks, executed, cached, failed, saved_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (run_id) DO NOTHING`,
      [r.runId, r.team, r.startedAt, r.durationMs, r.tasks, r.executed, r.cached, r.failed, r.savedMs],
    );
  }
  async stats(team: string): Promise<TeamStats> {
    const [a, c, runs, saved] = await Promise.all([
      this.pool.query<{ n: string; b: string | null }>(
        'SELECT count(*) AS n, sum(size) AS b FROM tsm_artifacts WHERE team = $1',
        [team],
      ),
      this.pool.query<{ hits: string; misses: string; uploads: string }>(
        'SELECT hits, misses, uploads FROM tsm_counters WHERE team = $1',
        [team],
      ),
      this.pool.query<{
        run_id: string;
        team: string;
        started_at: Date;
        duration_ms: string;
        tasks: number;
        executed: number;
        cached: number;
        failed: number;
        saved_ms: string;
      }>('SELECT * FROM tsm_runs WHERE team = $1 ORDER BY started_at DESC LIMIT 20', [team]),
      this.pool.query<{ s: string | null }>('SELECT sum(saved_ms) AS s FROM tsm_runs WHERE team = $1', [team]),
    ]);
    const hits = Number(c.rows[0]?.hits ?? 0);
    const misses = Number(c.rows[0]?.misses ?? 0);
    return {
      artifacts: Number(a.rows[0]?.n ?? 0),
      bytes: Number(a.rows[0]?.b ?? 0),
      hits,
      misses,
      uploads: Number(c.rows[0]?.uploads ?? 0),
      hitRate: hits + misses ? hits / (hits + misses) : null,
      savedMs: Number(saved.rows[0]?.s ?? 0),
      recentRuns: runs.rows.map((r) => ({
        runId: r.run_id,
        team: r.team,
        startedAt: r.started_at.toISOString(),
        durationMs: Number(r.duration_ms),
        tasks: r.tasks,
        executed: r.executed,
        cached: r.cached,
        failed: r.failed,
        savedMs: Number(r.saved_ms),
      })),
    };
  }
  async withTeamLock<T>(team: string, fn: () => Promise<T>) {
    // Session-level try-lock: if another replica is already evicting for this team, skip.
    const c = await this.pool.connect();
    try {
      const { rows } = await c.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext('tsm-evict:' || $1)) AS ok",
        [team],
      );
      if (!rows[0]?.ok) return null;
      try {
        return await fn();
      } finally {
        await c.query("SELECT pg_advisory_unlock(hashtext('tsm-evict:' || $1))", [team]);
      }
    } finally {
      c.release();
    }
  }
  async close() {
    await this.pool.end();
  }
}
