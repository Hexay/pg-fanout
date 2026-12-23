import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { decodeDelta } from "../src/delta.ts";
import { PageFS } from "../src/page-fs.ts";
import { POSTGRES_SETTINGS } from "../src/settings.ts";
import { SqlBase, type SqlExec } from "../src/sql-base.ts";
import { VersionLog } from "../src/version-log.ts";

export function memorySql(): SqlExec {
  const db = new DatabaseSync(":memory:");
  return (query, ...bindings) => db.prepare(query).all(...bindings);
}

export function seededLog() {
  const log = new VersionLog(memorySql());
  const template = decodeDelta(gunzipSync(readFileSync(new URL("../engine/template.bin", import.meta.url))));
  log.publish(0, 0, template);
  return log;
}

export function pullInto(base: SqlBase, log: VersionLog, upTo = log.head()) {
  for (let cursor, first = true; first || cursor; first = false) {
    const part = log.pull(base.version(), upTo, cursor);
    base.apply(part.delta);
    cursor = part.next;
  }
  base.setVersion(upTo);
}

export async function boot(base: SqlBase) {
  const fs = new PageFS(base);
  const pg = await PGlite.create({ fs, postgresqlconf: POSTGRES_SETTINGS });
  return { fs, pg };
}

/** A writer without a Durable Object: the same publish-then-apply order as src/writer.ts. */
export async function localWriter(log: VersionLog) {
  const epoch = log.acquireEpoch();
  const base = new SqlBase(memorySql());
  pullInto(base, log);
  const { fs, pg } = await boot(base);
  const write = async (sql: string) => {
    const results = await pg.exec(sql);
    const delta = fs.takeDelta();
    const version = log.publish(epoch, base.version(), delta);
    base.apply(delta);
    base.setVersion(version);
    return { results, version, pages: delta.pages.length };
  };
  return { pg, write };
}
