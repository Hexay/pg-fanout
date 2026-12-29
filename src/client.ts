import { checkBindings, type PgBindings } from "./bindings.ts";
import { ensureMigrated, forgetMigrated } from "./migrated.ts";
import type { PgErrorFields, Statement } from "./protocol.ts";
import type { RestorePoint } from "./restore.ts";
import { MAIN_WRITER, PASSWORD_HEADER } from "./settings.ts";

export interface ConnectOptions {
  /** How many readers share the load. Each is its own Postgres. Default 1. */
  readers?: number;
  /** Gives each region its own readers, which start near whoever uses them first. For example `request.cf?.continent`. */
  region?: string;
  /**
   * How old an answer may be. The default, 0, asks the store on every read, so each read sees every earlier commit.
   * Allowing some age saves that round trip.
   */
  maxStaleMs?: number;
  /** A `version` from an earlier request, to be sure to see at least that. Useful with `maxStaleMs`. */
  atLeast?: number;
  /** `"copy"`: readers keep all data (default). `"on-demand"`: they fetch table pages when a query needs them. */
  storage?: "copy" | "on-demand";
  /**
   * SQL that creates and changes the tables, oldest first. Whatever a database lacks is applied before it is first used,
   * each entry in a transaction of its own. Only ever add to the end.
   */
  migrations?: readonly string[];
}

export interface QueryResult<T> {
  rows: T[];
  /** The version of the database this result came from. */
  version: number;
}

export type Row = Record<string, unknown>;

/** Either the database or an open transaction. */
export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[], options?: QueryOptions): Promise<QueryResult<T>>;
}

export interface QueryOptions {
  /** Rows as arrays, and dates, intervals and their arrays as Postgres's own text. Meant for ORMs. */
  raw?: boolean;
}

/** An error Postgres reported, with its SQLSTATE in `code`. */
export class PgError extends Error {
  override name = "PgError";
  readonly code: string;
  readonly severity?: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;
  readonly position?: string;

  constructor(fields: PgErrorFields) {
    super(fields.message);
    this.code = fields.code;
    Object.assign(this, fields);
  }
}

/** The Durable Objects as seen from here. Written out, because RPC types cannot express rows of unknown values. */
type Reply = { rows: unknown[]; version: number; error?: PgErrorFields };
interface RemoteTransaction extends Disposable {
  run(statement: Statement): Promise<Omit<Reply, "version">>;
  commit(): Promise<Omit<Reply, "rows">>;
  rollback(): Promise<unknown>;
}
interface RemoteWriter {
  write(statement: Statement): Promise<Reply>;
  begin(): Promise<RemoteTransaction>;
  migrate(migrations: readonly string[]): Promise<Omit<Reply, "rows">>;
  restore(to: RestorePoint): Promise<{ version: number; undo: string; at?: number }>;
  fetch(request: Request): Promise<Response>;
}
interface RemoteStore {
  bookmark(): Promise<string>;
  versionWith(hashes: string[]): Promise<number | undefined>;
}
interface RemoteReader {
  read(statement: Statement, freshness: { atLeast: number; maxStaleMs: number }): Promise<Reply>;
  export(freshness: { atLeast: number; maxStaleMs: number }): Promise<ReadableStream<Uint8Array>>;
}

const READ_ONLY_TRANSACTION = "25006";
/** Statements that may only read. If one turns out to write, the reader refuses it and the writer runs it. */
const MAY_READ = /^\s*(select|with|values|table|explain|show)\b/i;

function rowsOf<T>(reply: { rows: unknown[]; error?: PgErrorFields }) {
  if (reply.error) throw new PgError(reply.error);
  return reply.rows as T[];
}

/** One database, by name. A new name is a new, empty database. */
export class Database implements Queryable {
  private bindings: PgBindings;
  private name: string;
  private options: ConnectOptions;
  private seen: number;

  constructor(bindings: PgBindings, name: string, options: ConnectOptions = {}) {
    checkBindings(bindings);
    if (!name || name.includes("/")) throw new Error(`not a database name: "${name}"`);
    this.bindings = bindings;
    this.name = name;
    this.options = options;
    this.seen = options.atLeast ?? 0;
  }

  /** The newest version seen through this object. Later reads through it are never older. */
  get version() {
    return this.seen;
  }

  /** Runs one statement: on a reader if it only reads, otherwise on the writer. */
  async query<T = Row>(sql: string, params: unknown[] = [], options: QueryOptions = {}): Promise<QueryResult<T>> {
    await this.prepare();
    const statement = { sql, params, ...options };
    if (!MAY_READ.test(sql)) return this.write(statement);
    const reply = await this.read(statement);
    if (reply.error?.code === READ_ONLY_TRANSACTION) return this.write(statement);
    return { rows: rowsOf<T>(reply), version: this.see(reply.version) };
  }

