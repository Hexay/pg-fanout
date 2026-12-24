import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeDelta, type Delta, encodeDelta, PAGE_BYTES } from "../src/delta.ts";
import { type FetchPages, OnDemandBase } from "../src/on-demand.ts";
import { SqlBase } from "../src/sql-base.ts";
import { memorySql } from "./local.ts";

const TABLE = 7;
const PAGES = 40;
const TABLE_FILE = { path: "/base/5/16384", node: { ino: TABLE, isDir: false, mode: 0o100600, size: PAGES * PAGE_BYTES } };
const page = (fill: number) => new Uint8Array(PAGE_BYTES).fill(fill);

/** As a commit arrives: every page is a view into one buffer. Only page `kept` is not replaced by the next commit. */
const commit = (kept: number): Delta =>
  decodeDelta(encodeDelta({ nodes: [TABLE_FILE], cuts: [], pages: [kept, ...Array.from({ length: 20 }, (_, i) => PAGES + i)].map((idx) => ({ ino: TABLE, idx, data: page(kept) })) }));

function assertHoldsOnlyItsPages(base: Pick<SqlBase, "readPage">) {
  for (let idx = 0; idx < PAGES; idx++) {
    const held = base.readPage(TABLE, idx)!;
    assert.equal(held[0], idx);
    assert.equal(held.buffer.byteLength, PAGE_BYTES, `page ${idx} keeps its whole commit in memory`);
  }
}

test("a recent page does not keep the rest of its commit in memory", () => {
  const base = new SqlBase(memorySql());
  for (let idx = 0; idx < PAGES; idx++) base.apply(commit(idx), idx + 1);
  assertHoldsOnlyItsPages(base);
});

test("a page cached on demand does not keep the rest of its commit, or of its fetch, in memory", async () => {
  const fetchPages: FetchPages = async (_version, ranges) =>
    ranges.map(({ from, count }) => {
      const fetched = new Uint8Array(count * PAGE_BYTES);
      return Array.from({ length: count }, (_, i) => fetched.subarray(i * PAGE_BYTES, (i + 1) * PAGE_BYTES).fill(from + i));
    });
  const base = new OnDemandBase(new SqlBase(memorySql()), fetchPages);
  base.apply({ nodes: [TABLE_FILE], cuts: [], pages: [] }, 1);
  for (let idx = 0; idx < PAGES; idx++) {
    try {
      base.readPage(TABLE, idx);
    } catch {
      assert.equal(await base.fetchMissing(), 0);
    }
  }
  assertHoldsOnlyItsPages(base);
  for (let idx = 0; idx < PAGES; idx++) base.apply(commit(idx), idx + 2);
  assertHoldsOnlyItsPages(base);
});
