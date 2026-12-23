import type { PGlite } from "@electric-sql/pglite";
import { splitDelta } from "./delta";
import { flushPages } from "./follow";
import { Replica, type Vitals } from "./replica";
import { CHECKPOINT_AFTER_WAL_BYTES, LARGEST_COMMIT_PAGES, PAGES_PER_CALL } from "./settings";
import type { PgErrorFields, Rows, Statement } from "./protocol";
import { pgErrorFields, runStatement } from "./statement";
import { Transaction } from "./transaction";

export type CrashPoint = "before-publish" | "during-publish" | "after-publish" | "after-apply";
export interface WriteReply extends Vitals {
  rows: Rows;
  version: number;
  publishedPages: number;
  /** The request failed. Earlier statements in it may have committed, as `version` shows. */
  error?: PgErrorFields;
}

const WAL_SINCE_CHECKPOINT = "select pg_wal_lsn_diff(pg_current_wal_lsn(), redo_lsn)::float8 as bytes from pg_control_checkpoint()";
const UNFINISHED: PgErrorFields = { message: "a write must end its own transaction; use transaction() to keep one open", code: "25001" };

export class Writer extends Replica {
  private epoch = 0;
  private crashAt?: CrashPoint;

  write(statement: Statement): Promise<WriteReply> {
    return this.exclusive(async () => {
      const pg = this.pg ?? (await this.takeOver());
      let rows: Rows = [];
      let error: PgErrorFields | undefined;
      try {
        rows = await runStatement(pg, statement);
      } catch (thrown) {
        error = pgErrorFields(thrown);
        if (!error) throw thrown;
      }
      if (pg.isInTransaction()) {
        await pg.exec("rollback");
        error ??= UNFINISHED;
      }
      // Even after an error: an earlier statement in the request may have committed.
      return { rows, error, ...(await this.publish(pg)), ...this.vitals() };
    });
  }

  /** Resolves once no other write is running. Nothing else is written until the transaction ends. */
  begin(): Promise<Transaction> {
    return new Promise((resolve, reject) => {
      this.exclusive(async () => {
        const pg = this.pg ?? (await this.takeOver());
        await pg.exec("begin");
        await new Promise<void>((ended) => resolve(new Transaction(pg, () => this.publish(pg), ended)));
      }).catch(reject);
    });
  }

  /** Test hook. Without a point the object dies now, wherever its current write happens to be. */
  crash(point?: CrashPoint) {
    if (!point) this.ctx.abort("crash: now");
    this.crashAt = point;
  }

  private async takeOver() {
    // Fences off any other writer first, so the version pulled next stays the newest.
    this.epoch = await this.store.acquireEpoch();
    await this.pull();
    return this.startPostgres();
  }

  private async checkpointIfDue(pg: PGlite) {
    const { rows } = await pg.query<{ bytes: number }>(WAL_SINCE_CHECKPOINT);
    if ((rows[0]?.bytes ?? 0) > CHECKPOINT_AFTER_WAL_BYTES) await pg.exec("checkpoint");
  }

  private async publish(pg: PGlite) {
    // A commit always writes WAL, so an untouched file system means nothing was committed.
    if (!this.fs!.hasChanges()) return { version: this.base.version(), publishedPages: 0 };
    await this.checkpointIfDue(pg);
    const horizon = flushPages(pg);
    const delta = { ...this.fs!.takeDelta(), horizon };
    this.maybeCrash("before-publish");
    let version: number;
    try {
      if (delta.pages.length > LARGEST_COMMIT_PAGES) {
        throw new Error(`this commit changes ${delta.pages.length} pages, and the limit is ${LARGEST_COMMIT_PAGES}; split it into smaller ones`);
      }
      const parts = splitDelta(delta, PAGES_PER_CALL);
      const last = parts.pop()!;
      for (const part of parts) await this.store.stage(this.epoch, this.base.version(), part);
      const publishing = this.store.publish(this.epoch, this.base.version(), last);
      if (this.crashAt === "during-publish") await Promise.race([publishing, scheduler.wait(Math.random() * 3)]);
      this.maybeCrash("during-publish");
      version = await publishing;
    } catch (error) {
      // This Postgres is now ahead of the store, or was replaced. Only a restart from the store is safe.
      this.ctx.abort(`publish failed: ${error}`);
      throw error;
    }
    this.maybeCrash("after-publish");
    this.base.apply(delta, version);
    this.maybeCrash("after-apply");
    return { version, publishedPages: delta.pages.length };
  }

  private maybeCrash(point: CrashPoint) {
    if (this.crashAt === point) this.ctx.abort(`crash: ${point}`);
  }
}
