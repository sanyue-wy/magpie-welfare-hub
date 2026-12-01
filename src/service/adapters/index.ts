import type { SiteType } from "../../shared/types.ts";
import type { SiteAdapter } from "./types.ts";
import { newApiAdapter } from "./new-api.ts";
import { xingchiapiAdapter } from "./xingchiapi.ts";

/**
 * Adapter registry.
 *
 * Only adapters whose wire contract was verified against a real site may
 * define endpoints: `new-api` (the contract this project was built on) and
 * `xingchiapi` (observed passively in ego on 2026-11-30, fixtures under
 * tests/fixtures/xingchiapi/).
 *
 * `one-api`, `veloera`, `sub2api` and `custom` are registration slots: they
 * reuse the New-API adapter unchanged because their endpoints were never
 * verified here. Inventing paths from memory is exactly what this table exists
 * to prevent — a real observation must land before a slot becomes `verified`.
 */
const REGISTRY: Record<SiteType, SiteAdapter> = {
  "new-api": newApiAdapter,
  xingchiapi: xingchiapiAdapter,
  "one-api": { ...newApiAdapter, id: "one-api", verified: false },
  veloera: { ...newApiAdapter, id: "veloera", verified: false },
  sub2api: { ...newApiAdapter, id: "sub2api", verified: false },
  custom: { ...newApiAdapter, id: "custom", verified: false },
};

export function adapterFor(siteType: SiteType | undefined): SiteAdapter {
  return REGISTRY[siteType ?? "custom"] ?? REGISTRY.custom;
}

/** True when this site type is known to authenticate management calls with a Bearer JWT. */
export function isBearerSite(siteType: SiteType | undefined): boolean {
  return adapterFor(siteType).bearerAuth;
}

export { newApiAdapter, xingchiapiAdapter };
