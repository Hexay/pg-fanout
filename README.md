# pg-fanout

Postgres on Cloudflare Durable Objects, with one writer and many read-only replicas.

Each replica is a real Postgres ([PGlite](https://github.com/electric-sql/pglite)) running in its own Durable Object.
Storage is separate from compute, so you add read capacity by adding readers.

> **Status:** experimental. Tested under load and forced crashes, but not used in production.

## Quick start

Requires Node 22 or newer. No Cloudflare account needed.

```sh
git clone https://github.com/Hexay/pg-fanout
cd pg-fanout
npm install
npm run demo
```

The demo starts one writer and three readers locally, and shows each commit reaching every reader.

## Usage

Start a local server:

```sh
npm run dev
```

Send SQL to the writer (`w:1`) or to any reader (`r:1`, `r:2`, ...):

```sh
API=http://localhost:8799/mydb
AUTH="authorization: Bearer dev"

curl -H "$AUTH" "$API/w:1" -d "create table t (v text); insert into t values ('hello')"
# {"rows":[],"version":2,...}

curl -H "$AUTH" "$API/r:1?atLeast=2" -d "select * from t"
# {"rows":[{"v":"hello"}],"version":2,...}
```

Every write returns a version. Pass it as `atLeast` to read your own writes; without it, a reader answers from the
snapshot it already has.

## Deploy

```sh
npx wrangler deploy
npx wrangler secret put API_TOKEN
```

All requests are refused until `API_TOKEN` is set. The HTTP API is a test API: anyone with the token can run any SQL.

## How it works

```
client ──> Writer ──publish changed pages──> PageStore ──pull changes──> Readers <── clients
```

1. After each commit, the writer sends the 8 KB pages that changed to the store, then answers the client.
2. A reader pulls the changes and moves its running Postgres to the new version, without a restart.
3. If a second writer starts, the store rejects the first one, so an outdated writer can never commit.

See [docs/design.md](docs/design.md) for details.

## Performance

Measured on Cloudflare's Free plan on 2026-12-23. One run, network time included.

| Measurement | Result |
|---|---|
| Write, median | 59 ms |
| Refresh a reader and query it, median / p95 | 72 / 96 ms |
| Queries per second with 1 / 2 / 3 readers | 35 / 69 / 101 |

That run made 307 checked reads and 304 writes, with four forced writer crashes. No write was lost and no read was
wrong.

## Limitations

- One writer at a time.
- Each reader holds a full copy, so the database must fit in one Durable Object.
- Postgres extensions are not included.
- `ALTER ROLE ... SET` and similar settings reach a reader only when it restarts.
- Writes count towards your Durable Objects quota. See [the cost notes](docs/design.md#cost).

## Development

| Command | Purpose |
|---|---|
| `npm test` | Unit tests |
| `npm run torture` | Consistency under load and forced crashes, about 45 s |
| `npm run latency` | Local timings and memory use |
| `npm run typecheck` | Type check |

To test a deployment or rebuild the patched Postgres, see [docs/development.md](docs/development.md).

## License

[MIT](LICENSE). The bundled PGlite and PostgreSQL keep their own licenses; see [docs/licenses.md](docs/licenses.md).

Not affiliated with Cloudflare, ElectricSQL or the PostgreSQL project.
