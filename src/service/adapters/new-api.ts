/**
 * Compatibility shim. The New-API family implementation now lives in
 * `families/new-api/index.ts`; this re-export keeps existing imports
 * (`from "./adapters/new-api.ts"`) working. Do not add logic here.
 */
export * from "./families/new-api/index.ts";
