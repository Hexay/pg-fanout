import { bodyOf, concat, cString, type Message, message, readCString } from "./wire-messages.ts";

const STATEMENT = "S".charCodeAt(0);

/**
 * One connection's prepared statements. Postgres sees a single session, so every name is replaced by one that no other
 * connection uses. The unnamed statement cannot be renamed; it is prepared again if others may have replaced it.
 */
export class Statements {
  private prefix: string;
  private names = new Map<string, string>();
  private given = 0;
  private unnamed?: Uint8Array;
  private unnamedIsReady = false;

  constructor(connection: number) {
    this.prefix = `c${connection}_`;
  }

  /** What to send instead of a Parse, Bind, Describe or Close. `again`: an extra Parse the client did not send. */
  translate(sent: Message): { bytes: Uint8Array; again?: Uint8Array } {
    const body = bodyOf(sent);
    if (sent.type === "P") {
      const [name, rest] = readCString(body, 0);
      const bytes = message("P", cString(this.rename(name)), body.subarray(rest)).bytes;
      if (!name) {
        this.unnamed = bytes.slice();
        this.unnamedIsReady = true;
      }
      return { bytes };
    }
    if (sent.type !== "B" && body[0] !== STATEMENT) return { bytes: sent.bytes };
    const start = sent.type === "B" ? readCString(body, 0)[1] : 1;
    const [name, rest] = readCString(body, start);
    const bytes = message(sent.type, body.subarray(0, start), cString(this.rename(name)), body.subarray(rest)).bytes;
    if (sent.type === "C") this.names.delete(name);
    if (name || this.unnamedIsReady || !this.unnamed || sent.type === "C") return { bytes };
    this.unnamedIsReady = true;
    return { bytes, again: this.unnamed };
  }

  /** Others get their turn now. */
  pause() {
    this.unnamedIsReady = false;
  }

  /** Frees everything this connection prepared. */
  closeAll() {
    return concat([...[...this.names.values()].map((name) => message("C", new Uint8Array([STATEMENT]), cString(name)).bytes), message("S").bytes]);
  }

  private rename(name: string) {
    if (!name) return name;
    const known = this.names.get(name) ?? `${this.prefix}${this.given++}`;
    this.names.set(name, known);
    return known;
  }
}
