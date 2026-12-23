import { ERRNO_CODES } from "@electric-sql/pglite/basefs";

/** EAGAIN means the page has to be fetched first. PGlite's own list lacks it. */
const CODES = { ...ERRNO_CODES, EAGAIN: 6 };

export class FsError extends Error {
  code: number;
  constructor(name: keyof typeof CODES, path: string) {
    super(`${name}: ${path}`);
    this.code = CODES[name];
  }
}

export const normalize = (path: string) => `/${path.split("/").filter(Boolean).join("/")}`;
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const FIRST_USER_FILE = 16384;

/** Files a query reads through Postgres's buffer manager, which can wait for a page. Catalogs are also read at boot, which cannot. */
export const isTablePath = (path: string) => Number(/^\/base\/\d+\/(\d+)/.exec(path)?.[1] ?? 0) >= FIRST_USER_FILE;
