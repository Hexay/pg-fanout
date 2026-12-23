import type { CrashPoint } from "./writer";

export { Reader } from "./reader";
export { PageStore } from "./store";
export { Writer } from "./writer";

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
 * POST /:db/{w,r}:n/crash  ?at=<CrashPoint> -> kills that object
 * GET  /:db/stats                           -> { head, folded, foldedPages, logBytes, bytes, rowsWritten }
 */
async function route(request: Request, env: Env): Promise<unknown> {
  const url = new URL(request.url);
  const [database, target = "", action] = url.pathname.slice(1).split("/");
  if (target === "stats") return env.STORE.getByName(database!).stats();
  const name = `${database}/${target}`;
  const at = (url.searchParams.get("at") ?? undefined) as CrashPoint | undefined;
  if (target.startsWith("w")) {
    const writer = env.WRITER.getByName(name);
    return action === "crash" ? writer.crash(at) : writer.write(await request.text());
  }
  if (target.startsWith("r")) {
    const reader = env.READER.getByName(name);
    if (action === "sabotage") return reader.sabotage();
    return action === "crash" ? reader.crash() : reader.read(await request.text(), Number(url.searchParams.get("atLeast") ?? 0));
  }
  throw new Error(`no such target: ${url.pathname}`);
}

export default {
  async fetch(request, env) {
    if (!authorized(request, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
    try {
      return Response.json((await route(request, env)) ?? null);
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
