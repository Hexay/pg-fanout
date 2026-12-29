#!/usr/bin/env node
import { init } from "./init.mjs";
import { proxy } from "./proxy.mjs";
import { CannotEdit } from "./wrangler-config.mjs";

const USAGE = `usage:
  pg-fanout init [--yes]                               add pg-fanout to the Worker in this folder
  pg-fanout proxy <address of your Worker> [port]      let Postgres clients connect through a local port

example: npx pg-fanout proxy https://my-worker.example.workers.dev/postgres 5433`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
if (command === "init" && args.every((arg) => arg === "--yes" || arg === "-y")) {
  await init({ yes: args.length > 0 }).catch((error) => fail(error instanceof CannotEdit ? error.message : error));
} else if (command === "proxy" && /^(wss?|https?):\/\//.test(args[0] ?? "") && /^\d+$/.test(args[1] ?? "5432")) {
  if (typeof WebSocket === "undefined") fail("this needs Node.js 22 or newer");
  proxy(args[0], args[1] ?? "5432");
} else fail(USAGE);
