import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { type Delta, encodeDelta, PAGE_BYTES } from "../src/delta.ts";
import { MB, POSTGRES_SETTINGS } from "../src/settings.ts";

const OUT_FILE = new URL("../engine/template.bin", import.meta.url);

async function dumpEmptyCluster(): Promise<Buffer> {
  const pg = await PGlite.create({ initDbStartParams: ["--wal-segsize=1"], postgresqlconf: POSTGRES_SETTINGS });
  for (const name of ["template0", "template1"]) {
    await pg.exec(`update pg_database set datistemplate = false where datname = '${name}'`);
    await pg.exec(`drop database ${name}`);
  }
  await pg.exec("checkpoint");
  const dump = await pg.dumpDataDir("none");
  await pg.close();
  return Buffer.from(await dump.arrayBuffer());
}

function directoryAsDelta(root: string): Delta {
  const delta: Delta = { nodes: [], cuts: [], pages: [] };
  const visit = (path: string) => {
    const stat = statSync(join(root, path));
    const ino = delta.nodes.length + 1;
    delta.nodes.push({ path, node: { ino, isDir: stat.isDirectory(), mode: stat.mode, size: stat.isDirectory() ? 0 : stat.size } });
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, path)).sort()) visit(join(path, name));
      return;
    }
    const bytes = readFileSync(join(root, path));
    for (let idx = 0; idx * PAGE_BYTES < bytes.length; idx++) {
      const data = new Uint8Array(PAGE_BYTES);
      data.set(bytes.subarray(idx * PAGE_BYTES, (idx + 1) * PAGE_BYTES));
      if (data.some(Boolean)) delta.pages.push({ ino, idx, data });
    }
  };
  visit("/");
  return delta;
}

const work = mkdtempSync(join(tmpdir(), "pg-template-"));
try {
  execFileSync("tar", ["-x", "-C", work], { input: await dumpEmptyCluster() });
  // Postgres creates this for its first big sort, and a reader would lose it again at the next snapshot.
  mkdirSync(join(work, "base/pgsql_tmp"), { mode: 0o700 });
  const delta = directoryAsDelta(work);
  if (!delta.nodes.some(({ path }) => path === "/PG_VERSION")) throw new Error("dump has no /PG_VERSION at its root");
  const packed = gzipSync(encodeDelta(delta), { level: 9 });
  writeFileSync(OUT_FILE, packed);
  console.log(`template: ${delta.nodes.length} paths, ${delta.pages.length} pages, ${(packed.length / MB).toFixed(2)} MB`);
} finally {
  rmSync(work, { recursive: true });
}
