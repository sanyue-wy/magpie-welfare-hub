import { refreshLockPath, type Paths } from "../shared/paths.ts";
import type {
  CheckinSource,
  MgmtCredential,
  Site,
  SiteCheckinState,
  DayStatus,
} from "../shared/types.ts";
import { acquireCheckinLock } from "../shared/lock.ts";
import { dayKey, dayDiff } from "../shared/time.ts";
import { httpRequest, parseJsonBody, diagnostic, type HttpOptions } from "../shared/http.ts";
import { mergeResponseCookies } from "../shared/cookies.ts";
import { classifyUpstream, upstreamDetail, upstreamMessage } from "../shared/upstream-error.ts";
import { buildProxyUrl } from "../shared/proxy.ts";
import { redact } from "../shared/redact.ts";
import { readJwtExpiry } from "../shared/jwt.ts";
import { ApiError, SiteStore } from "./store.ts";
import { Logger } from "../shared/log.ts";
import type { Settings } from "../shared/types.ts";
import { adapterFor } from "./adapters/index.ts";
import type { AuthCredential, RefreshPlan } from "./adapters/types.ts";

export type { AuthCredential } from "./adapters/types.ts";
export {
  apiKeyHeaders,
  credentialHeaders,
  mgmtHeaders,
} from "./adapters/new-api.ts";

export interface CheckinContext {
  paths: Paths;
  store: SiteStore;
  logger: Logger;
  now: () => number;
  fetchImpl: typeof fetch;
  settings: Settings;
}

export interface CheckinResult {
  ok: boolean;
  siteId: string;
  day: string;
  status: "ok" | "manual" | "fail" | "dry";
  streak: number;
  dryRun: boolean;
  idempotent: boolean;
  message: string;
  httpStatus?: number;
}

/**
 * Credential-bearing proxy URL for a request to this site: per-site override
 * first, then the global setting; empty means "fall back to env / direct". The
 * credentials live in the vault (`proxyAuth`), never in `settings`.
 */
export async function proxyForSite(ctx: CheckinContext, site: Site): Promise<string> {
  const auth = await ctx.store.readVault((d) => d.proxyAuth).catch(() => undefined);
  const siteHost = (site.proxyUrl ?? "").trim();
  if (siteHost) return buildProxyUrl(siteHost, auth?.bySite?.[site.id]) ?? "";
  const globalHost = (ctx.settings.proxyUrl ?? "").trim();
  if (globalHost) return buildProxyUrl(globalHost, auth?.global) ?? "";
  return "";
}

/** Upper bound on the proactive refresh window. */
const REFRESH_BEFORE_MS = 2 * 60 * 60 * 1000;
/** How long a refresh waits for another process to release the per-site lock. */
const REFRESH_LOCK_WAIT_MS = 5_000;
/** A holder that has not refreshed within this long is treated as crashed. */
const REFRESH_LOCK_STALE_MS = 60_000;

/** In-process single-flight: one refresh per site, shared by concurrent callers. */
const refreshInFlight = new Map<string, Promise<MgmtCredential>>();

/**
 * Window within which a JWT is proactively refreshed: the smaller of 2h and
 * half the token's own lifetime, so a genuinely short-lived token is not
 * refreshed on every call.
 */
function refreshWindowMs(token: string, now: number): number {
  const { lifetimeSec } = readJwtExpiry(token, now);
  if (lifetimeSec && lifetimeSec > 0) return Math.min(REFRESH_BEFORE_MS, (lifetimeSec * 1000) / 2);
  return REFRESH_BEFORE_MS;
}

/**
 * Refresh an expired/soon-expiring Bearer JWT when the adapter has a verified
 * refresh endpoint and a refresh token is stored. A plain access token (not a
 * JWT, or without any known expiry) is left untouched, so New-API sites never change
 * behaviour. `force` skips the expiry check and is how an idempotent GET
 * replays once after a 401.
 */
