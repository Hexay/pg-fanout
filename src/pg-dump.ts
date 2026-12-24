import type { PGlite } from "@electric-sql/pglite";
import startPgDump from "../engine/pg-dump.js";

/** psql commands that no other client understands. */
const PSQL_LINES = /^\\(un)?restrict\b/;

/** Runs pg_dump against `pg` and returns what it prints. */
export async function pgDump(pg: PGlite, wasm: WebAssembly.Module, args: string[]) {
  const [lines, errors]: [string[], string[]] = [[], []];
  let exitCode = 0;
  let answer = new Uint8Array();
  const program = await startPgDump({
    noExitRuntime: false,
    print: (line) => void (PSQL_LINES.test(line) || lines.push(line)),
    printErr: (line) => void errors.push(line),
    onExit: (code) => void (exitCode = code),
    instantiateWasm: (imports, done) => void WebAssembly.instantiate(wasm, imports).then((instance) => done(instance, wasm)),
    preRun: [(module) => Object.assign(module.ENV, { USER: "postgres", LOGNAME: "postgres" })],
  });
  const send = program.addFunction((from, length) => {
    pg.execProtocolRawStream(program.HEAPU8.slice(from, from + length), {
      onRawData: (bytes) => {
        const joined = new Uint8Array(answer.length + bytes.length);
        joined.set(answer);
        joined.set(bytes, answer.length);
        answer = joined;
      },
    });
    return length;
  }, "ipi");
  const receive = program.addFunction((to, most) => {
    const length = Math.min(most, answer.length);
    program.HEAPU8.set(answer.subarray(0, length), to);
    answer = answer.subarray(length);
    return length;
  }, "ipi");
  program._pgl_set_rw_cbs(receive, send);
  program.callMain(["-U", "postgres", ...args]);
  // It expects its connection to end with it.
  await pg.exec("rollback; reset all; deallocate all");
  if (exitCode !== 0) throw new Error(`pg_dump failed: ${errors.join("\n")}`);
  return `${lines.join("\n")}\n`;
}
