import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { decodeDelta } from "../src/delta.ts";
import { flushPages, followSnapshot } from "../src/follow.ts";
import { PageFS } from "../src/page-fs.ts";
import { POSTGRES_SETTINGS, READER_SETTINGS } from "../src/settings.ts";
import type { Sql } from "../src/sql.ts";
import { SqlBase } from "../src/sql-base.ts";
import { type PullCursor, VersionLog } from "../src/version-log.ts";

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query, ...bindings) => db.prepare(query).all(...bindings),
    transaction(run) {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export function seededLog() {
  const log = new VersionLog(memorySql());
  log.publish(0, 0, decodeDelta(gunzipSync(readFileSync(new URL("../engine/template.bin", import.meta.url)))));
  return log;
}

/** `between` runs after each part but the last. */
export function pullInto(base: SqlBase, log: Pick<VersionLog, "pull">, between = () => {}) {
  for (let cursor: PullCursor | undefined; ; between()) {
    const { delta, next, version, restart } = log.pull(base.version(), cursor);
    if (restart) base.clear();
    base.apply(delta, version);
    if (!next) return delta.horizon;
    cursor = next;
  }
}

export async function boot(base: SqlBase, extraSettings: string[] = []) {
  const fs = new PageFS(base);
  const pg = await PGlite.create({ fs, postgresqlconf: [...POSTGRES_SETTINGS, ...extraSettings] });
  return { fs, pg };
}

/** A reader without a Durable Object: boots once, then follows in place. */
export async function localReader(log: VersionLog) {
  const base = new SqlBase(memorySql());
  const horizon = pullInto(base, log);
  const { fs, pg } = await boot(base, READER_SETTINGS);
  const show = (at = horizon ?? flushPages(pg)) => {
    fs.reset();
    followSnapshot(pg, at);
  };
  show();
  return { pg, fs, follow: () => show(pullInto(base, log)) };
}

/** A writer without a Durable Object: the same publish-then-apply order as src/writer.ts. */
export async function localWriter(log: VersionLog) {
  const epoch = log.acquireEpoch();
  const base = new SqlBase(memorySql());
  pullInto(base, log);
  const { fs, pg } = await boot(base);
  const write = async (sql: string) => {
    await pg.exec(sql);
    const horizon = flushPages(pg);
    const delta = { ...fs.takeDelta(), horizon };
    const version = log.publish(epoch, base.version(), delta);
    base.apply(delta, version);
    return { version, pages: delta.pages.length };
  };
  return { pg, write };
}
