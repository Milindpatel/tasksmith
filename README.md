# tasksmith

**A monorepo task runner that never does the same work twice, and tells you why when it has to.**
`tsm` builds a task DAG from your workspace's `package.json` files, gives every task a Merkle-style content hash
(source files, env vars, command, global config and the hashes of everything upstream), and replays results from a
content-addressed cache: first on local disk, then from a shared remote cache server backed by PostgreSQL. A cache hit
restores the task's output files and replays its logs in milliseconds. When a hash changes, `tsm why` diffs the stored
hash manifests and names the exact file, env var or upstream task responsible. It is the core of Turborepo/Nx remote
caching, written from scratch in TypeScript with one runtime dependency per concern.

```
$ tsm run build test
  hit-local  @demo/core#build    be19f71e5db1 3ms (saved 837ms)
  hit-local  @demo/core#test     cb639d98447b 2ms (saved 330ms)
  executed   @demo/ui#build      aed9a4271853 843ms
  ...
 Tasks: 6  executed: 3  cached: 3  failed: 0  skipped: 0  cancelled: 0

$ tsm why @demo/web#build
@demo/web#build current hash 09ff2432a7b0…
  ~ upstream @demo/ui#build (1de8097cc1 -> aed9a42718)
```

## Features

- **Workspace discovery and a task DAG.** Packages are found from `workspaces` globs. `dependsOn` supports `^build`
  (all workspace dependencies), `build` (same package) and `pkg#task` (explicit). Packages without the script are
  _transparent_, so `^build` sees straight through a types-only package. Cycles are reported with the full path
  (`a#build -> b#build -> a#build`).
- **Merkle content hashing.** Each task hash covers its input globs (declared outputs are excluded automatically), the
  command, the task definition, declared env vars, global inputs and env, and the hashes of its dependencies. Upstream
  changes therefore flow downstream, and nothing else is invalidated. Env values are hashed and never stored, so
  secrets don't end up in cache metadata.
- **Cache-miss explanations.** Every run stores a hash manifest per task. `tsm why`, `--dry-run` and the run summary
  diff manifests into readable reasons: `~ input src/app.ts`, `+ input src/new.ts`, `~ env BUILD_MODE`,
  `~ upstream @org/utils#build`.
- **Critical-path scheduling.** Ready tasks are ordered by _bottom level_: their EWMA-estimated duration plus the
  heaviest chain that depends on them. This is the classic list-scheduling heuristic, and it starts long chains first
  instead of in alphabetical order. Concurrency is bounded, and process groups are killed on cancellation.
- **Failure semantics.** Fail-fast (the default) aborts work in flight and cancels the rest. `--continue` skips only the
  downstream of a failure. Failed tasks are never cached.
- **Two cache tiers.**
  - _Local:_ sharded, atomic (temp file + rename) and LRU-pruned to a byte budget. Corrupt entries become misses rather
    than build failures.
  - _Remote:_ remote hits are written through to local. A circuit breaker turns off a dead remote after a few failures,
    so it never adds a timeout to every task. A read-only mode serves untrusted (fork PR) CI.
- **Safe artifact format.** Outputs are packed into a small archive format of our own instead of tar, so extraction can
  strictly reject absolute paths, `..`, symlinks, oversized payloads and trailing garbage. Packing is byte-for-byte
  deterministic.
- **Remote cache server** (`tsm-cache-server`):
  - Team-scoped bearer tokens (`rw` / `ro`), compared in constant time.
  - Write-once, content-addressed uploads, which blocks cache poisoning by re-upload.
  - Streamed uploads with size limits.
  - **Client-side HMAC signing.** The server stores and returns signatures but never holds the key, so a compromised
    cache server cannot forge artifacts.
  - Per-team LRU quota eviction under a Postgres advisory lock, so replicas don't race.
  - Run telemetry and a live dashboard at `/`.
- **`--affected <ref>`.** Uses `git merge-base` to run only the packages changed since `ref`, plus their dependents.
  Any change to a global input affects every package.
- **Filters.** `-F @org/web` (one package), `-F '@org/*'` (glob), `-F ...@org/utils` (with dependents),
  `-F @org/web...` (with dependencies).
