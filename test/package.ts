import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Installs the packed library into an empty project, as a user would, and runs test/package/worker.ts there.
const ROOT = new URL("..", import.meta.url).pathname;
const [PORT, PROXY_PORT] = [8841, 8842];
const project = mkdtempSync(join(tmpdir(), "pg-fanout-package-"));
const run = (command: string, args: string[], cwd = project) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const TSCONFIG = {
  compilerOptions: { target: "es2024", module: "esnext", moduleResolution: "bundler", lib: ["es2024"], strict: true, noEmit: true, skipLibCheck: false, types: ["./worker-configuration.d.ts"] },
  files: ["worker.ts"],
};

async function results() {
  for (const deadline = Date.now() + 40_000; Date.now() < deadline; await sleep(200)) {
    const response = await fetch(`http://127.0.0.1:${PORT}`).catch(() => undefined);
    if (response?.ok) return (await response.json()) as { name: string; actual: string; expected: string }[];
    if (response) throw new Error((await response.text()).slice(0, 1500));
  }
  throw new Error("wrangler dev did not start");
}

/** The installed command, as a user would run it. */
async function viaPsql() {
  const proxy = spawn(join(project, "node_modules/.bin/pg-fanout"), ["proxy", `http://127.0.0.1:${PORT}/postgres`, String(PROXY_PORT)], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve) => proxy.stdout.once("data", resolve));
    return run("psql", ["-XAtc", "select 'connected'", `postgres://me:secret@127.0.0.1:${PROXY_PORT}/psql`]).trim();
  } finally {
    proxy.kill();
  }
}

let server: ChildProcess | undefined;
try {
  run("npm", ["pack", "--silent", "--pack-destination", project], ROOT);
  const tarball = readdirSync(project).find((name) => name.endsWith(".tgz"))!;
  cpSync(join(ROOT, "test/package"), project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify(TSCONFIG));
  run("npm", ["install", "--silent", "--prefer-offline", `./${tarball}`, "drizzle-orm", "wrangler", "typescript@5"]);
  run("npx", ["pg-fanout", "init", "--yes"]);
  run("npx", ["wrangler", "types"]);
  // Drizzle's own type files do not pass a strict check, so only errors outside them count.
  const { stdout } = spawnSync("npx", ["tsc", "-p", "."], { cwd: project, encoding: "utf8" });
  const typeErrors = stdout.split("\n").filter((line) => /^\S.*error TS/.test(line) && !line.startsWith("node_modules/drizzle-orm/"));
  if (typeErrors.length) throw new Error(`type errors:\n${typeErrors.join("\n")}`);
  console.log("ok: types");

  server = spawn(join(project, "node_modules/.bin/wrangler"), ["dev", "--port", String(PORT), "--inspector-port", "9841"], { cwd: project, detached: true, stdio: "ignore" });
  const checks = await results();
  checks.push({ name: "psql through the proxy", actual: await viaPsql(), expected: "connected" });
  for (const { name, actual, expected } of checks) console.log(actual === expected ? `ok: ${name}` : `FAIL: ${name}\n  got      ${actual}\n  expected ${expected}`);
  process.exitCode = checks.every(({ actual, expected }) => actual === expected) ? 0 : 1;
} finally {
  if (server?.pid) process.kill(-server.pid, "SIGKILL");
  rmSync(project, { recursive: true, force: true });
}
