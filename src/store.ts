import { DurableObject } from "cloudflare:workers";
import template from "../engine/template.bin";
import { decodeDelta, type Delta } from "./delta";
import { DurableSql } from "./sql-base";
import { type PageCursor, VersionLog } from "./version-log";

const TEMPLATE_EPOCH = 0;

async function readTemplate(): Promise<Delta> {
  const unzipped = new Blob([template]).stream().pipeThrough(new DecompressionStream("gzip"));
  return decodeDelta(new Uint8Array(await new Response(unzipped).arrayBuffer()));
}

/** The database's durable truth. A commit exists once `publish` returns. */
export class PageStore extends DurableObject<Env> {
  private log: VersionLog;
  private sql: DurableSql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = new DurableSql(ctx.storage.sql);
    this.log = new VersionLog(this.sql.exec);
    ctx.blockConcurrencyWhile(async () => {
      if (this.log.head() > 0) return;
      const empty = await readTemplate();
      ctx.storage.transactionSync(() => this.log.publish(TEMPLATE_EPOCH, 0, empty));
    });
  }

  head() {
    return this.log.head();
  }

  acquireEpoch() {
    return { epoch: this.log.acquireEpoch(), head: this.log.head() };
  }

  publish(epoch: number, base: number, delta: Delta) {
    return this.ctx.storage.transactionSync(() => this.log.publish(epoch, base, delta));
  }

  pull(after: number, upTo: number, cursor?: PageCursor) {
    return this.log.pull(after, upTo, cursor);
  }

  stats() {
    const { rowsWritten } = this.sql;
    return { head: this.log.head(), pageVersions: this.log.storedPages(), bytes: this.ctx.storage.sql.databaseSize, rowsWritten };
  }
}
