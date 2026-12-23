import type { PGlite } from "@electric-sql/pglite";
import type { Horizon } from "./delta.ts";

/** Exported by patches/postgres-pglite.patch; see fanout.c there. */
interface FanoutModule {
  _fanout_flush(): number;
  _fanout_follow(epoch: number, xid: number, multi: number, offset: number): number;
  HEAPU8: Uint8Array;
}

const HORIZON_FIELDS = 4;
const moduleOf = (pg: PGlite) => pg.Module as unknown as FanoutModule;

/** Writes every dirty page to the file system, so a copy of it needs no recovery. */
export function flushPages(pg: PGlite): Horizon {
  const mod = moduleOf(pg);
  const at = mod._fanout_flush();
  if (!at) throw new Error("cannot flush inside a transaction");
  return [...new Uint32Array(mod.HEAPU8.buffer, at, HORIZON_FIELDS)] as Horizon;
}

/** Tells a running Postgres that the files under it are now a different snapshot. It becomes read-only for good. */
export function followSnapshot(pg: PGlite, horizon: Horizon) {
  if (!moduleOf(pg)._fanout_follow(...horizon)) throw new Error("cannot follow inside a transaction");
}