- **Graph output.** `tsm graph build --format mermaid|dot|json`.

## Architecture

```mermaid
flowchart LR
  subgraph CLI["tsm (client)"]
    W[Workspace loader<br/>config + package.json] --> G[Task graph<br/>^deps, pass-through, cycle check]
    G --> H[Merkle hasher<br/>inputs + env + deps]
    H --> S[Critical-path scheduler<br/>bounded concurrency, fail-fast]
    S -->|lookup| T{Tiered cache}
    T -->|hit| R[Restore outputs<br/>+ replay logs]
    T -->|miss| X[Execute script<br/>process group]
    X -->|pack + put| T
    H --> M[(.tasksmith/state<br/>manifests, EWMA durations)]
    M --> Y[tsm why / dry-run<br/>manifest diff]
  end
  T --> L[(Local CAS<br/>.tasksmith/cache)]
  T <-->|HTTP + HMAC signature| API
  subgraph Server["tsm-cache-server"]
    API[HTTP API<br/>auth, write-once, size limits] --> B[(Blob store<br/>staged + atomic rename)]
    API --> P[(PostgreSQL<br/>artifacts, counters, runs)]
    API --> E[LRU evictor<br/>advisory lock per team]
    API --> D[Dashboard]
  end
```

| Module                  | Responsibility                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `src/core/config.ts`    | zod-validated `tasksmith.json` and per-package overrides (unknown keys are errors) |
| `src/core/workspace.ts` | package discovery, workspace dependency graph, file → package ownership            |
| `src/core/taskGraph.ts` | DAG construction, `^`/explicit/same-package deps, cycle detection, Mermaid/DOT     |
| `src/core/hash.ts`      | canonical JSON, manifests, Merkle hashing, manifest diffing                        |
| `src/core/scheduler.ts` | generic DAG executor: bottom-level priority, abort, skip-downstream                |
| `src/core/executor.ts`  | shell execution with `node_modules/.bin` on PATH, process-group kill, log capture  |
| `src/core/archive.ts`   | deterministic, traversal-safe output archive                                       |
| `src/core/cache/*`      | local CAS, remote client with circuit breaker and HMAC, tiered cache               |
| `src/core/affected.ts`  | git-based affected detection, filter syntax                                        |
| `src/server/*`          | cache server, Postgres and in-memory metadata stores, blob store, dashboard        |

## Tech stack

TypeScript 6 on Node.js 22+ (ESM) · PostgreSQL 17 (`pg`) · zod · picomatch · Vitest · ESLint (typescript-eslint)
and Prettier · Docker / docker compose · GitHub Actions.

## Quick start

```bash
npm install
npm run build

# Run the demo monorepo twice: the second run is served entirely from cache
node dist/cli/index.js run build test --root examples/demo-monorepo
node dist/cli/index.js run build test --root examples/demo-monorepo

# Change a file and ask why things will rebuild
echo "export const sub = (a, b) => a - b;" >> examples/demo-monorepo/packages/ui/src/button.js
node dist/cli/index.js why @demo/web#build --root examples/demo-monorepo
node dist/cli/index.js run build --dry-run --root examples/demo-monorepo
node dist/cli/index.js graph test --root examples/demo-monorepo
```

### Shared remote cache

```bash
docker compose up -d --build          # Postgres + cache server on :4848, dashboard at http://localhost:4848
# or without Docker: TSM_TOKENS=acme:local-dev-token:rw node dist/server/main.js   (in-memory metadata)

export TSM_REMOTE_URL=http://localhost:4848 TSM_TOKEN=local-dev-token TSM_SIGNING_KEY=some-long-shared-secret
node dist/cli/index.js run build --root examples/demo-monorepo     # uploads
rm -rf examples/demo-monorepo/.tasksmith examples/demo-monorepo/*/*/dist
node dist/cli/index.js run build --root examples/demo-monorepo     # hit-remote, outputs restored
```

Every setting is documented in [`.env.example`](.env.example).

### Configuring your repo

