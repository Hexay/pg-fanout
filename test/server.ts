import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = new URL("..", import.meta.url).pathname;
const START_TIMEOUT_MS = 40_000;
const OUTPUT_KEPT = 4000;

export interface Reply {
  ok: boolean;
  ms: number;
  body: any;
}

/** Anything that speaks the test API: a local workerd or a deployment. */
export class Api {
  protected url: string;
  private token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  async text(path: string) {
    const response = await fetch(`${this.url}/${path}`, { headers: { authorization: `Bearer ${this.token}` } });
    return response.text();
  }

  post(path: string, body = "") {
    return this.request("POST", path, body);
  }

  async request(method: string, path: string, body?: string): Promise<Reply> {
    const started = performance.now();
    const since = () => performance.now() - started;
    try {
      const response = await fetch(`${this.url}/${path}`, { method, body, headers: { authorization: `Bearer ${this.token}` } });
      const text = await response.text();
      return { ok: response.ok, ms: since(), body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : { error: `${response.status}: ${text.slice(0, 200)}` } };
    } catch (error) {
      return { ok: false, ms: since(), body: { error: String(error) } };
    }
  }
}

export const LOCAL_TOKEN = "local-test-token";

/** A local workerd with its own storage directory, which survives `kill` and `start`. */
export class Server extends Api {
  private port: number;
  private dir = mkdtempSync(join(tmpdir(), "pg-fanout-"));
  private child?: ChildProcess;
  private output = "";

  constructor(port: number) {
    super(`http://127.0.0.1:${port}`, LOCAL_TOKEN);
    this.port = port;
    // The server is its own process group, so it would outlive a timed-out or interrupted test.
    process.once("exit", () => this.child?.pid && process.kill(-this.child.pid, "SIGKILL"));
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(1));
  }

  get pid() {
    return this.child?.pid ?? 0;
  }

  async start() {
    const args = ["dev", "--port", String(this.port), "--inspector-port", String(this.port + 1000), "--persist-to", this.dir, "--var", `API_TOKEN:${LOCAL_TOKEN}`];
    this.child = spawn(join(ROOT, "node_modules/.bin/wrangler"), [...args, "--show-interactive-dev-session=false"], {
      cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    });
    this.output = "";
    for (const stream of [this.child.stdout!, this.child.stderr!]) stream.on("data", (text) => (this.output = (this.output + text).slice(-OUTPUT_KEPT)));
    for (const deadline = Date.now() + START_TIMEOUT_MS; Date.now() < deadline; await sleep(100)) {
      if ((await this.request("GET", "probe/stats")).ok) return;
    }
    throw new Error(`wrangler dev did not start:\n${this.output}`);
  }

  /** SIGKILL to wrangler and workerd together: nothing gets to flush. */
  async kill() {
    const child = this.child;
    if (!child?.pid) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    process.kill(-child.pid, "SIGKILL");
    await exited;
    this.child = undefined;
  }

  async dispose() {
    await this.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
