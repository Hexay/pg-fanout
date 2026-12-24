import { type Delta, type FileNode, ownPage } from "./delta.ts";
import { keyRange, Overlay, pageKey } from "./overlay.ts";
import type { PageBase } from "./page-fs.ts";
import { asBytes, type Sql, toNode } from "./sql.ts";

/** One integer-keyed row per page, so a page costs one billable row write. */
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS page (key INTEGER PRIMARY KEY, data BLOB)",
  "CREATE TABLE IF NOT EXISTS node (path TEXT PRIMARY KEY, ino INTEGER, is_dir INTEGER, mode INTEGER, size INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER) WITHOUT ROWID",
];

const SPILL_PAGES = 256;

/**
 * One object's local copy of the database at a single version.
 * It is a cache of the store, so recent changes stay in memory: after a restart they are pulled again.
 */
export class SqlBase implements PageBase {
  private sql: Sql;
  private recent = new Overlay();
  private current: number;
  /** Part of a pull was saved, but not yet the version it leads to. Without that, a restart would pull it all again. */
  private halfSaved = false;

  constructor(sql: Sql) {
    this.sql = sql;
    for (const statement of SCHEMA) sql.exec(statement);
    this.current = Number(sql.exec("SELECT value FROM meta WHERE key = 'version'")[0]?.value ?? 0);
  }

  version() {
    return this.current;
  }

  nodes(): Iterable<[string, FileNode]> {
    const nodes = new Map(this.sql.exec("SELECT * FROM node").map((row) => [String(row.path), toNode(row)]));
    for (const [path, node] of this.recent.nodes) node ? nodes.set(path, node) : nodes.delete(path);
    return nodes;
  }

  readPage(ino: number, idx: number) {
    const recent = this.recent.page(ino, idx);
    if (recent !== undefined) return recent ?? undefined;
    const [row] = this.sql.exec("SELECT data FROM page WHERE key = ?", pageKey(ino, idx));
    return row && asBytes(row.data);
  }

  /**
   * Leave `version` out for all but the last part of a pull. If a restart cuts the pull short, the saved version
   * is still the old one, and pulling from it again repairs any pages that were already saved.
   */
  apply(delta: Delta, version?: number) {
    // A delta of this size is spilled at once, so its pages are not worth copying.
    const spills = delta.pages.length >= SPILL_PAGES;
    this.recent.apply(spills ? delta : { ...delta, pages: delta.pages.map((page) => ({ ...page, data: ownPage(page.data) })) });
    if (version !== undefined) this.current = version;
    if (this.recent.pageCount() >= SPILL_PAGES || (this.halfSaved && version !== undefined)) this.spill(version);
  }

  /** Back to version 0. Dropping tables is billed far below deleting their rows. */
  clear() {
    this.recent.clear();
    this.current = 0;
    this.halfSaved = false;
    this.sql.transaction(() => {
      for (const table of ["page", "node", "meta"]) this.sql.exec(`DROP TABLE ${table}`);
      for (const statement of SCHEMA) this.sql.exec(statement);
    });
  }

  private spill(version?: number) {
    const { nodes, cuts, pages } = this.recent.toDelta();
    this.sql.transaction(() => {
      for (const { path, node } of nodes) {
        if (node) this.sql.exec("INSERT OR REPLACE INTO node VALUES (?, ?, ?, ?, ?)", path, node.ino, Number(node.isDir), node.mode, node.size);
        else this.sql.exec("DELETE FROM node WHERE path = ?", path);
      }
      for (const { ino, from } of cuts) this.sql.exec("DELETE FROM page WHERE key >= ? AND key < ?", ...keyRange(ino, from));
      for (const { ino, idx, data } of pages) this.sql.exec("INSERT OR REPLACE INTO page VALUES (?, ?)", pageKey(ino, idx), data);
      if (version !== undefined) this.sql.exec("INSERT OR REPLACE INTO meta VALUES ('version', ?)", version);
    });
    this.recent.clear();
    this.halfSaved = version === undefined;
  }
}
