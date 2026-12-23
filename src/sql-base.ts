import type { Delta, FileNode } from "./delta.ts";
import type { PageBase } from "./page-fs.ts";

export type SqlValue = string | number | null | Uint8Array;
export type Row = Record<string, unknown>;
export type SqlExec = (query: string, ...bindings: SqlValue[]) => Row[];

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS node (path TEXT PRIMARY KEY, ino INTEGER, is_dir INTEGER, mode INTEGER, size INTEGER)",
  "CREATE TABLE IF NOT EXISTS page (ino INTEGER, idx INTEGER, data BLOB, PRIMARY KEY (ino, idx))",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER)",
];

export const asBytes = (value: unknown) => (value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer));

export const toNode = (row: Row): FileNode => ({
  ino: Number(row.ino),
  isDir: Boolean(row.is_dir),
  mode: Number(row.mode),
  size: Number(row.size),
});

/** Counts billable row writes, which the Free plan caps per day for the whole account. */
export class DurableSql {
  rowsWritten = 0;
  private storage: SqlStorage;

  constructor(storage: SqlStorage) {
    this.storage = storage;
  }

  exec: SqlExec = (query, ...bindings) => {
    const cursor = this.storage.exec(query, ...bindings.map((v) => (v instanceof Uint8Array ? (v.slice().buffer as ArrayBuffer) : v)));
    const rows = cursor.toArray();
    this.rowsWritten += cursor.rowsWritten;
    return rows;
  };
}

/** One object's local copy of the database at a single version. A cache: the store is the truth. */
export class SqlBase implements PageBase {
  private sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
    for (const statement of SCHEMA) sql(statement);
  }

  version() {
    return Number(this.sql("SELECT value FROM meta WHERE key = 'version'")[0]?.value ?? 0);
  }

  setVersion(version: number) {
    this.sql("INSERT OR REPLACE INTO meta VALUES ('version', ?)", version);
  }

  *nodes(): Iterable<[string, FileNode]> {
    for (const row of this.sql("SELECT * FROM node ORDER BY path")) yield [String(row.path), toNode(row)];
  }

  readPage(ino: number, idx: number) {
    const [row] = this.sql("SELECT data FROM page WHERE ino = ? AND idx = ?", ino, idx);
    return row && asBytes(row.data);
  }

  apply({ nodes, cuts, pages }: Delta) {
    for (const { path, node } of nodes) {
      if (node) this.sql("INSERT OR REPLACE INTO node VALUES (?, ?, ?, ?, ?)", path, node.ino, Number(node.isDir), node.mode, node.size);
      else this.sql("DELETE FROM node WHERE path = ?", path);
    }
    for (const { ino, from } of cuts) this.sql("DELETE FROM page WHERE ino = ? AND idx >= ?", ino, from);
    for (const { ino, idx, data } of pages) {
      if (data) this.sql("INSERT OR REPLACE INTO page VALUES (?, ?, ?)", ino, idx, data);
      else this.sql("DELETE FROM page WHERE ino = ? AND idx = ?", ino, idx);
    }
  }
}
