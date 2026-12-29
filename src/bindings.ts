/** Any Durable Object namespace fits. Its own type is left out, because TypeScript gives up on RPC types this large. */
interface Namespace {
  getByName(name: string): object;
}

/** What a Worker must bind, by these names. */
export interface PgBindings {
  PG_STORE: Namespace;
  PG_WRITER: Namespace;
  PG_READER: Namespace;
}

const NAMES = ["PG_STORE", "PG_WRITER", "PG_READER"] as const;

export function checkBindings(bindings: PgBindings) {
  const missing = NAMES.filter((name) => typeof bindings?.[name]?.getByName !== "function");
  if (missing.length) throw new Error(`connect() found no Durable Object binding for ${missing.join(", ")}. Pass it \`env\`, and run "npx pg-fanout init" to add the bindings.`);
}
