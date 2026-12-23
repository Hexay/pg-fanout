import type { FileNode } from "./delta.ts";

export type SqlValue = string | number | null | Uint8Array;
export type Row = Record<string, unknown>;

export interface Sql {
  exec(query: string, ...bindings: SqlValue[]): Row[];
  transaction<T>(run: () => T): T;
}

export const asBytes = (value: unknown) => (value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer));

export const toNode = (row: Row): FileNode => ({
  ino: Number(row.ino),
  isDir: Boolean(row.is_dir),
  mode: Number(row.mode),
  size: Number(row.size),
});

/** Counts billable row writes, which the Free plan caps per day for the whole account. */
export class DurableSql implements Sql {
  rowsWritten = 0;
  private storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  exec(query: string, ...bindings: SqlValue[]) {
    const cursor = this.storage.sql.exec(query, ...bindings.map((v) => (v instanceof Uint8Array ? (v.slice().buffer as ArrayBuffer) : v)));
    const rows = cursor.toArray();
    this.rowsWritten += cursor.rowsWritten;
    return rows;
  }

  transaction<T>(run: () => T) {
    return this.storage.transactionSync(run);
  }
}
