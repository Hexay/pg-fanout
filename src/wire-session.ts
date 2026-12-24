import type { PGlite } from "@electric-sql/pglite";
import { copyIn, END_ANY_COPY } from "./wire-copy.ts";
import { accepted, askPassword, cancelKey, isPassword, readStartup } from "./wire-handshake.ts";
import { bodyOf, concat, cString, errorMessage, LARGEST_MESSAGE, type Message, message, MessageReader, ProtocolError, readCString, splitMessages } from "./wire-messages.ts";
import { type OwnSettings, reportedSettings } from "./wire-settings.ts";
import { Statements } from "./wire-statements.ts";

/** An open transaction blocks all other writes. */
const IDLE_IN_TRANSACTION_MS = 30_000;
const LOGIN_MS = 10_000;
const READY = message("Z", new TextEncoder().encode("I")).bytes;
const READS = /^(SELECT|FETCH|SHOW|MOVE)\b/;
const CHAINED = "COMMIT AND CHAIN is not supported: the first transaction was committed, and no new one was started";

/** Postgres, for one connection alone. `publish` makes commits durable, and must come before they are acknowledged. */
export interface Turn {
  pg: PGlite;
  publish(): Promise<unknown>;
  end(error?: unknown): void;
}

export interface WireHost {
  password: string;
  takeTurn(settings: OwnSettings): Promise<Turn>;
  send(bytes: Uint8Array): void;
  close(): void;
}

/** One client that speaks Postgres's protocol, over anything that carries bytes. */
export class WireSession {
  private host: WireHost;
  private id: number;
  private reader = new MessageReader();
  private state: "startup" | "password" | "ready" | "closed" = "startup";
  private settings: OwnSettings = new Map();
  private statements: Statements;
  private pg?: PGlite;
  private turn?: Turn;
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  /** Not yet run, because the client has not asked for an answer. */
  private batch: Uint8Array[] = [];
  /** Which of the batch's Parse messages the client did not send. */
  private hiddenParses = new Set<number>();
  private parses = 0;
  /** An answer that says something was committed, held until that is durable. */
  private withheld: Uint8Array[] = [];
  private copy?: { size: number };

  constructor(id: number, host: WireHost) {
    this.id = id;
    this.host = host;
    this.statements = new Statements(id);
    this.timer = setTimeout(() => this.fail("08P01", "the login took too long"), LOGIN_MS);
  }

  receive(bytes: Uint8Array) {
    this.reader.push(bytes);
    return this.step(() => this.readAll());
  }

  /** The client is gone. Whatever it had not committed is rolled back. */
  end() {
    return this.step(() => this.close());
  }

  private step(run: () => Promise<unknown>) {
    this.queue = this.queue.then(run).catch((error) => {
      const code = error instanceof ProtocolError ? "08P01" : "57P02";
      return this.fail(code, error instanceof Error ? error.message : String(error), error);
    });
    return this.queue;
  }

  private async fail(code: string, text: string, error?: unknown) {
    if (this.state === "closed") return;
    this.host.send(errorMessage("FATAL", code, text).bytes);
    await this.close(error instanceof ProtocolError ? undefined : error);
  }

  private async close(error?: unknown) {
    if (this.state === "closed") return;
    this.state = "closed";
    clearTimeout(this.timer);
    this.host.close();
    if (error !== undefined) return this.turn?.end(error);
    if (!this.pg) return;
    this.turn ??= await this.host.takeTurn(this.settings).catch(() => undefined);
    if (!this.turn) return;
    try {
      if (this.turn.pg === this.pg) await this.cleanUp(this.turn);
      this.turn.end();
    } catch (failure) {
      this.turn.end(failure);
    }
  }

  private async cleanUp({ pg, publish }: Turn) {
    // The error undoes statements that were still waiting for their Sync, which would otherwise commit them.
    await pg.execProtocolRaw(concat([message("P", cString(""), cString("client left"), new Uint8Array(2)).bytes, message("S").bytes]));
    if (pg.isInTransaction()) await pg.exec("rollback");
    await pg.execProtocolRaw(this.statements.closeAll());
    await publish();
  }

  private async readAll() {
    while (this.state === "startup") {
      const startup = readStartup(this.reader);
      if (!startup) return;
      if (startup.kind === "cancel") return this.close();
      if (startup.kind === "refuse-encryption") {
        this.host.send(new TextEncoder().encode("N"));
        continue;
      }
      this.settings = startup.settings;
      this.host.send(askPassword());
      this.state = "password";
    }
    for (let next = this.next(); next; next = this.next()) {
      if (this.state === "password") await this.login(next);
      else await this.handle(next);
    }
  }

  private next() {
    return this.state === "closed" ? undefined : this.reader.next();
  }

