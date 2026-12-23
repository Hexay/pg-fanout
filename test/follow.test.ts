import assert from "node:assert/strict";
import { test } from "node:test";
import { localReader, localWriter, seededLog } from "./local.ts";

const CHECKSUM = "select count(*)::int as n, coalesce(sum(hashtext(t::text)), 0)::text as sum from t";
const CATALOG = `select count(*)::int as n, sum(hashtext(relname || relfilenode || relnatts))::text as sum from pg_class where relkind in ('r', 'i', 'S')`;

// Each step changes something a running Postgres caches: pages, statuses, file names, catalogs, plans.
const STEPS = [
  "insert into t select g, md5(g::text) from generate_series(1, 3000) g",
  "update t set v = 'updated' where id % 3 = 0",
  "begin; update t set v = 'never'; rollback",
  "delete from t where id % 5 = 0",
  "vacuum t",
  "alter table t add column extra int default 7",
  "vacuum full t",
  "create index t_extra on t (extra); reindex table t",
  "begin; select * from t where id = 1 for key share; savepoint a; update t set extra = 8 where id = 1; release a; commit",
  "begin; savepoint a; update t set extra = 9 where id = 2; rollback to a; update t set extra = 10 where id = 4; commit",
  "alter table t alter column extra type text using extra::text || '!'",
  "vacuum full pg_class",
  "vacuum full pg_type",
  "truncate t; insert into t values (1, 'after truncate', 'x')",
  "drop table t; create table t (id int primary key, v text, w int); insert into t select g, 'new', g from generate_series(1, 500) g",
  "create type mood as enum ('ok', 'great'); alter table t add column m mood default 'great'",
  "create or replace function f() returns int language plpgsql as $$ begin return (select count(*) from t); end $$",
  "checkpoint",
  "update t set w = w + 1",
];

test("every kind of change reaches running, lagging and new readers exactly", async () => {
  const log = seededLog();
  const { pg, write } = await localWriter(log);
  await write("create table t (id int primary key, v text); create index on t (v)");
  const [steady, lagging] = [await localReader(log), await localReader(log)];
  await lagging.pg.query(CHECKSUM);
  for (const [i, step] of STEPS.entries()) {
    await write(step);
    if (i % 6 === 5) log.fold({ keep: 0 });
    steady.follow();
    const readers = [steady];
    if (i % 5 === 4) {
      lagging.follow();
      readers.push(lagging, await localReader(log));
    }
    for (const query of [CHECKSUM, CATALOG]) {
      const expected = (await pg.query(query)).rows[0];
      for (const [who, reader] of readers.entries()) {
        for (const scans of ["on", "off"]) {
          await reader.pg.query(`set enable_seqscan = ${scans}`);
          assert.deepEqual((await reader.pg.query(query)).rows[0], expected, `reader ${who}, seqscan ${scans}, after: ${step}`);
        }
      }
    }
  }
  assert.deepEqual((await steady.pg.query("select f() as n")).rows, [{ n: 500 }]);
});

test("a reader can spill a sort to disk before and after a refresh", async () => {
  const log = seededLog();
  const { write } = await localWriter(log);
  await write("create table t as select g as id, md5(g::text) as v from generate_series(1, 30000) g");
  const reader = await localReader(log);
  await reader.pg.exec("set work_mem = '64kB'");
  for (let i = 0; i < 3; i++) {
    const { rows } = await reader.pg.query("select count(*)::int as n from (select v from t order by v offset 1) s");
    assert.deepEqual(rows, [{ n: 29999 }]);
    await write(`update t set v = md5(v) where id = ${i}`);
    reader.follow();
  }
});

test("a reader cannot write, even if asked nicely", async () => {
  const log = seededLog();
  await (await localWriter(log)).write("create table t (id int primary key, v text); create sequence s");
  const { pg, fs } = await localReader(log);
  await pg.query(CHECKSUM);
  await pg.exec("set default_transaction_read_only = off");
  for (const sql of ["insert into t values (0, 'x')", "create table u ()", "vacuum t", "begin read write", "select nextval('s')"]) {
    await assert.rejects(pg.exec(sql), `should refuse: ${sql}`);
    if (pg.isInTransaction()) await pg.exec("rollback");
  }
  assert.equal(fs.hasChanges(), false, "reading left dirty files behind");
});

test("hundreds of refreshes do not grow memory", async () => {
  const ownLog = seededLog();
  const { write } = await localWriter(ownLog);
  await write("create table t (id int primary key, v text); insert into t select g, 'x' from generate_series(1, 2000) g");
  const reader = await localReader(ownLog);
  const heap = () => reader.pg.Module.HEAPU8.length;
  let settled = 0;
  for (let i = 1; i <= 300; i++) {
    await write(`update t set v = '${i}' where id = ${i}`);
    reader.follow();
    assert.deepEqual((await reader.pg.query("select v from t where id = $1", [i])).rows, [{ v: String(i) }]);
    if (i === 50) settled = heap();
  }
  assert.equal(heap(), settled);
});
