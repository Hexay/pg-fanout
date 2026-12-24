import { decodeDelta, type PageRange } from "./delta.ts";
import { keyRange, pageKey } from "./overlay.ts";
import { asBytes, type Sql } from "./sql.ts";

/** Finds single pages as they were at an older version, for as long as that version is not folded. */
export class PageHistory {
  private sql: Sql;
  /** Log rows holding each page, oldest first. Built on first use: most stores serve no on-demand readers. */
  private rowsOf?: Map<number, number[]>;
  private cuts: { seq: number; ino: number; from: number }[] = [];

  constructor(sql: Sql) {
    this.sql = sql;
  }

  /** The pages of each range, given that log rows from `end` on are too new. `null` is a page of zeros. */
  read(end: number, ranges: PageRange[]) {
    const payloads = new Map<number, Map<number, Uint8Array>>();
    return ranges.map((range) => this.readRange(end, range, payloads));
  }

  private readRange(end: number, { ino, from, count }: PageRange, payloads: Map<number, Map<number, Uint8Array>>): (Uint8Array | null)[] {
    const index = this.index();
    const folded = this.foldedPages(ino, from, count);
    const cuts = this.cuts.filter((cut) => cut.ino === ino && cut.seq < end);
    return Array.from({ length: count }, (_, i) => {
      const key = pageKey(ino, from + i);
      const written = index.get(key)?.findLast((seq) => seq < end) ?? -1;
      // A row's pages are applied after its own cuts.
      if (cuts.some((cut) => cut.from <= from + i && cut.seq > written)) return null;
      if (written < 0) return folded.get(key) ?? null;
      if (!payloads.has(written)) payloads.set(written, this.pagesIn(written));
      return payloads.get(written)!.get(key)!;
    });
  }

  added(seq: number) {
    if (!this.rowsOf) return;
    const { cuts, pages } = this.row(seq);
    for (const { ino, from } of cuts) this.cuts.push({ seq, ino, from });
    for (const { ino, idx } of pages) {
      const key = pageKey(ino, idx);
      const rows = this.rowsOf.get(key);
      if (rows) rows.push(seq);
      else this.rowsOf.set(key, [seq]);
    }
  }

  /** Call when log rows were removed. */
  forget() {
    this.rowsOf = undefined;
    this.cuts = [];
  }

  private index() {
    if (this.rowsOf) return this.rowsOf;
    this.rowsOf = new Map();
    for (const { seq } of this.sql.exec("SELECT seq FROM log ORDER BY seq")) this.added(Number(seq));
    return this.rowsOf;
  }

  private foldedPages(ino: number, from: number, count: number) {
    const end = Math.min(pageKey(ino, from + count), keyRange(ino, 0)[1]);
    const rows = this.sql.exec("SELECT key, data FROM page WHERE key >= ? AND key < ?", pageKey(ino, from), end);
    return new Map(rows.map((row) => [Number(row.key), asBytes(row.data)]));
  }

  private pagesIn(seq: number) {
    return new Map(this.row(seq).pages.map(({ ino, idx, data }) => [pageKey(ino, idx), data]));
  }

  private row(seq: number) {
    return decodeDelta(asBytes(this.sql.exec("SELECT payload FROM log WHERE seq = ?", seq)[0]!.payload));
  }
}
