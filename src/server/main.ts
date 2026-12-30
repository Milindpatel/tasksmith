#!/usr/bin/env node
import path from 'node:path';
import { BlobStore } from './blobs.js';
import { createServer, parseTokens } from './app.js';
import { MemoryStore, PgStore, type MetaStore } from './store.js';

const env = process.env;
const port = Number(env.PORT ?? 4848);
const tokens = parseTokens(env.TSM_TOKENS ?? '');
if (!tokens.length) {
  console.error('TSM_TOKENS is required, e.g. TSM_TOKENS="acme:change-me-please:rw"');
  process.exit(1);
}

const store: MetaStore = env.DATABASE_URL ? new PgStore(env.DATABASE_URL) : new MemoryStore();
await store.init();

const server = createServer({
  store,
  blobs: new BlobStore(path.resolve(env.TSM_DATA_DIR ?? './data/blobs')),
  tokens,
  teamQuotaBytes: Number(env.TSM_TEAM_QUOTA_BYTES ?? 10 * 1024 ** 3),
  maxArtifactBytes: Number(env.TSM_MAX_ARTIFACT_BYTES ?? 512 * 1024 ** 2),
  requireSignature: env.TSM_REQUIRE_SIGNATURE === '1',
});

server.listen(port, () => {
  console.log(
    `tasksmith cache server on :${port} (${env.DATABASE_URL ? 'postgres' : 'in-memory'} metadata, ${tokens.length} token(s))`,
  );
});

const shutdown = () => {
  server.close(() => void store.close().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
