import type { Note } from "./schema";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);

const item = (team: string, { id, body, createdAt }: Note) => `
  <li>
    <span>${escape(body)}</span>
    <time>${createdAt.toISOString().slice(0, 16).replace("T", " ")}</time>
    <form method="post" action="/${team}/delete"><input type="hidden" name="id" value="${id}"><button>Delete</button></form>
  </li>`;

export const page = (team: string, notes: Note[]) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${team} notes</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color-scheme: light dark; }
  ul { list-style: none; padding: 0; }
  li { display: flex; gap: 1rem; align-items: baseline; padding: .5rem 0; border-top: 1px solid #8884; }
  li span { flex: 1; overflow-wrap: anywhere; }
  time { opacity: .6; font-size: .8rem; }
  .add { display: flex; gap: .5rem; }
  .add input { flex: 1; font: inherit; padding: .4rem; }
</style>
<h1>${team}</h1>
<p>This team has its own Postgres database. Change the name in the address to open another team.</p>
<form class="add" method="post" action="/${team}">
  <input name="body" maxlength="500" placeholder="Write a note" aria-label="Note" required autofocus><button>Add</button>
</form>
<ul>${notes.map((note) => item(team, note)).join("")}</ul>
</html>`;
