import assert from "node:assert/strict";
import { test } from "node:test";
import { localWriter, seededLog } from "./local.ts";

const CHECKSUM = "select count(*)::int as n, coalesce(sum(hashtext(t::text)), 0)::text as sum from t";

test("a crashed writer's successor recovers every commit, whatever was going on", async () => {
  const log = seededLog();
  let writer = await localWriter(log);
  await writer.write("create table t (id int primary key, v text); create index on t (v)");
  for (let i = 0; i < 8; i++) {
    await writer.write(`insert into t select g, md5(g::text) from generate_series(${i * 100}, ${i * 100 + 99}) g`);
    await writer.write(`update t set v = md5(v) where id % 7 = ${i % 7}; delete from t where id % 31 = ${i}`);
    if (i % 3 === 1) await writer.write("checkpoint");
    const expected = (await writer.pg.query(CHECKSUM)).rows[0];
    // Never committed, never published, and the old Postgres is simply dropped.
    await writer.pg.exec("begin; update t set v = 'lost'");
    writer = await localWriter(log);
    assert.deepEqual((await writer.pg.query(CHECKSUM)).rows[0], expected, `round ${i}`);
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
