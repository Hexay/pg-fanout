// Packs PGlite, rebuilt around the engine in engine/custom, into the npm package in vendor/ that this repo installs.
// Its JavaScript must be rebuilt too: the Emscripten glue is inlined there and hard-codes addresses from its own wasm.
// Usage: node tools/pack-engine.mjs <pglite checkout at tag @electric-sql/pglite@0.5.10> <pgvector checkout>, then npm install
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const VERSION = "0.5.10";
const MEMORY_FLOOR_PAGES = 512;
const NOTICE = `This is a modified build of PGlite ${VERSION} (https://github.com/electric-sql/pglite), Apache License 2.0, see LICENSE.
It contains PostgreSQL and pgvector (https://github.com/pgvector/pgvector), both under the PostgreSQL License, see
POSTGRES-LICENSE and PGVECTOR-LICENSE.

Changes: the sources are patched with patches/postgres-pglite.patch and patches/pglite.patch from
https://github.com/Hexay/pg-fanout, C error handling stays inside WebAssembly instead of passing through JavaScript, the
minimum memory is lowered to 32 MB, the JavaScript is rebundled around it, pgvector is
built in, and other extensions and CommonJS are left out.
It is not published, endorsed or supported by the PGlite authors.
`;

const root = fileURLToPath(new URL("..", import.meta.url));
const checkout = resolve(process.argv[2]);
const pgvector = resolve(process.argv[3]);
const packages = join(checkout, "packages");
const source = join(packages, "pglite");
const custom = join(root, "engine/custom");
// A fixed place, because paths end up in the chunk names.
const work = join(root, "engine/pack");
const stock = join(work, "stock/package");
const out = join(work, "out");

function bundle() {
  const redirect = (filter, path) => ({ filter, path });
  const redirects = [
    redirect(/^\.\.\/release\/pglite$/, join(custom, "pglite.js")),
    redirect(/^\.\.\/release\/initdb$/, join(stock, "dist/initdb.js")),
    redirect(/^assert$/, join(source, "src/polyfills/blank.ts")),
    redirect(/^@electric-sql\/pg-protocol$/, join(packages, "pg-protocol/src/index.ts")),
    redirect(/^@electric-sql\/pg-protocol\/messages$/, join(packages, "pg-protocol/src/messages.ts")),
    redirect(/^@electric-sql\/pglite-utils$/, join(packages, "pglite-utils/src/index.ts")),
  ];
  return build({
    absWorkingDir: root,
    entryPoints: { index: join(source, "src/index.ts"), "fs/base": join(source, "src/fs/base.ts") },
    nodePaths: [join(root, "node_modules")],
    outdir: join(out, "dist"),
    bundle: true,
    splitting: true,
    chunkNames: "fanout-[hash]",
    format: "esm",
    target: "es2022",
    minify: true,
    write: false,
    external: ["fs", "path", "module", "url", "crypto", "ws", "child_process", "node:*"],
    logLevel: "error",
    plugins: [{ name: "redirect", setup: (b) => redirects.forEach(({ filter, path }) => b.onResolve({ filter }, () => ({ path }))) }],
  });
}

try {
  const version = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
  if (version !== VERSION) throw new Error(`the checkout is PGlite ${version}, expected ${VERSION}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "stock"), { recursive: true });
  mkdirSync(join(out, "dist/fs"), { recursive: true });
  execFileSync("npm", ["pack", "--silent", `@electric-sql/pglite@${VERSION}`, "--pack-destination", work], { cwd: work });
  execFileSync("tar", ["-xzf", join(work, `electric-sql-pglite-${VERSION}.tgz`), "-C", join(work, "stock")]);

  for (const { path, text } of (await bundle()).outputFiles) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text.replaceAll("../release/", "./"));
  }
  const types = readdirSync(join(stock, "dist")).filter((name) => /^(index|pglite-.*)\.d\.ts$/.test(name));
  for (const name of [...types, "fs/base.d.ts", "initdb.wasm"]) copyFileSync(join(stock, "dist", name), join(out, "dist", name));
  copyFileSync(join(custom, "pglite.data"), join(out, "dist/pglite.data"));
  const wasm = [join(custom, "pglite.wasm"), join(out, "dist/pglite.wasm")];
  execFileSync("python3", [join(root, "tools/patch-memory.py"), ...wasm, String(MEMORY_FLOOR_PAGES)], { stdio: "inherit" });
  for (const name of ["LICENSE", "POSTGRES-LICENSE"]) copyFileSync(join(checkout, name), join(out, name));
  copyFileSync(join(pgvector, "LICENSE"), join(out, "PGVECTOR-LICENSE"));
  writeFileSync(join(out, "NOTICE"), NOTICE);

  const entry = (name) => ({ types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` });
  const manifest = {
    name: "@electric-sql/pglite",
    version: `${VERSION}+fanout.2`,
    private: true,
    description: "Modified PGlite for pg-fanout, see NOTICE",
    license: "Apache-2.0",
    type: "module",
    exports: { ".": entry("index"), "./basefs": entry("fs/base"), "./dist/*": "./dist/*" },
  };
  writeFileSync(join(out, "package.json"), JSON.stringify(manifest, null, 2));
  mkdirSync(join(root, "vendor"), { recursive: true });
  execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--transform=s,^out,package,",
    "-I", "gzip -9n", "-cf", join(root, "vendor/pglite-fanout.tgz"), "-C", work, "out"]);
  console.log("wrote vendor/pglite-fanout.tgz");
} finally {
  rmSync(work, { recursive: true, force: true });
}
