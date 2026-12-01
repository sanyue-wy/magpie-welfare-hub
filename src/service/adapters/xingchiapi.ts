/**
 * Compatibility shim. The xingchiapi plugin now lives in
 * `plugins/xingchiapi/index.ts`; this re-export keeps existing imports
 * (`from "./adapters/xingchiapi.ts"`) working. Do not add logic here.
 */
export * from "./plugins/xingchiapi/index.ts";
