import { DurableObject } from "cloudflare:workers";
import template from "../engine/template.bin";
import type { PgBindings } from "./bindings";
import { decodeDelta, type Delta } from "./delta";
import { FOLD_LIMITS } from "./settings";
import { DurableSql } from "./sql";
import { type PullCursor, VersionLog } from "./version-log";

const TEMPLATE_EPOCH = 0;
const KEEP_NOTHING = { above: 0, keep: 0 };

async function readTemplate(): Promise<Delta> {
  const unzipped = new Blob([template]).stream().pipeThrough(new DecompressionStream("gzip"));
  return decodeDelta(new Uint8Array(await new Response(unzipped).arrayBuffer()));
}

/** The database's durable truth. A commit exists once `publish` returns. */
export class PageStore extends DurableObject<PgBindings> {
  private log: VersionLog;
  private sql: DurableSql;
  private folding = false;

  constructor(ctx: DurableObjectState, env: PgBindings) {
    super(ctx, env);
    this.sql = new DurableSql(ctx.storage);
    this.log = new VersionLog(this.sql);
    ctx.blockConcurrencyWhile(async () => {
      if (this.log.head() > 0) return;
      this.log.publish(TEMPLATE_EPOCH, 0, await readTemplate());
      this.log.fold(KEEP_NOTHING);
    });
  }

  acquireEpoch() {
    return this.log.acquireEpoch();
  }

  /** Sends part of a large commit ahead of `publish`, which completes it. */
  stage(epoch: number, base: number, part: Delta) {
    this.log.stage(epoch, base, part);
  }

  publish(epoch: number, base: number, delta: Delta) {
    const version = this.log.publish(epoch, base, delta);
    this.foldSoon();
    return version;
  }

  pull(after: number, cursor?: PullCursor, catalogsOnly?: boolean) {
    return this.log.pull(after, cursor, catalogsOnly);
  }

  readPages(version: number, ino: number, from: number, count: number) {
    return this.log.readPages(version, ino, from, count);
  }

  stats() {
    return { ...this.log.stats(), bytes: this.ctx.storage.sql.databaseSize, rowsWritten: this.sql.rowsWritten };
  }

  /** After the reply, so that no commit waits for it. */
  private foldSoon() {
    if (this.folding || !this.log.isFoldDue(FOLD_LIMITS)) return;
    this.folding = true;
    const fold = async () => {
      await scheduler.wait(0);
      this.folding = false;
      this.log.fold(FOLD_LIMITS);
    };
    this.ctx.waitUntil(fold());
  }
}
