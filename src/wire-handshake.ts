import { int32, message, type MessageReader, ProtocolError, readCString } from "./wire-messages.ts";

const PROTOCOL_3 = 3;
const [CANCEL, TLS, GSS] = [80877102, 80877103, 80877104];
const NOT_SETTINGS = new Set(["user", "database", "replication", "options", "client_encoding"]);
const OPTION = /(?:-c\s*|--)([\w.]+)=((?:\\.|\S)*)/g;

export type Startup = { kind: "refuse-encryption" } | { kind: "cancel" } | { kind: "start"; settings: Map<string, string> };

/** Reads one untyped message, of which a connection may send several before it starts. */
export function readStartup(reader: MessageReader): Startup | undefined {
  const body = reader.nextStartup();
  if (!body) return undefined;
  if (body.length < 4) throw new ProtocolError("the startup message is too short");
  const code = new DataView(body.buffer, body.byteOffset).getInt32(0);
  if (code === TLS || code === GSS) return { kind: "refuse-encryption" };
  if (code === CANCEL) return { kind: "cancel" };
  if (code >> 16 !== PROTOCOL_3) throw new ProtocolError(`protocol ${code >> 16}.${code & 0xffff} is not supported`);
  const settings = new Map<string, string>();
  for (let at = 4; body[at]; ) {
    const [name, valueAt] = readCString(body, at);
    const [value, next] = readCString(body, valueAt);
    if (name === "options") for (const [, key, text] of value.matchAll(OPTION)) settings.set(key!, text!.replace(/\\(.)/g, "$1"));
    if (!NOT_SETTINGS.has(name) && !name.startsWith("_pq_.")) settings.set(name, value);
    at = next;
  }
  return { kind: "start", settings };
}

export const askPassword = () => message("R", int32(3)).bytes;
export const accepted = () => message("R", int32(0)).bytes;
/** Queries cannot be cancelled, so the key opens nothing. */
export const cancelKey = (connection: number) => message("K", int32(connection), int32(0)).bytes;

export function isPassword(given: string, wanted: string) {
  const [a, b] = [given, wanted].map((text) => new TextEncoder().encode(text));
  let difference = a!.length ^ b!.length;
  for (let i = 0; i < a!.length; i++) difference |= a![i]! ^ (b![i % b!.length] ?? 0);
  return difference === 0;
}
