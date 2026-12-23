import { execFileSync } from "node:child_process";
import { Server } from "./server.ts";

// Quiet, sequential timings, by database size. Run alone: everything in local workerd shares one thread.
const SAMPLES = 25;
const ROWS = [1_000, 50_000, 200_000];
const SOAK_REFRESHES = 200;
const FILL_BATCH = 50_000;
const server = new Server(8821);

const median = (values: number[]) => Math.round([...values].sort((a, b) => a - b)[values.length >> 1]!);

async function must(path: string, sql: string) {
  const reply = await server.post(path, sql);
  if (!reply.ok) throw new Error(`${path}: ${reply.body.error}`);
  return reply;
}

/** Finds workerd by its parent chain: its own arguments do not mention our port. */
function workerdMegabytes() {
  const processes = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,comm="]).toString().trim().split("\n").map((line) => {
    const [pid, ppid, rss, name] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), name };
  });
  const ours = new Set([server.pid]);
  for (let before = 0; before < ours.size; ) {
    before = ours.size;
    for (const { pid, ppid } of processes) if (ours.has(ppid)) ours.add(pid);
  }
  return Math.round(processes.filter(({ pid, name }) => ours.has(pid) && name === "workerd").reduce((sum, { rss }) => sum + rss, 0) / 1024);
}

/** Every refresh boots a new Postgres. Shows whether the old ones are ever collected. */
async function soak() {
  const samples: number[] = [];
  for (let i = 0; i < SOAK_REFRESHES; i++) {
    const { body } = await must("size1000/w1", `update t set v = md5(v) where id = ${i}`);
    await must(`size1000/r1?atLeast=${body.version}`, "select 1");
    if (i % 25 === 24) samples.push(workerdMegabytes());
  }
  console.log(`workerd RSS over ${SOAK_REFRESHES} refreshes, every 25th: ${samples.join(", ")} MB`);
}

async function measure(rows: number) {
  const db = `size${rows}`;
  await must(`${db}/w1`, "create table t (id int primary key, v text)");
  for (let from = 0; from < rows; from += FILL_BATCH) {
    await must(`${db}/w1`, `insert into t select g, md5(g::text) from generate_series(${from}, ${Math.min(from + FILL_BATCH, rows) - 1}) g`);
  }
  const firstRead = await must(`${db}/r1`, "select count(*) from t");
  const [write, refresh, warm]: [number[], number[], number[]] = [[], [], []];
  for (let i = 0; i < SAMPLES; i++) {
    const written = await must(`${db}/w1`, `update t set v = md5(v) where id = ${(i * 7919) % rows}`);
    const point = `select v from t where id = ${(i * 104729) % rows}`;
    const fresh = await must(`${db}/r1?atLeast=${written.body.version}`, point);
    write.push(written.ms);
    refresh.push(fresh.ms);
    warm.push((await must(`${db}/r1`, point)).ms);
  }
  const stats = (await server.request("GET", `${db}/stats`)).body;
  console.log(
    `${rows} rows (store ${(stats.bytes / 2 ** 20).toFixed(0)} MB): new reader ${Math.round(firstRead.ms)} ms, ` +
      `medians: write ${median(write)} ms, refresh+read ${median(refresh)} ms, warm read ${median(warm)} ms; workerd RSS ${workerdMegabytes()} MB`,
  );
}

try {
  await server.start();
  for (const rows of ROWS) await measure(rows);
  await soak();
} finally {
  await server.dispose();
}
