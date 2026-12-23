import { Server } from "./server.ts";

const READERS = ["r:1", "r:2", "r:3"];
const server = new Server(8791);

async function run(target: string, sql: string) {
  const { ok, ms, body } = await server.post(`demo/${target}`, sql);
  if (!ok) throw new Error(`${target}: ${body.error}`);
  return { ...body, ms: Math.round(ms) };
}

try {
  await server.start();
  await run("w:1", "create table if not exists visits (id serial primary key, at timestamptz default now())");
  for (let round = 1; round <= 3; round++) {
    const write = await run("w:1", "insert into visits default values returning id");
    console.log(`writer: row ${write.rows[0].id} committed as version ${write.version} in ${write.ms} ms`);
    const reads = await Promise.all(READERS.map((reader) => run(`${reader}?atLeast=${write.version}`, "select count(*)::int as n from visits")));
    reads.forEach((read, i) => console.log(`  reader ${i + 1}: ${read.rows[0].n} rows at version ${read.version}, ${read.ms} ms${round === 1 ? " including its first boot" : ""}`));
  }
} finally {
  await server.dispose();
}
