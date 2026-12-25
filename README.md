# pg-fanout

Postgres on Cloudflare Durable Objects, with one writer and many read-only replicas.

Each replica is a real Postgres ([PGlite](https://github.com/electric-sql/pglite)) running in its own Durable Object.
Storage is separate from compute, so you add read capacity by adding readers.

> **Status:** experimental. Tested under load and forced crashes, but not used in production.

## Install

```sh
npm install pg-fanout
```

Export the three Durable Objects from your Worker, and connect to a database by name:

```ts
import { connect } from "pg-fanout";
export { PgReader, PgStore, PgWriter } from "pg-fanout";

export default {
  async fetch(request, env) {
    const db = connect(env, "my-database");
    await db.exec("create table if not exists visits (id serial primary key, path text)");
    await db.query("insert into visits (path) values ($1)", [new URL(request.url).pathname]);
    const { rows } = await db.query("select path, count(*)::int as n from visits group by path");
    return Response.json(rows);
  },
};
```

Add the bindings to `wrangler.jsonc`:

```jsonc
"durable_objects": {
  "bindings": [
    { "name": "PG_STORE", "class_name": "PgStore" },
    { "name": "PG_WRITER", "class_name": "PgWriter" },
    { "name": "PG_READER", "class_name": "PgReader" }
  ]
},
"migrations": [{ "tag": "pg-fanout-1", "new_sqlite_classes": ["PgStore", "PgWriter", "PgReader"] }]
```

Then `npx wrangler dev` or `npx wrangler deploy`. A database is created the first time its name is used.

## Usage

| Call | What it does |
|---|---|
| `db.query(sql, params)` | Runs one statement, on a reader if it only reads and on the writer otherwise |
| `db.exec(sql)` | Runs several statements on the writer |
| `db.transaction(async (tx) => ...)` | Commits when the function returns, rolls back if it throws |
| `db.bookmark()`, `db.restore(to)` | Marks a moment, and takes the database back to a bookmark or a time |
| `db.export()` | Streams the whole database as SQL |
| `db.accept(request, { password })` | Lets a Postgres client connect |
| `connect(env, name, options)` | Options: `readers`, `region`, `maxStaleMs`, `atLeast`, `storage` |

By default every read sees every earlier commit. Set `maxStaleMs` to allow slightly older answers and save a round trip.
Failed statements throw a `PgError` with the usual Postgres `code`, such as `23505`.

### Postgres clients

Any Postgres client can connect if your Worker accepts connections:

```ts
if (new URL(request.url).pathname === "/postgres") {
  return connect(env, "my-database").accept(request, { password: env.PG_PASSWORD });
}
```

Set the password with `npx wrangler secret put PG_PASSWORD`. For psql, pg_dump and desktop tools, open a local port:

```sh
npx pg-fanout proxy https://my-worker.example.workers.dev/postgres 5433
psql postgres://me@127.0.0.1:5433/any
```

Neon's serverless driver connects without the proxy:

```ts
neonConfig.wsProxy = () => "my-worker.example.workers.dev/postgres";
```

The address decides which database is used, so the user and database names a client sends are ignored. Everything runs
on the writer. See [the details](docs/design.md#postgres-clients).

### Backups

```ts
const before = await db.bookmark();
await db.restore(before);                             // exactly that moment
const { undo } = await db.restore(new Date("2027-01-15T09:00:00Z"));
await db.restore(undo);                               // changed your mind

return new Response(await db.export());               // SQL for psql, PGlite or db.exec
```

You can go back up to 30 days. Restoring to a time can land up to about 10 seconds early while the database is busy;
a bookmark is exact. Restoring uses Cloudflare's point-in-time recovery, so it only works when deployed.

### Vector search

[pgvector](https://github.com/pgvector/pgvector) is built in. Run `create extension vector` to use it.

### Drizzle

```ts
import { connect } from "pg-fanout";
import { drizzle } from "pg-fanout/drizzle";

const db = drizzle(connect(env, "my-database"), { schema });
```

Transactions, savepoints and relational queries work.

### Example app

[Team notes](examples/team-notes) gives every team its own Postgres database.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Hexay/pg-fanout/tree/master/examples/team-notes)

## How it works

```
client ──> Writer ──publish changed pages──> PageStore ──pull changes──> Readers <── clients
```

1. After each commit, the writer sends the 8 KB pages that changed to the store, then answers the client.
2. A reader pulls the changes and moves its running Postgres to the new version, without a restart.
3. If a second writer starts, the store rejects the first one, so an outdated writer can never commit.

See [docs/design.md](docs/design.md) for details.

## Performance

Version 0.2.0, measured on Cloudflare's Free plan on 2026-12-25. One run, network time included.

| Measurement | Result |
|---|---|
| Write, median | 58 ms |
| Refresh a reader and query it, median / p95 | 61 / 90 ms |
| Queries per second with 1 / 2 / 3 readers | 36 / 75 / 108 |
| Postgres client, read / write, median | 12 / 31 ms |
| On-demand reader, one row by key, first time / again | 134 / 23 ms |
| On-demand reader, 20 scattered rows, first time / again | 132 / 24 ms |
| Restore to an earlier moment | 2.4 to 3.3 s |
| Export 8 MB as SQL | 2.2 s |

The test also crashed the writer four times and read constantly during the restores. No write was lost and no read was
wrong.

## Limitations

- One writer at a time, and an open transaction blocks other writes.
- The whole database must fit in one Durable Object, which holds up to 10 GB.
- One commit can change at most about 60 MB of pages. Load large amounts of data in batches.
- `storage: "on-demand"`, where readers fetch pages as needed, is new. The first query to touch a page is slow.
- `SET` in `db.query` and `db.exec` affects everyone using the same reader or writer. Postgres clients keep their own
  settings, but share temporary tables, advisory locks and `LISTEN`.
- An open connection keeps the writer running, which counts towards your Durable Objects duration.
- pgvector is the only extension included.
- `ALTER ROLE ... SET` and similar settings reach a reader only when it restarts.
- Writes count towards your Durable Objects quota. See [the cost notes](docs/design.md#cost).

## Development

```sh
git clone https://github.com/Hexay/pg-fanout
cd pg-fanout
npm install
npm run demo
```

| Command | Purpose |
|---|---|
| `npm test` | Unit tests |
| `npm run test:package` | Installs the package into an empty project and tests it there |
| `npm run torture` | Consistency under load and forced crashes, about 45 s |
| `npm run restore` | Restores and exports while the database is in use |
| `npm run clients` | Connects psql, pg_dump and three JavaScript drivers; needs psql |
| `npm run on-demand` | Compares on-demand readers with full copies |
| `npm run latency` | Local timings and memory use |

To test a deployment or rebuild the patched Postgres, see [docs/development.md](docs/development.md).

## License

[MIT](LICENSE). The bundled PGlite and PostgreSQL keep their own licenses; see [docs/licenses.md](docs/licenses.md).

Not affiliated with Cloudflare, ElectricSQL or the PostgreSQL project.
