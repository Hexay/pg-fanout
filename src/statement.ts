import { type PGlite, type Results, types } from "@electric-sql/pglite";
import type { PgErrorFields, Rows, Statement } from "./protocol.ts";

const ERROR_FIELDS = ["severity", "detail", "hint", "schema", "table", "column", "constraint", "position"] as const;
const [NUMERIC_ARRAY, TIMESTAMP_ARRAY, DATE_ARRAY, TIMESTAMPTZ_ARRAY, INTERVAL_ARRAY] = [1231, 1115, 1182, 1185, 1187];
const TEXT_TYPES = [
  types.TIMESTAMP, types.TIMESTAMPTZ, types.DATE, types.INTERVAL, NUMERIC_ARRAY, TIMESTAMP_ARRAY, DATE_ARRAY, TIMESTAMPTZ_ARRAY, INTERVAL_ARRAY,
];
const RAW = { rowMode: "array" as const, parsers: Object.fromEntries(TEXT_TYPES.map((type) => [type, (text: string) => text])) };

const lastRows = (results: Results[]) => (results.at(-1)?.rows ?? []) as Rows;

export async function runStatement(pg: PGlite, { sql, params, raw }: Statement): Promise<Rows> {
  if (!params) return lastRows(await pg.exec(sql, raw ? RAW : undefined));
  return (await pg.query(sql, params, raw ? RAW : undefined)).rows as Rows;
}

/** Postgres stopped in the middle of something, so its memory cannot be trusted and it must be started again. */
export const isCrash = (error: unknown) =>
  error instanceof WebAssembly.RuntimeError || error instanceof RangeError || (error instanceof Error && error.name === "PostgresCrash");

/** `undefined` for anything but an error Postgres itself reported. */
export function pgErrorFields(error: unknown): PgErrorFields | undefined {
  if (!(error instanceof Error) || !("code" in error) || !("severity" in error)) return undefined;
  const { message, code } = error as Error & { code: unknown };
  const fields = ERROR_FIELDS.map((name) => [name, Reflect.get(error, name)]).filter(([, value]) => value !== undefined);
  return { message, code: String(code), ...Object.fromEntries(fields) };
}
