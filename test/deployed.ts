import { Client, neonConfig } from "@neondatabase/serverless";
import { Bank } from "./bank.ts";
import { Api, LOCAL_TOKEN, type Reply, Server } from "./server.ts";

// Memory, consistency and read scaling on a real deployment, inside a row-write budget.
// The Free plan's 100,000 writes a day are shared by every Durable Object in the account.
const ROW_BUDGET = Number(process.env.ROW_BUDGET ?? 45_000);
const REFRESHES = Number(process.env.REFRESHES ?? 60);
const READERS = 3;
const SCALING_MS = 6000;
const CALLS_PER_READER = 2;
const BUSY_QUERY = "select count(*)::int as n, sum(hashtext(md5(g::text)))::text as h from generate_series(1, 40000) g";

const ON_DEMAND_QUERIES = [
  ["one row by key", "select id, length(v) as n from t where id = 15000"],
  ["20 rows by a list of keys", `select count(*)::int as n, sum(hashtext(v))::text as h from t where id = any ('{${Array.from({ length: 20 }, (_, i) => 500 + i * 911)}}')`],
  ["20 rows by a join", "select count(*)::int as n, sum(hashtext(v))::text as h from t where id = any (select g * 911 from generate_series(1, 20) g)"],
  ["inside an exception handler", "do $$ begin perform count(*) from t where id between 5000 and 5200 and v <> ''; raise exception 'x'; exception when others then null; end $$; select max(id) as top from t"],
  ["whole table", "select count(*)::int as n, sum(hashtext(v))::text as h from t"],
] as const;

const url = process.env.URL;
const local = url ? undefined : new Server(8831);
const api: Api = local ?? new Api(url!, process.env.TOKEN ?? "");
const db = `d${Date.now().toString(36)}`;

const instances = new Map<string, Set<string>>();
const rowsByInstance = new Map<string, number>();
let rowsBeforeRestarts = 0;
const errors = new Map<string, number>();
const spent = () => [...rowsByInstance.values()].reduce((sum, rows) => sum + rows, rowsBeforeRestarts);

/** Counters restart at zero with their object, which must never make the total go down. */
function countRows(key: string, rows: number) {
  const before = rowsByInstance.get(key) ?? 0;
  if (rows < before) rowsBeforeRestarts += before;
  rowsByInstance.set(key, rows);
}
const percentile = (values: number[], p: number) => Math.round([...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)] ?? NaN);

/** Watches every reply for restarts, errors and rows spent. */
const watched = new (class extends Api {
  constructor() {
    super("", "");
  }
  override async request(method: string, path: string, body?: string): Promise<Reply> {
    if (spent() > ROW_BUDGET) throw new Error(`row budget reached: ${spent()}`);
    const reply = await api.request(method, path, body);
    const object = path.split(/[?]/)[0]!;
    if (!reply.ok) {
      const message = String(reply.body.error).slice(0, 140);
      errors.set(message, (errors.get(message) ?? 0) + 1);
    } else if (object.endsWith("/stats")) countRows(object, reply.body.rowsWritten);
    else if (reply.body?.instance) {
      instances.set(object, (instances.get(object) ?? new Set()).add(reply.body.instance));
      countRows(`${object}#${reply.body.instance}`, reply.body.rowsWritten);
    }
    return reply;
  }
})();

async function readsPerSecond(readers: number) {
  const until = performance.now() + SCALING_MS;
  let done = 0;
  const loop = async (reader: number) => {
    while (performance.now() < until) if ((await watched.post(`${db}/r${reader}`, BUSY_QUERY)).ok) done++;
  };
  await Promise.all(Array.from({ length: readers * CALLS_PER_READER }, (_, i) => loop((i % readers) + 1)));
  return done / (SCALING_MS / 1000);
}

/** In a database apart from the bank's. */
async function ask(target: string, sql: string) {
  const reply = await watched.post(`${db}x/${target}`, sql);
  if (!reply.ok) throw new Error(`${target}: ${reply.body.error}`);
  return reply;
}

