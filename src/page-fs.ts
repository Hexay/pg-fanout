import { PGlite } from "@electric-sql/pglite";
import { BaseFilesystem, type FsStats } from "@electric-sql/pglite/basefs";
import { FsError, normalize, parentOf } from "./paths.ts";
import { type Cut, type Delta, type FileNode, PAGE_BYTES } from "./delta.ts";

/** Where committed pages come from. Reads must be synchronous: Postgres cannot await. */
export interface PageBase {
  nodes(): Iterable<[string, FileNode]>;
  readPage(ino: number, idx: number): Uint8Array | undefined;
}

type EmscriptenOptions = Parameters<BaseFilesystem["init"]>[1];
type PostgresModule = Parameters<NonNullable<EmscriptenOptions["preRun"]>[number]>[0];
type StreamWrite = (stream: { nfd: number }, buffer: ArrayBufferView, offset: number, length: number, position: number) => number;

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const PERMISSION_BITS = 0o7777;
const STAT_BLOCK_BYTES = 512;
const MAX_PAGES_PER_FILE = 2 ** 20;
const EPOCH_START = 0;

const byteView = (view: ArrayBufferView) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
const pageKey = (ino: number, idx: number) => ino * MAX_PAGES_PER_FILE + idx;

/**
 * PGlite filesystem that keeps every change in an in-memory overlay above a read-only base.
 * The writer drains the overlay with `takeDelta` at commit; a reader throws it away.
 */
export class PageFS extends BaseFilesystem {
  private base: PageBase;
  private memory?: WebAssembly.Memory;
  private files = new Map<string, FileNode>();
  private children = new Map<string, Set<string>>();
  private dirtyPages = new Map<number, { ino: number; idx: number; data: Uint8Array }>();
  private dirtyPaths = new Set<string>();
  private cuts = new Map<number, number>();
  private fds = new Map<number, FileNode>();
  private nextFd = 1;
  private nextIno = 1;

  /** `memory` replaces the one PGlite would allocate, so successive boots can share it. */
  constructor(base: PageBase, memory?: WebAssembly.Memory) {
    super();
    this.base = base;
    this.memory = memory;
    this.reset();
  }

  /** Forgets every change and shows the base as it is now. Open files must not be used afterwards. */
  reset() {
    for (const state of [this.files, this.children, this.dirtyPages, this.dirtyPaths, this.cuts]) state.clear();
    for (const [path, node] of this.base.nodes()) this.attach(path, { ...node });
    if (!this.files.has("/")) this.addNode("/", { isDir: true, mode: S_IFDIR | 0o700 });
  }

  hasChanges() {
    return this.dirtyPages.size + this.dirtyPaths.size + this.cuts.size > 0;
  }

  override async init(pg: PGlite, options: EmscriptenOptions) {
    const { emscriptenOpts } = await super.init(pg, options);
    const patch = (mod: PostgresModule) => this.routeWritesWithViews(mod);
    const memory = this.memory && { wasmMemory: this.memory };
    return { emscriptenOpts: { ...emscriptenOpts, ...memory, preRun: [...(emscriptenOpts.preRun ?? []), patch] } };
  }

  /** Everything that changed since the last call. The base must apply it before Postgres runs again. */
  takeDelta(): Delta {
    const delta: Delta = {
      nodes: [...this.dirtyPaths].map((path) => ({ path, node: this.copyOf(path) })),
      cuts: [...this.cuts].map(([ino, from]): Cut => ({ ino, from })),
      pages: [...this.dirtyPages.values()],
    };
    this.dirtyPaths.clear();
    this.cuts.clear();
    this.dirtyPages.clear();
    return delta;
  }

  chmod(path: string, mode: number) {
    const node = this.get(path);
    node.mode = (node.mode & ~PERMISSION_BITS) | (mode & PERMISSION_BITS);
    this.dirtyPaths.add(normalize(path));
  }

  close(fd: number) {
    this.fds.delete(fd);
  }

