import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { exportSql } from "../src/export-sql.ts";
import { pgDump } from "../src/pg-dump.ts";
import { localReader, localWriter, seededLog } from "./local.ts";

const wasm = new (WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module)(readFileSync(new URL("../engine/pg_dump.wasm", import.meta.url)));
const DIMENSIONS = 48;
const NEAREST = 10;
/** None is a multiple of 7: the test deletes those. */
const TARGETS = [1, 78, 500, 1234, 1998];
/** The same everywhere, so every copy can be compared with a plain calculation. */
const VECTOR = `(select array_agg(sin(g * 0.37 * i + i)::real order by i) from generate_series(1, ${DIMENSIONS}) i)::vector`;
const DATABASE = `
  create extension vector;
  create table item (id int primary key, spot vector(${DIMENSIONS}), half halfvec(${DIMENSIONS}));
  insert into item select g, ${VECTOR}, ${VECTOR}::halfvec from generate_series(1, 2000) g;
  create index by_hnsw on item using hnsw (spot vector_cosine_ops);
  create index by_ivfflat on item using ivfflat (half halfvec_l2_ops) with (lists = 20);
  analyze item`;

const search = (column: string, operator: string, id: number) =>
  `select id from item order by ${column} ${operator} (select ${column} from item where id = ${id}) limit ${NEAREST}`;

async function nearest(pg: PGlite, column: string, operator: string, index?: string) {
  await pg.exec(`set enable_seqscan = ${index ? "off" : "on"}; set enable_indexscan = ${index ? "on" : "off"}; set hnsw.ef_search = 100; set ivfflat.probes = 10`);
  const plan = JSON.stringify((await pg.query(`explain ${search(column, operator, 1)}`)).rows);
  assert.equal(plan.includes(`using ${index}`), index !== undefined, plan);
  const found: number[][] = [];
  for (const id of TARGETS) found.push((await pg.query<{ id: number }>(search(column, operator, id))).rows.map((row) => row.id));
  return found;
}

/** Index searches are approximate, but every copy has the same index, so it must give the same answer. */
async function compare(writer: PGlite, reader: PGlite) {
  for (const [column, operator, index] of [["spot", "<=>", "by_hnsw"], ["half", "<->", "by_ivfflat"]] as const) {
    const exact = await nearest(writer, column, operator);
    const byIndex = await nearest(writer, column, operator, index);
    assert.deepEqual(await nearest(reader, column, operator), exact);
    assert.deepEqual(await nearest(reader, column, operator, index), byIndex);
    const right = byIndex.flatMap((ids, i) => ids.filter((id) => exact[i]!.includes(id))).length;
    assert.ok(right >= 0.9 * TARGETS.length * NEAREST, `${index} found only ${right} of the nearest rows`);
  }
}

test("pgvector searches agree on the writer, a reader that follows it, and an imported export", async () => {
  const log = seededLog();
  const writer = await localWriter(log);
  const reader = await localReader(log);
  await writer.write(DATABASE);
  await reader.follow();
  await compare(writer.pg, reader.pg);

  await writer.write(`delete from item where id % 7 = 0; insert into item select g, ${VECTOR}, ${VECTOR}::halfvec from generate_series(2001, 2300) g`);
  await reader.follow();
  await compare(writer.pg, reader.pg);
  await writer.write("vacuum item");
  await reader.follow();
  await compare(writer.pg, reader.pg);

  let sql = "";
  for await (const piece of exportSql(reader.pg, (args) => pgDump(reader.pg, wasm, args))) sql += piece;
  const copy = await localWriter(seededLog());
  await copy.write(sql);
  for (const [column, operator] of [["spot", "<=>"], ["half", "<->"]] as const) {
    assert.deepEqual(await nearest(copy.pg, column, operator), await nearest(writer.pg, column, operator));
  }
});
