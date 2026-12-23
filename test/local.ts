import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { decodeDelta, type Horizon } from "../src/delta.ts";
import { flushPages, followSnapshot } from "../src/follow.ts";
import { PageFS } from "../src/page-fs.ts";
import { POSTGRES_SETTINGS, READER_SETTINGS } from "../src/settings.ts";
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
  let horizon: Horizon | undefined;
  for (let cursor, first = true; first || cursor; first = false) {
    const part = log.pull(base.version(), upTo, cursor);
    base.apply(part.delta);
    [cursor, horizon] = [part.next, part.horizon];
  }
  base.setVersion(upTo);
  return horizon;
}

export async function boot(base: SqlBase, extraSettings: string[] = []) {
  const fs = new PageFS(base);
  const pg = await PGlite.create({ fs, postgresqlconf: [...POSTGRES_SETTINGS, ...extraSettings] });
  return { fs, pg };
}

/** A reader without a Durable Object: boots once, then follows in place. */
export async function localReader(log: VersionLog, version = log.head()) {
  const base = new SqlBase(memorySql());
  const horizon = pullInto(base, log, version);
  const { fs, pg } = await boot(base, READER_SETTINGS);
  const show = (at: Horizon) => {
    fs.reset();
    followSnapshot(pg, at);
  };
  show(horizon ?? flushPages(pg));
  return { pg, fs, moveTo: (next: number) => show(pullInto(base, log, next)!) };
}

/** A writer without a Durable Object: the same publish-then-apply order as src/writer.ts. */
export async function localWriter(log: VersionLog) {
  const epoch = log.acquireEpoch();
  const base = new SqlBase(memorySql());
  pullInto(base, log);
  const { fs, pg } = await boot(base);
  const write = async (sql: string) => {
    const results = await pg.exec(sql);
    const horizon = flushPages(pg);
    const delta = fs.takeDelta();
    const version = log.publish(epoch, base.version(), delta, horizon);
    base.apply(delta);
    base.setVersion(version);
    return { results, version, pages: delta.pages.length };
  };
  return { pg, write };
}
