import type { PGlite } from "@electric-sql/pglite";
import type { PgErrorFields } from "./protocol.ts";
import type { Sql } from "./sql.ts";
import { pgErrorFields } from "./statement.ts";

const HAS_TABLE = "select to_regclass('fanout.migrations') is not null as yes";
const CREATE_TABLE = `create schema if not exists fanout;
  create table if not exists fanout.migrations (id int primary key, hash text not null, applied_at timestamptz not null default now())`;

/** Line endings do not count: git may change them between machines. */
async function hashOf(sql: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql.replaceAll("\r\n", "\n")));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const hashesOf = (migrations: readonly string[]) => Promise.all(migrations.map(hashOf));

async function appliedTo(pg: PGlite) {
  if (!(await pg.query<{ yes: boolean }>(HAS_TABLE)).rows[0]!.yes) return [];
  return (await pg.query<{ hash: string }>("select hash from fanout.migrations order by id")).rows.map(({ hash }) => hash);
}

const refusal = (number: number, problem: string): PgErrorFields => ({ message: `migration ${number} ${problem}`, code: "55000" });

async function applyOne(pg: PGlite, number: number, sql: string, hash: string): Promise<PgErrorFields | undefined> {
  try {
    await pg.exec("begin");
    await pg.exec(sql);
    if (!pg.isInTransaction()) return refusal(number, "must not end its own transaction; remove its commit or rollback");
    await pg.exec(`reset all; ${CREATE_TABLE}`);
    await pg.query("insert into fanout.migrations (id, hash) values ($1, $2)", [number, hash]);
    await pg.exec("commit");
  } catch (thrown) {
    const error = pgErrorFields(thrown);
    if (!error) throw thrown;
    if (pg.isInTransaction()) await pg.exec("rollback");
    return { ...error, message: `migration ${number} failed: ${error.message}` };
  }
}

/** Applies what is missing, in order, each in a transaction of its own. Stops at the first that fails. */
export async function applyMigrations(pg: PGlite, migrations: readonly string[], hashes: string[], publish: () => Promise<unknown>) {
  const applied = await appliedTo(pg);
  const changed = hashes.findIndex((hash, i) => i < applied.length && hash !== applied[i]);
  if (changed >= 0) return refusal(changed + 1, "was changed after it was applied; put it back and add a new one instead");
  for (let i = applied.length; i < migrations.length; i++) {
    const error = await applyOne(pg, i + 1, migrations[i]!, hashes[i]!);
    await publish();
    if (error) return error;
  }
}

/** The store's copy of what the database records, so that nobody has to start Postgres to find out. */
export class MigrationNote {
  private sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS migration_note (id INTEGER PRIMARY KEY, hashes TEXT)");
  }

  write(hashes: string[]) {
    this.sql.exec("INSERT OR REPLACE INTO migration_note VALUES (1, ?)", JSON.stringify(hashes));
  }

  /** More may have been applied than wanted: older code can still be running, or have been put back. */
  covers(wanted: string[]) {
    const [row] = this.sql.exec("SELECT hashes FROM migration_note");
    const applied: string[] = row ? JSON.parse(String(row.hashes)) : [];
    return wanted.every((hash, i) => hash === applied[i]);
  }
}
