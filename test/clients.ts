import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client as NeonClient, neonConfig, Pool as NeonPool } from "@neondatabase/serverless";
import pg from "pg";
import postgres from "postgres";
import { LOCAL_TOKEN, Server } from "./server.ts";

// Connects ordinary Postgres clients, through the proxy or directly, and checks that they do not disturb each other.
const [PORT, PROXY_PORT] = [8861, 8862];
const DATABASE = "clients";
const ROWS = 20_000;
const CHECK_MS = 10_000;
const TOTAL_MS = 90_000;
const wanted = process.argv[2] ?? "";
const server = new Server(PORT);
const config = { host: "127.0.0.1", port: PROXY_PORT, user: "me", database: DATABASE, password: LOCAL_TOKEN };
const env = { ...process.env, PGPASSWORD: LOCAL_TOKEN, PGHOST: config.host, PGPORT: String(PROXY_PORT), PGUSER: "me", PGDATABASE: DATABASE };
const run = promisify(execFile);
const psql = async (...args: string[]) => (await run("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", ...args], { env, maxBuffer: 1 << 26 })).stdout.trim();
const rpc = async (sql: string) => {
  const { ok, body } = await server.post(`${DATABASE}/w`, sql);
  if (!ok) throw new Error(body.error);
  return body.rows;
};
const read = async (sql: string) => {
  const { version } = (await server.post(`${DATABASE}/w`, "select 1")).body;
  return (await server.post(`${DATABASE}/r:0?atLeast=${version}`, sql)).body.rows;
};
const codeOf = (promise: Promise<unknown>) => promise.then(() => "no error", (error) => error.code ?? String(error));

