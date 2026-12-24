#!/usr/bin/env node
// Gives psql and other Postgres clients a local port: they speak TCP, and a Worker takes WebSockets.
import { createServer } from "node:net";

const [command, address, port = "5432"] = process.argv.slice(2);
if (command !== "proxy" || !/^(wss?|https?):\/\//.test(address ?? "") || !/^\d+$/.test(port)) {
  console.error("usage: pg-fanout proxy <address of your Worker> [local port]\n\nexample: npx pg-fanout proxy https://my-worker.example.workers.dev/postgres 5433");
  process.exit(1);
}
if (typeof WebSocket === "undefined") {
  console.error("this needs Node.js 22 or newer");
  process.exit(1);
}
const url = address.replace(/^http/, "ws");

const server = createServer((client) => {
  const remote = new WebSocket(url);
  remote.binaryType = "arraybuffer";
  let isOpen = false;
  client.setNoDelay(true);
  client.pause();
  client.on("data", (bytes) => remote.readyState === WebSocket.OPEN && remote.send(bytes));
  client.on("close", () => remote.close());
  client.on("error", () => remote.close());
  remote.addEventListener("open", () => {
    isOpen = true;
    client.resume();
  });
  remote.addEventListener("message", ({ data }) => client.write(new Uint8Array(data)));
  remote.addEventListener("close", () => client.end());
  remote.addEventListener("error", () => {
    if (!isOpen) console.error(`could not connect to ${url}`);
    client.destroy();
  });
});
server.on("error", (error) => {
  console.error(error.code === "EADDRINUSE" ? `port ${port} is in use; name another one after the address` : error.message);
  process.exit(1);
});
server.listen(Number(port), "127.0.0.1", () => console.log(`Postgres clients can now connect to 127.0.0.1:${port}. Press Ctrl+C to stop.`));
