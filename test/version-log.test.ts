import assert from "node:assert/strict";
import { test } from "node:test";
import { type Delta, type Horizon, splitDelta } from "../src/delta.ts";
import { SqlBase } from "../src/sql-base.ts";
import { VersionLog } from "../src/version-log.ts";
import { memorySql, pullInto, seededLog } from "./local.ts";
import { rememberAll } from "./rewind.ts";

// No Postgres here: random commits, folds and pulls, checked against a plain in-memory model.
const FILES = 12;
const PAGES = 90;
const RUNS = 12;
const ROUNDS = 120;

/** Deterministic, so a failure can be replayed from its seed. */
function randomFrom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * below);
  };
}

class Model {
  pages = new Map<string, number>();
  nodes = new Map<string, number>();
  horizon?: Horizon;
  private stamp = 0;

  randomDelta(random: (below: number) => number): Delta {
    this.horizon = [0, ++this.stamp, 0, 0];
    const delta: Delta = { nodes: [], cuts: [], pages: [], horizon: this.horizon };
    if (random(4) === 0) this.cut(delta, 1 + random(FILES), random(PAGES));
    if (random(6) === 0) this.toggleNode(delta, 1 + random(FILES));
    const count = random(10) === 0 ? 400 : random(12);
    const touched = new Map(Array.from({ length: count }, () => [`${1 + random(FILES)}/${random(PAGES)}`, 0]));
    for (const key of touched.keys()) {
      const [ino, idx] = key.split("/").map(Number) as [number, number];
      const value = ++this.stamp;
      delta.pages.push({ ino, idx, data: new Uint8Array(new Uint32Array([value]).buffer) });
      this.pages.set(key, value);
    }
    return delta;
  }

  /** Returns a function that takes this model back to how it is now. */
  remember() {
    const { pages, nodes, horizon } = structuredClone({ pages: this.pages, nodes: this.nodes, horizon: this.horizon });
    return () => Object.assign(this, structuredClone({ pages, nodes, horizon }));
  }

  check(base: SqlBase, context: string) {
    for (let ino = 1; ino <= FILES; ino++) {
      for (let idx = 0; idx < PAGES; idx++) {
        const data = base.readPage(ino, idx);
        const value = data?.length ? new Uint32Array(data.slice().buffer)[0] : undefined;
        assert.equal(value, this.pages.get(`${ino}/${idx}`), `page ${ino}/${idx}, ${context}`);
      }
    }
    const nodes = new Map([...base.nodes()].map(([path, { size }]) => [path, size]));
    assert.deepEqual(new Map([...nodes].sort()), new Map([...this.nodes].sort()), `nodes, ${context}`);
  }

  private cut(delta: Delta, ino: number, from: number) {
    delta.cuts.push({ ino, from });
    for (let idx = from; idx < PAGES; idx++) this.pages.delete(`${ino}/${idx}`);
  }

  private toggleNode(delta: Delta, ino: number) {
    const path = `/f${ino}`;
    const size = ++this.stamp;
    const exists = this.nodes.delete(path);
    if (!exists) this.nodes.set(path, size);
    delta.nodes.push({ path, node: exists ? null : { ino, isDir: false, mode: 0, size } });
  }
}

