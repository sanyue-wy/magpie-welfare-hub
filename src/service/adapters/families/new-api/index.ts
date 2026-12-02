import type { HttpOutcome, Site, TokenSummary } from "../../../../shared/types.ts";
import type { AuthCredential, BalanceNumbers, CaptureHints, CheckinVerdict, DiscoverySnapshot, SiteAdapter } from "../../types.ts";
import {
  apiSaysFailed,
  detectSelfCheckin,
  extractData,
  maskForDisplay,
  nullableNumber,
  numberField,
} from "../../util.ts";

const DEFAULT_QUOTA_PER_USD = 500_000;

/** Fields whose presence anywhere in the status payload marks a New-API backend. */
export const NEW_API_MARKERS = [
  "quota_per_unit",
  "display_in_currency",
  "turnstile_check",
  "checkin_enabled",
];

export function apiKeyHeaders(site: Site, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (site.userId) headers["New-Api-User"] = site.userId;
  return headers;
}

export function mgmtHeaders(site: Site, mgmt: { accessToken?: string; bearerToken?: string; cookie?: string; userId?: string }): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (mgmt.cookie) headers.Cookie = mgmt.cookie;
  const userId = mgmt.userId ?? site.userId;
  if (userId) headers["New-Api-User"] = userId;
  return headers;
}

export function credentialHeaders(site: Site, cred: AuthCredential): Record<string, string> {
  return cred.kind === "mgmt" ? mgmtHeaders(site, cred.mgmt) : apiKeyHeaders(site, cred.key);
}

/**
 * New-API / one-api wire contract: `/api/user/self` carries `quota` and
 * `used_quota` (units of `quotaPerUsd`), `/api/token/?p=1&size=100` lists
 * tokens, `/api/token/:id` returns one full key, and sign-in is a POST to the
 * site's `checkinPath` (default `/api/user/sign_in`).
 */
export const newApiAdapter: SiteAdapter = {
  id: "new-api",
  explicitIds: ["new-api", "new_api", "newapi"],
  verified: { balance: true, checkin: "verified" },
  bearerAuth: false,

  match(snapshot: DiscoverySnapshot): boolean {
    const data = snapshot.data;
    return !!data && NEW_API_MARKERS.some((key) => data[key] !== undefined);
  },

  headers: credentialHeaders,

  selfUrl: (site) => `${site.origin}/api/user/self`,

  parseBalance(site, parsed): BalanceNumbers {
    const data = extractData(parsed);
    const quota = numberField(data, "quota");
    const used = numberField(data, "used_quota");
    const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : DEFAULT_QUOTA_PER_USD;
    return { quota, usedQuota: used, remainingUsd: quota / perUsd, usedUsd: used / perUsd };
  },

  tokensUrl: (site) => `${site.origin}/api/token/?p=1&size=100`,

  parseTokens(_site, parsed): TokenSummary[] {
    const data = extractData(parsed);
    const items = Array.isArray(data) ? data : Array.isArray((data as any)?.items) ? (data as any).items : [];
    return items.map((item: any) => {
      const rawKey = String(item?.key ?? "");
      return {
        id: item?.id ?? null,
        name: String(item?.name ?? ""),
        maskedKey: rawKey ? maskForDisplay(rawKey) : "",
        remainQuota: nullableNumber(item?.remain_quota),
        usedQuota: nullableNumber(item?.used_quota),
        unlimited: item?.unlimited_quota === true,
        // The full key is never returned to the page or written to the ledger.
      };
    });
  },

  tokenKeyUrl: (site, tokenId) => `${site.origin}/api/token/${tokenId}`,

  parseTokenKey(parsed, tokenId): string | null {
    void tokenId;
    const data = extractData(parsed);
    const key = String(data?.key ?? "").trim();
    return key || null;
  },

  checkinUrl: (site) => `${site.origin}${site.checkinPath ?? "/api/user/sign_in"}`,

  parseCheckin(parsed, _outcome): CheckinVerdict {
    const failure = apiSaysFailed(parsed);
    if (failure) return { ok: false, message: failure };
    return { ok: true, message: "签到成功" };
  },

  statusUrl: (site) => `${site.origin}/api/user/self`,

  checkedInToday: detectSelfCheckin,

  /**
   * New-API keeps the numeric user id at `localStorage.user.id` (also sent as
   * the `New-Api-User` header) and a session cookie named `session`. No bare
   * `token` key is hinted — only the observed shapes.
   */
  captureHints(): CaptureHints {
    return {
      storage: [{ area: "local", path: "user.id", as: "userId" }],
      cookies: [{ name: "session", httpOnly: true, as: "cookie" }],
    };
  },
};

/**
 * A registration placeholder that reuses the New-API wire contract unchanged.
 *
 * Used for id browsers (one-api / veloera / sub2api) and `custom`: their
 * endpoints were never verified here, so they inherit New-API's and stay
 * `{ balance: false, checkin: "pending" }`. This is deliberately *not* the
 * fail-closed sentinel — these ids are explicitly registered and remain
 * resolvable.
 */
export function deriveFamily(id: string, extra: Partial<SiteAdapter> = {}): SiteAdapter {
  const { explicitIds = [], match, ...rest } = extra;
  return {
    ...newApiAdapter,
    id,
    verified: { balance: false, checkin: "pending" },
    explicitIds,
    match,
    ...rest,
  };
}

/** Older One-API status payloads expose a small set of generic fields. */
export function hasOneApiMarkers(snapshot: DiscoverySnapshot): boolean {
  const data = snapshot.data;
  return !!data && (data.version !== undefined || data.start_time !== undefined);
}
