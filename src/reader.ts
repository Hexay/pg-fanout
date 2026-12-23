import { lastRows, Replica, type Rows, type Vitals } from "./replica";

export interface ReadReply extends Vitals {
  rows: Rows;
  version: number;
  refreshed: boolean;
}

export class Reader extends Replica {
  private bootedAt = 0;

  /** Answers from the current snapshot unless it is older than `atLeast`; then it moves to the newest one. */
  read(sql: string, atLeast = 0): Promise<ReadReply> {
    return this.exclusive(async () => {
      const refreshed = !this.pg || this.bootedAt < atLeast;
      if (refreshed) await this.refresh();
      if (this.bootedAt < atLeast) throw new Error(`version ${atLeast} does not exist yet`);
      return { rows: lastRows(await this.pg!.exec(sql)), version: this.bootedAt, refreshed, ...this.vitals() };
    });
  }

  /** Test hook. */
  crash() {
    this.ctx.abort("crash: now");
  }

  private async refresh() {
    this.pg = undefined;
    await this.pullTo(await this.store.head());
    const pg = await this.startPostgres();
    // Local writes would only touch the overlay and vanish; this makes them an error instead.
    await pg.exec("set default_transaction_read_only = on");
    this.bootedAt = this.base.version();
  }
}
