// Adapted from pgbox (MIT, see LICENSE.pgbox). Records the wasm PGlite compiles at run time, which Workers forbid.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const OUT_DIR = new URL("../engine/", import.meta.url);
const MAIN_MODULE_MIN_BYTES = 4 * 1024 * 1024;
const EXERCISE_SQL = [
  "do $$ begin perform 1; end $$",
  "select to_tsvector('english', 'running dogs')",
  "create table t(id serial primary key, v text); insert into t(v) values ('x'); select * from t",
  "create extension vector",
];

const RuntimeModule = WebAssembly.Module;
const captured = new Map();
WebAssembly.Module = class extends RuntimeModule {
  static [Symbol.hasInstance](value) {
    return value instanceof RuntimeModule;
  }
  constructor(source) {
    const bytes = ArrayBuffer.isView(source) ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : Buffer.from(source);
    if (bytes.length < MAIN_MODULE_MIN_BYTES) captured.set(createHash("sha256").update(bytes).digest("hex").slice(0, 16), Buffer.from(bytes));
    super(source);
  }
};

const pg = await PGlite.create();
for (const sql of EXERCISE_SQL) await pg.exec(sql);
await pg.close();

const { default: startPgDump } = await import("../engine/pg-dump.js");
const pgDumpWasm = new RuntimeModule(readFileSync(new URL("pg_dump.wasm", OUT_DIR)));
const instantiateWasm = (imports, done) => void WebAssembly.instantiate(pgDumpWasm, imports).then((instance) => done(instance, pgDumpWasm));
(await startPgDump({ instantiateWasm })).addFunction(() => 0, "ipi");

mkdirSync(OUT_DIR, { recursive: true });
const names = [...captured.keys()].sort();
for (const name of names) for (const ext of ["wasm", "bin"]) writeFileSync(new URL(`${name}.${ext}`, OUT_DIR), captured.get(name));
writeFileSync(
  new URL("modules.ts", OUT_DIR),
  [
    ...names.flatMap((name, i) => [`import module${i} from "./${name}.wasm";`, `import bytes${i} from "./${name}.bin";`]),
    "export const PRECOMPILED: { bytes: Uint8Array; module: WebAssembly.Module }[] = [",
    ...names.map((_, i) => `  { bytes: new Uint8Array(bytes${i}), module: module${i} },`),
    "];\n",
  ].join("\n"),
);
console.log(`captured ${names.length} modules`);
