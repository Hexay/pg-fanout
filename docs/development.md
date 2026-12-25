# Development

## Torture test

`npm run torture` runs five scenarios at once under load, for 35 seconds each; set `SECONDS` to change that, or
`ONLY` to run one of them. It fails
on lost writes, wrong reads, and any read error not caused by a deliberate kill. The `sabotaged-control` scenario
drops pages on purpose, and passes only if the checks notice. Do not edit files or run `npm run test:package` during
this or any other test: the servers would reload.

GitHub runs every test on each push, and an hour of the torture test each night.

Local `workerd` runs everything on one thread and does not enforce the 128 MB memory limit. Only a deployment shows
either.

`npm run restore` rewinds a busy database again and again and compares every reader with a record of the past. Local
`workerd` has no bookmarks, so there `test/local-store.ts` stands in for them.

## Trying it by hand

`npm run dev` serves the test API in `test/worker.ts`, which runs raw SQL. `w1` is the writer; `r1` and `d1` are readers
with a full copy and on demand:

```sh
curl -H "authorization: Bearer dev" http://localhost:8799/mydb/w1 -d "create table t (v text)"
curl -H "authorization: Bearer dev" http://localhost:8799/mydb/r1 -d "select * from t"
```

It includes crash hooks, so do not leave it deployed. It refuses everything unless an `API_TOKEN` secret is set.

## Testing a deployment

```sh
URL=https://... TOKEN=... npm run deployed
```

This writes about 31,000 rows against the Free plan's 100,000 a day. `ROW_BUDGET` caps the run. `npm run restore` takes
the same variables; it writes over 31,000 rows and has no cap. Without `URL`, both run against a local server.

## Rebuilding Postgres

Only needed to change Postgres itself: `npm install` uses the prebuilt `vendor/pglite-fanout.tgz`, a modified
PGlite 0.5.10. The changes are in `patches/postgres-pglite.patch`, mostly `fanout.c`, and `patches/pglite.patch`, which
lets a query pause and reports a crash that PGlite would hide.

Use these exact versions, because PGlite's JavaScript hard-codes addresses from its own WebAssembly:

- [postgres-pglite](https://github.com/electric-sql/postgres-pglite) at commit `ff7e84124edf`, with `postgres-pglite.patch` applied and the submodule
  `pglite/other_extensions/vector` checked out
- [pglite](https://github.com/electric-sql/pglite) at tag `@electric-sql/pglite@0.5.10`, with `pglite.patch` applied

```sh
tools/build-engine.sh ../postgres-pglite     # needs Docker; BUILD_HOST=host builds over ssh
node tools/pack-engine.mjs ../pglite ../postgres-pglite/pglite/other_extensions/vector
                                             # needs Python 3; writes vendor/pglite-fanout.tgz
npm install file:vendor/pglite-fanout.tgz    # also updates the checksum in package-lock.json
npm run engine                               # regenerates engine/
```

## Releasing

Raise the version, then run `npm publish`, which builds the package first. Attach the same file to a GitHub release.
