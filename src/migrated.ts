import { hashesOf } from "./migrations.ts";

interface Known {
  migrations: readonly string[];
  version: number;
}

/** What this isolate has seen to be migrated, by writer namespace and database name. */
const known = new WeakMap<object, Map<string, Known>>();

const isSame = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((sql, i) => sql === b[i]);

export interface Migrator {
  /** The version of a database known to have these migrations. Does not start Postgres. */
  check(hashes: string[]): Promise<number | undefined>;
  apply(): Promise<number>;
}

/** Returns a version that has the migrations, applying them first if need be. */
export async function ensureMigrated(namespace: object, name: string, migrations: readonly string[], { check, apply }: Migrator) {
  const databases = known.get(namespace) ?? new Map<string, Known>();
  known.set(namespace, databases);
  const seen = databases.get(name);
  if (seen && isSame(seen.migrations, migrations)) return seen.version;
  const version = (await check(await hashesOf(migrations))) ?? (await apply());
  databases.set(name, { migrations: [...migrations], version });
  return version;
}

/** A restored database may lack migrations it had before. */
export const forgetMigrated = (namespace: object, name: string) => known.get(namespace)?.delete(name);
