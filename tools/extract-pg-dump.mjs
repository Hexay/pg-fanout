// Takes the bare pg_dump module out of @electric-sql/pglite-tools, whose own wrapper loads its wasm from a URL and
// returns the dump as one string.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

const from = new URL("../node_modules/@electric-sql/pglite-tools/dist/", import.meta.url);
const to = new URL("../engine/", import.meta.url);
const FACTORY = /^(var [\s\S]*?async function (\w+)\(moduleArg=\{\}\)[\s\S]*?,Module\})var \w+=\2;/;

const chunk = readdirSync(from).find((name) => /^chunk-.*\.js$/.test(name));
const match = FACTORY.exec(readFileSync(new URL(chunk, from), "utf8"));
if (!match) throw new Error("pglite-tools changed: pg_dump's module was not found");
mkdirSync(to, { recursive: true });
writeFileSync(new URL("pg-dump.js", to), `${match[1]}\nexport default ${match[2]};\n`);
copyFileSync(new URL("pg_dump.wasm", from), new URL("pg_dump.wasm", to));
console.log("extracted pg_dump");
