import assert from "node:assert/strict";
import { test } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { Connections } from "../src/connections.ts";
import { copyIn } from "../src/wire-copy.ts";
import { bodyOf, concat, cString, int32, message, splitMessages } from "../src/wire-messages.ts";
import { localWriter, seededLog } from "./local.ts";

const PASSWORD = "pässword";
const NONE = new Uint8Array(2);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const query = (sql: string) => message("Q", cString(sql)).bytes;
const parse = (name: string, sql: string) => message("P", cString(name), cString(sql), NONE).bytes;
const bind = (name: string) => message("B", cString(""), cString(name), NONE, NONE, NONE).bytes;
const describe = (name: string) => message("D", new TextEncoder().encode("S"), cString(name)).bytes;
const close = (name: string) => message("C", new TextEncoder().encode("S"), cString(name)).bytes;
const execute = message("E", cString(""), int32(0)).bytes;
const [sync, flush] = [message("S").bytes, message("H").bytes];
const startup = (() => {
  const body = concat([int32(3 << 16), ...["user", "me", "application_name", "test"].map(cString), new Uint8Array(1)]);
  return concat([int32(body.length + 4), body, message("p", cString(PASSWORD)).bytes]);
})();

/** Connections to a Postgres without a Durable Object. `log` shows what was sent and published, in order. */
async function setUp() {
  const { pg } = await localWriter(seededLog());
  const log: string[] = [];
  let isDirty = false;
  let queue: Promise<unknown> = Promise.resolve();
  const connections = new Connections({
    exclusive(run) {
      const result = queue.then(run);
      queue = result.catch(() => {});
      return result;
    },
    postgres: async () => pg,
    hasChanges: () => isDirty,
    publish: async () => void log.push("published"),
  });
  async function connect(login = [startup]) {
    let received: Uint8Array[] = [];
    let isClosed = false;
    const session = connections.open(PASSWORD, (bytes) => {
      received.push(bytes.slice());
      log.push("sent");
    }, () => (isClosed = true));
    const send = async (...parts: Uint8Array[]) => {
      received = [];
      for (const part of parts) await session.receive(part);
      return brief(concat([new Uint8Array(0), ...received]));
    };
    const welcome = await send(...login);
    return { welcome, received: () => received, send, end: () => session.end(), isClosed: () => isClosed };
  }
  return { pg, log, connect, changeFiles: (now: boolean) => (isDirty = now) };
}

/** For example "T D=5 C=SELECT 1 Z=I". */
const brief = (bytes: Uint8Array) =>
  splitMessages(bytes).map((answer) => {
    const body = bodyOf(answer);
    if (answer.type === "D") return `D=${text(body.subarray(6))}`;
    if (answer.type === "C" || answer.type === "Z") return `${answer.type}=${text(body).replaceAll("\0", "")}`;
    return answer.type === "E" ? `E=${/\0C(\w{5})/.exec(text(body))?.[1]}` : answer.type;
  }).join(" ");

const count = async (pg: PGlite) => (await pg.query<{ n: number }>("select count(*)::int as n from t")).rows[0]!.n;

