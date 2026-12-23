# pg-fanout

An experiment: Postgres on Cloudflare Durable Objects with storage separated from compute. One writer, many
read-only Postgres instances, each in its own object. Deployed once for a test (2026-12-23, Free plan), then deleted.

## How it works

    client -> Writer (PGlite) --publish(epoch, base, changed pages)--> PageStore (every page at every version)
    client -> Reader (PGlite) <--------pull(after, upTo)--------------'

- **Commit.** `PageFS` records each 8 KB page Postgres writes. After a commit the writer publishes those pages
  (usually one or two of WAL) as version N+1, in one transaction, and only then answers the client.
- **Read.** A reader pulls the pages that changed up to version N and boots Postgres on them. The disk at a
  commit is always crash-consistent, so Postgres's own recovery makes the snapshot correct. No WAL replay code here.
- **Fencing.** A starting writer takes a new epoch. The store rejects publishes from any older epoch.
- **Failure.** If a publish fails, the writer's Postgres is ahead of the store, so the object restarts from the store.
  A client whose write got no answer cannot know whether it committed, as with any Postgres.

## Commands

    npm install && npm run engine   # patched wasm, captured modules, empty cluster (all in engine/)
    npm test                        # version log and file system, on real PGlite in Node
    npm run torture                 # five scenarios under load and kills, about 45 s; SECONDS=n to change
    npm run latency                 # quiet timings and memory by database size; run it alone
    node --expose-gc --import tsx test/retention.ts   # is a replaced Postgres collectable?

    URL=... TOKEN=... npm run deployed   # memory, scaling and crashes on a deployment; without URL, a local rehearsal

`npm run deployed` writes about 29,000 rows, against a Free-plan allowance of 100,000 a day for the whole account.
Going over stops every SQLite Durable Object in the account until 00:00 UTC; `ROW_BUDGET` caps the run.

`sabotaged-control` in the torture test drops pages on purpose and passes only if the checks catch it.

## Limits

- A reader moves forward by rebooting Postgres, so refreshing interrupts its queries.
- Every reader holds a full copy, so one object's storage limit still caps the database. Fetching pages lazily is
  the open problem: Postgres reads synchronously, and another object can only be reached asynchronously.
- Old versions are never deleted.
- The HTTP API includes crash hooks. It is closed unless an `API_TOKEN` secret is set.
- Local `workerd` runs everything on one thread and does not enforce 128 MB; only a deployment shows either.

## Measured on Cloudflare (2026-12-23, one run)

- 67 checked reads and 64 acknowledged writes, 4 forced writer crashes: no violations.
- Medians including the network: write 49 ms, refresh and read 362 ms (p95 778 ms).
- Busy reads per second with 1, 2 and 3 readers: 25.5, 62.5, 94.3.
- The refreshing reader restarted 3 times unasked in 60 refreshes, with no failed request. Memory is the likely
  cause, not a confirmed one: run `wrangler tail` next time.

## Credits

The Workers shims and `tools/patch-memory.py` come from [pgbox](https://github.com/aadit2805/pgbox) (MIT, see
`tools/LICENSE.pgbox`). The engine is [PGlite](https://github.com/electric-sql/pglite).
