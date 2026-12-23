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

/** `data: null` means the page no longer exists (truncated or unlinked). */
export interface PageChange {
  ino: number;
  idx: number;
  data: Uint8Array | null;
}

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
}

const HEADER_LENGTH_BYTES = 4;

/** Layout: u32 header length, JSON header, then raw page bytes back to back. */
export function encodeDelta(delta: Delta): Uint8Array {
  const pages = delta.pages.map(({ ino, idx, data }) => [ino, idx, data?.length ?? -1]);
  const header = new TextEncoder().encode(JSON.stringify({ nodes: delta.nodes, cuts: delta.cuts, pages }));
  const bodyBytes = delta.pages.reduce((sum, page) => sum + (page.data?.length ?? 0), 0);
  const out = new Uint8Array(HEADER_LENGTH_BYTES + header.length + bodyBytes);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, HEADER_LENGTH_BYTES);
  let at = HEADER_LENGTH_BYTES + header.length;
  for (const { data } of delta.pages) {
    if (!data) continue;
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
    if (length < 0) return { ino, idx, data: null };
    const data = bytes.subarray(at, at + length);
    at += length;
    return { ino, idx, data };
  });
  return { nodes: header.nodes, cuts: header.cuts, pages };
}