test("clients", async (t) => {
  const { pg, log, connect, changeFiles } = await setUp();
  await pg.exec("create table t (id int)");
  const [a, b] = [await connect(), await connect()];

  await t.test("messages may arrive in any pieces", async () => {
    const input = concat([query("select 'é'"), parse("", "select 5"), bind(""), execute, sync]);
    const whole = await a.send(input);
    assert.equal(whole, "T D=é C=SELECT 1 Z=I 1 2 D=5 C=SELECT 1 Z=I");
    assert.equal(await a.send(...Array.from(input, (_, i) => input.subarray(i, i + 1))), whole);
    assert.equal(await a.send(input.subarray(0, 7), input.subarray(7, 40), input.subarray(40)), whole);
  });

  await t.test("a login may arrive byte by byte, and encryption is refused", async () => {
    const askForTls = concat([int32(8), int32(80877103)]);
    const refused = await connect([]);
    await refused.send(askForTls).catch(() => {});
    assert.equal(text(refused.received()[0]!), "N");
    const { send, welcome } = await connect(Array.from(startup, (_, i) => startup.subarray(i, i + 1)));
    assert.match(welcome, /^R R (S )+K Z=I$/);
    assert.equal(await send(query("select 1")), "T D=1 C=SELECT 1 Z=I");
  });

  await t.test("flush answers early, and an error is followed by one ready", async () => {
    assert.equal(await a.send(parse("s", "select 1"), describe("s"), flush), "1 t T");
    assert.equal(await a.send(bind("s"), execute, sync), "2 D=1 C=SELECT 1 Z=I");
    assert.equal(await a.send(parse("", "select nope"), flush), "E=42703");
    assert.equal(await a.send(bind("s"), execute, sync), "Z=I");
    assert.equal(await a.send(parse("", "select nope"), bind(""), execute, sync, query("select 2")), "E=42703 Z=I T D=2 C=SELECT 1 Z=I");
  });

  await t.test("the unnamed statement stays the client's own", async () => {
    await a.send(parse("", "select 'a'"), sync);
    await b.send(parse("", "select 'b'"), sync);
    assert.equal(await a.send(bind(""), execute, sync), "2 D=a C=SELECT 1 Z=I");
    assert.equal(await b.send(describe(""), bind(""), execute, sync), "t T 2 D=b C=SELECT 1 Z=I");
  });

  await t.test("a closed statement's name can be used again", async () => {
    for (const value of ["1", "2", "3"]) {
      assert.equal(await a.send(parse("again", `select ${value}`), parse("other", "select 9"), bind("again"), execute, sync), `1 1 2 D=${value} C=SELECT 1 Z=I`);
      assert.equal(await a.send(close("again"), close("other"), sync), "3 3 Z=I");
    }
    assert.equal(await a.send(bind("again"), execute, sync), "E=26000 Z=I");
  });

  await t.test("a commit is acknowledged only once published", async () => {
    changeFiles(true);
    const order = async (...parts: Uint8Array[]) => {
      log.length = 0;
      await a.send(...parts);
      return log.join(" ");
    };
    assert.equal(await order(query("insert into t values (1)")), "published sent");
    assert.equal(await order(query("begin"), query("insert into t values (2)"), query("commit")), "sent sent published sent");
    assert.equal(await order(parse("", "insert into t values (3)"), bind(""), execute, flush, sync), "sent published sent");
    changeFiles(false);
    assert.equal(await count(pg), 3);
  });

  await t.test("a COPY without its data fails, and Postgres lives", async () => {
    assert.equal(await a.send(parse("", "copy t from stdin"), bind(""), execute, sync), "1 2 G E=57014 Z=I");
    assert.equal(await a.send(query("begin; copy t from stdin; rollback")), "G");
    const data = message("d", new TextEncoder().encode("7\n")).bytes;
    assert.equal(await a.send(data, message("c").bytes), "C=BEGIN C=COPY 1 C=ROLLBACK Z=I");
    assert.equal(await a.send(query("copy t from stdin")), "G");
    assert.equal(await a.send(data, message("f", cString("no")).bytes, query("select 1")), "E=57014 Z=I T D=1 C=SELECT 1 Z=I");
    assert.equal(await count(pg), 3);
  });

  await t.test("whatever was not finished is rolled back when a client leaves", async () => {
    for (const parts of [[parse("", "insert into t values (4)"), bind(""), execute, flush], [query("begin; insert into t values (5)")], [query("copy t from stdin")]]) {
      const leaving = await connect();
      await leaving.send(...parts);
      await leaving.end();
      assert.equal(await count(pg), 3);
      assert.equal(await b.send(query("select 1")), "T D=1 C=SELECT 1 Z=I");
    }
  });

  await t.test("nonsense closes only that connection", async () => {
    for (const nonsense of [message("!").bytes, new Uint8Array([81, 0, 0, 0, 1, 0]), new Uint8Array([81, 127, 255, 255, 255])]) {
      const broken = await connect();
      assert.equal(await broken.send(nonsense), "E=08P01");
      assert.ok(broken.isClosed());
    }
    assert.equal(await b.send(query("select 1")), "T D=1 C=SELECT 1 Z=I");
  });
  for (const client of [a, b]) await client.end();
  assert.deepEqual((await pg.query("select name from pg_prepared_statements")).rows, []);
});

test("COPY is recognised in SQL", () => {
  for (const sql of ["copy t from stdin", "COPY t (a, b) FROM STDIN WITH (format csv);", "begin; copy t from stdin", "/* x */ copy \"from\" from stdin", "copy t from stdin with delimiter ';'"]) {
    assert.ok(copyIn(sql), sql);
  }
  for (const sql of ["select 'copy t from stdin'", "copy t to stdout", "-- copy t from stdin\nselect 1", "copy t from '/file'; select 1", "do $x$ copy t from stdin $x$", "select e'\\'; copy t from stdin'"]) {
    assert.equal(copyIn(sql), undefined, sql);
  }
  assert.equal(copyIn("copy t from stdin (format binary)")![5], 1);
});
