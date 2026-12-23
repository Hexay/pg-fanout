import { DefaultLogger, type DrizzleConfig, type Logger, type RelationalSchemaConfig, type TablesRelationalConfig } from "drizzle-orm";
import { createTableRelationsHelpers, extractTablesRelationalConfig, sql } from "drizzle-orm";
import { PgDatabase, PgDialect, PgTransaction, type PgTransactionConfig } from "drizzle-orm/pg-core";
import { type PgRemoteQueryResultHKT, PgRemoteSession, type RemoteCallback } from "drizzle-orm/pg-proxy";
import type { Database, Queryable } from "./client.ts";

export type FanoutDatabase<TSchema extends Record<string, unknown> = Record<string, never>> = PgDatabase<PgRemoteQueryResultHKT, TSchema>;

type Full = Record<string, unknown>;
type Tables = TablesRelationalConfig;
type Schema = RelationalSchemaConfig<Tables> | undefined;

interface Context {
  database: Database;
  dialect: PgDialect;
  schema: Schema;
  logger?: Logger;
}

const runOn = (target: Queryable): RemoteCallback => async (text, params, method) => {
  const { rows } = await target.query(text, params, { raw: method === "all" });
  return { rows };
};

/** Drizzle's session for remote databases, plus the transactions it leaves out. */
class FanoutSession extends PgRemoteSession<Full, Tables> {
  private context: Context;

  constructor(target: Queryable, context: Context) {
    super(runOn(target), context.dialect, context.schema, { logger: context.logger });
    this.context = context;
  }

  override transaction<T>(run: (tx: FanoutTransaction) => Promise<T>, config?: PgTransactionConfig): Promise<T> {
    const { database, dialect, schema } = this.context;
    return database.transaction(async (target) => {
      const tx = new FanoutTransaction(dialect, new FanoutSession(target, this.context), schema);
      if (config) await tx.setTransaction(config);
      return run(tx);
    });
  }
}

class FanoutTransaction extends PgTransaction<PgRemoteQueryResultHKT, Full, Tables> {
  /** A transaction inside a transaction is a savepoint. */
  override async transaction<T>(run: (tx: FanoutTransaction) => Promise<T>): Promise<T> {
    const { dialect, session } = this as unknown as { dialect: PgDialect; session: FanoutSession };
    const savepoint = sql.identifier(`sp${this.nestedIndex + 1}`);
    const inner = new FanoutTransaction(dialect, session, this.schema, this.nestedIndex + 1);
    await inner.execute(sql`savepoint ${savepoint}`);
    try {
      const result = await run(inner);
      await inner.execute(sql`release savepoint ${savepoint}`);
      return result;
    } catch (error) {
      await inner.execute(sql`rollback to savepoint ${savepoint}`);
      throw error;
    }
  }
}

export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
  database: Database,
  config: DrizzleConfig<TSchema> = {},
): FanoutDatabase<TSchema> {
  const dialect = new PgDialect({ casing: config.casing });
  const logger = config.logger === true ? new DefaultLogger() : config.logger || undefined;
  let schema: Schema;
  if (config.schema) {
    const { tables, tableNamesMap } = extractTablesRelationalConfig(config.schema, createTableRelationsHelpers);
    schema = { fullSchema: config.schema, schema: tables, tableNamesMap };
  }
  const session = new FanoutSession(database, { database, dialect, schema, logger });
  return new PgDatabase(dialect, session, schema as never) as unknown as FanoutDatabase<TSchema>;
}
