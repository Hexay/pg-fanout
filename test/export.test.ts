import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { exportSql } from "../src/export-sql.ts";
import { pgDump } from "../src/pg-dump.ts";
import { localReader, localWriter, seededLog } from "./local.ts";

const wasm = new (WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module)(readFileSync(new URL("../engine/pg_dump.wasm", import.meta.url)));

const DATABASE = `
  create schema "My Shop"; create type "My Shop".mood as enum ('ok', 'it''s bad'); create domain positive as int check (value > 0);
  create table "My Shop"."Item" (id serial primary key, "the name" text not null, price numeric(8, 2), ratio float8, tags text[], doc jsonb,
    mood "My Shop".mood default 'ok', raw bytea, at timestamptz, span interval, code char(5), flag bool, twice int generated always as (id * 2) stored, gone int);
  alter table "My Shop"."Item" drop column gone;
  create index on "My Shop"."Item" using gin (doc);
  create table later (id int primary key); create table sale (item int references "My Shop"."Item" (id), later int references later (id), n positive);
  create table numbered (id int generated always as identity, v text); create table nothing (); insert into nothing default values; insert into nothing default values;
  create table self (id int primary key, parent int references self (id));
  create table parts (k int, v text) partition by range (k); create table parts1 partition of parts for values from (0) to (10); create table parts2 partition of parts for values from (10) to (20);
  create table base (a int); create table child (b int) inherits (base); insert into base values (1); insert into child values (2, 3);
  create view cheap as select id from "My Shop"."Item" where price < 5; create materialized view totals as select count(*) as n from "My Shop"."Item"; create unique index on totals (n);
  create function add(a int, b int) returns int language plpgsql as $$ begin return a + b; end $$;
  create function shout() returns trigger language plpgsql as $$ begin new.v = upper(new.v); return new; end $$;
  create table loud (v text); insert into loud values ('quiet'); create trigger shout before insert on loud for each row execute function shout();
  create sequence untouched start 7; create sequence prepared; select setval('prepared', 50, false);
  insert into "My Shop"."Item" ("the name", price, ratio, tags, doc, mood, raw, at, span, code, flag)
    select E'it''s \\\\ a\\n"name" é ' || g, g / 100.0, 1 / g::float8, array['a', null, 'c"d,'], jsonb_build_object('g', g, 'q', E'\\''), case when g % 2 = 0 then 'it''s bad' else 'ok' end::"My Shop".mood,
      decode('00ff5c27', 'hex'), '2026-01-01 00:00:00.123456+05'::timestamptz + g * interval '1 day', interval '1 mon 2 days 03:04:05.6', 'ab', g % 3 = 0 from generate_series(1, 3000) g;
  insert into "My Shop"."Item" ("the name", ratio, at) values ('', 'NaN', 'infinity'), ('nulls', '-Infinity', null);
  insert into later select generate_series(1, 5); insert into sale values (1, 5, 1), (null, null, null);
  insert into numbered (v) values ('a'), ('b'); insert into self values (1, null), (2, 1), (3, 3); update self set parent = 3 where id = 1;
  insert into parts select g, 'p' || g from generate_series(0, 19) g; refresh materialized view totals;
  insert into later select g from generate_series(100, 30000) g; delete from later where id between 1000 and 29000;
  create table wide (id int, v text); insert into wide select g, (select string_agg(md5((g * 1000 + i)::text), '') from generate_series(1, 3000) i) from generate_series(1, 40) g;`;

const hash = (table: string) => `(select md5(string_agg(t::text, '|' order by t::text)) from ${table} t)`;
const CONTENTS = `select ${['"My Shop"."Item"', "later", "sale", "numbered", "self", "parts", "only base", "child", "cheap", "totals", "loud", "wide"].map((name, i) => `${hash(name)} as t${i}`).join(", ")},
  (select count(*)::int from nothing) as nothing, add(2, 3) as added, nextval('"My Shop"."Item_id_seq"')::int as item, nextval('numbered_id_seq')::int as numbered,
  nextval('untouched')::int as untouched, nextval('prepared')::int as prepared, (select count(*)::int from pg_indexes where schemaname !~ '^pg_') as indexes, (select count(*)::int from pg_constraint) as constraints`;

test("an export recreates the database in another Postgres, and in this one", async () => {
  const log = seededLog();
  const writer = await localWriter(log);
  await writer.write(DATABASE);
  const reader = await localReader(log);
  const pieces: string[] = [];
  for await (const piece of exportSql(reader.pg, (args) => pgDump(reader.pg, wasm, args))) pieces.push(piece);
  assert.ok(Math.max(...pieces.map((piece) => piece.length)) < 2_000_000, "a piece is too large");
  assert.equal((await reader.pg.query<{ n: number }>("select count(*)::int as n from cheap")).rows[0]!.n, 499);

  const sql = pieces.join("");
  const expected = (await writer.pg.query(CONTENTS)).rows[0];
  const stock = new PGlite();
  await stock.exec(sql);
  assert.deepEqual((await stock.query(CONTENTS)).rows[0], expected);
  const other = await localWriter(seededLog());
  await other.write(sql);
  assert.deepEqual((await other.pg.query(CONTENTS)).rows[0], expected);
});
