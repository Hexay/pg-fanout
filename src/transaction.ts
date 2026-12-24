import type { PGlite } from "@electric-sql/pglite";
import { RpcTarget } from "cloudflare:workers";
import type { PgErrorFields, Rows, Statement } from "./protocol";
import { isCrash, pgErrorFields, runStatement } from "./statement";

/** An open transaction blocks every other write, so a caller that goes quiet loses it. */
const IDLE_MS = 5000;
const ENDED_BY_SQL: PgErrorFields = { message: "do not end a transaction() with SQL; return or throw instead", code: "2D000" };
const FAILED = "the transaction was rolled back because a statement in it failed";

type Published = { version: number };
type OrError<T> = Promise<T & { error?: PgErrorFields }>;

/** An open transaction, held by a remote caller. It ends by `commit`, `rollback`, going quiet, or being disposed. */
export class Transaction extends RpcTarget {
  private pg: PGlite;
  private publish: () => Promise<Published>;
  private release: (error?: unknown) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private idle?: ReturnType<typeof setTimeout>;
  private open = true;

  constructor(pg: PGlite, publish: () => Promise<Published>, release: (error?: unknown) => void) {
    super();
    this.pg = pg;
    this.publish = publish;
    this.release = release;
    this.expectCall();
  }

  run(statement: Statement): OrError<{ rows: Rows }> {
    return this.step(async () => {
      let rows: Rows = [];
      let error: PgErrorFields | undefined;
      try {
        rows = await runStatement(this.pg, statement);
      } catch (thrown) {
        error = pgErrorFields(thrown);
        if (!error) throw thrown;
      }
      if (this.pg.isInTransaction()) return { rows, error };
      await this.finish();
      return { rows: [], error: error ?? ENDED_BY_SQL };
    });
  }

  commit(): OrError<Published> {
    return this.step(async () => {
      let error: PgErrorFields | undefined;
      try {
        // Postgres would answer COMMIT in a failed transaction with a silent rollback; this makes it say so.
        await this.pg.query("select 1");
        await this.pg.exec("commit");
      } catch (thrown) {
        error = pgErrorFields(thrown);
        if (!error) throw thrown;
        if (this.pg.isInTransaction()) error = { ...error, message: FAILED };
      }
      return { ...(await this.finish()), error };
    });
  }

  rollback(): Promise<Published> {
    return this.step(() => this.finish());
  }

  /** The caller let go of its last reference, perhaps because it crashed. */
  [Symbol.dispose]() {
    if (this.open) this.abandon();
  }

  private abandon() {
    void this.rollback().catch(() => {});
  }

  /** Rolls back whatever is still uncommitted, and lets the next write in. */
  private async finish() {
    this.open = false;
    try {
      if (this.pg.isInTransaction()) await this.pg.exec("rollback");
      const published = await this.publish();
      this.release();
      return published;
    } catch (error) {
      this.release(error);
      throw error;
    }
  }

  private step<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (!this.open) throw new Error("this transaction has already ended");
      clearTimeout(this.idle);
      try {
        return await run();
      } catch (error) {
        if (this.open && isCrash(error)) {
          this.open = false;
          this.release(error);
        }
        throw error;
      } finally {
        if (this.open) this.expectCall();
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  private expectCall() {
    this.idle = setTimeout(() => this.abandon(), IDLE_MS);
  }
}