  private async login(sent: Message) {
    if (sent.type !== "p") throw new ProtocolError("expected a password");
    if (!isPassword(readCString(bodyOf(sent), 0)[0], this.host.password)) return this.fail("28P01", "password authentication failed");
    clearTimeout(this.timer);
    this.turn = await this.host.takeTurn(this.settings);
    this.pg = this.turn.pg;
    const reported = await reportedSettings(this.pg);
    await this.endTurn();
    const parameters = reported.map(({ name, value }) => message("S", cString(name), cString(value)).bytes);
    this.state = "ready";
    this.host.send(concat([accepted(), ...parameters, cancelKey(this.id), READY]));
  }

  private async handle(sent: Message) {
    if (this.copy) return this.takeCopyData(sent, this.copy);
    switch (sent.type) {
      case "X":
        return this.close();
      case "Q": {
        const askForData = copyIn(readCString(bodyOf(sent), 0)[0]);
        this.batch.push(sent.bytes);
        if (!askForData) return this.run(END_ANY_COPY);
        this.copy = { size: 0 };
        return this.host.send(askForData);
      }
      case "P": case "B": case "D": case "C": {
        const { bytes, again } = this.statements.translate(sent);
        if (again) {
          this.hiddenParses.add(this.parses++);
          this.batch.push(again);
        }
        if (sent.type === "P") this.parses++;
        this.batch.push(bytes);
        return;
      }
      case "E":
        this.batch.push(sent.bytes, END_ANY_COPY);
        return;
      case "S":
        return this.run(sent.bytes);
      case "H":
        return this.run(sent.bytes, true);
      case "d": case "c": case "f":
        // Left over from a COPY that failed.
        return;
      default:
        throw new ProtocolError(`message "${sent.type}" is not supported`);
    }
  }

  private async takeCopyData(sent: Message, copy: { size: number }) {
    if (sent.type === "H" || sent.type === "S") return;
    if (!"dcf".includes(sent.type)) throw new ProtocolError(`message "${sent.type}" during a COPY`);
    copy.size += sent.bytes.length;
    if (copy.size > LARGEST_MESSAGE) throw new ProtocolError(`one COPY can bring at most ${LARGEST_MESSAGE >> 20} MB; split it into smaller ones`);
    this.batch.push(sent.bytes);
    if (sent.type === "d") return;
    this.copy = undefined;
    await this.run(END_ANY_COPY, false, true);
  }

  /** `flush`: the client wants the answers so far, but its statements are not finished. */
  private async run(last: Uint8Array, flush = false, copied = false) {
    const input = concat([...this.batch, last]);
    const hidden = this.hiddenParses;
    this.batch = [];
    this.hiddenParses = new Set();
    this.parses = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.turn ??= await this.host.takeTurn(this.settings);
    const { pg } = this.turn;
    if (pg !== this.pg) throw new Error("Postgres was restarted; connect again");

    const answers = this.visible(splitMessages(await pg.execProtocolRaw(input)), hidden, copied);
    const isOpen = pg.isInTransaction();
    const committed = answers.findIndex((answer) => answer.type === "C" && (tagOf(answer) === "COMMIT" || (!isOpen && !READS.test(tagOf(answer)))));
    const ready = answers.findLast((answer) => answer.type === "Z");
    // PGlite reports ready right after an error, but the client waits for the answer to its own Sync.
    const output = answers.filter((answer) => answer.type !== "Z").map(({ bytes }) => bytes);
    if (flush) {
      this.withheld.push(...output.splice(this.withheld.length ? 0 : committed < 0 ? output.length : committed));
      this.reply(output);
      return this.waitForMore();
    }
    if (isOpen && committed >= 0) {
      await pg.exec("rollback");
      await this.endTurn();
      return this.reply([...this.withheld.splice(0), errorMessage("ERROR", "0A000", CHAINED).bytes, READY]);
    }
    if (isOpen) this.waitForMore();
    else await this.endTurn();
    this.reply([...this.withheld.splice(0), ...output, ready?.bytes ?? READY]);
  }

  private visible(answers: Message[], hiddenParses: Set<number>, copied: boolean) {
    let parses = 0;
    let isAsked = copied;
    return answers.filter(({ type }) => {
      if (type === "1") return !hiddenParses.has(parses++);
      if (type !== "G" || !isAsked) return true;
      isAsked = false;
      return false;
    });
  }

  private async endTurn() {
    const turn = this.turn!;
    await turn.publish();
    this.turn = undefined;
    this.statements.pause();
    turn.end();
  }

  private waitForMore() {
    const timer = setTimeout(() => this.step(async () => {
      if (this.timer === timer) await this.fail("25P03", "closed, because an open transaction was idle for too long");
    }), IDLE_IN_TRANSACTION_MS);
    this.timer = timer;
  }

  private reply(parts: Uint8Array[]) {
    if (parts.length && this.state !== "closed") this.host.send(concat(parts));
  }
}

const tagOf = (answer: Message) => readCString(bodyOf(answer), 0)[0];
