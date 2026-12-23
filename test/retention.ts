import { boot, localWriter, memorySql, pullInto, seededLog } from "./local.ts";
import { SqlBase } from "../src/sql-base.ts";

// Is a dropped Postgres collectable at all? Run with --expose-gc.
const BOOTS = 12;
const collect = globalThis.gc!;
const closeFirst = process.argv.includes("--close");

const log = seededLog();
await (await localWriter(log)).write("create table t (id int)");
const base = new SqlBase(memorySql());
pullInto(base, log);

const alive: WeakRef<object>[] = [];
for (let i = 0; i < BOOTS; i++) {
  const { pg } = await boot(base);
  alive.push(new WeakRef(pg), new WeakRef(pg.Module), new WeakRef(pg.Module.HEAPU8.buffer));
  if (closeFirst) await pg.close();
}
for (let i = 0; i < 5; i++) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  collect();
}
const count = (offset: number) => alive.filter((ref, i) => i % 3 === offset && ref.deref()).length;
const { external, arrayBuffers, rss } = process.memoryUsage();
console.log(
  `close=${closeFirst}: of ${BOOTS} still alive: PGlite ${count(0)}, Module ${count(1)}, wasm memory ${count(2)}; ` +
    `external ${external >> 20} MB, arrayBuffers ${arrayBuffers >> 20} MB, rss ${rss >> 20} MB`,
);
process.exit(0);
