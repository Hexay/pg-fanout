import { cString, message } from "./wire-messages.ts";

const QUOTED_OR_COMMENT = /\$(\w*)\$[\s\S]*?\$\1\$|\be'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//gi;
const COPY_IN = /(?:^|;)\s*copy\b[^;]*\bfrom\s+stdin\b([^;]*)/i;

/**
 * Postgres exits if it has to wait for a client, so it must have all of a COPY's data before it starts.
 * Outside a COPY it ignores this message, so it goes after every statement, to end a COPY that `copyIn` missed.
 */
export const END_ANY_COPY = message("f", cString("send COPY ... FROM STDIN as a simple query of its own")).bytes;

/** Tells a client to send its data, if `sql` is a COPY that wants any. */
export function copyIn(sql: string) {
  const match = COPY_IN.exec(sql.replace(QUOTED_OR_COMMENT, " "));
  if (!match) return undefined;
  const isBinary = /\bbinary\b/i.test(match[1]!);
  return message("G", new Uint8Array([isBinary ? 1 : 0, 0, 0])).bytes;
}
