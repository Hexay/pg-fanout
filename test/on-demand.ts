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

/** Shapes whose pages Postgres announces. One trip per row would take 50 or more. */
const BATCHED = /list of keys|range of another index/;
const MOST_BATCHED_TRIPS = 12;

async function compare(step: string, version: number) {
  for (const [name, sql] of QUERIES) {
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

  const error = await server.post(`big/d1?atLeast=${version}`, "select 1 / (count(*) - count(*)) from t");
  assert.match(error.body.error, /division by zero/);
  assert.deepEqual((await run("d1", "select 1 as ok")).rows, [{ ok: 1 }]);
  console.log("PASS");
} finally {
  await server.dispose();
}
