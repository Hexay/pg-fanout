export type Rows = Record<string, unknown>[];

/** Without `params`, `sql` may hold several statements, and the last one's rows are returned. */
export interface Statement {
  sql: string;
  params?: unknown[];
  /** For ORMs that parse values themselves: rows as arrays, dates and intervals as Postgres's own text. */
  raw?: boolean;
}

/** What Postgres said about a failed statement. Sent as a value, because RPC keeps only an error's message. */
export interface PgErrorFields {
  message: string;
  code: string;
  severity?: string;
  detail?: string;
  hint?: string;
  schema?: string;
  table?: string;
  column?: string;
  constraint?: string;
  position?: string;
}
