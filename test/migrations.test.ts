import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureMigrated, forgetMigrated } from "../src/migrated.ts";
import { applyMigrations, hashesOf, MigrationNote } from "../src/migrations.ts";
import { localReader, localWriter, memorySql, seededLog } from "./local.ts";

const FIRST = "create table a (id int primary key);\ninsert into a values (1);";
const SECOND = "alter table a add column note text default 'x'";

async function setUp() {
  const log = seededLog();
  const writer = await localWriter(log);
  let published = 0;
  const migrate = async (...migrations: string[]) =>
    applyMigrations(writer.pg, migrations, await hashesOf(migrations), async () => {
      published++;
      await writer.write("select 1");
    });
  const rows = async (sql: string) => (await writer.pg.query(sql)).rows;
  return { log, writer, migrate, rows, published: () => published };
}

test("applies what is missing, in order and only once", async () => {
  const { log, migrate, rows, published } = await setUp();
  assert.equal(await migrate(FIRST), undefined);
  assert.equal(await migrate(FIRST, SECOND), undefined);
  assert.equal(await migrate(FIRST, SECOND), undefined);
  assert.equal(published(), 2);
  assert.deepEqual(await rows("select * from a"), [{ id: 1, note: "x" }]);
  assert.deepEqual(await rows("select id from fanout.migrations order by id"), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual((await (await localReader(log)).pg.query("select note from a")).rows, [{ note: "x" }], "a reader sees them");
});

test("a list that is behind, or has other line endings, changes nothing", async () => {
  const { migrate, published } = await setUp();
  await migrate(FIRST, SECOND);
  assert.equal(await migrate(FIRST), undefined);
  assert.equal(await migrate(FIRST.replaceAll("\n", "\r\n"), SECOND), undefined);
  assert.equal(published(), 2);
});

test("a changed migration is refused", async () => {
  const { migrate, rows } = await setUp();
  await migrate(FIRST);
  assert.match((await migrate(`${FIRST} -- edited`, SECOND))!.message, /^migration 1 was changed after it was applied/);
  assert.deepEqual(await rows("select * from a"), [{ id: 1 }]);
});

test("a failing migration leaves nothing behind, keeps the ones before it, and can be corrected", async () => {
  const { migrate, rows } = await setUp();
  const error = await migrate(FIRST, "insert into a values (2); insert into a values (1)", SECOND);
  assert.match(error!.message, /^migration 2 failed: duplicate key/);
  assert.equal(error!.code, "23505");
  assert.deepEqual(await rows("select * from a"), [{ id: 1 }]);
  assert.equal(await migrate(FIRST, SECOND), undefined);
});

test("a migration that ends its transaction is refused", async () => {
  const { migrate, writer } = await setUp();
  assert.match((await migrate("create table b (); commit"))!.message, /must not end its own transaction/);
  assert.equal(writer.pg.isInTransaction(), false);
});

test("a migration made by pg_dump does not leave its settings behind", async () => {
  const { migrate, rows } = await setUp();
  assert.equal(await migrate("select set_config('search_path', '', false); create table public.b (id int)", "insert into b values (1)"), undefined);
  assert.deepEqual(await rows("select id from b"), [{ id: 1 }]);
});

test("the store's note covers what was applied, and lists behind it", async () => {
  const sql = memorySql();
  const note = new MigrationNote(sql);
  assert.equal(note.covers(["x"]), false);
  note.write(["x", "y"]);
  const reopened = new MigrationNote(sql);
  assert.deepEqual([["x", "y"], ["x"], ["x", "y", "z"], ["y"]].map((wanted) => reopened.covers(wanted)), [true, true, false, false]);
});

test("each isolate asks once per database and list, and again after a failure or a restore", async () => {
  const namespace = {};
  const calls: string[] = [];
  let isNoted = false;
  const ensure = (name: string, migrations: string[], fails = false) =>
    ensureMigrated(namespace, name, migrations, {
      check: async () => (calls.push("check"), isNoted ? 7 : undefined),
      apply: async () => {
        calls.push("apply");
        if (fails) throw new Error("no");
        return 5;
      },
    });
  const during = async (run: () => Promise<unknown>) => {
    calls.length = 0;
    await run();
    return calls.join(" ");
  };
  await assert.rejects(ensure("one", [FIRST], true));
  assert.equal(await during(() => ensure("one", [FIRST])), "check apply");
  assert.equal(await during(async () => assert.equal(await ensure("one", [FIRST]), 5)), "");
  assert.equal(await during(() => ensure("one", [FIRST, SECOND])), "check apply");
  isNoted = true;
  assert.equal(await during(async () => assert.equal(await ensure("two", [FIRST]), 7)), "check");
  forgetMigrated(namespace, "two");
  assert.equal(await during(() => ensure("two", [FIRST])), "check");
});
