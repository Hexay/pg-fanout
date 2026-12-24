// The Workers shims here are adapted from pgbox (MIT, see tools/LICENSE.pgbox).
import { PGlite } from "@electric-sql/pglite";
import pgliteData from "@electric-sql/pglite/dist/pglite.data";
import pgliteWasm from "@electric-sql/pglite/dist/pglite.wasm";
import { PRECOMPILED } from "../engine/modules";
import pgDumpWasm from "../engine/pg_dump.wasm";
import type { PageFS } from "./page-fs";
import { pgDump } from "./pg-dump";
import { MB, POSTGRES_SETTINGS } from "./settings";

const WASM_PAGE = 64 * 1024;
const INITIAL_PAGES = (32 * MB) / WASM_PAGE;
const MAXIMUM_PAGES = (96 * MB) / WASM_PAGE;
const wasmNamespace: object = WebAssembly;
const RuntimeModule: new (bytes: BufferSource) => WebAssembly.Module = Reflect.get(wasmNamespace, "Module");
const nodeProcess: unknown = Reflect.get(globalThis, "process");
let activeBoots = 0;

const asBytes = (source: BufferSource) =>
  ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

// Workers forbid compiling wasm at run time, which Emscripten and Postgres's .so files both do.
class PrecompiledModule extends RuntimeModule {
  static [Symbol.hasInstance](value: unknown) {
    return value instanceof RuntimeModule;
  }
  constructor(source: BufferSource) {
    const bytes = asBytes(source);
    const match = PRECOMPILED.find((entry) => sameBytes(entry.bytes, bytes));
    if (match) return match.module as PrecompiledModule;
    super(source);
  }
}
Object.defineProperty(WebAssembly, "Module", { value: PrecompiledModule, writable: true, configurable: true });

// Emscripten takes its Node path whenever process.versions.node exists, which it does in Workers.
async function withoutNodeGlobal<T>(run: () => Promise<T>): Promise<T> {
  if (activeBoots++ === 0) Reflect.set(globalThis, "process", undefined);
  try {
    return await run();
  } finally {
    if (--activeBoots === 0) Reflect.set(globalThis, "process", nodeProcess);
  }
}

// PGlite only calls arrayBuffer(). A real Blob would copy these 6 MB twice on every boot.
const sharedBundle = { arrayBuffer: async () => pgliteData } as Blob;

export const newPostgresMemory = () => new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAXIMUM_PAGES });

/** `fs` must have been given its own memory; PGlite's default allocation is shrunk to nothing. */
export const bootPostgres = (fs: PageFS, extraSettings: string[] = []) =>
  withoutNodeGlobal(() =>
    PGlite.create({
      fs,
      pgliteWasmModule: pgliteWasm,
      fsBundle: sharedBundle,
      initialMemory: WASM_PAGE,
      postgresqlconf: [...POSTGRES_SETTINGS, ...extraSettings],
    }),
  );

export const dumpWith = (pg: PGlite) => (args: string[]) => withoutNodeGlobal(() => pgDump(pg, pgDumpWasm, args));
