import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Api, Server } from "./server.ts";

// Restores under load. Every commit rewrites `state` and `big` together, so any mix of two histories shows.
// Against a deployment (URL and TOKEN) this uses Cloudflare's real point-in-time recovery. Each restore there costs
// about 2,900 row writes per object, of the Free plan's 100,000 a day, so it does less.
const url = process.env.URL;
const ROUNDS = Number(process.env.ROUNDS ?? (url ? 1 : 6));
const READERS = url ? ["r1"] : ["r1", "r2", "d1"];
const PADDING = 300;
const TIMED_RESTORES = url ? 2 : 8;
/** Between this machine's clock and the server's. */
const CLOCK_SLACK_MS = url ? 300 : 30;
const LARGEST_GAP_MS = 10_000;

const local = url ? undefined : new Server(8841);
const api: Api = local ?? new Api(url!, process.env.TOKEN ?? "");
const db = `restore${Date.now().toString(36)}`;

const CHECK = `select (select n from state) as n, count(*)::int as rows, count(distinct v)::int as kinds, min(v) as v, count(distinct pad)::int as pads,
  (select count(*)::int from pg_class where relname like 'extra%') as extras from big`;
interface Seen { n: number; rows: number; kinds: number; v: number; pads: number; extras: number }

async function ask(path: string, body = "") {
  const reply = await api.post(`${db}/${path}`, body);
  if (!reply.ok) throw new Error(`${path}: ${reply.body.error}`);
  if (reply.body.instance) rowsWritten.set(reply.body.instance, reply.body.rowsWritten);
  return reply;
}

let [n, last, extras, reads, readErrors] = [0, 0, 0, 0, 0];
/** Every state there was, and when the change to it began and ended. */
const history: { n: number; extras: number; began: number; ended: number }[] = [];
const rowsWritten = new Map<string, number>();
const expected = () => ({ n, rows: PADDING, kinds: 1, v: n, pads: 1, extras });

async function write() {
  const began = Date.now();
  n = ++last;
  const extra = n % 5 === 0 ? `create table extra${n} (v int); insert into extra${n} values (${n});` : "";
  if (extra) extras++;
  const reply = await ask("w", `begin; update state set n = ${n}; update big set v = ${n}, pad = repeat('${n % 10}', 900); ${extra} commit`);
  history.push({ n, extras, began, ended: Date.now() });
  return reply.body.version as number;
}

async function restore(to: string, state?: { n: number; extras: number }) {
  const began = Date.now();
  const reply = await ask("w/restore", to);
  if (state) ({ n, extras } = state);
  history.push({ n, extras, began, ended: Date.now() });
  return reply;
}

/** Goes back to random moments, across quiet spells, crashes and earlier restores. */
async function restoreByTime() {
  assert.equal((await api.post(`${db}/w/restore`, String(Date.now() + 1000))).ok, false, "the future must be refused");
  assert.equal((await api.post(`${db}/w/restore`, "1000")).ok, false, "a time before the first commit must be refused");
  for (let i = 1; i <= TIMED_RESTORES; i++) {
    for (let j = 0; j < 8; j++) {
      await write();
      await sleep(Math.random() < 0.3 ? 1200 : 60);
    }
    if (i % 3 === 0) await api.post(`${db}/w/crash`);
    const from = history[Math.floor(history.length * 0.3)]!.ended;
    const time = Math.round(from + Math.random() * (history.at(-1)!.began - CLOCK_SLACK_MS - from));
    const { body, ms } = await restore(String(time));
    const seen: Seen = (await ask(`r1?atLeast=${body.version}`, CHECK)).body.rows[0];
    const possible = history.slice(0, -1).filter(({ began }, k) => began <= body.at + CLOCK_SLACK_MS && (history[k + 1]?.ended ?? Infinity) >= body.at - CLOCK_SLACK_MS);
    const state = possible.find((past) => past.n === seen.n && past.extras === seen.extras);
    assert.ok(state, `asked for ${time}, told ${body.at}: saw ${JSON.stringify(seen)}, possible ${JSON.stringify(possible)}`);
    const early = time - body.at;
    assert.ok(early >= 0 && early <= LARGEST_GAP_MS + 1500, `${early} ms too early`);
    Object.assign(history.at(-1)!, { n: seen.n, extras: seen.extras });
    ({ n, extras } = seen);
    await checkAll("restored by time", body.version);
    console.log(`restored by time in ${Math.round(ms)} ms, to ${early} ms before the time asked for`);
  }
}

