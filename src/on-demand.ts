import { type Delta, type FileNode, ownPage, PAGE_BYTES, type PageRange } from "./delta.ts";
import { pageKey, splitKey } from "./overlay.ts";
import type { PageBase } from "./page-fs.ts";
import { FsError, isTablePath } from "./paths.ts";
import type { SqlBase } from "./sql-base.ts";

const CACHED_PAGES = 2048;
const FIRST_FETCH_PAGES = 16;
const LARGEST_FETCH_PAGES = 256;
const LARGEST_INDEX_FETCH_PAGES = 64;
const MOST_ANNOUNCED_PAGES = 512;
const SPECIAL_SPACE_OFFSET = 16;

/** The pages of each range at one version, or `undefined` if the store no longer has that version. */
export type FetchPages = (version: number, ranges: PageRange[]) => Promise<(Uint8Array | null)[][] | undefined>;

const HOLE = new Uint8Array(0);

/** Only index pages have private space at their end. */
const isIndexPage = (page: Uint8Array) => new DataView(page.buffer, page.byteOffset).getUint16(SPECIAL_SPACE_OFFSET, true) % PAGE_BYTES !== 0;

/**
 * A base that holds the system catalogs, and gets pages of tables and indexes when Postgres asks for them.
 * Those stay in memory only, so reading a big table costs no storage and no row writes.
 */
export class OnDemandBase implements PageBase {
  fetchedPages = 0;
  trips = 0;
  /** Why the last fetch failed, until taken. The query it was for has failed too, and can be run again. */
  private failure?: string;
  private catalogs: SqlBase;
  private fetchPages: FetchPages;
  private tables = new Map<number, number>();
  private inoOf = new Map<string, number>();
  /** Least recently used first. */
  private cache = new Map<number, Uint8Array>();
  /** Missing pages that were asked for or announced since the last fetch. The query is stopped at `needed`. */
  private wanted = new Set<number>();
  private needed?: { ino: number; idx: number; announced: boolean };
  /** How much to fetch at the next miss in an index. */
  private indexFetch = new Map<number, number>();
  /** Where the last fetch from each file ended, and how much it was meant to get. */
  private lastFetch = new Map<number, { end: number; size: number }>();

  constructor(catalogs: SqlBase, fetchPages: FetchPages) {
    this.catalogs = catalogs;
    this.fetchPages = fetchPages;
    for (const [path, node] of catalogs.nodes()) this.noteNode(path, node);
  }

  version() {
    return this.catalogs.version();
  }

  nodes() {
    return this.catalogs.nodes();
  }

  readPage(ino: number, idx: number) {
    if (!this.tables.has(ino)) return this.catalogs.readPage(ino, idx);
    const key = pageKey(ino, idx);
    const page = this.cache.get(key);
    if (!page) {
      this.needed = { ino, idx, announced: this.wanted.has(key) };
      if (this.wanted.size < MOST_ANNOUNCED_PAGES) this.wanted.add(key);
      throw new FsError("EAGAIN", `page ${idx} of file ${ino}`);
    }
    this.cache.delete(key);
    this.cache.set(key, page);
    return page;
  }

  /** `lossy`: the delta may leave out table pages that changed. */
  apply(delta: Delta, version?: number, lossy = false) {
    if (lossy) this.cache.clear();
    this.forgetWanted();
    for (const { path, node } of delta.nodes) this.noteNode(path, node);
    for (const { ino, from } of delta.cuts) {
      for (const key of this.cache.keys()) if (splitKey(key).ino === ino && splitKey(key).idx >= from) this.cache.delete(key);
    }
    for (const { ino, idx, data } of delta.pages) if (this.cache.has(pageKey(ino, idx))) this.cache.set(pageKey(ino, idx), ownPage(data));
    this.catalogs.apply({ ...delta, pages: delta.pages.filter(({ ino }) => !this.tables.has(ino)) }, version);
  }

  clear() {
    this.catalogs.clear();
    for (const held of [this.tables, this.inoOf, this.cache, this.indexFetch, this.lastFetch]) held.clear();
    this.forgetWanted();
  }

