import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlBase } from "../src/sql-base.ts";
import { boot, localWriter, memorySql, pullInto, seededLog } from "./local.ts";

const CHECKSUM = "select count(*)::int as n, coalesce(sum(hashtext(t::text)), 0)::text as sum from t";

test("a reader booted at any version sees exactly that commit", async () => {
  const log = seededLog();
  const { pg, write } = await localWriter(log);
  await write("create table t (id int primary key, v text); create index on t (v)");
  const expected = new Map<number, unknown>();
  const pagesPerCommit: number[] = [];
  for (let i = 0; i < 40; i++) {
    const statements = [
      `insert into t select g, md5(g::text) from generate_series(${i * 100}, ${i * 100 + 99}) g`,
      `update t set v = md5(v) where id % 7 = ${i % 7}`,
      `delete from t where id % 31 = ${i % 31}`,
    ];
    if (i % 10 === 9) statements.push("checkpoint");
    if (i === 15) statements.push("alter table t add column extra int default 5");
    if (i === 25) await write("vacuum full t");
    if (i === 30) statements.push("truncate t");
    const { version, pages } = await write(statements.join(";"));
    pagesPerCommit.push(pages);
    expected.set(version, (await pg.query(CHECKSUM)).rows[0]);
  }
  await pg.close();

  const incremental = new SqlBase(memorySql());
  for (const [version, checksum] of [...expected].filter((_, i) => i % 4 === 1 || i > 28)) {
    pullInto(incremental, log, version);
    const fresh = new SqlBase(memorySql());
    pullInto(fresh, log, version);
    for (const base of [incremental, fresh]) {
      const reader = await boot(base);
      assert.deepEqual((await reader.pg.query(CHECKSUM)).rows[0], checksum, `version ${version}`);
      await reader.pg.query("set enable_seqscan = off");
      assert.deepEqual((await reader.pg.query(CHECKSUM)).rows[0], checksum, `version ${version} by index`);
    }
  }
});

test("a zombie writer cannot publish", async () => {
  const log = seededLog();
  const old = await localWriter(log);
  await old.write("create table t (id int)");
  const successor = await localWriter(log);
  await assert.rejects(old.write("insert into t values (1)"), /fenced off/);
  await successor.write("insert into t values (2)");
  assert.deepEqual((await successor.pg.query("select id from t")).rows, [{ id: 2 }]);
});

test("a small commit publishes a handful of pages", async () => {
  const { write } = await localWriter(seededLog());
  await write("create table t (id int primary key, v text)");
  await write("insert into t values (1, 'x')");
  const { pages } = await write("insert into t values (2, 'y')");
  // WAL, the table, its index and the transaction status, with room for a WAL page boundary.
  assert.ok(pages <= 5, `published ${pages} pages`);
});
