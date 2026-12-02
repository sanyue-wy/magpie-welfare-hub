import type { SiteAdapter } from "./types.ts";
import { ApiError } from "../store.ts";

/**
 * The id of the runtime-unresolvable sentinel: a stored `siteType` with no
 * registered adapter (e.g. a plugin that was removed).
 */
export const MISSING_ADAPTER_ID = "@missing";

/**
 * Fail-closed adapter for a stored `siteType` that no longer resolves.
 *
 * S3-D1: an unknown id must **never** fall through to the New-API (or any
 * other) request path. Every request-building or parsing method throws
 * `adapter_missing`; only the plain property reads the view layer needs
 * (`id` / `verified` / `bearerAuth`) are safe. The stored `siteType` is left
 * untouched, so re-installing the plugin restores the site with no rewrite.
 */
function fail(): never {
  throw new ApiError(409, "adapter_missing", "该站点的适配器已移除，无法执行；请安装对应插件后重试");
}

export const missingAdapter: SiteAdapter = {
  id: MISSING_ADAPTER_ID,
  verified: { balance: false, checkin: "pending" },
  bearerAuth: false,
  headers: fail,
  selfUrl: fail,
  parseBalance: fail,
  tokensUrl: fail,
  parseTokens: fail,
  tokenKeyUrl: fail,
  parseTokenKey: fail,
  checkinUrl: fail,
  parseCheckin: fail,
  statusUrl: fail,
  checkedInToday: fail,
};

export function isUnresolvedAdapter(adapter: SiteAdapter): boolean {
  return adapter.id === MISSING_ADAPTER_ID;
}
