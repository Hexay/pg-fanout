import { decodeDelta, type Delta, encodeDelta, type Horizon, splitDelta } from "./delta.ts";
import { keyRange, Overlay, pageKey, splitKey } from "./overlay.ts";
import { asBytes, type Sql, toNode } from "./sql.ts";

/** Recent commits are whole rows in `log`; older ones are folded into `page` and `node`, one row per page. */
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY, payload BLOB)",
  "CREATE TABLE IF NOT EXISTS page (key INTEGER PRIMARY KEY, version INTEGER, data BLOB)",
  "CREATE TABLE IF NOT EXISTS cut (version INTEGER, ino INTEGER, start INTEGER, PRIMARY KEY (version, ino)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS node (path TEXT PRIMARY KEY, version INTEGER, ino INTEGER, is_dir INTEGER, mode INTEGER, size INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID",
];

const PAGES_PER_ROW = 128;
const ROWS_PER_VERSION = 2 ** 16;
const PULL_PAGES = 256;
const BEFORE_FIRST_KEY = -1;

const firstSeq = (version: number) => version * ROWS_PER_VERSION;
const versionOf = (seq: number) => Math.floor(seq / ROWS_PER_VERSION);

/** Where a pull has got to: walking folded pages changed after a version, or replaying log rows. */
export type PullCursor = { walk: "pages"; after: number; folded: number; key: number } | { walk: "log"; complete: number; seq: number };

export type PullPart = { delta: Delta; next: PullCursor; version?: undefined } | { delta: Delta; next?: undefined; version: number };

export interface FoldLimits {
  /** Fold once the log holds more than this. */
  above: number;
  /** Leave this much, so that readers a little behind are served from the log. */
  keep: number;
}

export class FencedError extends Error {
  constructor(epoch: number, current: number) {
    super(`writer epoch ${epoch} was fenced off by epoch ${current}`);
    this.name = "FencedError";
  }
}

export class VersionLog {
  private sql: Sql;
  private logBytes: number;

  constructor(sql: Sql) {
    this.sql = sql;
    for (const statement of SCHEMA) sql.exec(statement);
    this.logBytes = Number(sql.exec("SELECT SUM(LENGTH(payload)) AS n FROM log")[0]?.n ?? 0);
  }

  head() {
    const [row] = this.sql.exec("SELECT MAX(seq) AS seq FROM log");
    return row?.seq == null ? this.folded() : versionOf(Number(row.seq));
  }

  acquireEpoch() {
    const epoch = this.epoch() + 1;
    this.setMeta("epoch", epoch);
    return epoch;
  }

  /** Makes `delta` version `base + 1`, or throws if this writer is no longer the writer. */
  publish(epoch: number, base: number, delta: Delta) {
    return this.sql.transaction(() => {
      if (epoch !== this.epoch()) throw new FencedError(epoch, this.epoch());
      if (base !== this.head()) throw new Error(`publish on version ${base}, but head is ${this.head()}`);
      splitDelta(delta, PAGES_PER_ROW).forEach((part, i) => {
        const payload = encodeDelta(part);
        this.sql.exec("INSERT INTO log VALUES (?, ?)", firstSeq(base + 1) + i, payload);
        this.logBytes += payload.length;
      });
      return base + 1;
    });
  }

  /**
   * Everything that changed after a version, in parts to apply in order. Only the last part has a `version`: the
   * newest one at that moment. Commits and folds may happen between parts, because whatever an earlier part
   * missed is sent again by a later one.
   */
  pull(after: number, cursor: PullCursor = this.resume(after)): PullPart {
    if (cursor.walk === "log" && cursor.complete < this.folded()) cursor = this.resume(cursor.complete);
    return cursor.walk === "pages" ? this.pullPages(cursor) : this.pullLog(cursor);
  }

  isFoldDue({ above }: FoldLimits) {
    return this.logBytes > above;
  }

  /** Moves the oldest whole versions out of the log. Pages rewritten by many commits are written once here. */
  fold({ keep }: Pick<FoldLimits, "keep">) {
    const sizes = this.sql.exec("SELECT seq, LENGTH(payload) AS bytes FROM log ORDER BY seq DESC");
    let [kept, upTo] = [0, 0];
    for (const { seq, bytes } of sizes) {
      kept += Number(bytes);
      if (kept <= keep) continue;
      upTo = versionOf(Number(seq));
      break;
    }
    if (upTo === 0) return;
    this.sql.transaction(() => {
      let horizon = this.foldedHorizon();
      for (let seq = -1; ; ) {
        const { merged, last } = this.readLog(seq, firstSeq(upTo + 1));
        if (last === undefined) break;
        this.writeFolded(versionOf(last), merged.toDelta());
        horizon = merged.horizon ?? horizon;
        seq = last;
      }
      this.sql.exec("DELETE FROM log WHERE seq < ?", firstSeq(upTo + 1));
      this.setMeta("folded", upTo);
      if (horizon) this.setMeta("horizon", JSON.stringify(horizon));
    });
    this.logBytes = Number(this.sql.exec("SELECT SUM(LENGTH(payload)) AS n FROM log")[0]?.n ?? 0);
  }

