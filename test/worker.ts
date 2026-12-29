import { connect } from "../src/client";
import type { PgErrorFields } from "../src/protocol";
import type { CrashPoint } from "../src/writer";

export { Reader } from "../src/reader";
export { PageStore } from "./local-store";
export { Writer } from "../src/writer";

function orThrow<T extends { error?: PgErrorFields }>(reply: T) {
  if (reply.error) throw new Error(`error: ${reply.error.message}`);
  return reply;
}

/** Fails closed: without an API_TOKEN secret nothing is reachable. */
function authorized(request: Request, env: Env) {
  if (!env.API_TOKEN) return false;
  const encode = (text: string) => new TextEncoder().encode(text);
  const [given, wanted] = [encode(request.headers.get("authorization") ?? ""), encode(`Bearer ${env.API_TOKEN}`)];
  return given.length === wanted.length && crypto.subtle.timingSafeEqual(given, wanted);
}

/**
 * Test API, including crash hooks. Every request needs `Authorization: Bearer <API_TOKEN>`.
 * POST /:db/w:n   SQL body                  -> { rows, version, publishedPages, instance, rowsWritten }
 * POST /:db/r:n   SQL body, ?atLeast=V      -> { rows, version, refreshed, instance, rowsWritten }
 * POST /:db/d:n   the same, but gets table pages when a query needs them; adds { fetchedPages }
 * POST /:db/{w,r,d}:n/crash  ?at=<CrashPoint> -> kills that object
 * GET  /:db/export                          -> SQL
 * GET  /:db/bookmark                        -> a bookmark
 * POST /:db/w/restore  bookmark, or ms since 1970 -> { version, undo }
 * POST /:db/migrated  { migrations, sql, restore? } -> what a user of connect() gets, after going back to a bookmark if given
 * GET  /:db/postgres, a WebSocket           -> Postgres's own protocol; the password is API_TOKEN
 * GET  /:db/stats                           -> { head, folded, foldedPages, logBytes, bytes, rowsWritten }
 */
async function route(request: Request, env: Env): Promise<unknown> {
  const url = new URL(request.url);
  const [database, target = "", action] = url.pathname.slice(1).split("/");
  if (target === "stats") return env.PG_STORE.getByName(database!).stats();
  if (target === "export") return new Response(await env.PG_READER.getByName(`${database}/r:export`).export({ maxStaleMs: 0 }));
  if (target === "bookmark") return env.PG_STORE.getByName(database!).bookmark();
  if (target === "migrated") {
    const { migrations, sql, restore } = await request.json<{ migrations: string[]; sql: string; restore?: string }>();
    const db = connect(env, database!, { migrations });
    if (restore) await db.restore(restore);
    return db.query(sql);
  }
  const name = `${database}/${target}`;
  const at = (url.searchParams.get("at") ?? undefined) as CrashPoint | undefined;
  if (target.startsWith("w")) {
    const writer = env.PG_WRITER.getByName(name);
    if (action === "restore") {
      const to = await request.text();
      return writer.restore(/^\d+$/.test(to) ? new Date(Number(to)) : to);
    }
    return action === "crash" ? writer.crash(at) : orThrow(await writer.write({ sql: await request.text() }));
  }
  if (/^[rd]/.test(target)) {
    const reader = env.PG_READER.getByName(name);
    if (action === "sabotage") return reader.sabotage();
    return action === "crash" ? reader.crash() : orThrow(await reader.read({ sql: await request.text() }, { atLeast: Number(url.searchParams.get("atLeast") ?? 0) }));
  }
  throw new Error(`no such target: ${url.pathname}`);
}

export default {
  async fetch(request, env) {
    const [, database, target] = new URL(request.url).pathname.split("/");
    if (target === "postgres" && env.API_TOKEN) return connect(env, database!).accept(request, { password: env.API_TOKEN });
    if (!authorized(request, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
    try {
      const result = await route(request, env);
      return result instanceof Response ? result : Response.json(result ?? null);
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
