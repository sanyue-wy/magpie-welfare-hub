import type { Site, TokenSummary } from "../../../../shared/types.ts";
import type { AuthCredential, BalanceNumbers, CaptureHints, CheckinVerdict, SiteAdapter } from "../../types.ts";
import { extractData, numberField } from "../../util.ts";

function cookieHeaders(mgmt: { cookie?: string }): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (mgmt.cookie) headers.Cookie = mgmt.cookie;
  return headers;
}

/**
 * `go.toter.me` (Sean AI) wire contract, sampled read-only on 2026-12-02.
 *
 * A custom Next.js backend, not New-API (`/api/user/self` is 404). Auth is a
 * cookie session only; no Bearer token.
 * - `GET /api/auth/me` -> `{success, data:{id, username, quota,
 *   permanentQuota, dailyQuota, apiKey, hasSignedInToday, ...}}`.
 * - `POST /api/user/signin` is the check-in action (the site's own client calls
 *   `l("/user/signin", {method:"POST"})`, where `l` prefixes `/api`). It has
 *   never been executed from here, so `verified.checkin` stays `"pending"`.
 * - There is no token-list endpoint; `parseTokens` returns an empty list rather
 *   than inventing one.
 *
 * `/api/status` has no reliable marker; discovery recognizes only the exact
 * hostname observed for this backend.
 */
export const toterAdapter: SiteAdapter = {
  id: "toter",
  explicitIds: ["toter", "xiaoen-go"],
  verified: { balance: true, checkin: "pending" },
  defaultQuotaPerUsd: 1,
  bearerAuth: false,

  match(snapshot): boolean {
    try {
      return new URL(snapshot.origin).hostname.toLowerCase() === "go.toter.me";
    } catch {
      return false;
    }
  },

  headers(_site, cred: AuthCredential): Record<string, string> {
    if (cred.kind === "mgmt") return cookieHeaders(cred.mgmt);
    // No API-key path was observed; the key the backend exposes is account
    // data, not a management credential. Fail loudly rather than guess.
    throw new Error("toter 站点仅支持 Cookie 会话，当前没有可用凭据");
  },

  selfUrl: (site: Site) => `${site.origin}/api/auth/me`,

  parseBalance(site, parsed): BalanceNumbers {
    const data = extractData(parsed);
    const quota = numberField(data, "quota");
    // The sampled `/api/auth/me` reports quota / permanentQuota / dailyQuota and
    // no used-quota figure, so `usedQuota` is always 0 (not a verified value).
    const used = numberField(data, "usedQuota");
    const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : 1;
    return { quota, usedQuota: used, remainingUsd: quota / perUsd, usedUsd: used / perUsd };
  },

  // No token-list endpoint was observed; `getTokens` returns [] before any
  // request. The URLs below are never called and must not be treated as real.
  noTokenList: true,
  tokensUrl: (site: Site) => `${site.origin}/api/user/tokens`,
  parseTokens(_site: Site, _parsed: unknown): TokenSummary[] {
    return [];
  },
  tokenKeyUrl: (site: Site, tokenId: string) => `${site.origin}/api/user/tokens/${tokenId}`,
  parseTokenKey(_parsed: unknown, _tokenId: string): string | null {
    return null;
  },

  defaultCheckinPath: "/api/user/signin",
  checkinUrl: (site: Site) => `${site.origin}${site.checkinPath ?? "/api/user/signin"}`,

  parseCheckin(parsed, _outcome): CheckinVerdict {
    if (parsed && typeof parsed === "object" && (parsed as any).success === true) {
      return { ok: true, message: "签到成功" };
    }
    const message = String((parsed as any)?.message ?? "");
    // A repeat sign-in is not a failure; the message is the only signal seen.
    if (/already|已签到|已经签到/i.test(message)) return { ok: true, message, alreadyDone: true };
    return { ok: false, message: message || "签到失败" };
  },

  statusUrl: (site: Site) => `${site.origin}/api/auth/me`,
  checkedInToday: (parsed) => extractData(parsed)?.hasSignedInToday === true,

  /**
   * The session cookie name is NOT yet verified; leaving the hints empty makes
   * the extension fall back to its own defaults rather than guess a name.
   */
  captureHints(): CaptureHints {
    return { storage: [], cookies: [] };
  },
};