async function checkAll(context: string, atLeast: number) {
  for (const reader of READERS) assert.deepEqual((await ask(`${reader}?atLeast=${atLeast}`, CHECK)).body.rows[0], expected(), `${reader}, ${context}`);
}

/** Going back to before a migration must not leave the database without it. */
async function restoreMigrations() {
  const name = `${db}m`;
  const [first, second] = ["create table t (id int); insert into t values (1)", "alter table t add column note text default 'x'"];
  const ask = async (migrations: string[], restore?: string) => {
    const reply = await api.post(`${name}/migrated`, JSON.stringify({ migrations, sql: "select * from t", restore }));
    assert.ok(reply.ok, reply.body.error);
    return reply.body.rows;
  };
  assert.deepEqual(await ask([first]), [{ id: 1 }]);
  const bookmark = (await api.request("GET", `${name}/bookmark`)).body as string;
  assert.deepEqual(await ask([first, second]), [{ id: 1, note: "x" }]);
  assert.deepEqual(await ask([first], bookmark), [{ id: 1 }]);
  assert.deepEqual(await ask([first, second]), [{ id: 1, note: "x" }]);
  assert.deepEqual(await ask([first, second], bookmark), [{ id: 1, note: "x" }]);
  console.log("migrations are applied again after a restore");
}

/** Reads all the time. A snapshot may be old, but never a mix. */
async function watch(reader: string, stopped: () => boolean) {
  while (!stopped()) {
    const reply = await api.post(`${db}/${reader}`, CHECK);
    if (!reply.ok) readErrors++;
    else {
      const seen: Seen = reply.body.rows[0];
      assert.ok(seen.rows === PADDING && seen.kinds === 1 && seen.pads === 1 && seen.v === seen.n, `${reader} saw a mix: ${JSON.stringify(seen)}`);
      reads++;
    }
  }
}

try {
  await local?.start();
  await ask("w", `create table state (n int); insert into state values (0); create table big (id int primary key, v int, pad text);
    insert into big select g, 0, repeat('0', 900) from generate_series(1, ${PADDING}) g`);
  let stop = false;
  const watchers = READERS.map((reader) => watch(reader, () => stop));
  try {
    const failure = await api.post(`${db}/w/restore`, "nonsense");
    assert.equal(failure.ok, false, "a bad bookmark must be refused");
    let version = await write();
    await checkAll("after a refused restore", version);

    for (let round = 1; round <= ROUNDS; round++) {
      for (let i = 0; i < 4; i++) version = await write();
      const bookmark = (await api.request("GET", `${db}/bookmark`)).body as string;
      const saved = { n, extras };
      for (let i = 0; i < 4 + round * 3; i++) version = await write();
      const lost = { n, extras };
      if (round % 2) await api.post(`${db}/w/crash`);

      const { body, ms } = await restore(bookmark, saved);
      assert.ok(body.version > version, "versions must go up");
      await checkAll(`round ${round}, restored`, body.version);
      if (round % 3 === 1) {
        const undone = await restore(body.undo, lost);
        await checkAll(`round ${round}, undone`, undone.body.version);
      }
      version = await write();
      await checkAll(`round ${round}, written after`, version);
      console.log(`round ${round}: restored in ${Math.round(ms)} ms, now version ${version}`);
    }
    await restoreByTime();
    await restoreMigrations();
  } finally {
    stop = true;
    await Promise.all(watchers);
  }
  console.log(`PASS: ${reads} reads while restoring, none mixed; ${readErrors} read errors; writer and readers wrote ${[...rowsWritten.values()].reduce((a, b) => a + b, 0)} rows`);
} finally {
  await local?.dispose();
}
