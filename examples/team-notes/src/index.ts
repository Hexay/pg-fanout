import { desc, eq } from "drizzle-orm";
import { connect } from "pg-fanout";
import { drizzle } from "pg-fanout/drizzle";
import { page } from "./page";
import { MIGRATION, notes } from "./schema";

export { PgReader, PgStore, PgWriter } from "pg-fanout";

const TEAM = /^[a-z0-9-]{1,40}$/;
const migrated = new Set<string>();

/** Each team has a Postgres of its own. It is created the first time someone uses it. */
async function openTeam(env: Env, team: string) {
  const client = connect(env, `team-${team}`);
  if (!migrated.has(team)) {
    await client.exec(MIGRATION);
    migrated.add(team);
  }
  return drizzle(client);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [team = "", action] = url.pathname.slice(1).split("/");
    if (!team) return Response.redirect(`${url.origin}/demo`, 302);
    if (!TEAM.test(team)) return new Response("Team names use a-z, 0-9 and dashes.", { status: 404 });

    const db = await openTeam(env, team);
    if (request.method === "POST") {
      const form = await request.formData();
      const body = String(form.get("body") ?? "").trim().slice(0, 500);
      if (action === "delete") await db.delete(notes).where(eq(notes.id, Number(form.get("id"))));
      else if (body) await db.insert(notes).values({ body });
      return Response.redirect(`${url.origin}/${team}`, 303);
    }
    const latest = await db.select().from(notes).orderBy(desc(notes.id)).limit(50);
    return new Response(page(team, latest), { headers: { "content-type": "text/html; charset=utf-8" } });
  },
} satisfies ExportedHandler<Env>;
