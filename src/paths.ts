import { ERRNO_CODES } from "@electric-sql/pglite/basefs";

export class FsError extends Error {
  code: number;
  constructor(name: keyof typeof ERRNO_CODES, path: string) {
    super(`${name}: ${path}`);
    this.code = ERRNO_CODES[name];
  }
}

export const normalize = (path: string) => `/${path.split("/").filter(Boolean).join("/")}`;
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
