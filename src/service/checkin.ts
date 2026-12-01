import type { Paths } from "../shared/paths.ts";
import type {
  CheckinSource,
  MgmtCredential,
  Site,
  SiteCheckinState,
  DayStatus,
} from "../shared/types.ts";
import { acquireCheckinLock } from "../shared/lock.ts";
import { dayKey, dayDiff } from "../shared/time.ts";
import { httpRequest, parseJsonBody, diagnostic } from "../shared/http.ts";
import { redact } from "../shared/redact.ts";
import { readJwtExpiry } from "../shared/jwt.ts";
import { ApiError, SiteStore } from "./store.ts";
import { Logger } from "../shared/log.ts";
import type { Settings } from "../shared/types.ts";
import { adapterFor } from "./adapters/index.ts";
import type { AuthCredential } from "./adapters/types.ts";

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

/** Expiry window below which a stored JWT is refreshed before it is used. */
const REFRESH_BEFORE_MS = 120_000;

/**
 * Refresh an expired/soon-expiring Bearer JWT when the adapter has a verified
 * refresh endpoint and a refresh token is stored. A plain access token (not a
 * JWT, or without `exp`) is left untouched, so New-API sites never change
 * behaviour. A 401 is never retried: the refresh happens before the request.
 */
async function freshCredential(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
): Promise<AuthCredential> {
  if (cred.kind !== "mgmt") return cred;
  const adapter = adapterFor(site.siteType);
  const refresh = adapter.refresh;
  const mgmt = cred.mgmt;
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (!refresh || !mgmt.refreshToken || !token) return cred;
  const { remainingSec } = readJwtExpiry(token, ctx.now());
  if (remainingSec === null || remainingSec * 1000 > REFRESH_BEFORE_MS) return cred;

  const outcome = await httpRequest(refresh.url(site), {
    fetchImpl: ctx.fetchImpl,
    method: "POST",
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: refresh.body(mgmt.refreshToken),
  });
  const parsed = parseJsonBody(outcome.body);
  const next = outcome.ok ? refresh.parse(parsed) : null;
  if (!next) {
    ctx.logger.warn("auth.refresh", `站点 ${site.id} 令牌刷新失败，需要重新登录`, site.id);
    throw new ApiError(401, "token_expired", "站点令牌已过期，且刷新失败；请重新登录或粘贴新的 cURL", {
      status: outcome.status,
    });
  }
  const expiresAt = readJwtExpiry(next.bearerToken, ctx.now()).expMs;
  await ctx.store.update(site.id, {
    mgmt: {
      bearerToken: next.bearerToken,
      refreshToken: next.refreshToken ?? mgmt.refreshToken,
      ...(expiresAt ? { expiresAt } : {}),
    },
  });
  ctx.logger.info("auth.refresh", `站点 ${site.id} 已刷新 Bearer 令牌`, site.id);
  return {
    kind: "mgmt",
    mgmt: {
      ...mgmt,
      bearerToken: next.bearerToken,
      refreshToken: next.refreshToken ?? mgmt.refreshToken,
      ...(expiresAt ? { expiresAt } : {}),
    },
  };
}

/** Read the adapter's self/balance endpoint; also the dryRun probe. */
export async function fetchSelf(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  const adapter = adapterFor(site.siteType);
  const outcome = await httpRequest(adapter.selfUrl(site), {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: adapter.headers(site, cred),
  });
  return { outcome, json: parseJsonBody(outcome.body) };
}

export async function getBalance(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  cred = await freshCredential(ctx, site, cred);
  const { outcome, json } = await fetchSelf(ctx, site, cred);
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
  const outcome = await httpRequest(adapter.tokensUrl(site), {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: adapter.headers(site, cred),
  });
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
  const outcome = await httpRequest(adapter.tokenKeyUrl(site, tokenId), {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: adapter.headers(site, cred),
  });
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
  const { outcome } = await fetchSelf(ctx, site, cred);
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
  const outcome = await httpRequest(adapter.checkinUrl(site), {
    fetchImpl: ctx.fetchImpl,
    method: "POST",
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: { ...adapter.headers(site, cred), "Content-Type": "application/json" },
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
    const outcome = await httpRequest(adapter.statusUrl(site), {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: adapter.headers(site, cred),
    });
    const json = parseJsonBody(outcome.body);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      throw new ApiError(502, "browser_confirm_failed", diag ?? `确认失败：HTTP ${outcome.status}`, {
        status: outcome.status,
      });
    }
    const confirmed = adapter.checkedInToday(json, today);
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
