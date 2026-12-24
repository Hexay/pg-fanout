import assert from "node:assert/strict";
import { Server } from "./server.ts";

// Needs workerd: Node 22 cannot pause WebAssembly.
const ROWS = 120_000;
const BATCH = 20_000;
const server = new Server(8821);

async function run(target: string, sql: string, atLeast = 0) {
  const { ok, ms, body } = await server.post(`big/${target}?atLeast=${atLeast}`, sql);
  if (!ok) throw new Error(`${target}: ${sql.slice(0, 60)}: ${body.error}`);
  return { ...body, ms: Math.round(ms) };
}

const AGGREGATE = "select count(*)::int as n, sum(id)::float8 as ids, sum(length(v))::float8 as chars, sum(hashtext(v))::float8 as hash from t";
const QUERIES: [string, string][] = [
  ["one row by key", "select * from t where id = 77777"],
  ["the same row again", "select * from t where id = 77777"],
  ["50 scattered rows", "select count(*)::int as n, sum(length(v))::int as chars from t where id = any (select g * 2399 from generate_series(1, 50) g)"],
  ["50 rows by a list of keys", `select count(*)::int as n, sum(length(v))::int as chars from t where id = any ('{${Array.from({ length: 50 }, (_, i) => 1200 + i * 2311)}}')`],
  ["100 rows by a range of another index", "select count(*)::int as n, sum(length(v))::int as chars from t where k between 5000 and 5099"],
  ["whole table", AGGREGATE],
  ["index-only count", "select count(*)::int as n from t where id between 1000 and 90000"],
  ["plpgsql with an exception handler", "do $$ declare n int; begin begin select count(*) into n from t where v like 'x%'; raise exception 'caught'; exception when others then null; end; end $$; select 1 as done"],
  ["cursor in a function", "select sum(total)::int as n from (select count_to(g * 1000) as total from generate_series(1, 5) g) s"],
  ["external sort and join", "select count(*)::int as n from (select a.id from t a join t b on a.id = b.id + 1 order by a.v desc) s"],
];

/** One table with every kind of index, small enough that all changes to it are still in the WAL a reader starts from. */
const KINDS = `create table kinds (id int primary key, tags int[], h int, p point, b int, s text, e vector(3));
  create index kinds_gin on kinds using gin (tags); create index kinds_hash on kinds using hash (h); create index kinds_gist on kinds using gist (p);
  create index kinds_brin on kinds using brin (b); create index kinds_spgist on kinds using spgist (s); create index kinds_hnsw on kinds using hnsw (e vector_l2_ops);
  insert into kinds select g, array[g % 50, g % 7], g % 97, point(g % 40, g % 30), g, md5(g::text), array[g % 11, g % 13, g % 17]::vector from generate_series(1, 1500) g`;
const CHANGE_KINDS = [
  "update kinds set tags = tags || 99, h = h + 1, p = point(p[0] + 1, p[1]), s = s || 'x', e = e + '[1,0,0]' where id % 3 = 0; delete from kinds where id % 5 = 0 or id > 1200",
  "vacuum kinds",
  "vacuum full pg_class",
  "create table later (id int); insert into later select generate_series(1, 300); update kinds set b = b + 5 where id % 7 = 0",
];
const byIndex = (index: string, sql: string): [string, string] => [index, `set enable_seqscan = off; ${sql}; reset enable_seqscan`];
const KINDS_QUERIES: [string, string][] = [
  ["everything", "select count(*)::int as n, sum(hashtext(kinds::text))::text as hash, (select count(*)::int from later) as later from kinds"],
  byIndex("gin", "select count(*)::int as n, sum(id)::int as ids from kinds where tags @> array[99]"),
  byIndex("hash", "select count(*)::int as n, sum(id)::int as ids from kinds where h = 13"),
  byIndex("gist", "select count(*)::int as n, sum(id)::int as ids from kinds where p <@ box '((3,3),(20,20))'"),
  byIndex("brin", "select count(*)::int as n, sum(id)::int as ids from kinds where b between 300 and 700"),
  byIndex("spgist", "select count(*)::int as n, sum(id)::int as ids from kinds where s ^@ 'a'"),
  byIndex("hnsw", "select sum(d)::float8 as distances from (select e <-> '[4,5,6]' as d from kinds order by d limit 10) nearest"),
  ["catalogs", "select count(*)::int as n, sum(relpages)::int as pages from pg_class"],
];

