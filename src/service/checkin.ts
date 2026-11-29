import type { Paths } from "../shared/paths.ts";
import type { Site, SiteCheckinState } from "../shared/types.ts";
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

export interface CheckinResult {
  ok: boolean;
  siteId: string;
  day: string;
  status: "ok" | "fail" | "dry";
  streak: number;
  dryRun: boolean;
  idempotent: boolean;
  message: string;
  httpStatus?: number;
}

export function authHeaders(site: Site, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (site.userId) headers["New-Api-User"] = site.userId;
  return headers;
}

export async function fetchSelf(ctx: CheckinContext, site: Site, key: string) {
  const url = `${site.origin}/api/user/self`;
  const outcome = await httpRequest(url, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: authHeaders(site, key),
  });
  return { outcome, json: parseJsonBody(outcome.body) };
}

export async function getBalance(ctx: CheckinContext, site: Site, key: string) {
  const { outcome, json } = await fetchSelf(ctx, site, key);
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "balance_failed", diag ?? `余额接口返回 ${outcome.status}`);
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
  };
}

export async function getTokens(ctx: CheckinContext, site: Site, key: string) {
  const outcome = await httpRequest(`${site.origin}/api/token/?p=1&size=100`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: authHeaders(site, key),
  });
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) throw new ApiError(502, "tokens_failed", diag ?? `Token 接口返回 ${outcome.status}`);
  const parsed = parseJsonBody(outcome.body);
  const data = extractData(parsed);
  const items = Array.isArray(data) ? data : Array.isArray((data as any)?.items) ? (data as any).items : [];
  return items.map((item: any) => {
    const rawKey = String(item?.key ?? "");
    return {
      id: item?.id,
      name: String(item?.name ?? ""),
      maskedKey: rawKey ? maskForDisplay(rawKey) : "",
      remainQuota: nullableNumber(item?.remain_quota),
      usedQuota: nullableNumber(item?.used_quota),
      unlimited: item?.unlimited_quota === true,
      // The full key is never returned to the page or written to the ledger.
    };
  });
}

export async function dryRunSite(ctx: CheckinContext, site: Site): Promise<CheckinResult> {
  return ctx.store.withKey(site.id, (key) => dryRunWithKey(ctx, site, key));
}

/** Batch callers decrypt once and pass the key in. */
export async function dryRunWithKey(ctx: CheckinContext, site: Site, key: string): Promise<CheckinResult> {
  {
    const { outcome } = await fetchSelf(ctx, site, key);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      await record(ctx, site, today, "fail", "dryrun", diag ?? `HTTP ${outcome.status}`, true);
      return {
        ok: false, siteId: site.id, day: today, status: "fail", streak: (await ctx.store.checkinState(site.id)).streak,
        dryRun: true, idempotent: false, message: diag ?? `dryRun 失败：HTTP ${outcome.status}`, httpStatus: outcome.status,
      };
    }
    const state = await record(ctx, site, today, "dry", "dryrun", undefined, true);
    return {
      ok: true, siteId: site.id, day: today, status: "dry", streak: state.streak,
      dryRun: true, idempotent: false, message: "dryRun 成功（仅请求 /api/user/self，未调用签到接口）",
      httpStatus: outcome.status,
    };
  }
}

export async function httpCheckin(
  ctx: CheckinContext,
  site: Site,
  source: "auto" | "manual" | "cli",
  note?: string,
): Promise<CheckinResult> {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (before.days?.[today]?.status === "ok") {
    return {
      ok: true, siteId: site.id, day: today, status: "ok", streak: before.streak,
      dryRun: false, idempotent: true, message: "今日已签到，幂等跳过",
    };
  }
  return ctx.store.withKey(site.id, (key) => httpCheckinWithKey(ctx, site, key, source, note));
}