async function withClient<T>(use: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client(config);
  client.on("error", () => {});
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const checks: Record<string, () => Promise<void>> = {
  async "psql runs statements, and a reader sees them"() {
    assert.equal(await psql("-c", "create table t (id int primary key, note text)", "-c", "insert into t values (1, 'a') returning id"), "CREATE TABLE\n1\nINSERT 0 1");
    assert.deepEqual(await read("select * from t"), [{ id: 1, note: "a" }]);
    assert.match(await psql("-c", "\\d t"), /note\|text/);
  },
  async "a wrong password is refused"() {
    assert.equal(await codeOf(new pg.Client({ ...config, password: "wrong" }).connect()), "28P01");
  },
  async "a wrong startup setting is refused, and does not block others"() {
    assert.notEqual(await codeOf(new pg.Client({ ...config, options: "-c work_mem=lots" }).connect()), "no error");
    assert.equal(await psql("-c", "select 1"), "1");
  },
  async "psql copies in and out"() {
    const lines = Array.from({ length: ROWS }, (_, i) => `${i + 10}\trow ${i}`).join("\n");
    const child = run("psql", ["-XAt", "-c", "\\copy t from pstdin"], { env });
    child.child.stdin!.end(`${lines}\n`);
    assert.equal((await child).stdout.trim(), `COPY ${ROWS}`);
    assert.equal((await psql("-c", "\\copy (select * from t where id >= 10 order by id) to pstdout")), lines);
    assert.equal((await read("select count(*)::int as n from t"))[0].n, ROWS + 1);
  },
  async "a COPY that cannot work fails without harm"() {
    const child = run("psql", ["-XAt", "-c", "\\copy missing from pstdin"], { env });
    child.child.stdin!.end("1\n");
    await assert.rejects(child, /relation "missing" does not exist/);
    await assert.rejects(psql("-c", "prepare p as select 1; do $$ begin execute 'copy t from stdin'; end $$"), /./);
    assert.equal(await psql("-c", "select 1"), "1");
  },
  async "pg_dump works, and its settings do not leak"() {
    const { stdout } = await run("pg_dump", [], { env, maxBuffer: 1 << 26 });
    assert.match(stdout, /COPY public\.t /);
    assert.equal(stdout.split("\n").filter((line) => /^\d+\trow /.test(line)).length, ROWS);
    assert.equal((await rpc("select count(*)::int as n from t"))[0].n, ROWS + 1);
  },
  async "each connection keeps its own settings"() {
    await withClient((a) => withClient(async (b) => {
      await a.query("set timezone = 'Asia/Tokyo'");
      await a.query("select set_config('app.tenant', 'a', false)");
      await b.query("set timezone = 'America/Lima'");
      const show = async (client: pg.Client) => (await client.query("select current_setting('timezone') as zone, current_setting('app.tenant', true) as tenant")).rows[0];
      for (let round = 0; round < 3; round++) {
        assert.deepEqual(await show(a), { zone: "Asia/Tokyo", tenant: "a" });
        const other = await show(b);
        assert.deepEqual([other.zone, other.tenant || null], ["America/Lima", null]);
        assert.notEqual((await rpc("select current_setting('timezone') as zone"))[0].zone, "Asia/Tokyo");
      }
      await a.query("reset all");
      assert.notEqual((await show(a)).zone, "Asia/Tokyo");
    }));
  },
  async "a role with few rights can write, and does not leak"() {
    await rpc("create role limited; grant select, insert on t to limited");
    await withClient(async (a) => {
      await a.query("set role limited");
      await a.query("insert into t values (2, 'limited')");
      assert.equal(await codeOf(a.query("create table forbidden ()")), "42501");
      assert.equal((await a.query("select current_user::text as who")).rows[0].who, "limited");
      assert.notEqual((await rpc("select current_user::text as who"))[0].who, "limited");
    });
    assert.equal((await read("select note from t where id = 2"))[0].note, "limited");
  },
  async "prepared statements with the same name stay apart"() {
    await withClient((a) => withClient(async (b) => {
      const ask = (client: pg.Client, sql: string) => client.query({ name: "same", text: sql, values: [5] }).then(({ rows }) => rows[0].v);
      for (let round = 0; round < 3; round++) {
        assert.equal(await ask(a, "select $1::int + 1 as v"), 6);
        assert.equal(await ask(b, "select $1::int * 100 as v"), 500);
      }
    }));
    assert.equal(await psql("-c", "select count(*) from pg_prepared_statements where name ~ '^c\\d+_'"), "0");
  },
  async "postgres.js: many connections, pipelines, transactions, errors"() {
    const sql = postgres({ ...config, max: 5, ssl: false, onnotice() {} });
    try {
      await sql`create table counter (id int primary key, n int)`;
      await sql`insert into counter values (1, 0)`;
      const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => sql`select ${i}::int as i, ${"x".repeat(i)} as x`));
      answers.forEach(([row], i) => assert.deepEqual({ ...row }, { i, x: "x".repeat(i) }));
      await Promise.all(Array.from({ length: 20 }, () => sql.begin(async (tx) => {
        const [row] = await tx`select n from counter where id = 1`;
        await tx`update counter set n = ${row!.n + 1} where id = 1`;
      })));
      assert.equal((await read("select n from counter"))[0].n, 20);
      assert.equal(await codeOf(sql`insert into counter values (1, 1)`), "23505");
      assert.equal(await codeOf(sql`select nope`), "42703");
      assert.equal((await sql`select 1 as one`)[0]!.one, 1);
      const seen: number[] = [];
      await sql`select generate_series(1, 25) as i`.cursor(10, (rows) => void seen.push(...rows.map((row) => row.i)));
      assert.equal(seen.length, 25);
    } finally {
      await sql.end();
    }
  },
  async "the Neon driver works with only its settings changed"() {
    neonConfig.wsProxy = () => `127.0.0.1:${PORT}/${DATABASE}/postgres`;
    neonConfig.useSecureWebSocket = false;
    neonConfig.webSocketConstructor = WebSocket;
    const pool = new NeonPool({ ...config, max: 3 });
    const sums = await Promise.all(Array.from({ length: 12 }, (_, i) => pool.query("select $1::int + 1 as v", [i])));
    assert.deepEqual(sums.map(({ rows }) => rows[0].v), Array.from({ length: 12 }, (_, i) => i + 1));
    await pool.end();
    const wrong = new NeonClient({ ...config, password: "wrong" });
    const refusal = new Promise<{ code?: string }>((resolve) => (wrong as unknown as NodeJS.EventEmitter).on("error", resolve));
    wrong.connect().catch(() => {});
    assert.equal((await refusal).code, "28P01");
  },
  async "many clients and callers at once keep the books balanced"() {
    const [accounts, total] = [10, 1000];
    await rpc(`create table account (id int primary key, balance int); insert into account select g, ${total / accounts} from generate_series(1, ${accounts}) g; create table entry (id serial primary key, who text)`);
    const until = Date.now() + 5000;
    const pick = () => 1 + Math.floor(Math.random() * accounts);
    let [committed, called, vanished] = [0, 0, 0];
    const viaClient = async (n: number) => {
      while (Date.now() < until) {
        await withClient(async (client) => {
          await client.query(`set app.tenant = 'c${n}'`);
          for (let i = 0; i < 10; i++) {
            await client.query("begin");
            await client.query("update account set balance = balance - 1 where id = $1", [pick()]);
            if (Math.random() < 0.1) {
              vanished++;
              return void Reflect.get(client, "connection").stream.destroy();
            }
            await client.query({ name: "pay", text: "update account set balance = balance + 1 where id = $1", values: [pick()] });
            await client.query("insert into entry (who) values (current_setting('app.tenant'))");
            await client.query("commit");
            committed++;
            const { rows } = await client.query("select current_setting('app.tenant') as who, (select sum(balance)::int from account) as total");
            assert.deepEqual(rows[0], { who: `c${n}`, total });
          }
        });
      }
    };
    const viaRpc = async () => {
      while (Date.now() < until) {
        await rpc(`update account set balance = balance - 5 where id = ${pick()}; update account set balance = balance + 5 where id = ${pick()}; insert into entry (who) values ('rpc')`);
        called++;
        assert.equal((await read("select sum(balance)::int as total from account"))[0].total, total);
      }
    };
    await Promise.all([1, 2, 3, 4, 5, 6].map(viaClient).concat(viaRpc(), viaRpc()));
    assert.deepEqual(await read("select count(*) filter (where who = 'rpc')::int as called, count(*) filter (where who <> 'rpc')::int as committed from entry"), [{ called, committed }]);
    assert.ok(committed > 50 && called > 10 && vanished > 3, `too little happened: ${committed}, ${called}, ${vanished}`);
    console.log(`    ${committed} client transactions, ${called} calls, ${vanished} clients vanished`);
  },
  async "leaving in the middle rolls back, and lets others write"() {
    const client = new pg.Client(config);
    client.on("error", () => {});
    await client.connect();
    await client.query("begin");
    await client.query("insert into t values (3, 'never')");
    const waiting = rpc("insert into t values (4, 'waited')");
    assert.equal(await Promise.race([waiting.then(() => "done"), sleep(300).then(() => "waiting")]), "waiting");
    Reflect.get(client, "connection").stream.destroy();
    await waiting;
    assert.deepEqual(await read("select id from t where id in (3, 4)"), [{ id: 4 }]);
  },
  async "COMMIT AND CHAIN commits, and says it did not chain"() {
    await withClient(async (client) => {
      await client.query("begin");
      await client.query("insert into t values (5, 'chained')");
      assert.equal(await codeOf(client.query("commit and chain")), "0A000");
      assert.equal((await read("select note from t where id = 5"))[0].note, "chained");
      await client.query("insert into t values (6, 'after')");
    });
    assert.equal((await read("select note from t where id = 6"))[0].note, "after");
  },
  async "acknowledged commits survive a crash, and clients can reconnect"() {
    let acknowledged = 1000_000;
    for (let round = 0; round < 3; round++) {
      await withClient(async (client) => {
        const crash = sleep(400).then(() => server.post(`${DATABASE}/w/crash`));
        try {
          for (;;) {
            await client.query("insert into t values ($1, 'kept')", [acknowledged + 1]);
            acknowledged++;
          }
        } catch {
          await crash;
        }
      });
      const [{ last, n }] = await rpc("select max(id) as last, count(*)::int as n from t where note = 'kept'");
      assert.ok(last === acknowledged || last === acknowledged + 1, `acknowledged ${acknowledged}, found ${last}`);
      assert.equal(n, last - 1000_000);
      acknowledged = last;
    }
    assert.ok(acknowledged > 1000_010, "too few writes to mean anything");
  },
};