  fstat(fd: number) {
    return this.stats(this.byFd(fd));
  }

  lstat(path: string) {
    return this.stats(this.get(path));
  }

  mkdir(path: string, options?: { recursive?: boolean; mode?: number }) {
    const target = normalize(path);
    if (this.files.has(target)) {
      if (options?.recursive) return;
      throw new FsError("EEXIST", target);
    }
    if (options?.recursive && !this.files.has(parentOf(target))) this.mkdir(parentOf(target), options);
    this.addNode(target, { isDir: true, mode: S_IFDIR | ((options?.mode ?? 0o700) & PERMISSION_BITS) });
  }

  open(path: string, _flags?: string, mode?: number) {
    const target = normalize(path);
    const node = this.files.get(target) ?? this.addNode(target, { isDir: false, mode: S_IFREG | ((mode ?? 0o600) & PERMISSION_BITS) });
    if (node.isDir) throw new FsError("EISDIR", target);
    const fd = this.nextFd++;
    this.fds.set(fd, node);
    return fd;
  }

  readdir(path: string) {
    if (!this.get(path).isDir) throw new FsError("ENOTDIR", path);
    return [...(this.children.get(normalize(path)) ?? [])];
  }

  read(fd: number, buffer: ArrayBufferView, offset: number, length: number, position: number) {
    const node = this.byFd(fd);
    const target = byteView(buffer);
    const end = Math.min(position + length, node.size);
    for (let at = position; at < end; ) {
      const within = at % PAGE_BYTES;
      const span = Math.min(PAGE_BYTES - within, end - at);
      const page = this.readPage(node.ino, Math.floor(at / PAGE_BYTES))?.subarray(within, within + span);
      const dest = offset + at - position;
      if (page) target.set(page, dest);
      target.fill(0, dest + (page?.length ?? 0), dest + span);
      at += span;
    }
    return Math.max(0, end - position);
  }

  rename(oldPath: string, newPath: string) {
    const from = normalize(oldPath);
    const to = normalize(newPath);
    const node = this.get(from);
    if (from === to) return;
    if (this.files.has(to)) node.isDir ? this.rmdir(to) : this.unlink(to);
    const moves = [...this.files.keys()].filter((path) => path === from || path.startsWith(`${from}/`));
    for (const path of moves) {
      const moved = this.files.get(path)!;
      this.detach(path);
      this.attach(to + path.slice(from.length), moved);
      this.dirtyPaths.add(to + path.slice(from.length));
    }
  }

  rmdir(path: string) {
    const target = normalize(path);
    if (this.readdir(target).length) throw new FsError("ENOTEMPTY", target);
    this.detach(target);
  }

  truncate(path: string, length = 0) {
    const node = this.get(path);
    if (node.isDir) throw new FsError("EISDIR", path);
    if (length < node.size) this.cut(node.ino, length);
    node.size = length;
    this.dirtyPaths.add(normalize(path));
  }

  unlink(path: string) {
    const target = normalize(path);
    const node = this.get(target);
    if (node.isDir) throw new FsError("EISDIR", target);
    this.cut(node.ino, 0);
    this.detach(target);
  }

  utimes(path: string) {
    this.get(path);
  }

  writeFile(path: string, data: string | Uint8Array, options?: { mode?: number }) {
    const fd = this.open(path, undefined, options?.mode);
    this.truncate(path, 0);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.write(fd, bytes, 0, bytes.length, 0);
    this.close(fd);
  }

  write(fd: number, buffer: ArrayBufferView, offset: number, length: number, position: number) {
    const node = this.byFd(fd);
    const source = byteView(buffer);
    for (let at = position; at < position + length; ) {
      const within = at % PAGE_BYTES;
      const span = Math.min(PAGE_BYTES - within, position + length - at);
      const start = offset + at - position;
      this.writablePage(node.ino, Math.floor(at / PAGE_BYTES), span === PAGE_BYTES).set(source.subarray(start, start + span), within);
      at += span;
    }
    if (position + length > node.size) {
      node.size = position + length;
      const path = this.pathOf(node);
      if (path) this.dirtyPaths.add(path);
    }
    return length;
  }

