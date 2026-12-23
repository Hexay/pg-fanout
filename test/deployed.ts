import { Bank } from "./bank.ts";
import { Api, type Reply, Server } from "./server.ts";

// Memory, consistency and read scaling on a real deployment, inside a row-write budget.
// The Free plan's 100,000 writes a day are shared by every Durable Object in the account.
const ROW_BUDGET = Number(process.env.ROW_BUDGET ?? 45_000);
const REFRESHES = Number(process.env.REFRESHES ?? 60);
const READERS = 3;
const SCALING_MS = 6000;
const CALLS_PER_READER = 2;
const BUSY_QUERY = "select count(*)::int as n, sum(hashtext(md5(g::text)))::text as h from generate_series(1, 40000) g";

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
    } else if (object.endsWith("/stats")) countRows("store", reply.body.rowsWritten);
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
  await watched.request("GET", `${db}/stats`);
  report("writer crashes, 4 asked for");
  console.log(`${bank.reads} checked reads, ${bank.acked.size} acknowledged writes, ${bank.violations.length} violations ${bank.violations.slice(0, 3)}`);
} finally {
  await local?.dispose();
}