/** Shapes whose pages Postgres announces. One trip per row would take 50 or more. */
const BATCHED = /list of keys|range of another index/;
const MOST_BATCHED_TRIPS = 12;

async function compare(step: string, version: number, queries = QUERIES) {
  for (const [name, sql] of queries) {
    const before = await run("d1", "select 1", version);
    const full = await run("r1", sql, version);
    const onDemand = await run("d1", sql, version);
    assert.deepEqual(onDemand.rows, full.rows, `${step}: ${name}`);
    const trips = onDemand.fetchTrips - before.fetchTrips;
    if (BATCHED.test(name)) assert.ok(trips <= MOST_BATCHED_TRIPS, `${step}: ${name}: ${trips} trips`);
    console.log(`${step}: ${name.padEnd(34)} fetched ${String(onDemand.fetchedPages - before.fetchedPages).padStart(5)} pages in ${String(trips).padStart(3)} trips, ${String(onDemand.ms).padStart(5)} ms (full copy ${full.ms} ms)`);
  }
}

try {
  await server.start();
  await run("w1", "create table t (id int primary key, v text, k int); create index on t (k)");
  for (let first = 1; first <= ROWS; first += BATCH) {
    await run("w1", `insert into t select g, repeat(md5(g::text), 12), (g::bigint * 7919 % ${ROWS})::int from generate_series(${first}, ${first + BATCH - 1}) g`);
  }
  let { version } = await run("w1", `create function count_to(top int) returns int language plpgsql as $$
    declare r record; n int := 0; begin for r in select id from t where id <= top loop n := n + 1; end loop; return n; end $$`);

  const [full, onDemand] = [await run("r1", "select 1"), await run("d1", "select 1")];
  console.log(`first boot: on demand ${onDemand.ms} ms and ${onDemand.rowsWritten} rows written, full copy ${full.ms} ms and ${full.rowsWritten}`);
  const size = await run("w1", "select pg_table_size('t') / 8192 as pages");
  console.log(`table: ${size.rows[0].pages} pages, reader's cache: 2048`);
  await compare("fresh", version);

  ({ version } = await run("w1", "update t set v = repeat('x', 300) where id % 1000 = 0; delete from t where id % 777 = 0"));
  await compare("after an update", version);

  await run("w1", "vacuum full pg_class");
  ({ version } = await run("w1", "reindex table t"));
  await server.post("big/d1/crash");
  await compare("after rewriting an index and pg_class, and a restart", version);

  await run("w1", `create extension vector; ${KINDS}`);
  await run("w1", "checkpoint");
  for (const sql of CHANGE_KINDS) ({ version } = await run("w1", sql));
  await server.post("big/d1/crash");
  await compare("restarted with every kind of change to replay", version, KINDS_QUERIES);
  ({ version } = await run("w1", "update t set k = k + 1 where id % 500 = 3"));
  await server.post("big/d1/crash");
  // Only the rewritten pg_class has to be fetched, not the 240 rows' pages.
  const restarted = await run("d1", "select 1", version);
  assert.ok(restarted.fetchTrips <= 3, `starting took ${restarted.fetchTrips} trips`);

  const error = await server.post(`big/d1?atLeast=${version}`, "select 1 / (count(*) - count(*)) from t");
  assert.match(error.body.error, /division by zero/);
  assert.deepEqual((await run("d1", "select 1 as ok")).rows, [{ ok: 1 }]);
  console.log("PASS");
} finally {
  await server.dispose();
}