async function freshCredential(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
  force = false,
): Promise<AuthCredential> {
  if (cred.kind !== "mgmt") return cred;
  const adapter = adapterFor(site.siteType);
  const refresh = adapter.refresh;
  const mgmt = cred.mgmt;
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (!refresh) return cred;
  // Cookie-auth refresh (New-API forks): the stored session cookie alone is
  // enough; there is no refresh token and possibly no bearer yet.
  if (refresh.usesCookie) {
    if (!mgmt.cookie) return cred;
  } else if (!mgmt.refreshToken || !token) {
    return cred;
  }
  if (!force && token) {
    const now = ctx.now();
    const expiresAt = readJwtExpiry(token, now).expMs ?? mgmt.expiresAt;
    if (!Number.isFinite(expiresAt) || Number(expiresAt) - now > refreshWindowMs(token, now)) return cred;
  }

  const key = `${ctx.paths.dataDir}::${site.id}`;
  let pending = refreshInFlight.get(key);
  if (!pending) {
    pending = doRefresh(ctx, site, refresh, mgmt).finally(() => refreshInFlight.delete(key));
    refreshInFlight.set(key, pending);
  }
  return { kind: "mgmt", mgmt: { ...await pending } };
}

/**
 * The actual refresh, guarded by the per-site cross-process lock. After taking
 * the lock the vault is re-read: if another process already refreshed, reuse
 * that token and send nothing.
 */
async function doRefresh(
  ctx: CheckinContext,
  site: Site,
  refresh: RefreshPlan,
  mgmt: MgmtCredential,
): Promise<MgmtCredential> {
  const lock = await acquireRefreshLock(ctx, site.id);
  try {
    const reused = await reuseIfRefreshed(ctx, site, mgmt);
    if (reused) return reused;

    const latest = (await ctx.store.credential(site.id)).mgmt;
    if (!latest) throw new ApiError(409, "credential_missing", "管理凭据已移除，请重新登录");
    mgmt = latest;

    const body = refresh.body?.(mgmt.refreshToken ?? "");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    // A cookie-auth refresh authenticates with the stored session cookie and
    // sends no body; a token-based refresh keeps the JSON body as before.
    if (refresh.usesCookie && mgmt.cookie) headers.Cookie = mgmt.cookie;
    const refreshUrl = refresh.url(site);
    const outcome = await httpRequest(refreshUrl, {
      fetchImpl: ctx.fetchImpl,
      method: "POST",
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers,
      ...(body !== undefined ? { body } : {}),
      proxyUrl: await proxyForSite(ctx, site),
    });
    const parsed = parseJsonBody(outcome.body);
    const next = outcome.ok && !diagnostic(outcome) && !outcome.error ? refresh.parse(parsed) : null;

    if (!next) {
      const status = outcome.status;
      if (status === 400 || status === 401 || status === 403) {
        // Definitive rejection. Confirm the vault still holds the old token
        // before flagging: a concurrent process may have refreshed already.
        const again = await reuseIfRefreshed(ctx, site, mgmt);
        if (again) return again;
        await ctx.store.markAuth(site.id, "needs_relogin").catch(() => {});
        ctx.logger.warn("auth.refresh", `站点 ${site.id} 令牌刷新被拒（HTTP ${status}），需重新登录`, site.id);
        throw new ApiError(401, "token_expired", "站点令牌已过期，且刷新失败；请重新登录或粘贴新的 cURL", {
          status,
          auth: "rejected",
        });
      }
      // Transient: network failure (status 0), 5xx, or a 2xx we could not parse.
      // Never mark the site as needing a relogin for these. Contract: 502 with
      // an `upstream_*` code, never the old 503 (which read as "local down").
      const code = classifyUpstream(outcome);
      ctx.logger.warn("auth.refresh", `站点 ${site.id} 令牌刷新暂时失败（HTTP ${status}）`, site.id);
      throw new ApiError(502, code, `${upstreamMessage(code)}（令牌刷新失败）`, {
        ...upstreamDetail(outcome, refresh.url(site)),
        transient: true,
      });
    }

    const now = ctx.now();
    const expiresAt = next.expiresAt ?? readJwtExpiry(next.bearerToken, now).expMs ??
      (Number.isFinite(next.expiresIn) && Number(next.expiresIn) > 0 ? now + Number(next.expiresIn) * 1000 : undefined);
    const refreshToken = next.refreshToken ?? mgmt.refreshToken;
    const cookie = refresh.usesCookie && mgmt.cookie
      ? mergeResponseCookies(mgmt.cookie, outcome.setCookies ?? [], refreshUrl, now)
      : mgmt.cookie;
    let saved = false;
    const stored = await ctx.store.updateVault((data) => {
      const entry = data.sites[site.id];
      if (!entry?.mgmt) throw new ApiError(409, "credential_missing", "管理凭据已移除，请重新登录");
      if (!sameCredential(entry.mgmt, mgmt)) return { ...entry.mgmt };
      entry.mgmt = {
        ...entry.mgmt,
        bearerToken: next.bearerToken,
        refreshToken,
        cookie: cookie || undefined,
        expiresAt: expiresAt ?? undefined,
        updatedAt: new Date(now).toISOString(),
      };
      entry.updatedAt = entry.mgmt.updatedAt;
      saved = true;
      return { ...entry.mgmt };
    });
    if (saved) {
      await ctx.store.markAuth(site.id, null);
      ctx.logger.info("auth.refresh", `站点 ${site.id} 已刷新 Bearer 令牌`, site.id);
    }
    return stored;
  } finally {
    await lock.release();
  }
}

