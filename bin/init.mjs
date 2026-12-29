// Sets up an existing Worker: its wrangler configuration, and the exports of its main file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { CannotEdit, editConfig } from "./wrangler-config.mjs";

const CONFIGS = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"];
const EXPORT = 'export { PgReader, PgStore, PgWriter } from "pg-fanout";';
const HAS_EXPORT = /export\s*(\*|\{[^}]*\bPgStore\b[^}]*\})\s*from\s*["']pg-fanout["']/;
/** Durable Objects cannot call each other's methods before this. */
const OLDEST_DATE = "2024-04-03";

function editMain(main) {
  if (!main) throw new CannotEdit('it has no "main", so there is no Worker code to add a database to');
  if (!existsSync(main) || !/\.[cm]?[jt]sx?$/.test(main)) return { note: `${main} cannot be edited here, perhaps because a build makes it. Add this to your Worker's own source:\n  ${EXPORT}` };
  const text = readFileSync(main, "utf8");
  if (HAS_EXPORT.test(text)) return {};
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { edit: { file: main, text: `${text.trimEnd()}${eol}${eol}${EXPORT}${eol}`, changes: [EXPORT] } };
}

function isInstalled() {
  if (!existsSync("package.json")) return false;
  const { dependencies, devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
  return Boolean(dependencies?.["pg-fanout"] ?? devDependencies?.["pg-fanout"]);
}

async function isConfirmed() {
  if (!process.stdin.isTTY) throw new CannotEdit("nothing was changed. Run it again with --yes to make these changes.");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question("\nMake these changes? [Y/n] ");
  prompt.close();
  return /^(y(es)?)?$/i.test(answer.trim());
}

function nextSteps() {
  const steps = [];
  if (!isInstalled()) steps.push("npm install pg-fanout");
  if (existsSync("tsconfig.json")) steps.push("npx wrangler types");
  steps.push("npx wrangler dev");
  console.log(`\nIn your code:\n  import { connect } from "pg-fanout";\n  const db = connect(env, "my-database");\n  const { rows } = await db.query("select 1 as one");\n\nNext:\n${steps.map((step) => `  ${step}`).join("\n")}`);
}

export async function init({ yes }) {
  const file = CONFIGS.find((name) => existsSync(name));
  if (!file) throw new CannotEdit(`there is no ${CONFIGS.join(", ")} here. Run this in a Worker's folder, or make a Worker first: npm create cloudflare`);
  let config;
  try {
    config = editConfig(file, readFileSync(file, "utf8"));
  } catch (error) {
    throw error instanceof CannotEdit ? new CannotEdit(`${file} was not changed: ${error.message}`) : error;
  }
  const { edit, note } = editMain(config.main);
  const edits = [{ file, ...config }, ...(edit ? [edit] : [])].filter(({ changes }) => changes.length);
  for (const { file, changes } of edits) console.log(`${file}\n${changes.map((change) => `  + ${change}`).join("\n")}`);
  if (edits.length) {
    if (!yes && !(await isConfirmed())) return console.log("Nothing was changed.");
    for (const { file, text } of edits) writeFileSync(file, text);
    console.log("\nDone.");
  } else if (!note) console.log("Already set up.");
  if (note) console.log(`\n${note}`);
  if (config.date && config.date < OLDEST_DATE) console.log(`\nThe compatibility_date in ${file} is ${config.date}. pg-fanout needs ${OLDEST_DATE} or later.`);
  nextSteps();
}