async function timings() {
  const median = async (query: () => Promise<unknown>) => {
    const times: number[] = [];
    for (let i = 0; i < 60; i++) {
      const started = performance.now();
      await query();
      times.push(performance.now() - started);
    }
    return `${times.sort((a, b) => a - b)[30]!.toFixed(1)} ms`;
  };
  await withClient((a) => withClient(async (b) => {
    console.log(`select, one connection: ${await median(() => a.query("select 1"))}; two in turn: ${await median(async () => (await a.query("select 1"), b.query("select 1")))}`);
    console.log(`insert, one connection: ${await median(() => a.query("insert into counter select max(id) + 1, 0 from counter"))}`);
  }));
}

let proxy: ChildProcess | undefined;
let failed = 0;
setTimeout(() => {
  console.log("FAIL: the whole test took too long");
  process.exit(1);
}, TOTAL_MS);
process.once("exit", () => proxy?.kill());
try {
  await server.start();
  proxy = spawn("node", ["bin/pg-fanout.mjs", "proxy", `http://127.0.0.1:${PORT}/${DATABASE}/postgres`, String(PROXY_PORT)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => proxy!.stdout!.once("data", resolve));
  for (const [name, check] of Object.entries(checks).filter(([name]) => name.includes(wanted))) {
    const error = await Promise.race([check().then(() => undefined, (thrown) => thrown), sleep(CHECK_MS, "timed out")]);
    if (error) failed++;
    console.log(error ? `FAIL: ${name}\n  ${String(error?.stack ?? error).slice(0, 700)}` : `ok: ${name}`);
  }
  await timings();
} finally {
  proxy?.kill();
  await server.dispose();
}
process.exit(failed ? 1 : 0);
