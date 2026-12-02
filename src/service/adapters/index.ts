/**
 * Adapter barrel.
 *
 * The real registry lives in `registry.ts` (explicit import list). This module
 * keeps the long-standing named exports (`adapterFor`, `isBearerSite`,
 * `newApiAdapter`, `xingchiapiAdapter`) importable from the old path so callers
 * and tests do not need to move.
 */
export {
  adapterFor,
  isBearerSite,
  isAdapterMissing,
  isBalanceVerified,
  isCheckinVerified,
  registryAdapters,
  customAdapter,
  newApiAdapter,
  xingchiapiAdapter,
  sub2apiAdapter,
  deriveFamily,
  missingAdapter,
  MISSING_ADAPTER_ID,
  isUnresolvedAdapter,
} from "./registry.ts";
export type { SiteAdapter, DiscoverySnapshot } from "./types.ts";
