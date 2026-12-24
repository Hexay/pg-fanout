export const PAGE_BYTES = 8192;

export interface FileNode {
  ino: number;
  isDir: boolean;
  mode: number;
  size: number;
}

/** `node: null` means the path no longer exists. */
export interface NodeChange {
  path: string;
  node: FileNode | null;
}

export interface PageChange {
  ino: number;
  idx: number;
  data: Uint8Array;
}

/** `count` pages of one file. */
export interface PageRange {
  ino: number;
  from: number;
  count: number;
}

/** Pages arrive as views into one large buffer. Whoever keeps a page must not keep all of that. */
export const ownPage = (data: Uint8Array) => (data.byteLength === data.buffer.byteLength ? data : data.slice());

/** Pages at or past `from` are gone; pages in the same delta are applied after cuts. */
export interface Cut {
  ino: number;
  from: number;
}

/** Next xid epoch, xid, multixact and multixact offset: what a reader must know beyond the pages. */
export type Horizon = [epoch: number, xid: number, multi: number, offset: number];

export interface Delta {
  nodes: NodeChange[];
  cuts: Cut[];
  pages: PageChange[];
  /** Absent for the empty cluster. */
  horizon?: Horizon;
  /** When it was committed. */
  at?: number;
}

const HEADER_LENGTH_BYTES = 4;

/** Layout: u32 header length, JSON header, then raw page bytes back to back. */
export function encodeDelta({ pages, ...rest }: Delta): Uint8Array {
  const index = pages.map(({ ino, idx, data }) => [ino, idx, data.length]);
  const header = new TextEncoder().encode(JSON.stringify({ ...rest, pages: index }));
  const bodyBytes = pages.reduce((sum, { data }) => sum + data.length, 0);
  const out = new Uint8Array(HEADER_LENGTH_BYTES + header.length + bodyBytes);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, HEADER_LENGTH_BYTES);
  let at = HEADER_LENGTH_BYTES + header.length;
  for (const { data } of pages) {
    out.set(data, at);
    at += data.length;
  }
  return out;
}

export function decodeDelta(bytes: Uint8Array): Delta {
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  let at = HEADER_LENGTH_BYTES + headerLength;
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_LENGTH_BYTES, at)));
  const pages = header.pages.map(([ino, idx, length]: [number, number, number]) => {
    const data = bytes.subarray(at, at + length);
    at += length;
    return { ino, idx, data };
  });
  return { ...header, pages };
}

/** Deltas of at most `maxPages` pages each that, applied in order, equal `delta`. */
export function splitDelta({ pages, ...rest }: Delta, maxPages: number): Delta[] {
  const parts: Delta[] = [{ ...rest, pages: pages.slice(0, maxPages) }];
  for (let at = maxPages; at < pages.length; at += maxPages) parts.push({ nodes: [], cuts: [], pages: pages.slice(at, at + maxPages) });
  return parts;
}
