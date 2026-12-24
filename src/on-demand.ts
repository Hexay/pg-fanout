import { type Delta, type FileNode, ownPage, PAGE_BYTES } from "./delta.ts";
import { pageKey, splitKey } from "./overlay.ts";
import type { PageBase } from "./page-fs.ts";
import { FsError, isTablePath } from "./paths.ts";
import type { SqlBase } from "./sql-base.ts";

const CACHED_PAGES = 2048;
const FIRST_FETCH_PAGES = 16;
const LARGEST_FETCH_PAGES = 256;

/** Pages of one file at one version, or `undefined` if the store no longer has that version. */
export type FetchPages = (version: number, ino: number, from: number, count: number) => Promise<(Uint8Array | null)[] | undefined>;

const HOLE = new Uint8Array(0);

/**
 * A base that holds the system catalogs, and gets pages of tables and indexes when Postgres asks for them.
 * Those stay in memory only, so reading a big table costs no storage and no row writes.
 */
export class OnDemandBase implements PageBase {
  fetchedPages = 0;
  /** Why the last fetch failed, until taken. The query it was for has failed too, and can be run again. */
  private failure?: string;
  private catalogs: SqlBase;
  private fetchPages: FetchPages;
  private tables = new Map<number, number>();
  private inoOf = new Map<string, number>();
  /** Least recently used first. */
  private cache = new Map<number, Uint8Array>();
  private wanted?: { ino: number; idx: number };
  private lastFetch = { ino: 0, end: 0, count: 0 };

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
      this.wanted = { ino, idx };
      throw new FsError("EAGAIN", `page ${idx} of file ${ino}`);
    }
    this.cache.delete(key);
    this.cache.set(key, page);
    return page;
  }

  /** `lossy`: the delta may leave out table pages that changed. */
  apply(delta: Delta, version?: number, lossy = false) {
    if (lossy) this.cache.clear();
    for (const { path, node } of delta.nodes) this.noteNode(path, node);
    for (const { ino, from } of delta.cuts) {
      for (const key of this.cache.keys()) if (splitKey(key).ino === ino && splitKey(key).idx >= from) this.cache.delete(key);
    }
    for (const { ino, idx, data } of delta.pages) if (this.cache.has(pageKey(ino, idx))) this.cache.set(pageKey(ino, idx), ownPage(data));
    this.catalogs.apply({ ...delta, pages: delta.pages.filter(({ ino }) => !this.tables.has(ino)) }, version);
  }

  clear() {
    this.catalogs.clear();
    for (const held of [this.tables, this.inoOf, this.cache]) held.clear();
  }

  /** Called by Postgres, paused in the middle of a read. 0 means it can try that read again. */
  fetchMissing = async (): Promise<number> => {
    const { ino, idx } = this.wanted!;
    const count = this.fetchSize(ino, idx);
    try {
      const pages = await this.fetchPages(this.version(), ino, idx, count);
      if (!pages) throw new Error(`version ${this.version()} is gone from the store`);
      pages.forEach((page, i) => this.cache.set(pageKey(ino, idx + i), page ? ownPage(page) : HOLE));
      this.fetchedPages += count;
      this.wanted = undefined;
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
    return this.wanted !== undefined;
  }

  /** Doubles while a file is read in order; index lookups stay small. */
  private fetchSize(ino: number, idx: number) {
    const inOrder = this.lastFetch.ino === ino && this.lastFetch.end === idx;
    const wanted = inOrder ? Math.min(this.lastFetch.count * 2, LARGEST_FETCH_PAGES) : FIRST_FETCH_PAGES;
    const count = Math.max(1, Math.min(wanted, this.tables.get(ino)! - idx));
    this.lastFetch = { ino, end: idx + count, count: wanted };
    return count;
  }

  private noteNode(path: string, node: FileNode | null) {
    if (!isTablePath(path)) {
      if (node) this.tables.delete(node.ino);
      return;
    }
    const before = this.inoOf.get(path);
    if (before !== undefined && before !== node?.ino) this.tables.delete(before);
    if (!node) return void this.inoOf.delete(path);
    this.inoOf.set(path, node.ino);
    this.tables.set(node.ino, Math.ceil(node.size / PAGE_BYTES));
  }
}