  /** Runs any number of statements on the writer, separated by semicolons, and returns the last one's rows. */
  async exec<T = Row>(sql: string): Promise<QueryResult<T>> {
    await this.prepare();
    return this.write({ sql });
  }

  /**
   * Commits if `run` returns, and rolls back if it throws. All other writes to this database wait meanwhile, so keep
   * it short; after 5 seconds without a query it is rolled back.
   */
  async transaction<T>(run: (tx: Queryable) => Promise<T>): Promise<T> {
    await this.prepare();
    using transaction = await this.writer().begin();
    const query = async <R = Row>(sql: string, params: unknown[] = [], options: QueryOptions = {}) => {
      return { rows: rowsOf<R>(await transaction.run({ sql, params, ...options })), version: this.seen };
    };
    let result: T;
    try {
      result = await run({ query });
    } catch (error) {
      await transaction.rollback().catch(() => {});
      throw error;
    }
    const { version, error } = await transaction.commit();
    this.see(version);
    if (error) throw new PgError(error);
    return result;
  }

  /** Marks this moment, for `restore`. Cheap enough to do before every migration. */
  bookmark(): Promise<string> {
    return this.store().bookmark();
  }

  /**
   * Takes the whole database back to a time in the past 30 days, or to a bookmark. Everything committed since is
   * lost, unless the returned `undo` bookmark is restored in turn. Only works when deployed, not in `wrangler dev`.
   * A bookmark is exact. While writes follow each other closely, a time is only good to about 10 seconds: you get a
   * state no newer than you asked for, and `at` tells which. Migrations made since are applied again.
   */
  async restore(to: RestorePoint): Promise<{ undo: string; at?: Date }> {
    const { version, undo, at } = await this.writer().restore(to);
    this.see(version);
    forgetMigrated(this.bindings.PG_WRITER, this.name);
    // Failing here would lose `undo`. The next query tries again, and reports it.
    await this.prepare().catch(() => {});
    return { undo, ...(at !== undefined && { at: new Date(at) }) };
  }

  /**
   * The whole database as SQL that psql, PGlite or `exec` can run. Complete only if it ends with "-- Export complete".
   * A reader of its own makes it, so queries do not wait, but the first export writes a full copy of the database.
   */
  async export(): Promise<ReadableStream<Uint8Array>> {
    await this.prepare();
    const exporter = this.bindings.PG_READER.getByName(`${this.name}/r:export`) as RemoteReader;
    return exporter.export({ atLeast: this.seen, maxStaleMs: 0 });
  }

  /**
   * Lets any Postgres client connect, over a WebSocket that carries Postgres's own protocol. The client can do anything
   * to this database, so the password must be a secret. The user and database names it sends are ignored.
   */
  async accept(request: Request, { password }: { password: string }): Promise<Response> {
    if (!password) throw new Error("accept() needs a password");
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("this address is for Postgres clients, over a WebSocket", { status: 426 });
    await this.prepare();
    return this.writer().fetch(new Request("https://writer/", { headers: { upgrade: "websocket", [PASSWORD_HEADER]: encodeURIComponent(password) } }));
  }

  /** Applies missing migrations, and makes sure that no reader answers from before them. */
  private async prepare() {
    const { migrations } = this.options;
    if (!migrations?.length) return;
    const apply = async () => {
      const { version, error } = await this.writer().migrate(migrations);
      if (error) throw new PgError(error);
      return version;
    };
    this.see(await ensureMigrated(this.bindings.PG_WRITER, this.name, migrations, { check: (hashes) => this.store().versionWith(hashes), apply }));
  }

  private async write<T>(statement: Statement): Promise<QueryResult<T>> {
    const reply = await this.writer().write(statement);
    this.see(reply.version);
    return { rows: rowsOf<T>(reply), version: reply.version };
  }

  private async read(statement: Statement) {
    const { maxStaleMs = 0 } = this.options;
    const freshness = { atLeast: this.seen, maxStaleMs };
    try {
      return await this.reader().read(statement, freshness);
    } catch {
      // The object was restarted, or could not be reached. A read changes nothing, so try once more.
      return this.reader().read(statement, freshness);
    }
  }

  private see(version: number) {
    this.seen = Math.max(this.seen, version);
    return version;
  }

  private store() {
    return this.bindings.PG_STORE.getByName(this.name) as RemoteStore;
  }

  private writer(): RemoteWriter {
    return this.bindings.PG_WRITER.getByName(`${this.name}/${MAIN_WRITER}`) as RemoteWriter;
  }

  private reader(): RemoteReader {
    const { readers = 1, region = "all", storage = "copy" } = this.options;
    const kind = storage === "on-demand" ? "d" : "r";
    return this.bindings.PG_READER.getByName(`${this.name}/${kind}:${region}:${Math.floor(Math.random() * readers)}`) as RemoteReader;
  }
}

export const connect = (bindings: PgBindings, name: string, options?: ConnectOptions) => new Database(bindings, name, options);