/** Reuse the vault's token when another process already replaced ours. */
async function reuseIfRefreshed(
  ctx: CheckinContext,
  site: Site,
  mgmt: MgmtCredential,
): Promise<MgmtCredential | null> {
  const current = await ctx.store.credential(site.id).catch(() => null);
  const fresh = current?.mgmt;
  const oldToken = mgmt.bearerToken || mgmt.accessToken;
  const newToken = fresh?.bearerToken || fresh?.accessToken;
  if (!newToken || newToken === oldToken) return null;
  return { ...fresh };
}

function sameCredential(current: MgmtCredential, previous: MgmtCredential): boolean {
  return current.accessToken === previous.accessToken &&
    current.bearerToken === previous.bearerToken &&
    current.refreshToken === previous.refreshToken &&
    current.cookie === previous.cookie;
}

async function authenticatedRequest(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
  url: string,
  opts: Pick<HttpOptions, "method" | "body"> = {},
) {
  const headers = adapterFor(site.siteType).headers(site, cred);
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const outcome = await httpRequest(url, {
    ...opts,
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers,
    proxyUrl: await proxyForSite(ctx, site),
  });
  if (cred.kind === "mgmt" && headers.Cookie && outcome.ok && !diagnostic(outcome) &&
      !outcome.error && outcome.setCookies?.length) {
    const cookie = mergeResponseCookies(headers.Cookie, outcome.setCookies, url, ctx.now());
    if (cookie !== headers.Cookie) {
      const stored = await ctx.store.updateVault((data) => {
        const entry = data.sites[site.id];
        if (!entry?.mgmt) return undefined;
        if (sameCredential(entry.mgmt, cred.mgmt)) {
          entry.mgmt.cookie = cookie || undefined;
          entry.updatedAt = entry.mgmt.updatedAt = new Date(ctx.now()).toISOString();
        }
        return entry.mgmt.cookie;
      });
      cred.mgmt.cookie = stored;
    }
  }
  return outcome;
}

/**
 * Acquire the per-site refresh lock, waiting briefly for a live holder. If it
 * is still held after the bound, fail with a transient error rather than racing
 * a second refresh.
 */
