# Development

## Torture test

`npm run torture` runs five scenarios at once under load, for 35 seconds each; set `SECONDS` to change that. It fails
on lost writes, wrong reads, and any read error not caused by a deliberate kill. The `sabotaged-control` scenario
drops pages on purpose, and passes only if the checks notice.

Local `workerd` runs everything on one thread and does not enforce the 128 MB memory limit. Only a deployment shows
either.

## Testing a deployment

```sh
URL=https://... TOKEN=... npm run deployed
```

This writes about 13,500 rows against the Free plan's 100,000 a day. `ROW_BUDGET` caps the run. Without `URL` it runs
against a local server.

## Rebuilding Postgres

Only needed to change Postgres itself: `npm install` uses the prebuilt `vendor/pglite-fanout.tgz`, a modified
PGlite 0.5.10. `patches/postgres-pglite.patch` holds the changes to Postgres, mostly in `fanout.c`.

Use these exact versions, because PGlite's JavaScript hard-codes addresses from its own WebAssembly:

- [postgres-pglite](https://github.com/electric-sql/postgres-pglite) at commit `ff7e84124edf`, with the patch applied
- [pglite](https://github.com/electric-sql/pglite) at tag `@electric-sql/pglite@0.5.10`

```sh
tools/build-engine.sh ../postgres-pglite     # needs Docker; BUILD_HOST=host builds over ssh
node tools/pack-engine.mjs ../pglite         # needs Python 3; writes vendor/pglite-fanout.tgz
npm install file:vendor/pglite-fanout.tgz    # also updates the checksum in package-lock.json
```
