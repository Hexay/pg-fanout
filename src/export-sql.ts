import type { PGlite } from "@electric-sql/pglite";

const BLOCKS_PER_READ = 16;
const ROWS_PER_INSERT = 100;
/** As stored, so compressed values can grow past it. */
const BYTES_PER_INSERT = 512 * 1024;
/** Roles are not part of the export, so nothing in it may refer to them. */
const SCHEMA_ARGS = ["--schema-only", "--no-owner", "--no-privileges"];

/** Makes values print fully qualified and without loss. */
const SETTINGS = `set search_path = ''; set datestyle = iso; set intervalstyle = postgres; set extra_float_digits = 1; set timezone = 'UTC'`;

const NOT_BUILT_IN = "n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)' and not exists (select from pg_catalog.pg_depend d where d.objid = c.oid and d.deptype = 'e')";
const TABLES = `
  select c.oid::regclass::text as name, pg_catalog.pg_relation_size(c.oid)::int / 8192 as blocks,
    array(select quote_ident(attname) from pg_catalog.pg_attribute where attrelid = c.oid and attnum > 0 and not attisdropped and attgenerated = '' order by attnum) as columns
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and ${NOT_BUILT_IN} order by c.oid`;
const SEQUENCES = `
  select c.oid::regclass::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'S' and ${NOT_BUILT_IN} order by c.oid`;

interface Table {
  name: string;
  blocks: number;
  columns: string[];
}

interface RowSize {
  at: string;
  bytes: number;
}

/**
 * The whole database as SQL, piece by piece. pg_dump writes the structure; rows are read here a few pages at a time,
 * since pg_dump would hold all of them in memory. Indexes and foreign keys come last, so tables can be in any order.
 */
export async function* exportSql(pg: PGlite, pgDump: (args: string[]) => Promise<string>): AsyncGenerator<string> {
  try {
    yield await pgDump([...SCHEMA_ARGS, "--section=pre-data"]);
    await pg.exec(SETTINGS);
    for (const table of (await pg.query<Table>(TABLES)).rows) yield* tableRows(pg, table);
    for (const { name } of (await pg.query<{ name: string }>(SEQUENCES)).rows) {
      const [state] = (await pg.query<{ sql: string }>(`select format('select pg_catalog.setval(%L, %s, %L);', $1::text, last_value, is_called) as sql from ${name}`, [name])).rows;
      yield `${state!.sql}\n`;
    }
    yield await pgDump([...SCHEMA_ARGS, "--section=post-data"]);
    yield* filledViews(pg);
    // Whoever runs this in a session they keep would otherwise be left without a search_path.
    yield "RESET ALL;\n\n-- Export complete\n";
  } finally {
    await pg.exec("reset all");
  }
}

async function* tableRows(pg: PGlite, { name, blocks, columns }: Table) {
  const row = columns.length ? `'(' || concat_ws(', ', ${columns.map((column) => `format('%L', ${column})`).join(", ")}) || ')'` : "''";
  const bytes = ["0", ...columns.map((column) => `coalesce(pg_catalog.pg_column_size(${column}), 0)`)].join(" + ");
  const sizes = `select ctid::text as at, ${bytes} as bytes from only ${name} where ctid >= $1::text::tid and ctid < $2::text::tid`;
  for (let block = 0; block < blocks; block += BLOCKS_PER_READ) {
    const found = await pg.query<RowSize>(sizes, [`(${block},0)`, `(${block + BLOCKS_PER_READ},0)`]);
    for (const batch of batches(found.rows)) {
      const { rows } = await pg.query<{ row: string }>(`select ${row} as row from only ${name} where ctid = any ($1::text[]::tid[]) order by ctid`, [batch]);
      if (columns.length) yield `insert into ${name} (${columns.join(", ")}) overriding system value values\n${rows.map(({ row }) => row).join(",\n")};\n`;
      else yield `insert into ${name} default values;\n`.repeat(rows.length);
    }
  }
}

function* batches(rows: RowSize[]) {
  let batch: string[] = [];
  let total = 0;
  for (const { at, bytes } of rows) {
    if (batch.length === ROWS_PER_INSERT || (batch.length && total + bytes > BYTES_PER_INSERT)) {
      yield batch;
      [batch, total] = [[], 0];
    }
    batch.push(at);
    total += bytes;
  }
  if (batch.length) yield batch;
}

/** A dump of the structure alone leaves these empty. */
async function* filledViews(pg: PGlite) {
  await pg.exec(SETTINGS);
  const { rows } = await pg.query<{ name: string }>(
    `select c.oid::regclass::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'm' and c.relispopulated and ${NOT_BUILT_IN} order by c.oid`,
  );
  for (const { name } of rows) yield `refresh materialized view ${name};\n`;
}
