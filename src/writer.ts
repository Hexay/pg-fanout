import type { PGlite } from "@electric-sql/pglite";
import { flushPages } from "./follow";
import { lastRows, Replica, type Rows, type Vitals } from "./replica";
import { CHECKPOINT_AFTER_WAL_BYTES } from "./settings";

export type CrashPoint = "before-publish" | "during-publish" | "after-publish" | "after-apply";
export interface WriteReply extends Vitals {
  rows: Rows;
  version: number;
  publishedPages: number;
}

const WAL_SINCE_CHECKPOINT = "select pg_wal_lsn_diff(pg_current_wal_lsn(), redo_lsn)::float8 as bytes from pg_control_checkpoint()";

export class Writer extends Replica {
  private epoch = 0;
  private crashAt?: CrashPoint;

  write(sql: string): Promise<WriteReply> {
    return this.exclusive(async () => {
      const pg = this.pg ?? (await this.takeOver());
      let rows: Rows;
      try {
        rows = lastRows(await pg.exec(sql));
      } catch (error) {
        // An earlier statement in the batch may have committed, so publish before reporting.
        if (pg.isInTransaction()) await pg.exec("rollback");
        await this.publish(pg);
        throw error;
      }
      if (pg.isInTransaction()) {
        await pg.exec("rollback");
        throw new Error("a write must end its own transaction");
      }
      await this.checkpointIfDue(pg);
      return { rows, ...(await this.publish(pg)), ...this.vitals() };
    });
  }

  /** Test hook. Without a point the object dies now, wherever its current write happens to be. */
  crash(point?: CrashPoint) {
    if (!point) this.ctx.abort("crash: now");
    this.crashAt = point;
  }

  private async takeOver() {
    const { epoch, head } = await this.store.acquireEpoch();
    this.epoch = epoch;
    await this.pull(head);
    return this.startPostgres();
  }

  private async checkpointIfDue(pg: PGlite) {
    const { rows } = await pg.query<{ bytes: number }>(WAL_SINCE_CHECKPOINT);
    if ((rows[0]?.bytes ?? 0) > CHECKPOINT_AFTER_WAL_BYTES) await pg.exec("checkpoint");
  }

  private async publish(pg: PGlite) {
    // A commit always writes WAL, so an untouched file system means nothing was committed.
    if (!this.fs!.hasChanges()) return { version: this.base.version(), publishedPages: 0 };
    const horizon = flushPages(pg);
    const delta = this.fs!.takeDelta();
    this.maybeCrash("before-publish");
    let version: number;
    try {
      const publishing = this.store.publish(this.epoch, this.base.version(), delta, horizon);
      if (this.crashAt === "during-publish") await Promise.race([publishing, scheduler.wait(Math.random() * 3)]);
      this.maybeCrash("during-publish");
      version = await publishing;
    } catch (error) {
      // This Postgres is now ahead of the store, or was replaced. Only a restart from the store is safe.
      this.ctx.abort(`publish failed: ${error}`);
      throw error;
    }
    this.maybeCrash("after-publish");
    this.ctx.storage.transactionSync(() => {
      this.base.apply(delta);
      this.base.setVersion(version);
    });
    this.maybeCrash("after-apply");
    return { version, publishedPages: delta.pages.length };
  }

  private maybeCrash(point: CrashPoint) {
    if (this.crashAt === point) this.ctx.abort(`crash: ${point}`);
  }
}
