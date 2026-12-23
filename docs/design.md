# Design

There are three kinds of Durable Object:

- **Writer:** runs Postgres and accepts writes.
- **PageStore:** holds the durable database. A commit exists once the store has it.
- **Reader:** runs Postgres on a copy of the pages. There can be any number.

## Commit

`PageFS`, the file system under Postgres, records every 8 KB page it writes. After a commit the writer flushes all
dirty pages, publishes the changed ones as version N+1 in one transaction, and only then answers the client.
Commits too large for one call are sent in parts, which stay invisible until the last one.

If a publish fails, the writer's Postgres is ahead of the store, so the object restarts from the store. A client whose
write got no answer cannot know whether it committed, as with any Postgres.

## Read

A new reader pulls every page and boots Postgres on them. After that it follows in place: it pulls what changed, then
`fanout_follow()` makes the running Postgres drop its cached pages, transaction statuses and catalogs, and adopt the
writer's next transaction id. Nothing reboots and no WAL is replayed.

Readers are held in Postgres's hot-standby state, so they cannot write WAL or assign transaction ids.

A read first asks the store whether anything is newer, unless `maxStaleMs` allows an older answer. A statement that
turns out to write is refused by the reader before it has any effect, and `query()` then sends it to the writer.

## On-demand readers

With `storage: "on-demand"` a reader keeps only the system catalogs. When a query needs a table or index page that is
not there, the read reports it as missing, and Postgres calls `fanout_fetch()`. That call pauses the whole WebAssembly
stack, using JavaScript Promise Integration, until the store has sent the page and a few that follow it. Then the read
is tried again. Postgres is compiled so that its error handling never passes through JavaScript, because a stack with
JavaScript in the middle cannot be paused.

The store returns pages as they were at the reader's version, so a query never mixes snapshots. If that version is
already folded away, the query is run again on a newer one. Fetched pages stay in memory, up to 16 MB, so they cost no
row writes.

## Fencing

A starting writer takes a new epoch from the store, which then rejects publishes from any older epoch.

## Storage

The store keeps each recent commit as one row, because Cloudflare bills by row. In the background it folds older
commits into one row per page, which also drops superseded versions. It keeps a small record of every file truncation
and removed path, and never cleans those up.

The writer's and readers' own copies are caches. They save every few hundred pages and pull the rest again after a
restart.

## Cost

The Free plan allows 100,000 row writes a day for the whole account. Going over stops every SQLite Durable Object in
the account until 00:00 UTC. As a guide:

- A small commit costs one row in the store, plus folding later.
- A new store or a new reader of a small database costs about 2,000 rows.