/** Batch callers decrypt once and pass the key in, avoiding a second DPAPI call. */
export async function httpCheckinWithKey(
  ctx: CheckinContext,
  site: Site,
  key: string,
  source: "auto" | "manual" | "cli",
  note?: string,
): Promise<CheckinResult> {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (before.days?.[today]?.status === "ok") {
    return {
      ok: true, siteId: site.id, day: today, status: "ok", streak: before.streak,
      dryRun: false, idempotent: true, message: "今日已签到，幂等跳过",
    };
  }

  {
    const url = `${site.origin}${site.checkinPath ?? "/api/user/sign_in"}`;
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      method: "POST",
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: { ...authHeaders(site, key), "Content-Type": "application/json" },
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
}

/** Manual punch-in: no network, UTC+8 idempotent, gap > 1 day resets streak to 1. */
export async function manualPunch(ctx: CheckinContext, site: Site, note?: string): Promise<CheckinResult> {
  const today = dayKey(ctx.now());
  const state = await ctx.store.checkinState(site.id);
  const existing = state.days?.[today];
  if (existing?.status === "ok") {
    return {
      ok: true, siteId: site.id, day: today, status: "ok", streak: state.streak,
      dryRun: false, idempotent: true, message: "今日已打卡，幂等",
    };
  }
  const next = await record(ctx, site, today, "ok", "manual", note, false);
  ctx.logger.info("checkin.manual", `站点 ${site.id} 人工打卡`, site.id);
  return {
    ok: true, siteId: site.id, day: today, status: "ok", streak: next.streak,
    dryRun: false, idempotent: false, message: "人工打卡成功",
  };
}

async function record(
  ctx: CheckinContext,
  site: Site,
  today: string,
  status: "ok" | "fail" | "dry",
  source: "auto" | "manual" | "cli" | "dryrun",
  note: string | undefined,
  preserveStreak: boolean,
): Promise<SiteCheckinState> {
  const current = await ctx.store.checkinState(site.id);
  const days = { ...current.days };
  const prev = days[today];
  if (prev?.status === "ok" && status !== "ok") {
    return current;
  }
  const at = new Date(ctx.now()).toISOString();
  if (status === "dry" && prev?.status === "ok") return current;

  let streak = current.streak;
  let lastDay = current.lastDay;
  if (status === "ok") {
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
  };
  const next = { lastDay, streak, days };
  await ctx.store.writeCheckinState(site.id, next);
  return next;
}

/**
 * Startup catch-up. Acquires the shared lock; skips when another host/CLI owns
 * it. Sites that already failed today are not retried automatically.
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
    const targets = sites.filter((s) => s.checkinMode === "http_auto");
    if (!targets.length) return { skipped: false, checked: 0, ok: 0, failed: 0 };
    const today = dayKey(ctx.now());
    // One vault decryption for the whole batch; the copy dies with this scope.
    const keys = await ctx.store.readVault((d) => ({ ...d.siteKeys }));
    try {
      for (const site of targets) {
        try {
          const state = await ctx.store.checkinState(site.id);
          const rec = state.days?.[today];
          if (rec?.status === "ok") continue;
          if (rec?.status === "fail") {
            ctx.logger.info("checkin.catchup", `站点 ${site.id} 今日已失败，自动补签不重试`, site.id);
            continue;
          }
          const key = keys[site.id];
          if (!key) {
            ctx.logger.warn("checkin.catchup", `站点 ${site.id} 无 Key，跳过`, site.id);
            continue;
          }
          checked++;
          const result = await httpCheckinWithKey(ctx, site, key, "auto");
          if (result.ok) ok++;
          else failed++;
        } catch (err: any) {
          failed++;
          ctx.logger.error("checkin.catchup", `站点 ${site.id} 补签异常：${redact(err?.message ?? err)}`, site.id);
        }
      }
    } finally {
      for (const k of Object.keys(keys)) delete (keys as any)[k];
    }
    return { skipped: false, checked, ok, failed };
  } finally {
    await lock.release();
  }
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
