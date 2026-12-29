import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_readConfig as readConfig } from "wrangler";

const CLI = fileURLToPath(new URL("../bin/pg-fanout.mjs", import.meta.url));
const MAIN = "export default { fetch: () => new Response() };\n";
const EXPORT = 'export { PgReader, PgStore, PgWriter } from "pg-fanout";';
const BOUND = [["PG_STORE", "PgStore"], ["PG_WRITER", "PgWriter"], ["PG_READER", "PgReader"]];
const CLASSES = ["PgStore", "PgWriter", "PgReader"];
const folders: string[] = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

function project(files: Record<string, string>) {
  const folder = mkdtempSync(join(tmpdir(), "pg-fanout-init-"));
  folders.push(folder);
  for (const [name, text] of Object.entries({ "src/index.ts": MAIN, ...files })) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
  const read = (name: string) => readFileSync(join(folder, name), "utf8");
  return {
    read,
    init(...args: string[]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, "init", ...args], { cwd: folder, encoding: "utf8" });
      return { status, output: stdout + stderr };
    },
    /** As wrangler itself understands it. */
    config(name: string, env?: string) {
      const config = readConfig({ config: join(folder, name), env });
      return { ...config, bound: config.durable_objects.bindings.map(({ name, class_name }) => [name, class_name]) };
    },
  };
}

test("a commented wrangler.jsonc keeps its comments, and a second run changes nothing", () => {
  const { init, read, config } = project({ "wrangler.jsonc": '{\n\t// my worker\n\t"name": "x",\n\t"main": "src/index.ts",\n\t"compatibility_date": "2026-10-01", // today\n}\n' });
  assert.equal(init("--yes").status, 0);
  const [text, main] = [read("wrangler.jsonc"), read("src/index.ts")];
  assert.match(text, /\t\/\/ my worker\n[^]*\/\/ today/);
  assert.equal(main, `${MAIN}\n${EXPORT}\n`);
  assert.deepEqual(config("wrangler.jsonc").bound, BOUND);
  assert.deepEqual(config("wrangler.jsonc").migrations, [{ tag: "pg-fanout-1", new_sqlite_classes: CLASSES }]);
  assert.match(init("--yes").output, /Already set up/);
  assert.deepEqual([read("wrangler.jsonc"), read("src/index.ts")], [text, main]);
});

test("without --yes, and nobody to ask, nothing changes", () => {
  const { init, read } = project({ "wrangler.json": '{"name":"x","main":"src/index.ts"}' });
  const { status, output } = init();
  assert.equal(status, 1);
  assert.match(output, /PG_STORE, PG_WRITER, PG_READER[^]*--yes/);
  assert.deepEqual([read("wrangler.json"), read("src/index.ts")], ['{"name":"x","main":"src/index.ts"}', MAIN]);
});

test("other Durable Objects stay, and every environment gets the bindings", () => {
  const own = { name: "ROOM", class_name: "Room" };
  const { init, config } = project({
    "wrangler.json": JSON.stringify({
      name: "x", main: "src/index.ts", durable_objects: { bindings: [own] }, migrations: [{ tag: "v1", new_sqlite_classes: ["Room"] }],
      env: { staging: {}, production: { durable_objects: { bindings: [own] }, migrations: [{ tag: "p1", new_sqlite_classes: ["Room"] }] } },
    }, null, 4),
  });
  assert.equal(init("--yes").status, 0);
  const added = { tag: "pg-fanout-1", new_sqlite_classes: CLASSES };
  assert.deepEqual(config("wrangler.json").bound, [["ROOM", "Room"], ...BOUND]);
  assert.deepEqual(config("wrangler.json").migrations.slice(1), [added]);
  assert.deepEqual(config("wrangler.json", "staging").bound, BOUND);
  assert.deepEqual(config("wrangler.json", "staging").migrations.slice(1), [added]);
  assert.deepEqual(config("wrangler.json", "production").bound, [["ROOM", "Room"], ...BOUND]);
  assert.deepEqual(config("wrangler.json", "production").migrations.map(({ tag }) => tag), ["p1", "pg-fanout-1"]);
});

test("a project that declares its classes in exports gets no migrations", () => {
  const { init, read } = project({
    "wrangler.json": JSON.stringify({ name: "x", main: "src/index.ts", exports: { Room: { type: "durable-object", storage: "sqlite" } } }),
  });
  assert.equal(init("--yes").status, 0);
  const { exports, migrations } = JSON.parse(read("wrangler.json"));
  assert.deepEqual(Object.keys(exports), ["Room", ...CLASSES]);
  assert.equal(migrations, undefined);
});

test("wrangler.toml is appended to", () => {
  const { init, config, read } = project({ "wrangler.toml": 'name = "x" # mine\nmain = "src/index.ts"\n\n[vars]\nA = "1"\n\n[[durable_objects.bindings]]\nname = "ROOM"\nclass_name = "Room"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Room"]\n' });
  assert.equal(init("--yes").status, 0);
  assert.match(read("wrangler.toml"), /# mine/);
  assert.deepEqual(config("wrangler.toml").bound, [["ROOM", "Room"], ...BOUND]);
  assert.deepEqual(config("wrangler.toml").migrations.map(({ tag }) => tag), ["v1", "pg-fanout-1"]);
  assert.match(init("--yes").output, /Already set up/);
});

test("what cannot be edited safely is left alone, with the reason", () => {
  const cases: [string, string, RegExp][] = [
    ["wrangler.toml", 'main = "src/index.ts"\n[durable_objects]\nbindings = [{ name = "A", class_name = "A" }]\n', /by hand[^]*\[\[durable_objects\.bindings\]\]/],
    ["wrangler.toml", 'main = "src/index.ts"\n[env.staging]\nname = "y"\n', /by hand/],
    ["wrangler.json", '{ "main": "src/index.ts", ', /not valid JSON/],
    ["wrangler.json", '{ "main": "src/index.ts", "durable_objects": { "bindings": [{ "name": "PG_STORE", "class_name": "Mine" }] } }', /already used for the class Mine/],
    ["wrangler.json", '{ "assets": { "directory": "public" } }', /no "main"/],
    ["other.json", "{}", /there is no wrangler\.json/],
  ];
  for (const [name, text, reason] of cases) {
    const { init, read } = project({ [name]: text });
    const { status, output } = init("--yes");
    assert.equal(status, 1, output);
    assert.match(output, reason);
    assert.deepEqual([read(name), read("src/index.ts")], [text, MAIN]);
  }
});

test("a main file made by a build is not touched, but the configuration is", () => {
  const { init, config } = project({ "wrangler.json": '{ "name": "x", "main": "dist/worker.js", "compatibility_date": "2023-01-01" }' });
  const { status, output } = init("--yes");
  assert.equal(status, 0);
  assert.ok(output.includes(EXPORT));
  assert.match(output, /needs 2024-04-03 or later/);
  assert.deepEqual(config("wrangler.json").bound, BOUND);
});
