import type { PGlite } from "@electric-sql/pglite";
import { splitDelta } from "./delta";
import { flushPages } from "./follow";
import { Connections } from "./connections";
import { Replica, type Vitals } from "./replica";
import { type RecoveryPoint, RecoveryPoints } from "./recovery-points";
import type { RestoreNote, RestorePoint } from "./restore";
import { applyMigrations, hashesOf } from "./migrations";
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
const RESTORE_NOTE = "restore";
const UNFINISHED: PgErrorFields = { message: "a write must end its own transaction; use transaction() to keep one open", code: "25001" };

export class Writer extends Replica {
  private epoch = 0;
  private crashAt?: CrashPoint;
  private recoveryPoints = new RecoveryPoints(this.sql);

  private connections = new Connections({
    exclusive: (run) => this.exclusive(run),
    postgres: async () => this.pg ?? (await this.takeOver()),
    hasChanges: () => this.fs!.hasChanges(),
    publish: (pg) => this.publish(pg),
  });

  /** Accepts a WebSocket that carries Postgres's own protocol. Only `Database.accept` calls this. */
  override fetch(request: Request) {
    return this.connections.accept(request);
  }

  write(statement: Statement): Promise<WriteReply> {
    return this.exclusive(async () => {
      const pg = this.pg ?? (await this.takeOver());
      await this.connections.pause(pg);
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

  migrate(migrations: readonly string[]): Promise<{ version: number; error?: PgErrorFields }> {
    return this.exclusive(async () => {
      const pg = this.pg ?? (await this.takeOver());
      await this.connections.pause(pg);
      const hashes = await hashesOf(migrations);
      const error = await applyMigrations(pg, migrations, hashes, () => this.publish(pg));
      if (!error) await this.store.noteMigrations(this.epoch, hashes);
      return { version: this.base.version(), error };
    });
  }

  /** Resolves once no other write is running. Nothing else is written until the transaction ends. */
  begin(): Promise<Transaction> {
    return new Promise((resolve, reject) => {
      this.exclusive(async () => {
        const pg = this.pg ?? (await this.takeOver());
        await this.connections.pause(pg);
        await pg.exec("begin");
        await new Promise<void>((ended, failed) => {
          resolve(new Transaction(pg, () => this.publish(pg), (error) => (error ? failed(error) : ended())));
        });
      }).catch(reject);
    });
  }

  /**
   * Takes the whole database back to an earlier moment. Later commits are lost, unless `undo` is restored in turn.
   * Restoring to a time may reach a slightly older state, which existed at `at`.
   */
  restore(to: RestorePoint) {
    return this.exclusive(async () => {
      const id = crypto.randomUUID();
      const present: RecoveryPoint = await this.store.recoveryPoint();
      const target = typeof to === "string" ? { bookmark: to } : this.findPoint(to.getTime(), present);
      this.pg = undefined;
      const failure = await this.store.restore(id, target.bookmark).then(() => "the store did not restart", String);
      const note = await this.restoreNote();
      if (note?.id !== id || !note.undo) throw new Error(`could not restore: ${failure}`);
      this.recoveryPoints.add({ ...present, bookmark: note.undo });
      await this.takeOver();
      return { version: this.base.version(), undo: note.undo, at: "at" in target ? target.at : undefined };
    });
  }

  private findPoint(time: number, present: RecoveryPoint) {
    if (time >= present.since) throw new Error("nothing was committed since then");
    const point = this.recoveryPoints.find(time);
    if (!point) throw new Error("there is no recovery point that old");
    return { bookmark: point.bookmark, at: Math.min(time, point.until) };
  }

  restoreNote() {
    return this.ctx.storage.get<RestoreNote>(RESTORE_NOTE);
  }

  keepRestoreNote(note: RestoreNote) {
    return this.ctx.storage.put(RESTORE_NOTE, note);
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
    const delta = { ...this.fs!.takeDelta(), horizon, at: Date.now() };
    this.maybeCrash("before-publish");
    let version: number;
    try {
      if (delta.pages.length > LARGEST_COMMIT_PAGES) {
        throw new Error(`this commit changes ${delta.pages.length} pages, and the limit is ${LARGEST_COMMIT_PAGES}; split it into smaller ones`);
      }
      const parts = splitDelta(delta, PAGES_PER_CALL);
      const last = parts.pop()!;
      for (const part of parts) await this.store.stage(this.epoch, this.base.version(), part);
      const publishing = this.store.publish(this.epoch, this.base.version(), last, this.recoveryPoints.isDue(delta.at));
      if (this.crashAt === "during-publish") await Promise.race([publishing, scheduler.wait(Math.random() * 3)]);
      this.maybeCrash("during-publish");
      const published = await publishing;
      version = published.version;
      if (published.before) this.recoveryPoints.add(published.before);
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
