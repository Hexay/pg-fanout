# Licenses

pg-fanout is under the [MIT license](../LICENSE), except for these parts:

| Part | License |
|---|---|
| `vendor/pglite-fanout.tgz`, a modified [PGlite](https://github.com/electric-sql/pglite) | Apache 2.0 |
| PostgreSQL and [pgvector](https://github.com/pgvector/pgvector), inside that package | PostgreSQL License |
| pg_dump, from [pglite-tools](https://github.com/electric-sql/pglite/tree/main/packages/pglite-tools) and included in the published package | Apache 2.0 and PostgreSQL License |
| `patches/postgres-pglite.patch`, changes to PostgreSQL | PostgreSQL License |
| `patches/pglite.patch`, changes to PGlite | Apache 2.0 |
| `tools/patch-memory.py`, and the Workers shims in `src/postgres.ts` and `tools/capture-modules.mjs`, from [pgbox](https://github.com/aadit2805/pgbox) | MIT, see [LICENSE.pgbox](../tools/LICENSE.pgbox) |

Both packages, the engine and the published `pg-fanout`, include these license texts and a notice of what was changed.
