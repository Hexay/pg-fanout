import type { Horizon } from "./delta";
import { flushPages, followSnapshot } from "./follow";
import { lastRows, Replica, type Rows, type Vitals } from "./replica";
import { READER_SETTINGS } from "./settings";

export interface ReadReply extends Vitals {
  rows: Rows;
  version: number;
  refreshed: boolean;
}

export class Reader extends Replica {
  private refreshing?: Promise<void>;

  /** Answers from the current snapshot unless it is older than `atLeast`; then it moves to the newest one. */
  async read(sql: string, atLeast = 0): Promise<ReadReply> {
    const refreshed = !this.isAt(atLeast);
    if (refreshed) await this.refresh();
    // A refresh that was already under way may have started before `atLeast` existed.
    if (!this.isAt(atLeast)) await this.refresh();
    if (!this.isAt(atLeast)) throw new Error(`version ${atLeast} does not exist yet`);
    return this.exclusive(async () => {
      const pg = this.pg!;
      try {
        return { rows: lastRows(await pg.exec(sql)), version: this.base.version(), refreshed, ...this.vitals() };
      } finally {
        if (pg.isInTransaction()) await pg.exec("rollback");
      }
    });
  }

  /** Test hook. */
  crash() {
    this.ctx.abort("crash: now");
  }

  private isAt(version: number) {
    return this.pg !== undefined && this.base.version() >= version;
  }

  private refresh() {
    this.refreshing ??= (this.pg ? this.follow() : this.exclusive(() => this.start())).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async start() {
    const horizon = await this.pull();
    const pg = await this.startPostgres(READER_SETTINGS);
    this.show(horizon ?? flushPages(pg));
  }

  /** Queries keep running on the old snapshot until the changes are here, unless they are too big to hold. */
  private async follow() {
    const part = await this.fetchPart();
    await this.exclusive(async () => {
      if (!part.next) {
        this.base.apply(part.delta, part.version);
        this.show(part.delta.horizon);
        return;
      }
      // If this pull fails halfway, the files match no snapshot, so this Postgres must already be gone.
      const pg = this.pg;
      this.pg = undefined;
      const horizon = await this.pull();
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
