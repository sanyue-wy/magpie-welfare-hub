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
import { ApiError, SiteStore } from "./store.ts";
import { Logger } from "../shared/log.ts";
import type { Settings } from "../shared/types.ts";

export interface CheckinContext {
  paths: Paths;
  store: SiteStore;
  logger: Logger;
  now: () => number;
  fetchImpl: typeof fetch;
  settings: Settings;
}

export type AuthCredential =
  | { kind: "mgmt"; mgmt: MgmtCredential }
  | { kind: "apiKey"; key: string };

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

export function apiKeyHeaders(site: Site, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (site.userId) headers["New-Api-User"] = site.userId;
  return headers;
}

/** Kept as an alias for tests and older callers. */
export const authHeaders = apiKeyHeaders;

export function mgmtHeaders(site: Site, mgmt: MgmtCredential): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (mgmt.accessToken) headers.Authorization = `Bearer ${mgmt.accessToken}`;
  if (mgmt.cookie) headers.Cookie = mgmt.cookie;
  const userId = mgmt.userId ?? site.userId;
  if (userId) headers["New-Api-User"] = userId;
  return headers;
}

export function credentialHeaders(site: Site, cred: AuthCredential): Record<string, string> {
  return cred.kind === "mgmt" ? mgmtHeaders(site, cred.mgmt) : apiKeyHeaders(site, cred.key);
}

export async function fetchSelf(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  const outcome = await httpRequest(`${site.origin}/api/user/self`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: credentialHeaders(site, cred),
  });
  return { outcome, json: parseJsonBody(outcome.body) };
}

export async function getBalance(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  const { outcome, json } = await fetchSelf(ctx, site, cred);
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "balance_failed", diag ?? `余额接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  const data = extractData(json);
  const quota = numberField(data, "quota");
  const used = numberField(data, "used_quota");
  const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : 500_000;
  return {
    ok: true,
    quota,
    usedQuota: used,
    remainingUsd: quota / perUsd,
    usedUsd: used / perUsd,
    fetchedAt: new Date(ctx.now()).toISOString(),
    source: cred.kind,
  };
}

export async function getTokens(ctx: CheckinContext, site: Site, cred: AuthCredential) {
  const outcome = await httpRequest(`${site.origin}/api/token/?p=1&size=100`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: credentialHeaders(site, cred),
  });
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "tokens_failed", diag ?? `Token 接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  const parsed = parseJsonBody(outcome.body);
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
  const outcome = await httpRequest(`${site.origin}/api/token/${tokenId}`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: credentialHeaders(site, cred),
  });
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "token_key_failed", diag ?? `Token 详情接口返回 ${outcome.status}`, {
      status: outcome.status,
    });
  }
  const data = extractData(parseJsonBody(outcome.body));
  const key = String(data?.key ?? "").trim();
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
  return {
    ok: true, siteId: site.id, day: today, status: "dry", streak: state.streak,
    dryRun: true, idempotent: false,
    message: "dryRun 成功（仅请求 /api/user/self，未调用签到接口）",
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

  const url = `${site.origin}${site.checkinPath ?? "/api/user/sign_in"}`;
  const outcome = await httpRequest(url, {
    fetchImpl: ctx.fetchImpl,
    method: "POST",
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: { ...credentialHeaders(site, cred), "Content-Type": "application/json" },
    body: "{}",
  });
  const diag = diagnostic(outcome);
  const parsed = parseJsonBody(outcome.body);
  const apiFailure = apiSaysFailed(parsed);
  const ok = outcome.ok && !diag && !apiFailure;
  const message = ok
    ? "签到成功"
    : diag ?? (apiFailure ? `站点返回失败：${apiFailure}` : `签到接口返回 HTTP ${outcome.status}`);

  const state = await record(ctx, site, today, ok ? "ok" : "fail", source, ok ? note : message, false);
  if (ok) ctx.logger.info("checkin.ok", `站点 ${site.id} 签到成功（${source}）`, site.id);
  else ctx.logger.warn("checkin.fail", `站点 ${site.id} 签到失败：${message}`, site.id);
  return {
    ok, siteId: site.id, day: today, status: ok ? "ok" : "fail", streak: state.streak,
    dryRun: false, idempotent: false, message, httpStatus: outcome.status,
  };
}