test("pulls agree with the model while commits, folds and restores happen between their parts", () => {
  let interrupted = 0;
  let oldPages = 0;
  let restores = 0;
  for (let seed = 1; seed <= RUNS; seed++) {
    const random = randomFrom(seed);
    const model = new Model();
    const sql = memorySql();
    let log = new VersionLog(sql);
    let floor = 0;
    const moments: (() => void)[] = [];
    const restore = () => {
      const [lost, epoch] = [log.head(), log.epoch()];
      moments[random(moments.length)]!();
      log = new VersionLog(sql);
      log.resumeAs(lost + 1, epoch + 1, 0);
      floor = lost + 1;
      snapshots.set(floor, new Map(model.pages));
      restores++;
    };
    const latest: Pick<VersionLog, "pull"> = { pull: (...args) => log.pull(...args) };
    const storages = [memorySql(), memorySql(), memorySql()];
    const readers = storages.map((sql) => new SqlBase(sql));
    const snapshots = new Map<number, Map<string, number>>();
    const commit = () => {
      const parts = splitDelta(model.randomDelta(random), random(3) ? 1000 : 40);
      const last = parts.pop()!;
      for (const part of parts) log.stage(log.epoch(), log.head(), part);
      const version = log.publish(log.epoch(), log.head(), last);
      snapshots.set(version, new Map(model.pages));
    };
    const checkOldPages = () => {
      const version = Math.max(1, log.head() - random(12));
      const [ino, from, count] = [1 + random(FILES), random(PAGES), 1 + random(PAGES)];
      const pages = log.readPages(version, [{ ino, from, count }, { ino, from, count: 1 }])?.[0];
      assert.equal(pages === undefined, version < Math.max(floor, log.stats().folded));
      pages?.forEach((data, i) => {
        const value = data ? new Uint32Array(data.slice().buffer)[0] : undefined;
        assert.equal(value, snapshots.get(version)!.get(`${ino}/${from + i}`), `page ${ino}/${from + i} at ${version}, seed ${seed}`);
        oldPages++;
      });
    };
    const disturb = () => {
      interrupted++;
      if (random(2)) commit();
      if (random(2)) log.fold({ keep: random(3) * 20_000 });
      if (random(6) === 0) restore();
    };
    for (let round = 0; round < ROUNDS; round++) {
      commit();
      if (random(8) === 0) log.fold({ keep: random(3) * 20_000 });
      if (round % 15 === 0) {
        const [tables, state] = [rememberAll(sql), model.remember()];
        moments.push(() => {
          tables(sql);
          state();
        });
      }
      if (random(25) === 0) restore();
      checkOldPages();
      const who = random(12);
      if (who >= readers.length) continue;
      // Sometimes a reader restarts, keeping only what it had saved, or dies in the middle of a pull.
      if (random(3) === 0) readers[who] = new SqlBase(storages[who]!);
      if (random(4) === 0) {
        const { delta, version, restart } = log.pull(readers[who]!.version());
        if (restart) readers[who]!.clear();
        readers[who]!.apply(delta, version);
        readers[who] = new SqlBase(storages[who]!);
        disturb();
      }
      const horizon = pullInto(readers[who]!, latest, disturb);
      assert.deepEqual(horizon, model.horizon, `horizon, seed ${seed}, round ${round}`);
      assert.deepEqual(pullInto(readers[who]!, latest), model.horizon, `horizon when already up to date, seed ${seed}, round ${round}`);
      assert.equal(readers[who]!.version(), log.head());
      model.check(readers[who]!, `seed ${seed}, round ${round}, reader ${who}`);
    }
  }
  assert.ok(oldPages > 10_000, `only ${oldPages} old pages checked`);
  assert.ok(restores > 50, `only ${restores} restores`);
  assert.ok(interrupted > 100, `only ${interrupted} disturbances: the test is not testing much`);
});

test("commits cost one row, and folding merges rewrites of the same page", () => {
  const sql = memorySql();
  const log = new VersionLog(sql);
  const page = new Uint8Array(8192).fill(1);
  for (let i = 0; i < 50; i++) log.publish(0, i, { nodes: [], cuts: [], pages: [0, 1, 2].map((idx) => ({ ino: 1, idx, data: page })) });
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM log")[0]!.n, 50);
  log.fold({ keep: 0 });
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM log")[0]!.n, 0);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM page")[0]!.n, 3);
  assert.equal(log.head(), 50);
});

test("a commit abandoned halfway leaves nothing behind", () => {
  const log = new VersionLog(memorySql());
  const part = (idx: number, value: number): Delta => ({ nodes: [], cuts: [], pages: [{ ino: 1, idx, data: new Uint8Array(8192).fill(value) }] });
  const first = log.acquireEpoch();
  log.stage(first, 0, part(0, 1));
  assert.equal(log.head(), 0);
  const second = log.acquireEpoch();
  assert.throws(() => log.publish(first, 0, part(1, 1)), /fenced off/);
  log.publish(second, 0, part(1, 2));
  assert.deepEqual(log.readPages(1, [{ ino: 1, from: 0, count: 2 }])![0]!.map((page) => page?.[0]), [undefined, 2]);
});

test("a restarted reader does not write its whole copy again", () => {
  const log = seededLog();
  const sql = memorySql();
  const first = new SqlBase(sql);
  pullInto(first, log);
  const restarted = new SqlBase(sql);
  assert.equal(restarted.version(), first.version());
  assert.deepEqual(new Map(restarted.nodes()), new Map(first.nodes()));
});
