import { eq, relations, sql } from "drizzle-orm";
import { integer, jsonb, numeric, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { connect, type PgBindings, PgError } from "pg-fanout";
import { drizzle } from "pg-fanout/drizzle";

const people = pgTable("people", {
  id: serial().primaryKey(),
  name: text().notNull().unique(),
  tags: jsonb().$type<string[]>(),
  balance: numeric({ precision: 10, scale: 2 }).default("0"),
  joined: timestamp({ withTimezone: true }).notNull(),
});
const pets = pgTable("pets", { id: serial().primaryKey(), owner: integer().references(() => people.id), name: text().notNull() });
const peopleRelations = relations(people, ({ many }) => ({ pets: many(pets) }));
const petsRelations = relations(pets, ({ one }) => ({ owner: one(people, { fields: [pets.owner], references: [people.id] }) }));
const schema = { people, pets, peopleRelations, petsRelations };

const SETUP = `
  create table people (id serial primary key, name text not null unique, tags jsonb, balance numeric(10, 2) default 0, joined timestamptz not null);
  create table pets (id serial primary key, owner int references people (id) deferrable initially deferred, name text not null)`;
const JOINED = new Date("2026-01-02T03:04:05.678Z");

type Check = [name: string, actual: unknown, expected: unknown];
const codeOf = (promise: Promise<unknown>) =>
  promise.then(() => "no error", (error) => {
    const cause = error instanceof PgError ? error : error.cause;
    return cause instanceof PgError ? cause.code : String(error);
  });

async function copied(env: PgBindings, db: ReturnType<typeof connect>) {
  const copy = connect(env, "copy");
  await copy.exec(await new Response(await db.export()).text());
  await copy.query("insert into pets (name) values ('Rex')");
  await copy.query("delete from pets");
  return (await copy.query("select (select count(*)::int from people) as people, (select count(*)::int from pets) as pets, string_agg(name, ',' order by id) as names, (select joined from people where id = 1) as joined from people")).rows;
}

async function nearest(env: PgBindings) {
  const db = connect(env, "vectors");
  await db.exec(`create extension vector; create table item (id int, spot vector(3)); create index on item using hnsw (spot vector_l2_ops);
    insert into item values (1, '[1,2,3]'), (2, '[1,1,1]'), (3, '[9,9,9]')`);
  return (await connect(env, "vectors", { storage: "on-demand", atLeast: db.version }).query("select id from item order by spot <-> $1 limit 2", ["[1,1,2]"])).rows;
}

/** Runs out of stack inside Postgres. Each part of the database must report it, and work again right after. */
async function crashes(env: PgBindings): Promise<Check[]> {
  const db = connect(env, "crashes");
  await db.exec("create table t (n int); insert into t values (1)");
  const crash = `select 'a' ~ '${"(".repeat(20_000)}a${")".repeat(20_000)}'`;
  const failed = (promise: Promise<unknown>) => promise.then(() => "no error", (error) => (/Postgres crashed/.test(error.message) ? "crashed" : String(error)));
  const count = async (from: Pick<typeof db, "query">) => (await from.query("select count(*)::int as n from t")).rows;
  const fromTransaction = await failed(db.transaction(async (tx) => {
    await tx.query("insert into t values (2)");
    await tx.query(crash);
  }));
  const afterTransaction = (await db.query("insert into t values (3) returning n")).rows;
  const fromWrite = await failed(db.exec(`insert into t values (4); ${crash}`));
  const onDemand = connect(env, "crashes", { storage: "on-demand" });
  return [
    ["a crash in a transaction", [fromTransaction, afterTransaction], ["crashed", [{ n: 3 }]]],
    ["a crash in a write", [fromWrite, await count(db)], ["crashed", [{ n: 2 }]]],
    ["a crash in a read", [await failed(db.query(crash)), await count(db)], ["crashed", [{ n: 2 }]]],
    ["a crash in an on-demand read", [await failed(onDemand.query(crash)), await count(onDemand)], ["crashed", [{ n: 2 }]]],
  ];
}

async function plainSql(env: PgBindings): Promise<Check[]> {
  const db = connect(env, "plain");
  await db.exec(SETUP);
  const inserted = await db.query<{ id: number }>("insert into people (name, tags, joined) values ($1, $2, $3) returning id", ["Ada", ["x"], JOINED]);
  const read = await db.query("select name, tags, joined, balance from people where id = $1", [inserted.rows[0]!.id]);
  const viaWith = await db.query("with p as (insert into people (name, joined) values ('Bob', now()) returning name) select name from p");
  const sequence = await db.query("select nextval('people_id_seq')::int as n");
  const stale = await connect(env, "plain", { maxStaleMs: 60_000, atLeast: db.version }).query("select count(*)::int as n from people");
  const other = await connect(env, "plain").query("select count(*)::int as n from people");
  const onDemand = await connect(env, "plain", { storage: "on-demand" }).query("select name from people order by id");
  const failure = await db.query("insert into people (name, joined) values ('Ada', now())").catch((error) => error);

  const committed = await db.transaction(async (tx) => {
    await tx.query("insert into people (name, joined) values ('Cyd', now())");
    return (await tx.query<{ n: number }>("select count(*)::int as n from people")).rows[0]!.n;
  });
  const thrown = await db.transaction(async (tx) => {
    await tx.query("delete from people");
    throw new Error("changed my mind");
  }).catch((error) => error.message);
  const swallowed = codeOf(db.transaction(async (tx) => {
    await tx.query("delete from people");
    await tx.query("select 1/0").catch(() => {});
  }));
  const deferred = codeOf(db.transaction((tx) => tx.query("insert into pets (owner, name) values (999, 'Ghost')")));
  const endedBySql = codeOf(db.transaction((tx) => tx.query("commit")));
  return [
    ["export and import", await copied(env, db), [{ people: 3, pets: 0, names: "Ada,Bob,Cyd", joined: JOINED }]],
    ["parameters and types", read.rows, [{ name: "Ada", tags: ["x"], joined: JOINED, balance: "0.00" }]],
    ["a WITH that writes", viaWith.rows, [{ name: "Bob" }]],
    ["a SELECT that writes", sequence.rows, [{ n: 3 }]],
    ["reads its own writes when staleness is allowed", stale.rows, [{ n: 2 }]],
    ["another client sees the write at once", other.rows, [{ n: 2 }]],
    ["pgvector on demand", await nearest(env), [{ id: 2 }, { id: 1 }]],
    ["on demand", onDemand.rows, [{ name: "Ada" }, { name: "Bob" }]],
    ["error details", [failure instanceof PgError, failure.code, failure.constraint], [true, "23505", "people_name_key"]],
    ["transaction sees itself", committed, 3],
    ["throwing rolls back", thrown, "changed my mind"],
    ["a swallowed error still fails the commit", await swallowed, "25P02"],
    ["a deferred constraint fails the commit", await deferred, "23503"],
    ["ending the transaction with SQL", await endedBySql, "2D000"],
    ["nothing was lost", (await db.query("select string_agg(name, ',' order by id) as names from people")).rows, [{ names: "Ada,Bob,Cyd" }]],
  ];
}

async function migrations(env: PgBindings): Promise<Check[]> {
  const first = "create table item (id serial primary key); insert into item default values";
  const second = "alter table item add column label text default 'new'";
  const open = (list: string[], name = "migrated") => connect(env, name, { migrations: list, maxStaleMs: 60_000 });
  const read = async (db: ReturnType<typeof connect>) => (await db.query("select * from item")).rows;
  const together = await Promise.all(Array.from({ length: 5 }, () => read(open([first]))));
  const upgraded = await read(open([first, second]));
  const older = await read(open([first]));
  const message = (promise: Promise<unknown>) => promise.then(() => "no error", (error) => (error as Error).message.split(";")[0]);
  const edited = await message(read(open([`${first}, (default)`])));
  const broken = await message(read(open([first, second, "select 1/0"])));
  const inTransaction = await open([first], "migrated-tx").transaction(async (tx) => (await tx.query("select id from item")).rows);
  const orm = await drizzle(open([first], "migrated-orm")).execute(sql`select id from item`);
  return [
    ["migrations run once, however many ask", together, Array(5).fill([{ id: 1 }])],
    ["a new migration reaches a reader that may be stale", upgraded, [{ id: 1, label: "new" }]],
    ["older code still works", older, [{ id: 1, label: "new" }]],
    ["an edited migration", edited, "migration 1 was changed after it was applied"],
    ["a broken migration", broken, "migration 3 failed: division by zero"],
    ["migrations before a transaction and Drizzle", [inTransaction, orm], [[{ id: 1 }], [{ id: 1 }]]],
  ];
}

async function missingBinding(env: PgBindings): Promise<Check[]> {
  const { PG_STORE, PG_WRITER } = env;
  const failure = (bindings: unknown) => {
    try {
      return connect(bindings as PgBindings, "x") && "no error";
    } catch (error) {
      return (error as Error).message.split(".")[0];
    }
  };
  const problem = "connect() found no Durable Object binding for";
  return [["missing bindings are named", [failure({ PG_STORE, PG_WRITER }), failure(undefined)], [`${problem} PG_READER`, `${problem} PG_STORE, PG_WRITER, PG_READER`]]];
}

async function contention(env: PgBindings): Promise<Check[]> {
  const db = connect(env, "contention");
  await db.exec("create table counter (n int); insert into counter values (0)");
  await Promise.all(Array.from({ length: 10 }, () => db.transaction(async (tx) => {
    const { rows } = await tx.query<{ n: number }>("select n from counter");
    await tx.query("update counter set n = $1", [rows[0]!.n + 1]);
  })));
  // What a caller leaves behind when it dies in the middle: a transaction nobody ends.
  const writer = env.PG_WRITER.getByName("contention/w") as any;
  const abandoned = await writer.begin();
  await abandoned.run({ sql: "update counter set n = -1" });
  const started = Date.now();
  await db.query("update counter set n = n + 1");
  return [
    ["parallel transactions", (await db.query("select n from counter")).rows, [{ n: 11 }]],
    ["an abandoned transaction gives way", Date.now() - started < 8000, true],
  ];
}

async function orm(env: PgBindings): Promise<Check[]> {
  const client = connect(env, "orm");
  await client.exec(SETUP);
  const db = drizzle(client, { schema });
  const [ada] = await db.insert(people).values({ name: "Ada", tags: ["a", "b"], balance: "12.50", joined: JOINED }).returning();
  await db.insert(pets).values([{ owner: ada!.id, name: "Rex" }, { owner: ada!.id, name: "Tom" }]);
  const nested = await db.transaction(async (tx) => {
    await tx.update(people).set({ balance: "20.00" }).where(eq(people.id, ada!.id));
    await tx.transaction(async (inner) => {
      await inner.delete(pets);
      inner.rollback();
    }).catch(() => {});
    return tx.select({ n: sql<number>`count(*)::int` }).from(pets);
  }, { isolationLevel: "serializable" });
  return [
    ["insert returning", ada, { id: 1, name: "Ada", tags: ["a", "b"], balance: "12.50", joined: JOINED }],
    ["savepoint", nested, [{ n: 2 }]],
    ["select", await db.select({ name: people.name, balance: people.balance, joined: people.joined }).from(people), [{ name: "Ada", balance: "20.00", joined: JOINED }]],
    ["relational query", await db.query.people.findFirst({ columns: { name: true }, with: { pets: { columns: { name: true }, orderBy: pets.id } } }), { name: "Ada", pets: [{ name: "Rex" }, { name: "Tom" }] }],
    ["join", await db.select({ pet: pets.name }).from(pets).innerJoin(people, eq(pets.owner, people.id)).where(eq(pets.name, "Tom")), [{ pet: "Tom" }]],
    ["execute", await db.execute(sql`select ${1}::int + 1 as two`), [{ two: 2 }]],
    ["error code", await codeOf(db.insert(people).values({ name: "Ada", joined: JOINED })), "23505"],
  ];
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/postgres") return connect(env, "psql").accept(request, { password: "secret" });
    const checks = (await Promise.all([plainSql(env), contention(env), orm(env), crashes(env), migrations(env), missingBinding(env)])).flat();
    return Response.json(checks.map(([name, actual, expected]) => ({ name, actual: JSON.stringify(actual), expected: JSON.stringify(expected) })));
  },
} satisfies ExportedHandler<Env>;
