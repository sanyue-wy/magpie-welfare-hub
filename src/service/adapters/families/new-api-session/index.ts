import type { Site } from "../../../../shared/types.ts";
import { dayKey } from "../../../../shared/time.ts";
import type { CaptureHints, CheckinVerdict, SiteAdapter } from "../../types.ts";
import { newApiAdapter } from "../new-api/index.ts";
import { apiSaysFailed, extractData, messageOf } from "../../util.ts";

/** `YYYY-MM` for the check-in status query, in UTC+8 (same day key as check-in). */
function monthKey(now: number): string {
  return dayKey(now).slice(0, 7);
}

/** A JWT is three dot-separated segments; anything else is not a Bearer token. */
function isJwt(value: string): boolean {
  return value.split(".").length === 3;
}

/**
 * New-API forks whose only difference is the auth chain (us-3.nianhuaapi.com,
 * chuan.sylu.cc, alilexiwalker.dpdns.org; sampled 2026-12-02).
 *
 * Same wire protocol as classic New-API for balance / tokens / self, but:
 * - no `localStorage` credential; auth is a cookie session only;
 * - `POST /api/user/auth/refresh` (no body, cookie auth) returns
 *   `data.access_token` + `data.access_expires_at` (absolute unix seconds),
 *   after which every call uses `Authorization: Bearer`;
 * - check-in status is `GET /api/user/checkin?month=YYYY-MM`
 *   (`data.stats.checked_in_today`); the action `POST /api/user/checkin` was
 *   read from the site's own JS bundle but has never been executed, so its
 *   response envelope is unconfirmed (`verified.checkin: "pending"`).
 *
 * Balance is measured (refresh -> Bearer -> `/api/user/self` 200).
 *
 * Deliberately a separate family, not a flag on `new-api`: the refresh trigger
 * (cookie, no refresh token), the default `checkinPath` and the status endpoint
 * all differ, and letting classic sites hit `/api/user/auth/refresh` would 404.
 * `match` is intentionally omitted — a passive `/api/status` snapshot cannot
 * distinguish these forks, so the site type is set explicitly at creation.
 */
export const newApiSessionAdapter: SiteAdapter = {
  ...newApiAdapter,
  id: "new-api-session",
  explicitIds: ["new-api-session", "new_api_session"],
  verified: { balance: true, checkin: "pending" },
  bearerAuth: true,
  // `...newApiAdapter` would otherwise inherit its marker `match`, and this
  // adapter is registered *before* `newApiAdapter` — every classic New-API
  // site would then be discovered as this one and POST a 404 refresh. Pin it
  // off explicitly; the type is chosen at site creation instead.
  match: () => false,

  refresh: {
    usesCookie: true,
    url: (site) => `${site.origin}/api/user/auth/refresh`,
    // Cookie auth: no request body.
    body: () => undefined,
    parse(parsed) {
      const data = extractData(parsed);
      const token = String(data?.access_token ?? "").trim();
      if (!token || !isJwt(token)) return null;
      const expiresSec = Number(data?.access_expires_at);
      return {
        bearerToken: token,
        ...(Number.isFinite(expiresSec) && expiresSec > 0 ? { expiresAt: expiresSec * 1000 } : {}),
      };
    },
  },

  // `store.create` seeds `site.checkinPath` from this, so the fallback below is
  // only a safety net for sites created before the field existed.
  defaultCheckinPath: "/api/user/checkin",
  checkinUrl: (site: Site) => `${site.origin}/api/user/checkin`,

  parseCheckin(parsed, _outcome): CheckinVerdict {
    // A repeat same-day sign-in answers with an error envelope whose message is
    // the localized "Already checked in today" / "今日已签到" (both appear in
    // the site's own i18n table). Treat it as idempotent, not a failed day.
    const message = messageOf(parsed, "");
    if (/already checked in|already signed|已签到|已经签到/i.test(message)) {
      return { ok: true, message, alreadyDone: true };
    }
    const failure = apiSaysFailed(parsed);
    if (failure) return { ok: false, message: failure };
    return { ok: true, message: "签到成功" };
  },

  checkinStatus: {
    url: (site, now) => `${site.origin}/api/user/checkin?month=${monthKey(now)}`,
    parse: (parsed) => extractData(parsed)?.stats?.checked_in_today === true,
  },

  /**
   * No storage credential. The HttpOnly session cookie's real name is
   * UNVERIFIED (only the JS-readable `new_api_has_session` marker is visible,
   * and the extension treats hinted cookie names as a whitelist), so the jar is
   * deliberately NOT narrowed: both arrays empty makes the extension fall back
   * to the full same-origin jar. `cookieHeaderFor` already drops foreign-domain
   * cookies and de-duplicates by name, so capturing the whole jar is safe here.
   * `new_api_has_session` is left out too — it is a marker, not the credential.
   */
  captureHints(): CaptureHints {
    return { storage: [], cookies: [] };
  },
};