async function acquireRefreshLock(
  ctx: CheckinContext,
  siteId: string,
): Promise<{ release(): Promise<void> }> {
  const path = refreshLockPath(ctx.paths, siteId);
  const deadline = ctx.now() + REFRESH_LOCK_WAIT_MS;
  const maxAttempts = Math.ceil(REFRESH_LOCK_WAIT_MS / 150) + 1;
  for (let attempt = 1; ; attempt++) {
    const handle = await acquireCheckinLock(path, { now: ctx.now, staleMs: REFRESH_LOCK_STALE_MS });
    if (handle) return handle;
    if (ctx.now() >= deadline || attempt >= maxAttempts) {
      // Contract: a refresh already in progress is a *conflict*, not a gateway
      // error — 409 refresh_busy, so the page never reads it as "local down".
      throw new ApiError(409, "refresh_busy", "另一个进程正在刷新该站点令牌，请稍后重试", {
        retryable: true,
      });
    }
    await sleep(150);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the adapter's self/balance endpoint; also the dryRun probe. */
export async function fetchSelf(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  const adapter = adapterFor(site.siteType);
  const outcome = await authenticatedRequest(ctx, site, cred, adapter.selfUrl(site));
  return { outcome, json: parseJsonBody(outcome.body) };
}

export async function getBalance(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  cred = await freshCredential(ctx, site, cred);
  let { outcome, json } = await fetchSelf(ctx, site, cred);
  if (outcome.status === 401) {
    // Idempotent GET: after a forced refresh, replay it exactly once.
    cred = await freshCredential(ctx, site, cred, true);
    ({ outcome, json } = await fetchSelf(ctx, site, cred));
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "balance_failed", diag ?? `余额接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  const numbers = adapterFor(site.siteType).parseBalance(site, json);
  return {
    ok: true,
    ...numbers,
    fetchedAt: new Date(ctx.now()).toISOString(),
    source: cred.kind,
  };
}

export async function getTokens(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  // Backends with no token-list endpoint (declared, not a fake URL) have none.
  if (adapter.noTokenList) return [];
  const send = (c: AuthCredential) =>
    authenticatedRequest(ctx, site, c, adapter.tokensUrl(site));
  let outcome = await send(cred);
  if (outcome.status === 401) {
    // Idempotent GET: after a forced refresh, replay it exactly once.
    cred = await freshCredential(ctx, site, cred, true);
    outcome = await send(cred);
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "tokens_failed", diag ?? `Token 接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  return adapter.parseTokens(site, parseJsonBody(outcome.body));
}

/**
 * Fetch exactly one full token key on demand. The result is returned to the
 * caller and never logged or persisted.
 */
export async function getTokenKey(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
  tokenId: string,
): Promise<string> {
  if (!/^\d+$/.test(tokenId)) throw new ApiError(400, "token_id_invalid", "tokenId 必须是数字");
  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  const send = (c: AuthCredential) =>
    authenticatedRequest(ctx, site, c, adapter.tokenKeyUrl(site, tokenId));
  let outcome = await send(cred);
  if (outcome.status === 401) {
    // Idempotent GET: after a forced refresh, replay it exactly once.
    cred = await freshCredential(ctx, site, cred, true);
    outcome = await send(cred);
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "token_key_failed", diag ?? `Token 详情接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  const key = adapter.parseTokenKey(parseJsonBody(outcome.body), tokenId);
  if (!key) throw new ApiError(404, "token_key_missing", "该 Token 没有可读取的 Key");
  return key;
}

export async function dryRunSite(ctx: CheckinContext, site: Site): Promise<CheckinResult> {
  return ctx.store.withSiteAuth(site.id, (cred) => dryRunWithCredential(ctx, site, cred));
}

export async function dryRunWithCredential(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
): Promise<CheckinResult> {
  cred = await freshCredential(ctx, site, cred);
  let { outcome } = await fetchSelf(ctx, site, cred);
  if (outcome.status === 401) {
    // Idempotent GET: after a forced refresh, replay it exactly once.
    cred = await freshCredential(ctx, site, cred, true);
    ({ outcome } = await fetchSelf(ctx, site, cred));
  }
  const diag = diagnostic(outcome);
  const today = dayKey(ctx.now());
  if (!outcome.ok || diag) {
    await record(ctx, site, today, "fail", "dryrun", diag ?? `HTTP ${outcome.status}`, true);
    return {
      ok: false, siteId: site.id, day: today, status: "fail",
      streak: (await ctx.store.checkinState(site.id)).streak,
      dryRun: true, idempotent: false,
      message: diag ?? `dryRun 失败：HTTP ${outcome.status}`, httpStatus: outcome.status,
    };
  }
  const state = await record(ctx, site, today, "dry", "dryrun", undefined, true);
  const selfPath = new URL(adapterFor(site.siteType).selfUrl(site)).pathname;
  return {
    ok: true, siteId: site.id, day: today, status: "dry", streak: state.streak,
    dryRun: true, idempotent: false,
    message: `dryRun 成功（仅请求 ${selfPath}，未调用签到接口）`,
    httpStatus: outcome.status,
  };
}

/** HTTP sign-in is only allowed for http_auto sites. */
export async function httpCheckin(
  ctx: CheckinContext,
  site: Site,
  source: "auto" | "manual" | "cli",
  note?: string,
): Promise<CheckinResult> {
  if (site.checkinMode !== "http_auto") {
    throw new ApiError(409, "checkin_mode_requires_other_flow", `该站点 checkinMode=${site.checkinMode}，不能执行 HTTP 签到`);
  }
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (isDone(before.days?.[today]?.status)) {
    return {
      ok: true, siteId: site.id, day: today, status: before.days[today].status === "manual" ? "manual" : "ok",
      streak: before.streak, dryRun: false, idempotent: true, message: "今日已签到，幂等跳过",
    };
  }
  return ctx.store.withSiteAuth(site.id, (cred) => httpCheckinWithCredential(ctx, site, cred, source, note));
}

export async function httpCheckinWithCredential(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
  source: "auto" | "manual" | "cli",
  note?: string,
): Promise<CheckinResult> {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (isDone(before.days?.[today]?.status)) {
    return {
      ok: true, siteId: site.id, day: today,
      status: before.days[today].status === "manual" ? "manual" : "ok",
      streak: before.streak, dryRun: false, idempotent: true, message: "今日已签到，幂等跳过",
    };
  }

  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  // Read-only status pre-check: when the adapter exposes one and it already says
  // checked-in today, skip the write. Best effort — a failed probe falls through
  // to the POST and never blocks a legitimate check-in.
  if (adapter.checkinStatus) {
    const probe = await authenticatedRequest(ctx, site, cred, adapter.checkinStatus.url(site, ctx.now()))
      .catch(() => null);
    const json = probe ? parseJsonBody(probe.body) : null;
    if (probe?.ok && !diagnostic(probe) && adapter.checkinStatus.parse(json)) {
      const status: DayStatus = before.days?.[today]?.status === "manual" ? "manual" : "ok";
      const state = await record(ctx, site, today, status, source, note, false);
      return {
        ok: true, siteId: site.id, day: today, status, streak: state.streak,
        dryRun: false, idempotent: true, message: "今日已签到，幂等跳过",
        httpStatus: probe.status,
      };
    }
  }
  const outcome = await authenticatedRequest(ctx, site, cred, adapter.checkinUrl(site), {
    method: "POST",
    body: "{}",
  });
  const diag = diagnostic(outcome);
  const verdict = adapter.parseCheckin(parseJsonBody(outcome.body), outcome);
  // "Already claimed" arrives as a non-2xx error envelope on some backends
  // (xingchiapi answers 400), so the adapter's verdict wins over the status
  // code there; any real transport/challenge diagnostic still fails the day.
  const ok = !diag && (verdict.alreadyDone === true || (outcome.ok && verdict.ok));
  const message = ok
    ? verdict.message
    : diag ?? (verdict.message || `签到接口返回 HTTP ${outcome.status}`);

  // "Already claimed" is the site's idempotent answer, not a failure: record
  // the day as done so the streak and the page both stay honest.
  const status: DayStatus = ok ? "ok" : "fail";
  const state = await record(ctx, site, today, status, source, ok ? note : message, false);
  if (ok) {
    ctx.logger.info(
      "checkin.ok",
      `站点 ${site.id} 签到${verdict.alreadyDone ? "（站内已签到）" : "成功"}（${source}）`,
      site.id,
    );
  } else {
    ctx.logger.warn("checkin.fail", `站点 ${site.id} 签到失败：${message}`, site.id);
  }
  return {
    ok, siteId: site.id, day: today, status, streak: state.streak,
    dryRun: false, idempotent: verdict.alreadyDone === true, message, httpStatus: outcome.status,
  };
}

/**
 * Browser-assisted check-in confirmation. No HTTP sign-in call. Reads the
 * adapter's read-only status endpoint and looks for an explicit "checked in
 * today" flag; when the site exposes one and it is true the day is recorded as
 * ok, otherwise the user's manual confirmation is recorded as manual.
 */
export async function confirmBrowserCheckin(ctx: CheckinContext, site: Site, note?: string): Promise<CheckinResult> {
  if (site.checkinMode !== "browser_assist") {
    throw new ApiError(409, "checkin_mode_not_browser", `该站点 checkinMode=${site.checkinMode}，不是 browser_assist`);
  }
  return ctx.store.withSiteAuth(site.id, async (cred) => {
    cred = await freshCredential(ctx, site, cred);
    const adapter = adapterFor(site.siteType);
    // A dedicated status endpoint wins over the generic self/status URL.
    const statusEndpoint = adapter.checkinStatus
      ? adapter.checkinStatus.url(site, ctx.now())
      : adapter.statusUrl(site);
    const outcome = await authenticatedRequest(ctx, site, cred, statusEndpoint);
    const json = parseJsonBody(outcome.body);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      throw new ApiError(502, "browser_confirm_failed", diag ?? `确认失败：HTTP ${outcome.status}`, {
        status: outcome.status,
      });
    }
    const confirmed = adapter.checkinStatus
      ? adapter.checkinStatus.parse(json)
      : adapter.checkedInToday(json, today);
    const status: DayStatus = confirmed ? "ok" : "manual";
    const state = await record(ctx, site, today, status, "browser", note, false);
    ctx.logger.info(
      "checkin.browser",
      `站点 ${site.id} 浏览器签到已${confirmed ? "自动确认" : "人工确认"}`,
      site.id,
    );
    return {
      ok: true, siteId: site.id, day: today, status, streak: state.streak,
      dryRun: false, idempotent: false,
      message: confirmed
        ? "浏览器签到已确认（站内状态显示今日已签到）"
        : "浏览器签到已确认（站点未暴露签到状态，记为人工）",
      httpStatus: outcome.status,
    };
  });
}

/** Manual punch-in: no network, UTC+8 idempotent, gap > 1 day resets streak to 1. */
export async function manualPunch(ctx: CheckinContext, site: Site, note?: string): Promise<CheckinResult> {
  const today = dayKey(ctx.now());
  const state = await ctx.store.checkinState(site.id);
  const existing = state.days?.[today];
  if (isDone(existing?.status)) {
    return {
      ok: true, siteId: site.id, day: today,
      status: existing.status === "manual" ? "manual" : "ok",
      streak: state.streak, dryRun: false, idempotent: true, message: "今日已打卡，幂等",
    };
  }
  const next = await record(ctx, site, today, "manual", "manual", note, false);
  ctx.logger.info("checkin.manual", `站点 ${site.id} 人工打卡`, site.id);
  return {
    ok: true, siteId: site.id, day: today, status: "manual", streak: next.streak,
    dryRun: false, idempotent: false, message: "人工打卡成功",
  };
}

async function record(
  ctx: CheckinContext,
  site: Site,
  today: string,
  status: DayStatus,
  source: CheckinSource,
  note: string | undefined,
  preserveStreak: boolean,
): Promise<SiteCheckinState> {
  const current = await ctx.store.checkinState(site.id);
  const days = { ...current.days };
  const prev = days[today];
  if (status === "dry" && isDone(prev?.status)) {
    // Keep the real check-in status, but remember that the HTTP endpoint was
    // verified today so the user may switch to http_auto.
    if (prev?.dryOk) return current;
    days[today] = { ...prev!, dryOk: true };
    const verified = { ...current, days };
    await ctx.store.writeCheckinState(site.id, verified);
    return verified;
  }
  if (isDone(prev?.status) && !isDone(status)) return current;
  const at = new Date(ctx.now()).toISOString();

  let streak = current.streak;
  let lastDay = current.lastDay;
  if (isDone(status)) {
    if (lastDay === today) {
      streak = current.streak;
    } else if (lastDay && dayDiff(lastDay, today) === 1) {
      streak = current.streak + 1;
    } else {
      streak = 1;
    }
    lastDay = today;
  } else if (!preserveStreak) {
    // failures keep the last successful day; streak is not touched
  }
  days[today] = {
    status,
    at,
    source,
    ...(note ? { note: redact(note).slice(0, 500) } : {}),
    ...(status === "dry" ? { dryOk: true } : {}),
  };
  const next = { lastDay, streak, days };
  await ctx.store.writeCheckinState(site.id, next);
  return next;
}

function isDone(status: DayStatus | undefined): boolean {
  return status === "ok" || status === "manual";
}

/**
 * Startup catch-up. Acquires the shared lock; skips when another host/CLI owns
 * it. Only http_auto sites run, and sites that already failed today are not
 * retried automatically.
 */
export async function startupCatchup(ctx: CheckinContext): Promise<{
  skipped: boolean;
  checked: number;
  ok: number;
  failed: number;
}> {
  const lock = await acquireCheckinLock(ctx.paths.lock, { now: ctx.now });
  if (!lock) {
    ctx.logger.info("checkin.catchup", "补签锁被占用，跳过本次启动补签");
    return { skipped: true, checked: 0, ok: 0, failed: 0 };
  }
  let checked = 0;
  let ok = 0;
  let failed = 0;
  try {
    const sites = await ctx.store.list();
    const targets = sites.filter((s) => s.checkinMode === "http_auto" && s.authStatus !== "needs_relogin");
    if (!targets.length) return { skipped: false, checked: 0, ok: 0, failed: 0 };
    const today = dayKey(ctx.now());
    const creds = await ctx.store.readCredentialBatch();
    try {
      for (const site of targets) {
        try {
          const state = await ctx.store.checkinState(site.id);
          const rec = state.days?.[today];
          if (isDone(rec?.status)) continue;
          if (rec?.status === "fail") {
            ctx.logger.info("checkin.catchup", `站点 ${site.id} 今日已失败，自动补签不重试`, site.id);
            continue;
          }
          const cred = credentialOf(creds[site.id]);
          if (!cred) {
            ctx.logger.warn("checkin.catchup", `站点 ${site.id} 无凭据，跳过`, site.id);
            continue;
          }
          checked++;
          const result = await httpCheckinWithCredential(ctx, site, cred, "auto");
          if (result.ok) ok++;
          else failed++;
        } catch (err: any) {
          failed++;
          ctx.logger.error("checkin.catchup", `站点 ${site.id} 补签异常：${redact(err?.message ?? err)}`, site.id);
        }
      }
    } finally {
      for (const entry of await ctx.store.list()) {
        if (entry.authStatus !== "needs_relogin") continue;
        const cred = creds[entry.id];
        if (!cred) continue;
        delete cred.mgmt;
        delete cred.apiKey;
      }
    }
    return { skipped: false, checked, ok, failed };
  } finally {
    await lock.release();
  }
}

export function credentialOf(entry: { mgmt?: MgmtCredential; apiKey?: string } | undefined): AuthCredential | null {
  if (!entry) return null;
  if (entry.mgmt?.accessToken || entry.mgmt?.bearerToken || entry.mgmt?.cookie) {
    return { kind: "mgmt", mgmt: entry.mgmt };
  }
  if (entry.apiKey) return { kind: "apiKey", key: entry.apiKey };
  return null;
}
