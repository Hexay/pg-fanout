import type { Horizon } from "./delta";
import { exportSql } from "./export-sql";
import { flushPages, followSnapshot } from "./follow";
import { OnDemandBase } from "./on-demand";
import { dumpWith } from "./postgres";
import { Replica, type Vitals } from "./replica";
import { ON_DEMAND_SETTINGS, READER_SETTINGS } from "./settings";
import { SqlBase } from "./sql-base";
import type { PgErrorFields, Rows, Statement } from "./protocol";
import { pgErrorFields, runStatement } from "./statement";

const FETCH_ATTEMPTS = 4;

export interface Freshness {
  /** See at least this version. */
  atLeast?: number;
  /** See everything committed up to this long before the read. Left out, any age will do. */
  maxStaleMs?: number;
}

export interface ReadReply extends Vitals {
  rows: Rows;
  version: number;
  refreshed: boolean;
  /** By this instance so far, if it reads on demand. */
  fetchedPages?: number;
  /** Trips to the store it took to get those. */
  fetchTrips?: number;
  error?: PgErrorFields;
}

export class Reader extends Replica {
  private refreshing?: Promise<void>;
  /** The snapshot holds everything committed before this check of the store began. */
  private checked = { at: 0, turn: 0 };
  private turns = 0;

  async read(statement: Statement, { atLeast = 0, maxStaleMs = Infinity }: Freshness = {}): Promise<ReadReply> {
    // The clock stands still while an object computes, so for "right now" only the order of events counts.
    const arrival = { at: Date.now(), turn: ++this.turns };
    const isFresh = () =>
      this.pg !== undefined &&
      this.base.version() >= atLeast &&
      (this.checked.turn > arrival.turn || (maxStaleMs > 0 && arrival.at - this.checked.at <= maxStaleMs));
    const refreshed = !isFresh();
    // A refresh that was already under way may have started too early, so it can take a second one.
    for (let tries = 0; tries < 2 && !isFresh(); tries++) await this.refresh();
    if (!isFresh()) throw new Error(`version ${atLeast} does not exist yet`);
    for (let attempt = 1; ; attempt++) {
      const reply = await this.query(statement);
      const failure = this.onDemand?.takeFailure();
      if (!failure) return { ...reply, refreshed, ...this.vitals() };
      if (attempt === FETCH_ATTEMPTS) throw new Error(`could not fetch pages: ${failure}`);
      // Usually this snapshot is too old for the store by now. Reads change nothing, so run it again on a new one.
      await this.refresh();
    }
  }

  /** The newest version as SQL. Other queries here wait until all of it was taken, so give this a reader of its own. */
  async export(freshness: Freshness) {
    await this.read({ sql: "select 1" }, freshness);
    const { readable, writable } = new IdentityTransformStream();
    const running = this.exclusive(async () => {
      const [output, encoder] = [writable.getWriter(), new TextEncoder()];
      try {
        const pg = this.pg ?? (await this.start());
        for await (const piece of exportSql(pg, dumpWith(pg))) await output.write(encoder.encode(piece));
        await output.close();
      } catch (error) {
        await output.abort(error).catch(() => {});
        throw error;
      }
    });
    this.ctx.waitUntil(running.catch(() => {}));
    return readable;
  }

  /** Test hook. */
  crash() {
    this.ctx.abort("crash: now");
  }

  /** A reader named `d…` gets table pages on demand; any other keeps a full copy. */
  protected override newBase() {
    if (!this.ctx.id.name?.includes("/d")) return super.newBase();
    return new OnDemandBase(new SqlBase(this.sql), (...wanted) => this.store.readPages(...wanted));
  }

  private get onDemand() {
    return this.base instanceof OnDemandBase ? this.base : undefined;
  }

  private query(statement: Statement) {
    return this.exclusive(async () => {
      // An earlier query in the queue may have crashed it.
      const pg = this.pg ?? (await this.start());
      let rows: Rows = [];
      let error: PgErrorFields | undefined;
      try {
        rows = await runStatement(pg, statement);
      } catch (thrown) {
        error = pgErrorFields(thrown);
        if (!error) throw thrown;
      } finally {
        if (pg.isInTransaction()) await pg.exec("rollback");
      }
      return { rows, error, version: this.base.version(), fetchedPages: this.onDemand?.fetchedPages, fetchTrips: this.onDemand?.trips };
    });
  }

  private refresh() {
    this.refreshing ??= this.check().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async check() {
    const started = { at: Date.now(), turn: ++this.turns };
    await (this.pg ? this.follow() : this.exclusive(() => this.start()));
    this.checked = started;
  }

  private async start() {
    for (let attempt = 1; ; attempt++) {
      const { horizon } = await this.pull();
      try {
        const pg = await this.boot();
        this.onDemand?.forgetWanted();
        this.show(horizon ?? flushPages(pg));
        return pg;
      } catch (error) {
        const failure = this.onDemand?.takeFailure();
        if (!failure) throw error;
        if (attempt === FETCH_ATTEMPTS) throw new Error(`could not fetch pages: ${failure}`);
      }
    }
  }

  /** Booting cannot wait for a page. Only a rewritten catalog can be missing then: get it and boot again. */
  private async boot() {
    for (;;) {
      try {
        return await this.startPostgres([...READER_SETTINGS, ...(this.onDemand ? ON_DEMAND_SETTINGS : [])]);
      } catch (error) {
        if (!this.onDemand?.isWaiting() || (await this.onDemand.fetchMissing()) !== 0) throw error;
      }
    }
  }

  /** Queries keep running on the old snapshot until the changes are here, unless they are too big to hold. */
  private async follow() {
    const part = await this.fetchPart();
    if (part.version === this.base.version()) return;
    await this.exclusive(async () => {
      if (!part.next && !part.restart) {
        this.base.apply(part.delta, part.version, part.lossy);
        this.show(part.delta.horizon);
        return;
      }
      // If this pull fails halfway, the files match no snapshot, so this Postgres must already be gone.
      const pg = this.pg;
      this.pg = undefined;
      const { horizon, restarted } = await this.pull();
      if (restarted) return void (await this.start());
      this.pg = pg;
      this.show(horizon);
    });
  }

  private show(horizon?: Horizon) {
    if (!horizon) return;
    this.fs!.reset();
    followSnapshot(this.pg!, horizon);
  }
}
