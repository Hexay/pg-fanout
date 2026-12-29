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

Each trip to the store costs far more than the pages it carries, so a trip gets as many useful pages as it can:

- Postgres announces the pages a bitmap scan will need. Here an announcement notes which of them are missing, and the
  next trip gets them all. The planner is told that rows for `= any (list)` are scattered, so it picks such a scan.
- A scan in order reads ahead, doubling up to 256 pages.
- Every miss in an index gets more of that index, up to 64 pages at a time.

A join that looks up one row at a time announces nothing, and still takes about one trip per row.

Postgres starts by replaying recent WAL, and cannot pause while it does. It need not: the writer saves every page before
it publishes a version, so a page in the store already contains all of the WAL. Replay skips the pages that are missing.

## Fencing

A starting writer takes a new epoch from the store, which then rejects publishes from any older epoch.

## Crashes

Postgres can crash inside WebAssembly, for example when a pattern or a JSON value is nested thousands of levels deep.
PGlite hides that and carries on with damaged memory, which can report a failed write as a success. The modified
version raises an error instead. The object then discards that Postgres, and the next request starts a new one from the
stored pages.

## Restoring

Cloudflare can rewind a Durable Object's storage to a bookmark. `restore()` rewinds the store, and with it the store's
memory of its own version numbers. To keep those from being used twice, the writer first writes down a version above all
that existed. Before a store answers anyone, it asks the writer for that note, and continues from there. Whoever holds
an older copy may hold lost commits, so its next pull starts over.

Cloudflare can also look up a bookmark by time, but in our tests that knew nothing of the last 40 seconds, and after a
restore it could return a moment that had been undone. So the writer keeps bookmarks of its own: at most one every 10
seconds, only while there are commits, for 30 days. Each covers the quiet period before a commit, so restoring to a time
when nothing was happening is exact.

## Migrations

The writer applies missing migrations one by one, each in a transaction with its record in `fanout.migrations`. The
record holds a hash of the SQL, so an edited migration is noticed. It is an ordinary table: a restore rewinds it and an
export includes it.

The store keeps a copy of those hashes. A Worker asks the store once per database, and again whenever Cloudflare starts
a new copy of the Worker, so checking never starts Postgres. The copy is rewound by a restore too. `restore()` then
applies the migrations again, because running Workers believe that they are in place. That only works if the
connection it is called on has the `migrations` option.

## Postgres clients

`accept()` hands a WebSocket to the writer, which speaks Postgres's own protocol over it. Postgres has one session here,
so connections take turns, as with a transaction pooler:

- A turn lasts until no transaction is open. One that is idle for 30 seconds is rolled back and its connection closed.
- Settings are swapped in and out between turns, so a `SET` only affects the connection that ran it.
- Prepared statements get names that no other connection uses. `DISCARD ALL` and `DEALLOCATE ALL` still drop everyone's.
- An answer that confirms a commit is held back until the store has that commit.
- Postgres exits if it has to wait for input, so a `COPY ... FROM STDIN` starts once all its data has arrived. It can
  bring up to 32 MB, and must be sent as a simple query, as psql does.

Cancelling a query and `COMMIT AND CHAIN` do not work. After a restart or a restore, clients must connect again.

## Exporting

`export()` runs on a reader of its own. pg_dump writes the structure of the database. The rows are read in batches
instead, because pg_dump would have to hold all of them in memory.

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
