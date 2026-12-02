import type { AdapterId } from "../../shared/types.ts";
import type { SiteAdapter } from "./types.ts";
import { newApiAdapter, deriveFamily, hasOneApiMarkers } from "./families/new-api/index.ts";
import { newApiSessionAdapter } from "./families/new-api-session/index.ts";
import { sub2apiAdapter } from "./families/sub2api/index.ts";
import { toterAdapter } from "./plugins/toter/index.ts";
import { xingchiapiAdapter } from "./plugins/xingchiapi/index.ts";
import { missingAdapter, MISSING_ADAPTER_ID, isUnresolvedAdapter } from "./sentinel.ts";

/*
 * Adapter registry — explicit import list.
 *
 * Deliberately NOT a directory scan: every adapter this build ships is listed
 * here, so a removed plugin cannot leave a half-registered entry behind, and a
 * bundler sees exactly what is reachable. Built-in families/plugins are static
 * imports; `scripts/new-adapter.ts` inserts generated plugins only inside the
 * marker block below and `scripts/remove-adapter.ts` takes them back out.
 *
 * `one-api` / `veloera` / `sub2api` / `custom` are registration placeholders
 * that reuse the New-API contract unchanged (`{ balance: false, checkin:
 * "pending" }`); they remain resolvable and are *not* the fail-closed sentinel.
 */

/* adapter:registry:start */
// @generated-block: scripts/new-adapter.ts / scripts/remove-adapter.ts edit
// only between these two markers. Add each plugin entry to PLUGIN_ADAPTERS.
const PLUGIN_ADAPTERS: SiteAdapter[] = [];
/* adapter:registry:end */

const oneApiAdapter = deriveFamily("one-api", {
  explicitIds: ["one-api", "one_api", "oneapi"],
  match: hasOneApiMarkers,
});
const veloeraAdapter = deriveFamily("veloera", {
  explicitIds: ["veloera"],
  match: (snapshot) => {
    const data = snapshot.data;
    return !!data && (data.veloera === true || data.veloera_checkin_enabled !== undefined);
  },
});

/** Registry order doubles as discovery order (see `discover.ts`). */
const BUILTINS: SiteAdapter[] = [
  xingchiapiAdapter,
  toterAdapter,
  ...PLUGIN_ADAPTERS,
  // Before `newApiAdapter`: the explicit id must win for these forks.
  newApiSessionAdapter,
  veloeraAdapter,
  sub2apiAdapter,
  newApiAdapter,
  oneApiAdapter,
];

/** The user-selected generic New-API-compatible backend (`custom`). */
export const customAdapter: SiteAdapter = deriveFamily("custom");

/**
 * Id -> adapter index, *derived* from the registry (never hand-written): every
 * discoverable adapter plus the `custom` fallback. Deriving it keeps
 * `adapterFor` and `registryAdapters` in lockstep, so a scaffolded plugin is
 * resolvable the moment it is registered (S3-D1: only a truly unregistered id
 * reaches the sentinel).
 */
const BY_ID: Record<string, SiteAdapter> = Object.fromEntries(
  [...BUILTINS, customAdapter].map((adapter) => [adapter.id, adapter]),
);

/** Registration slots in discovery order; `custom` (the fallback) is excluded. */
export function registryAdapters(): readonly SiteAdapter[] {
  return BUILTINS;
}

/**
 * Resolve a stored `siteType` to its adapter:
 *   - a registered id            -> that adapter
 *   - `undefined` / `"custom"`   -> the generic New-API-compatible adapter
 *   - any other (unknown) id     -> the fail-closed sentinel (S3-D1)
 */
export function adapterFor(id: AdapterId | undefined): SiteAdapter {
  if (id === undefined || id === "custom") return customAdapter;
  return Object.hasOwn(BY_ID, id) ? BY_ID[id] : missingAdapter;
}

/** True when the stored id has no registered adapter (fail-closed). */
export function isAdapterMissing(id: AdapterId | undefined): boolean {
  return isUnresolvedAdapter(adapterFor(id));
}

/** True when this site type is known to authenticate management calls with a Bearer JWT. */
export function isBearerSite(id: AdapterId | undefined): boolean {
  return adapterFor(id).bearerAuth;
}

/** Balance / self wire protocol has been confirmed for this adapter. */
export function isBalanceVerified(adapter: SiteAdapter): boolean {
  return adapter.verified.balance;
}

/** Check-in envelope has been confirmed for this adapter (not merely pending). */
export function isCheckinVerified(adapter: SiteAdapter): boolean {
  return adapter.verified.checkin === "verified";
}

export { newApiAdapter, xingchiapiAdapter, sub2apiAdapter, deriveFamily };
export { missingAdapter, MISSING_ADAPTER_ID, isUnresolvedAdapter };