  /** Called by Postgres, paused in the middle of a read. 0 means it can try that read again. */
  fetchMissing = async (): Promise<number> => {
    const ranges = this.wantedRanges();
    try {
      const fetched = await this.fetchPages(this.version(), ranges);
      if (!fetched) throw new Error(`version ${this.version()} is gone from the store`);
      ranges.forEach((range, i) => this.keep(range, fetched[i]!));
      this.trips++;
      this.forgetWanted();
      for (const key of this.cache.keys()) {
        if (this.cache.size <= CACHED_PAGES) break;
        this.cache.delete(key);
      }
      return 0;
    } catch (error) {
      this.failure = String(error);
      return -1;
    }
  };

  takeFailure() {
    const failure = this.failure;
    this.failure = undefined;
    return failure;
  }

  /** Whether a read failed for want of a page because Postgres could not pause, as while it boots. */
  isWaiting() {
    return this.needed !== undefined;
  }

  private keep({ ino, from }: PageRange, pages: (Uint8Array | null)[]) {
    pages.forEach((page, i) => this.cache.set(pageKey(ino, from + i), page ? ownPage(page) : HOLE));
    this.fetchedPages += pages.length;
    const first = pages.find((page) => page !== null);
    if (first && isIndexPage(first) && !this.indexFetch.has(ino)) this.indexFetch.set(ino, FIRST_FETCH_PAGES * 2);
  }

  /** For when nobody waits for them any more. */
  forgetWanted() {
    this.wanted.clear();
    this.needed = undefined;
  }

  /** The needed page comes last, so it is the last one the cache would drop. */
  private wantedRanges(): PageRange[] {
    const { ino, idx, announced } = this.needed!;
    const around = this.readAhead(ino, idx, announced);
    const ranges: PageRange[] = [];
    for (const key of [...this.wanted].sort((a, b) => a - b)) {
      const page = splitKey(key);
      if (page.ino === ino && page.idx >= around.from && page.idx < around.from + around.count) continue;
      const last = ranges.at(-1);
      if (last?.ino === page.ino && last.from + last.count === page.idx) last.count++;
      else ranges.push({ ino: page.ino, from: page.idx, count: 1 });
    }
    return [...ranges, around];
  }

  /** Doubles while a file is read in order, and with every miss in an index: a query that looks up many keys needs most of it. */
  private readAhead(ino: number, idx: number, announced: boolean): PageRange {
    const last = this.lastFetch.get(ino);
    const inOrder = last !== undefined && this.holdsAll(ino, last.end, idx);
    const inIndex = this.indexFetch.get(ino);
    let [from, size] = [idx, FIRST_FETCH_PAGES];
    if (inOrder) size = Math.min(last.size * 2, LARGEST_FETCH_PAGES);
    else if (inIndex) [from, size] = [Math.floor(idx / inIndex) * inIndex, inIndex];
    if (inIndex) this.indexFetch.set(ino, Math.min(inIndex * 2, LARGEST_INDEX_FETCH_PAGES));
    // Whoever announces scattered pages names all of them.
    const count = announced && !inOrder && !inIndex ? 1 : Math.max(1, Math.min(size, this.tables.get(ino)! - from));
    this.lastFetch.set(ino, { end: from + count, size });
    return { ino, from, count };
  }

  /** Whether a scan that got to `end` would next miss `idx`, having found what lies between in memory. */
  private holdsAll(ino: number, end: number, idx: number) {
    if (idx < end || idx - end > CACHED_PAGES) return false;
    for (let between = end; between < idx; between++) if (!this.cache.has(pageKey(ino, between))) return false;
    return true;
  }

  private dropTable(ino: number) {
    this.tables.delete(ino);
    this.indexFetch.delete(ino);
    this.lastFetch.delete(ino);
  }

  private noteNode(path: string, node: FileNode | null) {
    if (!isTablePath(path)) {
      if (node) this.dropTable(node.ino);
      return;
    }
    const before = this.inoOf.get(path);
    if (before !== undefined && before !== node?.ino) this.dropTable(before);
    if (!node) return void this.inoOf.delete(path);
    this.inoOf.set(path, node.ino);
    this.tables.set(node.ino, Math.ceil(node.size / PAGE_BYTES));
  }
}
