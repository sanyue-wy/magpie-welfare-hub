import type { Site, TokenSummary } from "../../../../shared/types.ts";
import type { AuthCredential, BalanceNumbers, CaptureHints, CheckinVerdict, DiscoverySnapshot, SiteAdapter } from "../../types.ts";
import { extractData, maskForDisplay, messageOf, nullableNumber } from "../../util.ts";

/** The envelope is `{code, message, data}` with `code === 0` meaning success. */
function envelopeOk(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const code = (parsed as any).code;
  return code === 0 || code === "0";
}

function envelopeReason(parsed: unknown): string {
  if (!parsed || typeof parsed !== "object") return "";
  const obj = parsed as any;
  const reason = obj.reason ?? obj.data?.reason ?? obj.error?.reason ?? "";
  return typeof reason === "string" ? reason : "";
}

function bearerHeaders(token: string): Record<string, string> {
  return { Accept: "application/json", Authorization: `Bearer ${token}` };
}

/** The `/setup/status` bootstrap shape observed for this backend. */
function hasSetupShape(data: Record<string, unknown> | null | undefined): boolean {
  return !!data && data.needs_setup !== undefined && data.step !== undefined;
}

/**
 * `xingchiapi.com` wire contract, observed passively in ego on 2026-11-30
 * (fixtures: plugins/xingchiapi/fixture.json).
 *
 * - Management auth is a Bearer JWT from `localStorage.auth_token`; the page
 *   sends `Authorization: Bearer <jwt>` plus `x-user-ui-request`, and only the
 *   former was shown to be part of the contract, so only it is reproduced.
 * - `GET /api/v1/auth/me` returns `data.balance` already in USD (the rendered
 *   dollar figure and `balance` agreed exactly), so no quota conversion.
 * - `GET /api/v1/keys` returns `data.items[]` with a full `sk-` key (not
 *   masked) plus `quota` / `quota_used`.
 * - `POST /api/v1/user/checkin` claims the daily reward; a repeat answers with
 *   `reason: "CHECKIN_ALREADY_CLAIMED"` in the error envelope.
 * - `GET /api/v1/user/checkin` is the read-only status endpoint
 *   (`data.claimed_today`, `data.today`).
 * - `POST /api/v1/auth/refresh` exchanges `refresh_token` for a new
 *   `access_token`.
 */
export const xingchiapiAdapter: SiteAdapter = {
  id: "xingchiapi",
  explicitIds: ["xingchiapi"],
  verified: { balance: true, checkin: "verified" },
  bearerAuth: true,

  /**
   * Observed markers: the `/setup/status` bootstrap shape (`{needs_setup, step}`)
   * that a `/api/status`-less backend exposes, or the same shape in a status
   * payload. No extra request is issued here — the snapshot already holds both.
   */
  match(snapshot: DiscoverySnapshot): boolean {
    return hasSetupShape(snapshot.setup) || hasSetupShape(snapshot.data);
  },

  headers(site, cred: AuthCredential) {
    if (cred.kind === "mgmt") {
      const token = cred.mgmt.bearerToken || cred.mgmt.accessToken;
      if (token) return bearerHeaders(token);
      // A cookie-only credential cannot satisfy a Bearer API; fail loudly
      // rather than sending a Cookie header the backend ignores.
      throw new Error("xingchiapi 站点需要 Bearer 令牌，当前只有 Cookie");
    }
    return bearerHeaders(cred.key);
  },

  selfUrl: (site) => `${site.origin}/api/v1/auth/me`,

  parseBalance(_site, parsed): BalanceNumbers {
    const data = extractData(parsed);
    const balance = Number(data?.balance ?? 0);
    const usd = Number.isFinite(balance) ? balance : 0;
    return { quota: 0, usedQuota: 0, remainingUsd: usd, usedUsd: 0 };
  },

  // Pagination parameters were never observed; the default page is used.
  tokensUrl: (site) => `${site.origin}/api/v1/keys`,

  parseTokens(_site, parsed): TokenSummary[] {
    const data = extractData(parsed);
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((item: any) => {
      const rawKey = String(item?.key ?? "");
      return {
        id: item?.id ?? null,
        name: String(item?.name ?? ""),
        maskedKey: rawKey ? maskForDisplay(rawKey) : "",
        remainQuota: nullableNumber(item?.quota),
        usedQuota: nullableNumber(item?.quota_used),
        // `quota === 0` meaning "unlimited" was never verified; do not claim it.
        unlimited: false,
      };
    });
  },

  tokenKeyUrl: (site, tokenId) => `${site.origin}/api/v1/keys/${tokenId}`,

  parseTokenKey(parsed): string | null {
    // The single-key response shape was not captured; accept `data.key` when
    // present and otherwise report "no readable key" instead of inventing one.
    const data = extractData(parsed);
    const key = typeof data?.key === "string" ? data.key.trim() : "";
    return key || null;
  },

  checkinUrl: (site) => `${site.origin}/api/v1/user/checkin`,

  parseCheckin(parsed, outcome): CheckinVerdict {
    const reason = envelopeReason(parsed);
    if (reason === "CHECKIN_ALREADY_CLAIMED") {
      return { ok: true, message: "今日已签到", alreadyDone: true };
    }
    if (envelopeOk(parsed)) return { ok: true, message: "签到成功" };
    return { ok: false, message: messageOf(parsed, `签到接口返回 HTTP ${outcome.status}`) };
  },

  statusUrl: (site) => `${site.origin}/api/v1/user/checkin`,

  checkedInToday(parsed, today: string): boolean {
    const data = extractData(parsed);
    if (!data || typeof data !== "object") return false;
    if ((data as any).claimed_today === true) return true;
    const last = (data as any).last_checkin_date;
    return typeof last === "string" && last.slice(0, 10) === today;
  },

  refresh: {
    url: (site: Site) => `${site.origin}/api/v1/auth/refresh`,
    body: (refreshToken: string) => JSON.stringify({ refresh_token: refreshToken }),
    parse(parsed: unknown) {
      const data = extractData(parsed);
      const bearerToken = typeof data?.access_token === "string" ? data.access_token.trim() : "";
      if (!bearerToken) return null;
      return {
        bearerToken,
        ...(typeof data?.refresh_token === "string" && data.refresh_token.trim()
          ? { refreshToken: data.refresh_token.trim() }
          : {}),
        ...(Number.isFinite(Number(data?.expires_in)) ? { expiresIn: Number(data.expires_in) } : {}),
      };
    },
  },

  /**
   * Observed in ego on 2026-11-30: the page keeps both tokens as top-level flat
   * localStorage keys. No userId key and no cookie were observed, so neither is
   * hinted (an unverified hint would make the extension capture the wrong thing).
   */
  captureHints(): CaptureHints {
    return {
      storage: [
        { area: "local", path: "auth_token", as: "bearer" },
        { area: "local", path: "refresh_token", as: "refresh" },
      ],
      cookies: [],
    };
  },
};