/** The same queries on the writer and on a reader that has to fetch every table page. */
async function onDemand() {
  await ask("w1", "create table t (id int primary key, v text)");
  for (let i = 0; i < 4; i++) await ask("w1", `insert into t select g, repeat(md5(g::text), 12) from generate_series(${i * 5000 + 1}, ${i * 5000 + 5000}) g`);
  const { version } = (await ask("w1", "select 1")).body;
  const boot = await ask(`d1?atLeast=${version}`, "select 1");
  console.log(`on demand: first boot ${Math.round(boot.ms)} ms, ${boot.body.rowsWritten} rows written`);
  for (const [name, sql] of ON_DEMAND_QUERIES) {
    const expected = (await ask("w1", sql)).body.rows;
    // Empties its memory, so that every query starts without table pages.
    await watched.post(`${db}x/d1/crash`);
    const before = (await ask("d1", "select 1")).body;
    const [cold, warm] = [await ask("d1", sql), await ask("d1", sql)];
    if (JSON.stringify(cold.body.rows) !== JSON.stringify(expected)) throw new Error(`on demand, ${name}: ${JSON.stringify(cold.body.rows)} instead of ${JSON.stringify(expected)}`);
    console.log(`on demand: ${name}: ${cold.body.fetchedPages - before.fetchedPages} pages in ${cold.body.fetchTrips - before.fetchTrips} trips, ${Math.round(cold.ms)} ms; again ${Math.round(warm.ms)} ms`);
  }
  await watched.request("GET", `${db}x/stats`);
  const started = performance.now();
  const sql = await api.text(`${db}x/export`);
  const rows = sql.split("\n").filter((line) => line.startsWith("('")).length;
  if (rows !== 20_000 || !sql.endsWith("-- Export complete\n")) throw new Error(`the export has ${rows} rows and ends with ${sql.slice(-200)}`);
  console.log(`export: ${(sql.length / 1e6).toFixed(1)} MB in ${Math.round(performance.now() - started)} ms`);
}

async function vectors() {
  const vector = "(select array_agg((hashint4(g * 1000 + i) / 2147483648.0)::real order by i) from generate_series(1, 48) i)::vector";
  await ask("w1", `create extension vector; create table item (id int, spot vector(48)); insert into item select g, ${vector} from generate_series(1, 1000) g`);
  const build = await ask("w1", "create index on item using hnsw (spot vector_cosine_ops)");
  const nearest = "set enable_seqscan = off; select id from item order by spot <=> (select spot from item where id = 500) limit 10";
  const expected = (await ask("w1", nearest)).body;
  const found = await ask(`d1?atLeast=${expected.version}`, nearest);
  if (expected.rows.length !== 10 || JSON.stringify(found.body.rows) !== JSON.stringify(expected.rows)) throw new Error(`pgvector: ${JSON.stringify([found.body.rows, expected.rows])}`);
  console.log(`pgvector: index over 1,000 rows built in ${Math.round(build.ms)} ms, on-demand search ${Math.round(found.ms)} ms`);
}

/** V8's stack may differ between here and a deployment, so both the limit and what happens past it need checking there. */
async function crashes() {
  const { version } = (await ask("w1", "create function forever(n int) returns int language plpgsql as $$ begin return forever(n + 1); end $$")).body;
  const nested = `select 'a' ~ '${"(".repeat(20_000)}a${")".repeat(20_000)}'`;
  for (const target of ["w1", "d1"]) {
    const { instance } = (await ask(`${target}?atLeast=${version}`, "select 1")).body;
    for (const [sql, expected] of [["select forever(1)", "stack depth limit exceeded"], [nested, "Postgres crashed"]] as const) {
      const { body } = await watched.post(`${db}x/${target}`, sql);
      if (!String(body.error).includes(expected)) throw new Error(`${target} should say "${expected}": ${JSON.stringify(body).slice(0, 300)}`);
    }
    const after = await ask(target, "select count(*)::int as n from t");
    if (after.body.rows[0].n !== 20_000 || after.body.version < version) throw new Error(`${target} after a crash: ${JSON.stringify(after.body)}`);
    console.log(`${target}: Postgres crashed and was back in ${Math.round(after.ms)} ms${after.body.instance === instance ? "" : ", but the object restarted too"}`);
  }
}

