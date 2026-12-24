declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "*.data" {
  const bytes: ArrayBuffer;
  export default bytes;
}
declare module "*.bin" {
  const bytes: ArrayBuffer;
  export default bytes;
}

declare module "*/engine/pg-dump.js" {
  interface PgDumpModule {
    ENV: Record<string, string>;
    HEAPU8: Uint8Array;
    addFunction(callback: (pointer: number, length: number) => number, signature: string): number;
    _pgl_set_rw_cbs(receive: number, send: number): void;
    callMain(args: string[]): number;
  }
  interface PgDumpOptions {
    noExitRuntime: boolean;
    print(line: string): void;
    printErr(line: string): void;
    onExit(code: number): void;
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void): void;
    preRun: ((module: PgDumpModule) => void)[];
  }
  export default function start(options: PgDumpOptions): Promise<PgDumpModule>;
}