  stats() {
    const [pages] = this.sql.exec("SELECT COUNT(*) AS n FROM page");
    return { head: this.head(), folded: this.folded(), foldedPages: Number(pages?.n), logBytes: this.logBytes };
  }

  private resume(after: number): PullCursor {
    const folded = this.folded();
    if (after >= folded) return { walk: "log", complete: after, seq: firstSeq(after + 1) - 1 };
    return { walk: "pages", after, folded, key: BEFORE_FIRST_KEY };
  }

  private pullPages(cursor: PullCursor & { walk: "pages" }): PullPart {
    const { after, folded, key } = cursor;
    const rows = this.sql.exec("SELECT key, data FROM page WHERE key > ? AND version > ? ORDER BY key LIMIT ?", key, after, PULL_PAGES);
    const merged = new Overlay();
    if (key === BEFORE_FIRST_KEY) {
      // Any page still wanted past a cut was written after it, so it is newer than `after` too and follows below.
      // Even an empty reader needs the cuts: it may hold pages from an earlier pull that was interrupted.
      for (const cut of this.sql.exec("SELECT ino, start FROM cut WHERE version > ?", after)) merged.cut(Number(cut.ino), Number(cut.start));
      for (const row of this.sql.exec("SELECT * FROM node WHERE version > ?", after)) merged.nodes.set(String(row.path), row.ino === null ? null : toNode(row));
    }
    const delta = merged.toDelta();
    for (const row of rows) delta.pages.push({ ...splitKey(Number(row.key)), data: asBytes(row.data) });
    const last = rows.at(-1);
    return { delta, next: last && rows.length === PULL_PAGES ? { ...cursor, key: Number(last.key) } : this.resume(folded) };
  }

  private pullLog({ complete, seq }: PullCursor & { walk: "log" }): PullPart {
    const { merged, last = seq } = this.readLog(seq, Infinity);
    const delta = merged.toDelta();
    const [more] = this.sql.exec("SELECT 1 FROM log WHERE seq > ? LIMIT 1", last);
    // The last version read may continue in the next row, so only the one before it is known to be complete.
    if (more) return { delta, next: { walk: "log", complete: Math.max(complete, versionOf(last) - 1), seq: last } };
    const version = this.head();
    const horizon = this.horizonOf(version);
    return { delta: { ...delta, ...(horizon && { horizon }) }, version };
  }

  /** Merges log rows in (after, before) until there are enough pages for one part. */
  private readLog(after: number, before: number) {
    const merged = new Overlay();
    let last: number | undefined;
    while (merged.pageCount() < PULL_PAGES) {
      const [row] = this.sql.exec("SELECT seq, payload FROM log WHERE seq > ? ORDER BY seq LIMIT 1", last ?? after);
      if (!row || Number(row.seq) >= before) break;
      merged.apply(decodeDelta(asBytes(row.payload)));
      last = Number(row.seq);
    }
    return { merged, last };
  }

  /** Keeps removed paths and cuts, not only what is left, so that a reader far behind can drop them too. */
  private writeFolded(version: number, { nodes, cuts, pages }: Delta) {
    for (const { path, node } of nodes) {
      const values = node ? [node.ino, Number(node.isDir), node.mode, node.size] : [null, null, null, null];
      this.sql.exec("INSERT OR REPLACE INTO node VALUES (?, ?, ?, ?, ?, ?)", path, version, ...values);
    }
    for (const { ino, from } of cuts) {
      this.sql.exec("INSERT INTO cut VALUES (?, ?, ?)", version, ino, from);
      this.sql.exec("DELETE FROM page WHERE key >= ? AND key < ?", ...keyRange(ino, from));
    }
    for (const { ino, idx, data } of pages) this.sql.exec("INSERT OR REPLACE INTO page VALUES (?, ?, ?)", pageKey(ino, idx), version, data);
  }

  private folded() {
    return Number(this.meta("folded") ?? 0);
  }

  /** For the head only. Not the merged delta's: this part may hold no commit, or only the tail of one. */
  private horizonOf(head: number) {
    const [row] = this.sql.exec("SELECT payload FROM log WHERE seq = ?", firstSeq(head));
    return row ? decodeDelta(asBytes(row.payload)).horizon : this.foldedHorizon();
  }

  private foldedHorizon(): Horizon | undefined {
    const text = this.meta("horizon");
    return text ? JSON.parse(text) : undefined;
  }

  private epoch() {
    return Number(this.meta("epoch") ?? 0);
  }

  private meta(key: string) {
    const [row] = this.sql.exec("SELECT value FROM meta WHERE key = ?", key);
    return row && String(row.value);
  }

  private setMeta(key: string, value: string | number) {
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, String(value));
  }
}