/** An ordinary driver, connected over a WebSocket. Must come last: it uses the main writer, which shuts out w1. */
async function connections() {
  neonConfig.wsProxy = () => `${(url ?? "http://127.0.0.1:8831").replace(/^https?:\/\//, "")}/${db}x/postgres`;
  neonConfig.useSecureWebSocket = Boolean(url);
  neonConfig.webSocketConstructor = WebSocket;
  const open = async () => {
    const client = new Client({ user: "me", password: process.env.TOKEN ?? LOCAL_TOKEN, database: "any", host: "any" });
    await client.connect();
    return client;
  };
  const timed = async (run: () => Promise<unknown>) => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  };
  const [a, b] = [await open(), await open()];
  await a.query("set app.tenant = 'a'");
  if ((await b.query("select current_setting('app.tenant', true) as tenant")).rows[0].tenant) throw new Error("a setting leaked to another connection");
  if ((await a.query("select current_setting('app.tenant') as tenant")).rows[0].tenant !== "a") throw new Error("a connection lost its setting");
  const [reads, writes]: number[][] = [[], []];
  for (let i = 0; i < 30; i++) {
    reads!.push(await timed(() => a.query("select count(*) from item where id = $1", [i])));
    writes!.push(await timed(() => a.query("insert into item (id) values ($1)", [100_000 + i])));
  }
  await Promise.all([a.end(), b.end()]);
  const { rows } = (await ask("w", "select count(*)::int as n from item where id >= 100000")).body;
  if (rows[0].n !== 30) throw new Error(`${rows[0].n} of 30 rows written by a connection were found`);
  console.log(`Postgres connection: read p50 ${percentile(reads!, 0.5)} ms, write p50 ${percentile(writes!, 0.5)} ms`);
}

function report(phase: string) {
  const restarts = [...instances].map(([object, seen]) => `${object.split("/")[1]}:${seen.size - 1}`).join(" ");
  console.log(`[${phase}] rows written so far ${spent()}; restarts ${restarts}; errors ${JSON.stringify([...errors])}`);
}

try {
  await local?.start();
  const denied = await fetch(`${url ?? "http://127.0.0.1:8831"}/${db}/stats`);
  console.log(`without a token: HTTP ${denied.status}`);
  if (denied.status !== 401) throw new Error("the API is open");

  const bank = new Bank(watched, db);
  await bank.setup();
  await watched.request("GET", `${db}/stats`);
  await bank.check("r1", true);
  report("one writer, one reader");

  for (let i = 0; i < REFRESHES; i++) {
    await bank.transfer("w1");
    await bank.check("r1", true);
  }
  await watched.request("GET", `${db}/stats`);
  console.log(`${REFRESHES} refreshes: write p50 ${percentile(bank.writeMs, 0.5)} ms, refresh+read p50/p95 ${percentile(bank.refreshMs, 0.5)}/${percentile(bank.refreshMs, 0.95)} ms`);
  report("refresh soak");

  for (let reader = 2; reader <= READERS; reader++) await bank.check(`r${reader}`, true);
  for (let readers = 1; readers <= READERS; readers++) console.log(`${readers} reader(s): ${(await readsPerSecond(readers)).toFixed(1)} busy reads/s`);
  report("read scaling");

  for (const at of ["before-publish", "during-publish", "after-publish", "after-apply"]) {
    await watched.post(`${db}/w1/crash?at=${at}`);
    await bank.transfer("w1");
    await bank.transfer("w1");
    await bank.check("r2", true);
  }
  await bank.checkDurability("r1");
  await onDemand();
  await vectors();
  await crashes();
  await connections();
  await watched.request("GET", `${db}/stats`);
  report("writer crashes, 4 asked for");
  console.log(`${bank.reads} checked reads, ${bank.acked.size} acknowledged writes, ${bank.violations.length} violations ${bank.violations.slice(0, 3)}`);
  if (bank.violations.length) process.exitCode = 1;
} finally {
  await local?.dispose();
}
