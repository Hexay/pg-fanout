# pg-fanout

An experiment: Postgres on Cloudflare Durable Objects with storage separated from compute. One writer, many
read-only Postgres instances, each in its own object. Deployed only for
tests (2026-12-23, Free plan), then deleted.

## How it works

    client -> Writer (PGlite) --publish(epoch, base, changed pages)--> PageStore (recent commits + older pages)
    client -> Reader (PGlite) <-----------pull(after)-----------------'

- **Commit.** `PageFS` records each 8 KB page Postgres writes. After a commit the writer flushes everything dirty,
  publishes the changed pages as version N+1 in one transaction, and only then answers the client.
- **Read.** A new reader pulls every page and boots Postgres on them. After that it follows in place: it pulls what
  changed, then `fanout_follow()` makes the running Postgres drop its cached pages, transaction statuses and
  catalogs, and adopt the writer's next transaction id. No reboot, no WAL replay.
- **Read-only.** A reader is held in Postgres's hot-standby state, so it cannot write WAL or assign transaction ids.
- **Storage.** The store keeps each recent commit as one row, because Cloudflare bills by row. In the background it
  folds older commits into one row per page, which also drops superseded versions. The writer's and readers' own
  copies are caches: they save every few hundred pages and pull the rest again after a restart.
- **Fencing.** A starting writer takes a new epoch. The store rejects publishes from any older epoch.
- **Failure.** If a publish fails, the writer's Postgres is ahead of the store, so the object restarts from the store.
  A client whose write got no answer cannot know whether it committed, as with any Postgres.

## Commands

    npm test                        # version log and file system, on real PGlite in Node
    npm run torture                 # five scenarios under load and kills, about 45 s; SECONDS=n to change
    npm run latency                 # quiet timings and memory by database size; run it alone
    node --expose-gc --import tsx test/retention.ts   # is a replaced Postgres collectable?

    URL=... TOKEN=... npm run deployed   # memory, scaling and crashes on a deployment; without URL, a local rehearsal

`npm run deployed` writes about 13,500 rows, against a Free-plan allowance of 100,000 a day for the whole account.
Going over stops every SQLite Durable Object in the account until 00:00 UTC; `ROW_BUDGET` caps the run.

Any read error not caused by a deliberate kill fails the torture test. `sabotaged-control` in the torture test drops pages on purpose and passes only if the checks catch it.

## Building the engine

`patches/postgres-pglite.patch` (about 150 lines, mostly `fanout.c`) adds the flush and follow functions to Postgres.
Check out the sources at the exact commits, since PGlite's JavaScript hard-codes addresses from its own wasm:

    git clone https://github.com/electric-sql/postgres-pglite    # at ff7e84124edf, then git apply the patch
    git clone https://github.com/electric-sql/pglite pglite-js   # at tag @electric-sql/pglite@0.5.10
    npm install
    [BUILD_HOST=host] tools/build-engine.sh ../postgres-pglite   # Docker, a few minutes
    node tools/bundle-pglite.mjs ../pglite-js                    # installs it over node_modules; redo after npm install
    npm run engine                                               # memory floor, captured modules, empty cluster

## Limits

- Publishing complete pages costs more than publishing WAL alone: 4 to 7 pages for a small transaction, not 1 or 2.
- Role and database settings (`ALTER ROLE ... SET`) reach a reader only when it next boots.
- Every reader holds a full copy, so one object's storage limit still caps the database. Fetching pages lazily is
  the open problem: Postgres reads synchronously, and another object can only be reached asynchronously.
- The store keeps a small record of every file truncation and removed path, and never cleans those up.
- The HTTP API includes crash hooks. It is closed unless an `API_TOKEN` secret is set.
- Local `workerd` runs everything on one thread and does not enforce 128 MB; only a deployment shows either.

## Measured on Cloudflare (2026-12-23, Free plan, one run each)

| | Readers rebooted | Readers follow in place |
|---|---|---|
| Refresh and read, p50 / p95 including the network | 362 / 778 ms | 72 / 96 ms |
| Write, p50 including the network | 49 ms | 59 ms |
| Busy reads per second with 1 / 2 / 3 readers | 25.5 / 62.5 / 94.3 | 35.0 / 68.8 / 100.7 |
| Unasked reader restarts | 3 in 60 refreshes | 0 in 300 |
| Checked reads / acknowledged writes / violations | 67 / 64 / 0 | 307 / 304 / 0 |

Each run also forced four writer crashes. The cause of the old restarts was never confirmed; memory is the likely one.

## Credits

The Workers shims and `tools/patch-memory.py` come from [pgbox](https://github.com/aadit2805/pgbox) (MIT, see
`tools/LICENSE.pgbox`). The engine is [PGlite](https://github.com/electric-sql/pglite).
