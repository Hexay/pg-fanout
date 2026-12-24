import type { Sql } from "./sql.ts";

const DAY_MS = 86_400_000;
const KEPT_MS = 30 * DAY_MS;
const EVERY_MS = 10_000;

/** The database did not change from `since` until `until`, and `bookmark` leads back to how it was then. */
export interface RecoveryPoint {
  since: number;
  until: number;
  bookmark: string;
}

/**
 * Which bookmark belongs to which time. Cloudflare's own lookup by time knows nothing of the last minute or so, and
 * after a restore it can answer with a moment that was undone. Kept by the writer, so restoring the store loses none.
 */
export class RecoveryPoints {
  private sql: Sql;
  private latest: number;

  constructor(sql: Sql) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS recovery_point (until INTEGER PRIMARY KEY, since INTEGER, bookmark TEXT)");
    this.latest = Number(sql.exec("SELECT MAX(until) AS until FROM recovery_point")[0]?.until ?? 0);
  }

  isDue(now: number) {
    return now - this.latest >= EVERY_MS;
  }

  add({ since, until, bookmark }: RecoveryPoint) {
    this.sql.exec("INSERT OR REPLACE INTO recovery_point VALUES (?, ?, ?)", until, Math.min(since, until), bookmark);
    this.sql.exec("DELETE FROM recovery_point WHERE until < ?", until - KEPT_MS);
    this.latest = until;
  }

  /** The state at `time`, or else the last one known before it. */
  find(time: number): RecoveryPoint | undefined {
    const [row] = this.sql.exec("SELECT * FROM recovery_point WHERE since <= ? ORDER BY until DESC LIMIT 1", time);
    return row && { since: Number(row.since), until: Number(row.until), bookmark: String(row.bookmark) };
  }
}
