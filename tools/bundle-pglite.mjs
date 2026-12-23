// Rebuilds PGlite's JavaScript around the engine in engine/custom and installs both into node_modules.
// Needed because the Emscripten glue is inlined there and hard-codes addresses from its own wasm.
// Usage: node tools/bundle-pglite.mjs <pglite checkout at the version in package.json>
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const packages = join(resolve(process.argv[2]), "packages");
const source = join(packages, "pglite");
const dist = join(root, "node_modules/@electric-sql/pglite/dist");
const custom = join(root, "engine/custom");

const versionOf = (path) => JSON.parse(readFileSync(path, "utf8")).version;
const [checkout, installed] = [versionOf(join(source, "package.json")), versionOf(join(dist, "../package.json"))];
if (checkout !== installed) throw new Error(`checkout is PGlite ${checkout}, but ${installed} is installed`);

const redirect = (filter, path) => ({ filter, path });
const redirects = [
  redirect(/^\.\.\/release\/pglite$/, join(custom, "pglite.js")),
  redirect(/^\.\.\/release\/initdb$/, join(dist, "initdb.js")),
  redirect(/^assert$/, join(source, "src/polyfills/blank.ts")),
  redirect(/^@electric-sql\/pg-protocol$/, join(packages, "pg-protocol/src/index.ts")),
  redirect(/^@electric-sql\/pg-protocol\/messages$/, join(packages, "pg-protocol/src/messages.ts")),
  redirect(/^@electric-sql\/pglite-utils$/, join(packages, "pglite-utils/src/index.ts")),
];

const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: { index: join(source, "src/index.ts"), "fs/base": join(source, "src/fs/base.ts") },
  nodePaths: [join(root, "node_modules")],
  outdir: dist,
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
for (const { path, text } of outputFiles) writeFileSync(path, text.replaceAll("../release/", "./"));
for (const file of ["pglite.wasm", "pglite.js", "pglite.data"]) copyFileSync(join(custom, file), join(dist, file));
console.log(`installed ${outputFiles.length} bundles and the custom engine into ${dist}`);
