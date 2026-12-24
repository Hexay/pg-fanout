// Postgres's wire protocol: https://www.postgresql.org/docs/18/protocol-message-formats.html
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEADER = 5;
const STARTUP_HEADER = 4;
const LARGEST_STARTUP = 10_000;
/** A Postgres that lives in 128 MB cannot take much more in one go. */
export const LARGEST_MESSAGE = 32 * 1024 * 1024;

export interface Message {
  type: string;
  /** All of it, with type and length. */
  bytes: Uint8Array;
}

export const bodyOf = ({ bytes }: Message) => bytes.subarray(HEADER);

export function concat(parts: Uint8Array[]) {
  if (parts.length === 1) return parts[0]!;
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

export const cString = (text: string) => encoder.encode(`${text}\0`);

export function int32(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, value);
  return bytes;
}

export function message(type: string, ...body: Uint8Array[]): Message {
  const content = concat([new Uint8Array(0), ...body]);
  return { type, bytes: concat([encoder.encode(type), int32(content.length + 4), content]) };
}

/** The text that starts at `from`, and where the next field begins. */
export function readCString(bytes: Uint8Array, from: number): [text: string, next: number] {
  const end = bytes.indexOf(0, from);
  if (end < 0) throw new ProtocolError("a text in a message does not end");
  return [decoder.decode(bytes.subarray(from, end)), end + 1];
}

export function errorMessage(severity: "ERROR" | "FATAL", code: string, text: string) {
  const fields = [["S", severity], ["V", severity], ["C", code], ["M", text]].map(([name, value]) => cString(name! + value));
  return message("E", ...fields, new Uint8Array(1));
}

export class ProtocolError extends Error {}

/** Cuts a stream of bytes, which arrives in arbitrary pieces, into messages. */
export class MessageReader {
  private pieces: Uint8Array[] = [];
  private size = 0;

  push(bytes: Uint8Array) {
    this.pieces.push(bytes);
    this.size += bytes.length;
  }

  /** The first messages of a connection have no type. Returns what follows the length. */
  nextStartup() {
    const length = this.lengthAt(0, STARTUP_HEADER, LARGEST_STARTUP);
    return length === undefined || this.size < length ? undefined : this.take(length).subarray(STARTUP_HEADER);
  }

  next(): Message | undefined {
    const length = this.lengthAt(1, HEADER, LARGEST_MESSAGE);
    if (length === undefined || this.size < length + 1) return undefined;
    const bytes = this.take(length + 1);
    return { type: String.fromCharCode(bytes[0]!), bytes };
  }

  private lengthAt(offset: number, header: number, largest: number) {
    if (this.size < header) return undefined;
    if (this.pieces[0]!.length < header) this.pieces = [concat(this.pieces)];
    const { buffer, byteOffset } = this.pieces[0]!;
    const length = new DataView(buffer, byteOffset).getInt32(offset);
    if (length < 4 || length > largest) throw new ProtocolError(`a message of ${length} bytes is not possible here`);
    return length;
  }

  private take(length: number) {
    const whole = this.pieces[0]!.length >= length ? this.pieces[0]! : concat(this.pieces);
    const rest = whole === this.pieces[0] ? this.pieces.slice(1) : [];
    this.pieces = whole.length > length ? [whole.subarray(length), ...rest] : rest;
    this.size -= length;
    return whole.subarray(0, length);
  }
}

export function splitMessages(bytes: Uint8Array): Message[] {
  const messages: Message[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  for (let at = 0; at < bytes.length; ) {
    const end = at + 1 + view.getInt32(at + 1);
    messages.push({ type: String.fromCharCode(bytes[at]!), bytes: bytes.subarray(at, end) });
    at = end;
  }
  return messages;
}
