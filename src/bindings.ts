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
