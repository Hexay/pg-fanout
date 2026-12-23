import type { Delta, FileNode, Horizon } from "./delta.ts";

const MAX_PAGES_PER_FILE = 2 ** 20;
export const pageKey = (ino: number, idx: number) => ino * MAX_PAGES_PER_FILE + idx;
export const splitKey = (key: number) => ({ ino: Math.floor(key / MAX_PAGES_PER_FILE), idx: key % MAX_PAGES_PER_FILE });
/** Keys of every page of `ino` at or past `from`, as [first, end). */
export const keyRange = (ino: number, from: number) => [pageKey(ino, from), pageKey(ino + 1, 0)] as const;

/** Changes held in memory above some base. Deltas applied in order add up to one delta. */
export class Overlay {
  readonly nodes = new Map<string, FileNode | null>();
  horizon?: Horizon;
  private cuts = new Map<number, number>();
  private pages = new Map<number, Uint8Array>();

  /** `undefined`: unchanged, ask the base. `null`: gone, whatever the base says. */
  page(ino: number, idx: number): Uint8Array | null | undefined {
    return this.pages.get(pageKey(ino, idx)) ?? (idx >= (this.cuts.get(ino) ?? Infinity) ? null : undefined);
  }

  setPage(ino: number, idx: number, data: Uint8Array) {
    this.pages.set(pageKey(ino, idx), data);
  }

  cut(ino: number, from: number) {
    this.cuts.set(ino, Math.min(from, this.cuts.get(ino) ?? Infinity));
    const [first, end] = keyRange(ino, from);
    for (const key of this.pages.keys()) if (key >= first && key < end) this.pages.delete(key);
  }

  apply(delta: Delta) {
    for (const { path, node } of delta.nodes) this.nodes.set(path, node);
    for (const { ino, from } of delta.cuts) this.cut(ino, from);
    for (const { ino, idx, data } of delta.pages) this.setPage(ino, idx, data);
    this.horizon = delta.horizon ?? this.horizon;
  }

  toDelta(): Delta {
    return {
      nodes: [...this.nodes].map(([path, node]) => ({ path, node })),
      cuts: [...this.cuts].map(([ino, from]) => ({ ino, from })),
      pages: [...this.pages].map(([key, data]) => ({ ...splitKey(key), data })),
      ...(this.horizon && { horizon: this.horizon }),
    };
  }

  isEmpty() {
    return this.nodes.size + this.cuts.size + this.pages.size === 0;
  }

  pageCount() {
    return this.pages.size;
  }

  clear() {
    this.nodes.clear();
    this.cuts.clear();
    this.pages.clear();
    this.horizon = undefined;
  }
}
