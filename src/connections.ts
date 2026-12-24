import type { PGlite } from "@electric-sql/pglite";
import { PASSWORD_HEADER } from "./settings.ts";
import { type Turn, WireSession } from "./wire-session.ts";
import { type OwnSettings, SettingsSwitch } from "./wire-settings.ts";

const LARGEST_FRAME = 1024 * 1024;

/** What the writer lends its connections. */
export interface Lender {
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  postgres(): Promise<PGlite>;
  hasChanges(): boolean;
  publish(pg: PGlite): Promise<unknown>;
}

/** All Postgres clients connected to one writer. They take turns on its one Postgres session. */
export class Connections {
  private lender: Lender;
  private opened = 0;
  private settings?: { pg: PGlite; switch: SettingsSwitch };

  constructor(lender: Lender) {
    this.lender = lender;
  }

  accept(request: Request) {
    const password = decodeURIComponent(request.headers.get(PASSWORD_HEADER) ?? "");
    if (!password) return new Response("no password was set", { status: 500 });
    const { 0: client, 1: socket } = new WebSocketPair();
    socket.binaryType = "arraybuffer";
    socket.accept();
    const session = this.open(password, (bytes) => socket.send(bytes), () => socket.close());
    socket.addEventListener("message", ({ data }) => void session.receive(typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer)));
    socket.addEventListener("close", () => void session.end());
    socket.addEventListener("error", () => void session.end());
    return new Response(null, { status: 101, webSocket: client });
  }

  open(password: string, send: (bytes: Uint8Array) => void, close: () => void) {
    return new WireSession(++this.opened, {
      password,
      takeTurn: (settings) => this.takeTurn(settings),
      send(bytes) {
        for (let at = 0; at < bytes.length; at += LARGEST_FRAME) send(bytes.subarray(at, at + LARGEST_FRAME));
      },
      close,
    });
  }

  /** Before the writer uses Postgres for anything else. */
  async pause(pg: PGlite) {
    if (this.settings?.pg !== pg) return;
    await this.settings.switch.leave();
    this.settings.switch.forgetShared();
  }

  private takeTurn(settings: OwnSettings): Promise<Turn> {
    return new Promise((resolve, reject) => {
      const turn = this.lender.exclusive(async () => {
        const pg = await this.lender.postgres();
        const swap = this.switchOf(pg);
        await swap.enter(settings);
        const publish = async () => {
          if (!this.lender.hasChanges()) return;
          // The connection's role may not be allowed to do what publishing needs.
          await swap.leave();
          await this.lender.publish(pg);
        };
        await new Promise<void>((ended, failed) => resolve({ pg, publish, end: (error) => (error === undefined ? ended() : failed(error)) }));
      });
      turn.catch(reject);
    });
  }

  private switchOf(pg: PGlite) {
    if (this.settings?.pg !== pg) this.settings = { pg, switch: new SettingsSwitch(pg) };
    return this.settings.switch;
  }
}
