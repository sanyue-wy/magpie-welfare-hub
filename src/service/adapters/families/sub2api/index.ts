import type { DiscoverySnapshot, SiteAdapter } from "../../types.ts";
import { deriveFamily } from "../new-api/index.ts";

/**
 * `sub2api` family.
 *
 * Its real wire contract was never verified against a live site, so — as before
 * this file existed — it reuses the New-API contract unchanged and stays
 * `verified: false`. It lives in `families/` to mark it as a first-class family
 * slot rather than an ad-hoc placeholder; `selfUrl` therefore remains
 * `${origin}/api/user/self`.
 */
export const sub2apiAdapter: SiteAdapter = deriveFamily("sub2api", {
  explicitIds: ["sub2api"],
  match(snapshot: DiscoverySnapshot): boolean {
    const data = snapshot.data;
    return !!data && (data.sub2api === true || data.sub2api_oauth !== undefined);
  },
});
