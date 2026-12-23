import type { Delta, Horizon, PageChange } from "./delta.ts";
import { asBytes, type Row, type SqlExec, toNode } from "./sql-base.ts";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS node_version (
    path TEXT, version INTEGER, ino INTEGER, is_dir INTEGER, mode INTEGER, size INTEGER, PRIMARY KEY (path, version))`,
  "CREATE TABLE IF NOT EXISTS page_version (ino INTEGER, idx INTEGER, version INTEGER, data BLOB, PRIMARY KEY (ino, idx, version))",
  "CREATE INDEX IF NOT EXISTS page_by_version ON page_version (version, ino, idx)",
  "CREATE TABLE IF NOT EXISTS horizon (version INTEGER PRIMARY KEY, epoch INTEGER, xid INTEGER, multi INTEGER, multi_offset INTEGER)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER)",
];

const PULL_PAGES = 256;

export interface PageCursor {
  ino: number;
  idx: number;
}

export interface PullPart {
  delta: Delta;
  /** The version all parts add up to. */
  version: number;
  /** Absent for the empty cluster. */
  horizon?: Horizon;
  /** Absent on the last part. */
  next?: PageCursor;
}

export class FencedError extends Error {
  constructor(epoch: number, current: number) {
    super(`writer epoch ${epoch} was fenced off by epoch ${current}`);
    this.name = "FencedError";
  }
}

/** Every page and path at every published version. Callers wrap mutations in a transaction. */
export class VersionLog {
  private sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
    for (const statement of SCHEMA) sql(statement);
  }

  head() {
    return this.meta("head");
  }

  acquireEpoch() {
    const epoch = this.meta("epoch") + 1;
    this.setMeta("epoch", epoch);
    return epoch;
  }

  /** Makes `delta` version `base + 1`, or throws if this writer is no longer the writer. */
  publish(epoch: number, base: number, delta: Delta, horizon?: Horizon) {
    const current = this.meta("epoch");
    if (epoch !== current) throw new FencedError(epoch, current);
    if (base !== this.head()) throw new Error(`publish on version ${base}, but head is ${this.head()}`);
    const version = base + 1;
    this.append(version, delta);
    if (horizon) this.sql("INSERT INTO horizon VALUES (?, ?, ?, ?, ?)", version, ...horizon);
    this.setMeta("head", version);
    return version;
  }

  /**
   * The net change over (after, upTo], in parts. Later parts must repeat the first part's version as `upTo`.
   * Applying a part twice is harmless.
   */
  pull(after: number, upTo = this.head(), cursor?: PageCursor): PullPart {
    const pages = this.changedPages(after, upTo, cursor ?? { ino: -1, idx: -1 });
    const last = pages.at(-1);
    return {
      version: upTo,
      horizon: this.horizonOf(upTo),
      delta: { nodes: cursor ? [] : this.changedNodes(after, upTo), cuts: [], pages },
      ...(last && pages.length === PULL_PAGES ? { next: { ino: last.ino, idx: last.idx } } : {}),
    };
  }

  storedPages() {
    return Number(this.sql("SELECT COUNT(*) AS n FROM page_version")[0]?.n);
  }

  private horizonOf(version: number) {
    const [row] = this.sql("SELECT epoch, xid, multi, multi_offset FROM horizon WHERE version = ?", version);
    return row && (Object.values(row).map(Number) as Horizon);
  }

  private append(version: number, { nodes, cuts, pages }: Delta) {
    for (const { path, node } of nodes) {
      const values = node ? [node.ino, Number(node.isDir), node.mode, node.size] : [null, null, null, null];
      this.sql("INSERT INTO node_version VALUES (?, ?, ?, ?, ?, ?)", path, version, ...values);
    }
    for (const { ino, from } of cuts) {
      this.sql(
        "INSERT INTO page_version SELECT ino, idx, ?, NULL FROM (SELECT DISTINCT ino, idx FROM page_version WHERE ino = ? AND idx >= ?)",
        version, ino, from,
      );
    }
    for (const { ino, idx, data } of pages) this.sql("INSERT OR REPLACE INTO page_version VALUES (?, ?, ?, ?)", ino, idx, version, data);
  }

  private changedNodes(after: number, upTo: number) {
    const rows = this.sql(
      "SELECT path, MAX(version), ino, is_dir, mode, size FROM node_version WHERE version > ? AND version <= ? GROUP BY path ORDER BY path",
      after, upTo,
    );
    return rows.map((row) => ({ path: String(row.path), node: row.ino === null ? null : toNode(row) }));
  }

  private changedPages(after: number, upTo: number, { ino, idx }: PageCursor): PageChange[] {
    // From scratch, walk the primary key; for a small step, the version index avoids scanning the database.
    const index = after === 0 ? "" : "INDEXED BY page_by_version";
    const rows = this.sql(
      `SELECT ino, idx, MAX(version), data FROM page_version ${index}
       WHERE version > ? AND version <= ? AND (ino, idx) > (?, ?) GROUP BY ino, idx ORDER BY ino, idx LIMIT ?`,
      after, upTo, ino, idx, PULL_PAGES,
    );
    return rows.map((row: Row) => ({
      ino: Number(row.ino),
      idx: Number(row.idx),
      data: row.data === null ? null : asBytes(row.data),
    }));
  }

  private meta(key: string) {
    return Number(this.sql("SELECT value FROM meta WHERE key = ?", key)[0]?.value ?? 0);
  }

  private setMeta(key: string, value: number) {
    this.sql("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }
}
