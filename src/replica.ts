import type { PGlite, Results } from "@electric-sql/pglite";
import { DurableObject } from "cloudflare:workers";
import type { PageCursor, PullPart } from "./version-log";
import { PageFS } from "./page-fs";
import { bootPostgres, newPostgresMemory } from "./postgres";
import { DurableSql, SqlBase } from "./sql-base";

const SABOTAGE_DROP_RATE = 0.2;

/** `rowsWritten` counts since this instance started. */
export interface Vitals {
  instance: string;
  rowsWritten: number;
}

export type Rows = Record<string, unknown>[];
export const lastRows = (results: Results[]) => (results.at(-1)?.rows ?? []) as Rows;

/** What writers and readers share: a local page cache at one version, and a Postgres booted on it. */
export abstract class Replica extends DurableObject<Env> {
  protected base: SqlBase;
  /** Changes whenever the object is rebuilt, so callers can see restarts nobody asked for. */
  protected instance = crypto.randomUUID().slice(0, 8);
  protected sql: DurableSql;
  protected fs?: PageFS;
  protected pg?: PGlite;
  private memory?: WebAssembly.Memory;
  private queue: Promise<unknown> = Promise.resolve();
  private sabotaged = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = new DurableSql(ctx.storage.sql);
    this.base = new SqlBase(this.sql.exec);
  }

  /** Test hook: lose some pulled pages, to prove the torture test notices. */
  sabotage() {
    this.sabotaged = true;
  }

  protected vitals() {
    return { instance: this.instance, rowsWritten: this.sql.rowsWritten };
  }

  protected get store() {
    const database = this.ctx.id.name?.split("/")[0];
    if (!database) throw new Error("object must be addressed by name");
    return this.env.STORE.getByName(database);
  }

  /** Postgres is one session, and its file system must not move under it: one caller at a time. */
  protected exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  protected async fetchPart(after: number, version?: number, cursor?: PageCursor) {
    const part = (await this.store.pull(after, version, cursor)) as PullPart;
    if (this.sabotaged) part.delta.pages = part.delta.pages.filter(() => Math.random() > SABOTAGE_DROP_RATE);
    return part;
  }

  protected applyPart({ delta, next, version }: PullPart) {
    this.ctx.storage.transactionSync(() => {
      this.base.apply(delta);
      if (!next) this.base.setVersion(version);
    });
  }

  /**
   * Brings the base to the store's newest version, or to `version`.
   * Safe to interrupt: the version only advances after the last part, and parts can be re-applied.
   */
  protected async pull(version?: number) {
    const from = this.base.version();
    let part = await this.fetchPart(from, version);
    this.applyPart(part);
    while (part.next) {
      part = await this.fetchPart(from, part.version, part.next);
      this.applyPart(part);
    }
    return part.horizon;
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