/**
 * Browser-assisted check-in confirmation. No HTTP sign-in call. Reads
 * /api/user/self and looks for an explicit "checked in today" flag; when the
 * site exposes one and it is true the day is recorded as ok, otherwise the
 * user's manual confirmation is recorded as manual.
 */
export async function confirmBrowserCheckin(ctx: CheckinContext, site: Site, note?: string): Promise<CheckinResult> {
  if (site.checkinMode !== "browser_assist") {
    throw new ApiError(409, "checkin_mode_not_browser", `该站点 checkinMode=${site.checkinMode}，不是 browser_assist`);
  }
  return ctx.store.withSiteAuth(site.id, async (cred) => {
    const { outcome, json } = await fetchSelf(ctx, site, cred);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      throw new ApiError(502, "browser_confirm_failed", diag ?? `确认失败：HTTP ${outcome.status}`, {
        status: outcome.status,
      });
    }
    const confirmed = detectSelfCheckin(json, today);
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

/** Read common New-API/one-api checked-in fields without assuming one schema. */
function detectSelfCheckin(parsed: unknown, today: string): boolean {
  const data = extractData(parsed);
  if (!data || typeof data !== "object") return false;
  const obj = data as any;
  const flags = [
    obj.checked_in_today,
    obj.check_in_today,
    obj.is_checked_in,
    obj.today_signed_in,
    obj.sign_in_today,
    obj.checkin?.checked_in_today,
    obj.checkin?.today,
  ];
  if (flags.some((v) => v === true)) return true;
  const dates = [
    obj.checkin_date,
    obj.check_in_date,
    obj.last_checkin_date,
    obj.last_sign_in_date,
    obj.checkin?.date,
  ];
  return dates.some((v) => typeof v === "string" && v.slice(0, 10) === today);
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
      for (const entry of Object.values(creds)) {
        if (entry.mgmt) {
          delete entry.mgmt.accessToken;
          delete entry.mgmt.cookie;
        }
        delete entry.apiKey;
      }
    }
    return { skipped: false, checked, ok, failed };
  } finally {
    await lock.release();
  }
}

export function credentialOf(entry: { mgmt?: MgmtCredential; apiKey?: string } | undefined): AuthCredential | null {
  if (!entry) return null;
  if (entry.mgmt?.accessToken || entry.mgmt?.cookie) return { kind: "mgmt", mgmt: entry.mgmt };
  if (entry.apiKey) return { kind: "apiKey", key: entry.apiKey };
  return null;
}

function extractData(parsed: unknown): any {
  if (parsed && typeof parsed === "object") {
    const obj = parsed as any;
    if (obj.data !== undefined) return obj.data;
    return obj;
  }
  return null;
}

function numberField(data: any, key: string): number {
  const n = Number(data?.[key] ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function nullableNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function apiSaysFailed(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as any;
  if (obj.success === false) return String(obj.message ?? obj.msg ?? "success=false");
  if (obj.ok === false) return String(obj.message ?? obj.msg ?? "ok=false");
  if (typeof obj.code === "number" && obj.code !== 0 && obj.code !== 200 && !obj.data) {
    return String(obj.message ?? obj.msg ?? `code=${obj.code}`);
  }
  return null;
}

function maskForDisplay(raw: string): string {
  if (raw.length <= 8) return raw.slice(0, 2) + "***";
  const prefix = raw.startsWith("sk-") ? raw.slice(0, 5) : raw.slice(0, 3);
  return `${prefix}…${raw.slice(-4)}`;
}
