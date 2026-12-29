// Bundles the library into dist/, so that a Worker using it needs no build rules of its own:
// wrangler already handles .wasm and .bin files.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const pglite = join(root, "node_modules/@electric-sql/pglite");

/** The Durable Object classes by hand: their insides mention types a user does not have. */
const INDEX_TYPES = `import type { DurableObject } from "cloudflare:workers";
export { type ConnectOptions, connect, Database, PgError, type Queryable, type QueryOptions, type QueryResult } from "./client.js";
export type { PgBindings } from "./bindings.js";
export declare class PgStore extends DurableObject {}
export declare class PgWriter extends DurableObject {}
export declare class PgReader extends DurableObject {}
`;
const assets = {
  name: "assets",
  setup: (b) => {
    b.onResolve({ filter: /\.(wasm|data|bin)$/ }, async ({ path, importer, resolveDir, pluginData }) => {
      if (pluginData?.nested) return;
      const { path: source } = await b.resolve(path, { importer, resolveDir, kind: "import-statement", pluginData: { nested: true } });
      const name = basename(source).replace(/\.data$/, ".bin");
      copyFileSync(source, join(dist, name));
      return { path: `./${name}`, external: true };
    });
  },
};

/** Emscripten and PGlite import these for Node. A Worker without `nodejs_compat` cannot, and never runs that code. */
const withoutNode = {
  name: "without-node",
  setup: (b) => {
    b.onResolve({ filter: /^(node:.*|fs|fs\/promises|path|module|url|crypto|ws|child_process)$/ }, ({ path }) => ({ path, namespace: "without-node" }));
    b.onLoad({ filter: /.*/, namespace: "without-node" }, () => ({ contents: "module.exports = {};", loader: "js" }));
  },
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
await build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts", "src/drizzle.ts"],
  outdir: dist,
  bundle: true,
  format: "esm",
  target: "es2022",
  minifySyntax: true,
  minifyWhitespace: true,
  external: ["cloudflare:workers", "drizzle-orm", "drizzle-orm/*"],
  // Emscripten needs a URL here; Workers leave import.meta.url undefined.
  define: { "import.meta.url": '"file:///pglite/index.js"' },
  logLevel: "warning",
  plugins: [assets, withoutNode],
});

// Only what the runtime provides: the types of this repo's own Worker would drag its sources in.
execFileSync("npx", ["wrangler", "types", "engine/runtime.d.ts", "--include-env", "false"], { cwd: root });
const tsc = ["--declaration", "--emitDeclarationOnly", "--noEmit", "false", "--rewriteRelativeImportExtensions", "--allowImportingTsExtensions", "false"];
execFileSync("npx", ["tsc", "-p", "tsconfig.package.json", ...tsc, "--outDir", dist], { cwd: root, stdio: "inherit" });
writeFileSync(join(dist, "index.d.ts"), INDEX_TYPES);

for (const [from, to] of [["NOTICE", "NOTICE.pglite"], ["LICENSE", "LICENSE.pglite"], ["POSTGRES-LICENSE", "LICENSE.postgres"], ["PGVECTOR-LICENSE", "LICENSE.pgvector"]]) {
  copyFileSync(join(pglite, from), join(dist, to));
}
appendFileSync(join(dist, "NOTICE.pglite"), "\nThis package also contains pg_dump from @electric-sql/pglite-tools 0.4.10, by the same authors and under the same\nlicenses. Its JavaScript wrapper was replaced.\n");
copyFileSync(join(root, "tools/LICENSE.pgbox"), join(dist, "LICENSE.pgbox"));
console.log("built dist/");