```jsonc
// tasksmith.json
{
  "workspaces": ["packages/*", "apps/*"],
  "globalInputs": ["tsconfig.base.json", "package-lock.json"],
  "globalEnv": ["CI"],
  "tasks": {
    "build": {
      "dependsOn": ["^build"],
      "inputs": ["src/**", "package.json"],
      "outputs": ["dist/**"],
      "env": ["NODE_ENV"],
    },
    "test": { "dependsOn": ["build"], "inputs": ["src/**", "test/**"] },
    "dev": { "cache": false },
  },
}
```

A package can override any field under `"tasksmith": { "tasks": { "build": { "outputs": ["lib/**"] } } }` in its
`package.json`.

## Testing

```bash
npm run lint && npm run typecheck
npm test                                  # unit + integration (Postgres tests are skipped)
DATABASE_URL=postgres://tasksmith:tasksmith@localhost:5432/tasksmith npm test   # 92 tests, including the Postgres store
```

- **Unit tests:**
  - Config validation, workspace discovery and filters.
  - Graph construction (pass-through, explicit refs, cycles).
  - Hash determinism and sensitivity: upstream propagation, outputs excluded, env values never stored.
  - Manifest diffs.
  - Scheduler: concurrency cap, critical-path order, fail-fast cancellation, skip-downstream, external abort.
  - Archive safety (path traversal, corruption).
  - Local LRU, the circuit breaker and signature rejection.
- **Integration tests:**
  - Real processes in temporary monorepos: cold, then warm runs.
  - Output restore with log replay, and targeted rebuilds with miss reasons.
  - Env and `--force` behaviour, plus `cache: false`.
  - Fail-fast and `--continue`, `--dry-run`, `why` and `--affected` against a real git repo.
  - A fresh clone getting `hit-remote` from a live server.
  - A wrong signing key forcing a rebuild, and a dead remote degrading gracefully.
  - The full server HTTP contract (auth, ro/rw, team isolation, write-once, 413, LRU quota eviction, run stats),
    against both the memory and Postgres stores.
  - Postgres write-once races and advisory-lock exclusivity.
- **CI** (`.github/workflows/ci.yml`):
  - Lint, typecheck, build and test on Node 22 and 24 against a Postgres service.
  - Dogfoods the demo repo and fails unless the second run is 100% cached.
  - Builds the Docker image and boots the compose stack.

## Design decisions and trade-offs

- **Hash inputs, not timestamps.** mtime-based staleness (Make) breaks across clones and CI. Content hashing costs a
  read of every input. The cost is bounded by a per-run memo, so build, test and lint share one read per file.
- **Dependencies enter by hash, not by output.** A downstream hash folds in upstream _task hashes_ rather than
  upstream output bytes. Hashes can then be computed for the whole graph before anything runs, which is what makes
  `--dry-run` and `why` possible. The trade-off is that a non-deterministic upstream build (timestamps in output) can't
  cause false hits, but a semantically identical upstream rebuild also can't produce downstream hits.
- **A custom archive format instead of tar.** About 100 lines, deterministic, and extraction-safe by construction.
  Restoring a cache entry is the most security-sensitive thing a task runner does.
- **Write-once remote plus client-held HMAC keys.** Content addressing means a key should only ever map to one blob.
  Refusing overwrites stops poisoning by a later upload, and signatures the server can't produce stop a compromised
  server. Read-only tokens let untrusted PR builds benefit without being able to write.
- **The remote cache is best-effort by design.** Every transport error is a miss. The breaker trips after N
  consecutive failures. A cache outage costs speed, never correctness or a red build.
- **Restore overwrites but does not clean.** Restoring writes the cached files over whatever is in the output
  directory. Stale extra files from an older build can survive, which is a known gap (see the roadmap).
- **Postgres for metadata, the filesystem for blobs.** Metadata needs transactions, LRU ordering and cross-replica
  locks. Blobs need cheap streaming. The blob store sits behind a small interface, ready for an S3 backend.

## Roadmap

- [ ] Clean output directories before restore (`outputMode: "replace"`)
- [ ] S3 / GCS blob backend for the server, with presigned downloads
- [ ] Persistent `dev`/watch tasks with a TUI that shows the live DAG
- [ ] Per-task timing waterfall in the dashboard, built from run summaries
- [ ] Hash file contents through a git-index fast path (`git ls-files -s`) for very large repos

## License

[MIT](LICENSE)
