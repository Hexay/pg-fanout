# pg-fanout

An experiment: Postgres on Cloudflare Durable Objects with storage separated from compute. One writer, many
read-only Postgres instances, each in its own object. Deployed once for a test (2026-12-23, Free plan), then deleted.

## How it works

    client -> Writer (PGlite) --publish(epoch, base, changed pages)--> PageStore (every page at every version)
    client -> Reader (PGlite) <--------pull(after, upTo)--------------'

- **Commit.** `PageFS` records each 8 KB page Postgres writes. After a commit the writer flushes everything dirty,
  publishes the changed pages as version N+1 in one transaction, and only then answers the client.
- **Read.** A new reader pulls every page and boots Postgres on them. After that it follows in place: it pulls what
  changed, then `fanout_follow()` makes the running Postgres drop its cached pages, transaction statuses and
  catalogs, and adopt the writer's next transaction id. No reboot, no WAL replay.
- **Read-only.** A reader is held in Postgres's hot-standby state, so it cannot write WAL or assign transaction ids.
- **Fencing.** A starting writer takes a new epoch. The store rejects publishes from any older epoch.
- **Failure.** If a publish fails, the writer's Postgres is ahead of the store, so the object restarts from the store.
  A client whose write got no answer cannot know whether it committed, as with any Postgres.

## Commands

    npm test                        # version log and file system, on real PGlite in Node
    npm run torture                 # five scenarios under load and kills, about 45 s; SECONDS=n to change
    npm run latency                 # quiet timings and memory by database size; run it alone
    node --expose-gc --import tsx test/retention.ts   # is a replaced Postgres collectable?

    URL=... TOKEN=... npm run deployed   # memory, scaling and crashes on a deployment; without URL, a local rehearsal

`npm run deployed` writes about 29,000 rows, against a Free-plan allowance of 100,000 a day for the whole account.
Going over stops every SQLite Durable Object in the account until 00:00 UTC; `ROW_BUDGET` caps the run.

`sabotaged-control` in the torture test drops pages on purpose and passes only if the checks catch it.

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
- Old versions are never deleted.
- The HTTP API includes crash hooks. It is closed unless an `API_TOKEN` secret is set.
- Local `workerd` runs everything on one thread and does not enforce 128 MB; only a deployment shows either.

## Measured on Cloudflare (2026-12-23, one run, before in-place refresh: readers still rebooted)

- 67 checked reads and 64 acknowledged writes, 4 forced writer crashes: no violations.
- Medians including the network: write 49 ms, refresh and read 362 ms (p95 778 ms).
- Busy reads per second with 1, 2 and 3 readers: 25.5, 62.5, 94.3.
- The refreshing reader restarted 3 times unasked in 60 refreshes, with no failed request. Memory is the likely
  cause, not a confirmed one: run `wrangler tail` next time.

## Credits

The Workers shims and `tools/patch-memory.py` come from [pgbox](https://github.com/aadit2805/pgbox) (MIT, see
`tools/LICENSE.pgbox`). The engine is [PGlite](https://github.com/electric-sql/pglite).
