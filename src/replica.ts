import type { PGlite } from "@electric-sql/pglite";
import { DurableObject } from "cloudflare:workers";
import type { PullCursor, PullPart } from "./version-log";
import { type PageBase, PageFS } from "./page-fs";
import type { Delta } from "./delta";
import { bootPostgres, newPostgresMemory } from "./postgres";
import { OnDemandBase } from "./on-demand";
import type { PgBindings } from "./bindings";
import { DurableSql } from "./sql";
import type { PageStore } from "./store";
import { SqlBase } from "./sql-base";
import { isCrash } from "./statement";
import { isTablePath } from "./paths";

const SABOTAGE_DROP_RATE = 0.2;

/** `rowsWritten` counts since this instance started. */
export interface Vitals {
  instance: string;
  rowsWritten: number;
}

export interface LocalBase extends PageBase {
  version(): number;
  apply(delta: Delta, version?: number, lossy?: boolean): void;
  /** Forgets everything, as if new. */
  clear(): void;
}

/** What writers and readers share: a local page cache at one version, and a Postgres booted on it. */
export abstract class Replica extends DurableObject<PgBindings> {
  protected base: LocalBase;
  /** Changes whenever the object is rebuilt, so callers can see restarts nobody asked for. */
  protected instance = crypto.randomUUID().slice(0, 8);
  protected sql: DurableSql;
  protected fs?: PageFS;
  protected pg?: PGlite;
  private memory?: WebAssembly.Memory;
  private queue: Promise<unknown> = Promise.resolve();
  private sabotaged = false;

  constructor(ctx: DurableObjectState, env: PgBindings) {
    super(ctx, env);
    this.sql = new DurableSql(ctx.storage);
    this.base = this.newBase();
  }

  /** Test hook: lose some pulled pages, to prove the torture test notices. */
  sabotage() {
    this.sabotaged = true;
  }

  protected newBase(): LocalBase {
    return new SqlBase(this.sql);
  }

  protected vitals() {
    return { instance: this.instance, rowsWritten: this.sql.rowsWritten };
  }

  protected get store() {
    const database = this.ctx.id.name?.split("/")[0];
    if (!database) throw new Error("object must be addressed by name");
    return this.env.PG_STORE.getByName(database) as DurableObjectStub<PageStore>;
  }

  /** Postgres is one session, and its file system must not move under it: one caller at a time. */
  protected exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run).catch((error) => {
      if (isCrash(error)) this.pg = undefined;
      throw error;
    });
    this.queue = result.catch(() => {});
    return result;
  }

  protected async fetchPart(cursor?: PullCursor) {
    const part = (await this.store.pull(this.base.version(), cursor, this.base instanceof OnDemandBase)) as PullPart;
    if (this.sabotaged) this.dropTablePages(part.delta);
    return part;
  }

  /** Leaves old table pages in place. Postgres itself would notice a missing page or a damaged catalog. */
  private dropTablePages(delta: Delta) {
    const files = new Map(this.base.nodes());
    for (const { path, node } of delta.nodes) if (node) files.set(path, node);
    const tables = new Set([...files].filter(([path]) => isTablePath(path)).map(([, { ino }]) => ino));
    delta.pages = delta.pages.filter(({ ino, idx }) => !tables.has(ino) || !this.base.readPage(ino, idx)?.some(Boolean) || Math.random() > SABOTAGE_DROP_RATE);
  }

  /**
   * Brings the base to the store's newest version. Safe to interrupt, see SqlBase.apply.
   * `restarted`: the database was restored meanwhile, so a Postgres that ran on the old files must not go on.
   */
  protected async pull() {
    let restarted = false;
    for (let cursor: PullCursor | undefined; ; ) {
      const part = await this.fetchPart(cursor);
      if (part.restart) {
        this.base.clear();
        restarted = true;
      }
      this.base.apply(part.delta, part.version, part.lossy);
      if (!part.next) return { horizon: part.delta.horizon, restarted };
      cursor = part.next;
    }
  }

  protected async startPostgres(extraSettings?: string[]) {
    this.pg = undefined;
    // One memory for the object's lifetime: a new one per boot piles up far past 128 MB before V8 collects it.
    if (this.memory) new Uint8Array(this.memory.buffer).fill(0);
    else this.memory = newPostgresMemory();
    this.fs = new PageFS(this.base, this.memory);
    this.pg = await bootPostgres(this.fs, extraSettings);
    return this.pg;
  }
}
