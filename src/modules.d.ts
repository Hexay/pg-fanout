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