  private routeWritesWithViews(mod: PostgresModule) {
    const ops: { write: StreamWrite } = Reflect.get(mod.FS.lookupPath(PGlite.paths.PGDATA, {}).node, "stream_ops");
    // PGlite's bridge passes buffer.buffer, which drops a view's byteOffset and corrupts the file.
    ops.write = (stream, buffer, offset, length, position) => {
      try {
        return this.write(stream.nfd, buffer, offset, length, position);
      } catch (error) {
        if (error instanceof FsError) throw new mod.FS.ErrnoError(error.code);
        throw error;
      }
    };
  }

  private readPage(ino: number, idx: number) {
    const dirty = this.dirtyPages.get(pageKey(ino, idx));
    if (dirty) return dirty.data;
    return idx < (this.cuts.get(ino) ?? Infinity) ? this.base.readPage(ino, idx) : undefined;
  }

  private writablePage(ino: number, idx: number, overwritten: boolean): Uint8Array {
    const key = pageKey(ino, idx);
    const dirty = this.dirtyPages.get(key);
    if (dirty) return dirty.data;
    const data = new Uint8Array(PAGE_BYTES);
    const current = overwritten ? undefined : this.readPage(ino, idx);
    if (current) data.set(current);
    this.dirtyPages.set(key, { ino, idx, data });
    return data;
  }

  private cut(ino: number, length: number) {
    const keep = Math.ceil(length / PAGE_BYTES);
    if (length % PAGE_BYTES) this.writablePage(ino, keep - 1, false).fill(0, length % PAGE_BYTES);
    this.cuts.set(ino, Math.min(keep, this.cuts.get(ino) ?? Infinity));
    for (const [key, page] of this.dirtyPages) if (page.ino === ino && page.idx >= keep) this.dirtyPages.delete(key);
  }

  private addNode(path: string, { isDir, mode }: Pick<FileNode, "isDir" | "mode">): FileNode {
    if (path !== "/" && !this.files.has(parentOf(path))) throw new FsError("ENOENT", parentOf(path));
    const node = { ino: this.nextIno, isDir, mode, size: 0 };
    // An inode number can be reused after a restart; hide whatever the base still holds for it.
    if (!isDir) this.cuts.set(node.ino, 0);
    this.attach(path, node);
    this.dirtyPaths.add(path);
    return node;
  }

  private attach(path: string, node: FileNode) {
    if (path !== "/") {
      const siblings = this.children.get(parentOf(path)) ?? new Set();
      siblings.add(path.slice(path.lastIndexOf("/") + 1));
      this.children.set(parentOf(path), siblings);
    }
    this.files.set(path, node);
    this.nextIno = Math.max(this.nextIno, node.ino + 1);
  }

  private detach(path: string) {
    this.files.delete(path);
    this.children.get(parentOf(path))?.delete(path.slice(path.lastIndexOf("/") + 1));
    this.dirtyPaths.add(path);
  }

  private pathOf(node: FileNode) {
    for (const [path, candidate] of this.files) if (candidate === node) return path;
    return undefined;
  }

  private copyOf(path: string): FileNode | null {
    const node = this.files.get(path);
    return node ? { ...node } : null;
  }

  private get(path: string): FileNode {
    const node = this.files.get(normalize(path));
    if (!node) throw new FsError("ENOENT", path);
    return node;
  }

  private byFd(fd: number): FileNode {
    const node = this.fds.get(fd);
    if (!node) throw new FsError("EBADF", String(fd));
    return node;
  }

  private stats({ mode, size }: FileNode): FsStats {
    const blocks = Math.ceil(size / STAT_BLOCK_BYTES);
    return {
      dev: 0, ino: 0, mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size, blksize: PAGE_BYTES, blocks,
      atime: EPOCH_START, mtime: EPOCH_START, ctime: EPOCH_START,
    };
  }
}
