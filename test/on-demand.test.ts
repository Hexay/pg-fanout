import assert from "node:assert/strict";
import { test } from "node:test";
import { type Delta, PAGE_BYTES, type PageRange } from "../src/delta.ts";
import { OnDemandBase } from "../src/on-demand.ts";
import { SqlBase } from "../src/sql-base.ts";
import { memorySql } from "./local.ts";

const [TABLE, INDEX, PAGES] = [7, 8, 1000];
const INDEX_SPECIAL_SPACE = PAGE_BYTES - 16;
const file = (ino: number) => ({ path: `/base/5/${16384 + ino}`, node: { ino, isDir: false, mode: 0o100600, size: PAGES * PAGE_BYTES } });

function newBase() {
  const trips: PageRange[][] = [];
  const base = new OnDemandBase(new SqlBase(memorySql()), async (_version, ranges) => {
    trips.push(ranges);
    return ranges.map(({ ino, count }) =>
      Array.from({ length: count }, () => {
        const page = new Uint8Array(PAGE_BYTES);
        new DataView(page.buffer).setUint16(16, ino === INDEX ? INDEX_SPECIAL_SPACE : PAGE_BYTES, true);
        return page;
      }),
    );
  });
  const files: Delta = { nodes: [file(TABLE), file(INDEX)], cuts: [], pages: [] };
  base.apply(files, 1);
  const isMissing = (ino: number, idx: number) => {
    try {
      base.readPage(ino, idx);
      return false;
    } catch {
      return true;
    }
  };
  const need = async (ino: number, idx: number) => {
    while (isMissing(ino, idx)) assert.equal(await base.fetchMissing(), 0);
  };
  return { base, trips, isMissing, need };
}

test("announced pages come in one trip, and nothing else with them", async () => {
  const { trips, isMissing, need } = newBase();
  const announced = [900, 5, 6, 400];
  for (const idx of announced) assert.ok(isMissing(TABLE, idx));
  await need(TABLE, 5);
  for (const idx of announced) assert.ok(!isMissing(TABLE, idx));
  assert.equal(trips.length, 1);
  assert.equal(trips[0]!.reduce((sum, { count }) => sum + count, 0), announced.length);
});

test("announcements are forgotten when the snapshot changes", async () => {
  const { base, trips, isMissing, need } = newBase();
  isMissing(TABLE, 900);
  base.apply({ nodes: [], cuts: [], pages: [] }, 2);
  await need(TABLE, 5);
  assert.deepEqual(trips, [[{ ino: TABLE, from: 5, count: 16 }]]);
});

test("scattered lookups fetch ever more of an index, but not of a table", async () => {
  const lookups = Array.from({ length: 100 }, (_, i) => (i * 617) % PAGES);
  const [index, table] = [newBase(), newBase()];
  for (const idx of lookups) await index.need(INDEX, idx);
  for (const idx of lookups) await table.need(TABLE, idx);
  assert.ok(index.trips.length <= 2 + Math.ceil(PAGES / 64), `${index.trips.length} trips`);
  assert.ok(table.trips.every(([range]) => range!.count <= 16));
});

test("a scan reads ahead past pages it finds in memory, even if it announces the rest", async () => {
  const { trips, isMissing, need } = newBase();
  for (let idx = 3; idx < PAGES; idx += 40) await need(TABLE, idx);
  trips.length = 0;
  for (let idx = 0; idx < PAGES; idx++) {
    if (idx % 2) isMissing(TABLE, idx);
    await need(TABLE, idx);
  }
  assert.ok(trips.length <= 12, `${trips.length} trips`);
});
