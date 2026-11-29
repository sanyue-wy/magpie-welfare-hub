import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, access } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  Site,
  SiteView,
  Settings,
  VaultData,
} from "../shared/types.ts";
import { ensureDir, readJson } from "../shared/json.ts";
import { Logger } from "../shared/log.ts";
import { currentWindowsUser, resolveDataDir, pathsFor, type Paths } from "../shared/paths.ts";
import { redact } from "../shared/redact.ts";
import { Vault, aclAlreadyHardened, hardenDataDir, markAclDone } from "../shared/vault.ts";
import { readSettings, saveSettings } from "../shared/settings.ts";
import { dayKey } from "../shared/time.ts";
import { isLoopbackHost, isPlainObject, parseHttpUrl } from "../shared/validate.ts";
import { ApiError, SiteStore } from "./store.ts";
import {
  type CheckinContext,
  dryRunSite,
  getBalance,
  getTokens,
  httpCheckin,
  manualPunch,
  startupCatchup,
} from "./checkin.ts";
import { balanceFor } from "./balance.ts";
import { getHealth, healthView, listModels, probeSite, readHealth } from "./probe.ts";
import { MagpieCli, type CliRunner } from "./magpie.ts";
import { removeRemote, syncSite, type TunnelHandle } from "./remote.ts";
import { detectBun } from "./env.ts";

const PAGE_NONCE_TTL_MS = 60_000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface AppOptions {
  dataDir?: string;
  port?: number;
  hostname?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  magpieRunner?: CliRunner;
  openTunnel?: (settings: Settings) => Promise<TunnelHandle>;
  hardenAcl?: boolean;
  startCatchup?: boolean;
}

export interface WelfareApp {
  server: any;
  token: string;
  port: number;
  paths: Paths;
  ctx: CheckinContext;
  store: SiteStore;
  logger: Logger;
  close(): Promise<void>;
  runCatchup(): Promise<{ skipped: boolean; checked: number; ok: number; failed: number }>;
}

interface BalancesSnapshot {
  sites: Record<string, { days: Record<string, { startUsd: number; lastUsd: number; at: string }> }>;
}

export async function createApp(opts: AppOptions = {}): Promise<WelfareApp> {
  const dataDir = opts.dataDir ?? resolveDataDir();
  const paths = pathsFor(dataDir);
  await ensureDir(dataDir);
  const pageRoot = await findPageDir();
  const logger = new Logger(paths.logs);
  const now = opts.now ?? Date.now;

  if (opts.hardenAcl !== false) {
    if (!(await aclAlreadyHardened(paths.aclMarker))) {
      const warning = await hardenDataDir(dataDir, currentWindowsUser());
      if (warning) logger.warn("security.acl", warning);
      else await markAclDone(paths.aclMarker).catch(() => {});
    }
  }

  const vault = new Vault(paths.vault, paths.vaultBak);
  const token = await ensureUiToken(vault, logger);

  const store = new SiteStore({ paths, vault, logger, now });
  const settings = await readSettings(paths.settings);
  const fetchImpl = opts.fetchImpl ?? fetch;

  const ctx: CheckinContext = { paths, store, logger, now, fetchImpl, settings };

  const magpie = new MagpieCli({
    logger,
    timeoutMs: settings.cliTimeoutMs,
    runner: opts.magpieRunner,
  });

  const port = opts.port ?? 0;
  const hostname = opts.hostname ?? "127.0.0.1";

  // The page shell is public (loopback + Host/Origin checked), so it must never
  // carry the long-lived master token. It gets a 60s one-time nonce and trades
  // it for a short-lived session token via POST /api/session.
  const pageNonces = new Map<string, number>();
  const sessionTokens = new Map<string, number>();

  function prune(map: Map<string, number>, at: number, limit: number): void {
    for (const [key, expiresAt] of map) if (expiresAt <= at) map.delete(key);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function issueNonce(): string {
    const at = now();
    prune(pageNonces, at, 256);
    const nonce = randomBytes(32).toString("base64url");
    pageNonces.set(nonce, at + PAGE_NONCE_TTL_MS);
    return nonce;
  }

  function issueSession(): { token: string; expiresAt: number } {
    const at = now();
    prune(sessionTokens, at, 128);
    const session = randomBytes(32).toString("base64url");
    const expiresAt = at + SESSION_TTL_MS;
    sessionTokens.set(session, expiresAt);
    return { token: session, expiresAt };
  }

  function isAuthorized(request: Request): boolean {
    const supplied = request.headers.get("x-plugin-token") ?? "";
    if (!supplied) return false;
    if (tokensEqual(supplied, token)) return true;
    const expiresAt = sessionTokens.get(supplied);
    if (!expiresAt) return false;
    if (expiresAt <= now()) {
      sessionTokens.delete(supplied);
      return false;
    }
    return true;
  }

  const handler = async (request: Request): Promise<Response> => {
    try {
      return await route(request);
    } catch (err: any) {
      if (err instanceof ApiError) return jsonError(err.status, err.code, err.message, err.detail);
      logger.error("http.unhandled", redact(err?.stack ?? err?.message ?? String(err)));
      return jsonError(500, "internal_error", "服务内部错误，详见日志");
    }
  };

  const server = (globalThis as any).Bun.serve({
    hostname,
    port,
    fetch: handler,
    error: (err: unknown) => {
      logger.error("http.fatal", redact(String((err as any)?.message ?? err)));
      return jsonError(500, "internal_error", "服务内部错误");
    },
  });
  const actualPort = Number(server.port ?? port);
  logger.info("service.start", `Welfare Hub Service 监听 127.0.0.1:${actualPort}`);

  const app: WelfareApp = {
    server,
    token,
    port: actualPort,
    paths,
    ctx,
    store,
    logger,
    async close() {
      try {
        server.stop(true);
      } catch {}
      await logger.flush();
    },
    runCatchup: () => startupCatchup(ctx),
  };

  if (opts.startCatchup !== false) {
    setTimeout(() => {
      app.runCatchup().catch((err) => logger.error("checkin.catchup", redact(String(err?.message ?? err))));
    }, 50).unref?.();
  }

  // ---- helpers bound to this app -----------------------------------------

  async function settingsNow(): Promise<Settings> {
    return readSettings(paths.settings);
  }

  async function refreshCtxSettings(): Promise<void> {
    ctx.settings = await settingsNow();
  }

  async function decorate(
    site: Site,
    hasKeyOverride?: boolean,
    cache?: { health: Record<string, any>; balances: BalancesSnapshot },
  ): Promise<SiteView> {
    const hasKey = hasKeyOverride ?? (await store.hasKey(site.id));
    const view = await store.view(site, hasKey);
    const healthMap = cache?.health ?? (await readHealth(paths));
    view.health = healthView(healthMap[site.id], now());
    const balances = cache?.balances ?? (await readJson<BalancesSnapshot>(paths.balances, { sites: {} }));
    const day = dayKey(now());
    const snap = balances.sites?.[site.id]?.days?.[day];
    if (snap) {
      view.balance = {
        ok: true,
        quota: 0,
        usedQuota: 0,
        remainingUsd: snap.lastUsd,
        usedUsd: 0,
        todayChangeUsd: round6(snap.lastUsd - snap.startUsd),
        fetchedAt: snap.at,
      };
    }
    return view;
  }

  async function decorateAll(sites: Site[]): Promise<SiteView[]> {
    // One vault decryption and one read of health/balances for the whole list.
    const [keyIds, health, balances] = await Promise.all([
      store.readVault((d) => Object.keys(d.siteKeys)),
      readHealth(paths),
      readJson<BalancesSnapshot>(paths.balances, { sites: {} }),
    ]);
    const keySet = new Set(keyIds);
    const cache = { health, balances };
    return Promise.all(sites.map((s) => decorate(s, keySet.has(s.id), cache)));
  }

  function isRemoteEligible(view: SiteView): boolean {
    return (
      (view.deployTarget === "remote_only" || view.deployTarget === "both") &&
      !!view.health?.healthy &&
      (view.health?.models?.length ?? 0) > 0
    );
  }

  // ---- router ------------------------------------------------------------

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = baseHeaders();

    if (!hostAllowed(request.headers.get("host"))) {
      return jsonError(403, "host_not_allowed", "Host 必须是 127.0.0.1 / localhost / ::1", undefined, headers);
    }
    if (!originAllowed(request.headers.get("origin"), request)) {
      return jsonError(403, "origin_not_allowed", "只接受同源、Origin: null 或不带 Origin 的请求", undefined, headers);
    }

    // Static shell + assets
    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      const html = await renderAppHtml(pageRoot, issueNonce());
      return new Response(html, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": cspFor(actualPort, url),
        },
      });
    }
    if (request.method === "GET" && path === "/assets/app.js") {
      return await asset("app.js", "text/javascript; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/assets/app.css") {
      return await asset("app.css", "text/css; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/favicon.ico") {
      return new Response(null, { status: 204, headers });
    }

    if (!path.startsWith("/api/")) {
      return jsonError(404, "not_found", "Not found", undefined, headers);
    }

    // magpie web frames are opaque (Origin: null), so preflighted JSON/custom
    // header requests need CORS on the API routes only. Never add CORS to the
    // HTML shell: that would let a sandboxed page read the nonce.
    Object.assign(headers, corsHeaders(request.headers.get("origin")));
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (path === "/api/health" && request.method === "GET") {
      return jsonResponse({ ok: true, app: "magpie-welfare-hub", version: "0.1.0", protocol: 1 }, headers);
    }

    // One-time nonce -> short-lived session token. The HTML shell only ever
    // carries the 60s nonce, never the long-lived master token.
    if (path === "/api/session" && request.method === "POST") {
      const body = await readBody(request);
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const expiresAt = nonce ? pageNonces.get(nonce) : undefined;
      if (!nonce || expiresAt === undefined || expiresAt <= now()) {
        if (nonce) pageNonces.delete(nonce);
        return jsonError(401, "invalid_nonce", "页面 nonce 无效或已过期，请刷新页面", undefined, headers);
      }
      pageNonces.delete(nonce);
      const session = issueSession();
      return jsonResponse(
        { token: session.token, expiresAt: new Date(session.expiresAt).toISOString() },
        headers,
      );
    }

    if (!isAuthorized(request)) {
      return jsonError(401, "unauthorized", "缺少或错误的 X-Plugin-Token", undefined, headers);
    }

    const parts = path.split("/").filter(Boolean); // ["api", ...]
    const method = request.method.toUpperCase();

    if (path === "/api/overview" && method === "GET") {
      const sites = await decorateAll(await store.list());
      const today = dayKey(now());
      const counts = {
        sites: sites.length,
        healthy: sites.filter((s) => s.health?.healthy).length,
        remoteEligible: sites.filter(isRemoteEligible).length,
        checkedToday: sites.filter((s) => s.checkin?.status === "ok").length,
        failedToday: sites.filter((s) => s.checkin?.status === "fail").length,
        autoSites: sites.filter((s) => s.checkinMode === "http_auto").length,
      };
      return jsonResponse(
        { today, counts, sites, logs: logger.recent(15) },
        headers,
      );
    }

    if (path === "/api/sites" && method === "GET") {
      const sites = await decorateAll(await store.list());
      return jsonResponse({ sites }, headers);
    }

    if (path === "/api/sites" && method === "POST") {
      const body = await readBody(request);
      const view = await store.create(body);
      const decorated = await decorate(view);
      return jsonResponse({ site: decorated }, headers, 201);
    }

    if (parts[1] === "sites" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const site = await store.get(id);
      if (!site && parts[3] !== undefined) {
        return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
      }
      const sub = parts[3];
      const body = method === "GET" || method === "DELETE" ? {} : await readBody(request);

      if (sub === undefined && method === "PATCH") {
        const view = await store.update(id, body);
        return jsonResponse({ site: await decorate(view) }, headers);
      }
      if (sub === undefined && method === "DELETE") {
        await store.remove(id);
        return jsonResponse({ ok: true }, headers);
      }
      if (sub === "checkin" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const dryRun = body.dryRun !== false; // default true
        if (!dryRun && site.checkinMode === "none") {
          return jsonError(409, "checkin_disabled", "该站点 checkinMode=none，不执行 HTTP 签到");
        }
        const result = dryRun
          ? await dryRunSite(ctx, site)
          : await httpCheckin(ctx, site, "manual", noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "manual-checkin" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const result = await manualPunch(ctx, site, noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "balance" && method === "GET") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const balance = await store.withKey(id, (key) => balanceFor(ctx, site, key));
        return jsonResponse({ balance }, headers);
      }
      if (sub === "tokens" && method === "GET") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const tokens = await store.withKey(id, (key) => getTokens(ctx, site, key));
        return jsonResponse({ tokens }, headers);
      }
      if (sub === "models" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const models = await store.withKey(id, (key) => listModels(ctx, site, key));
        return jsonResponse({ models, health: await getHealth(ctx, id) }, headers);
      }
      if (sub === "probe" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        if (body.confirm !== true) {
          return jsonError(409, "probe_confirm_required", "最小 Token 探活会消耗少量额度，必须显式 confirm=true", undefined, headers);
        }
        const model = typeof body.model === "string" ? body.model : undefined;
        const result = await store.withKey(id, (key) => probeSite(ctx, site, key, model));
        return jsonResponse({ result, health: await getHealth(ctx, id) }, headers);
      }
    }

    if (path === "/api/import/template" && method === "POST") {
      const body = await readBody(request);
      let template: unknown = body.template;
      if (template === undefined && typeof body.path === "string") {
        const target = resolve(dataDir, body.path);
        if (!target.startsWith(resolve(dataDir) + sep)) {
          return jsonError(400, "path_not_allowed", "只允许读取数据目录内的模板文件", undefined, headers);
        }
        const raw = await readFile(target, "utf8").catch(() => null);
        if (raw === null) return jsonError(404, "template_missing", "模板文件不存在", undefined, headers);
        try {
          template = JSON.parse(raw);
        } catch {
          return jsonError(400, "template_invalid", "模板不是合法 JSON", undefined, headers);
        }
      }
      const report = await store.importTemplate(template);
      return jsonResponse({ report }, headers);
    }

    if (path === "/api/settings" && method === "GET") {
      const hasRemoteToken = await store.readVault((d) => !!d.remoteToken);
      return jsonResponse({ settings: await settingsNow(), hasRemoteToken }, headers);
    }
    if (path === "/api/settings" && method === "PUT") {
      const body = await readBody(request);
      const next = await saveSettings(paths.settings, body.settings ?? body);
      ctx.settings = next;
      if (typeof body.remoteToken === "string" && body.remoteToken.trim()) {
        const tokenValue = body.remoteToken.trim();
        await store.updateVault((data) => {
          data.remoteToken = tokenValue;
        });
      } else if (body.clearRemoteToken === true) {
        await store.updateVault((data) => {
          delete data.remoteToken;
        });
      }
      logger.info("settings.update", "设置已更新");
      const hasRemoteToken = await store.readVault((d) => !!d.remoteToken);
      return jsonResponse({ settings: next, hasRemoteToken }, headers);
    }

    if (path === "/api/magpie/providers" && method === "GET") {
      const list = await magpie.providers();
      const own = new Set((await store.list()).map((s) => s.id));
      return jsonResponse(
        {
          ...list,
          providers: list.providers.map((p) => ({ ...p, managed: own.has(p.id) })),
        },
        headers,
      );
    }

    if (parts[1] === "magpie" && parts[2] === "sites" && parts[3]) {
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      const action = parts[4];
      if (action === "add" && method === "POST") {
        const live = await magpie.providers();
        if (live.providers.some((p) => p.id === site.id)) {
          return jsonError(409, "magpie_exists", `本机 Magpie 已存在 Provider ${site.id}`, undefined, headers);
        }
        const health = await getHealth(ctx, id);
        let models = health.models?.length ? health.models : [];
        await store.withKey(id, async (key) => {
          if (!models.length) models = await listModels(ctx, site, key);
          await magpie.add(site, key, models);
        });
        logger.info("magpie.add", `站点 ${id} 已加入本机 Magpie`, id);
        return jsonResponse({ ok: true, id }, headers);
      }
      if (action === undefined && method === "DELETE") {
        const live = await magpie.providers();
        if (!live.providers.some((p) => p.id === site.id)) {
          return jsonError(404, "magpie_not_found", `本机 Magpie 没有 Provider ${site.id}`, undefined, headers);
        }
        await magpie.remove(site.id);
        logger.info("magpie.remove", `站点 ${id} 已从本机 Magpie 移除`, id);
        return jsonResponse({ ok: true, id }, headers);
      }
    }

    if (parts[1] === "remote" && parts[2] === "sync" && parts[3] && method === "POST") {
      await refreshCtxSettings();
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      if (site.deployTarget !== "remote_only" && site.deployTarget !== "both") {
        return jsonError(409, "remote_not_allowed", "该站点 deployTarget 不含远端，未推送", undefined, headers);
      }
      const target = parseHttpUrl(site.baseUrl, { requireHttps: true });
      if (target.issue || !target.url) {
        return jsonError(400, "remote_base_url_invalid", `远端推送要求 https 公网地址：${target.issue}`, undefined, headers);
      }
      const health = await getHealth(ctx, id);
      if (!health.healthy) {
        return jsonError(409, "remote_unhealthy", "最近 24 小时没有成功的模型列表/探活记录，或已标记归零，未推送", undefined, headers);
      }
      const models = health.models ?? [];
      if (!models.length) {
        return jsonError(409, "remote_no_models", "没有模型列表，未推送", undefined, headers);
      }
      const creds = await store.readVault((d: VaultData) => ({
        key: d.siteKeys[id] ?? "",
        token: d.remoteToken ?? "",
      }));
      if (!creds.token) return jsonError(400, "remote_token_missing", "未配置 X-Welfare-Token", undefined, headers);
      if (!creds.key) return jsonError(400, "missing_key", `站点 ${id} 未保存 API Key`, undefined, headers);
      const result = await syncSite(
        { logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel },
        site,
        creds.key,
        models,
        creds.token,
      );
      return jsonResponse({ result }, headers);
    }

    if (parts[1] === "remote" && parts[2] === "sites" && parts[3] && method === "DELETE") {
      await refreshCtxSettings();
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      const tokenValue = await store.readVault((d) => d.remoteToken ?? "");
      if (!tokenValue) return jsonError(400, "remote_token_missing", "未配置 X-Welfare-Token", undefined, headers);
      const result = await removeRemote(
        { logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel },
        site.remoteId,
        tokenValue,
      );
      return jsonResponse({ result }, headers);
    }

    if (path === "/api/logs" && method === "GET") {
      const raw = Number(url.searchParams.get("limit") ?? 100);
      const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.floor(raw))) : 100;
      return jsonResponse({ logs: logger.recent(limit) }, headers);
    }

    if (path === "/api/env" && method === "GET") {
      return jsonResponse(
        {
          dataDir,
          platform: process.platform,
          bun: process.versions.bun ?? null,
          node: process.versions.node ?? null,
          detectedBun: await detectBun(),
          magpieVersion: "0.1.5085",
          plugin: { name: "magpie-welfare-hub", version: "0.1.0" },
        },
        headers,
      );
    }

    return jsonError(404, "not_found", `未知接口 ${method} ${path}`, undefined, headers);
  }

  async function asset(name: string, type: string, headers: Record<string, string>): Promise<Response> {
    const file = join(pageRoot, name);
    try {
      const data = await readFile(file);
      return new Response(data, { status: 200, headers: { ...headers, "Content-Type": type } });
    } catch {
      return jsonError(404, "asset_missing", `${name} 缺失`, undefined, headers);
    }
  }

  return app;
}

function noteOf(body: Record<string, unknown>): string | undefined {
  return typeof body.note === "string" ? body.note.slice(0, 500) : undefined;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

async function ensureUiToken(vault: Vault, logger: Logger): Promise<string> {
  let token = "";
  await vault.with(async (data) => {
    if (!data.uiToken || data.uiToken.length < 24) {
      data.uiToken = randomBytes(32).toString("base64url");
      await vault.write(data);
      logger.info("service.token", "已生成新的 Service 令牌");
    }
    token = data.uiToken;
  });
  return token;
}

function baseHeaders(): Record<string, string> {
  return {
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Plugin-Token",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function jsonResponse(data: unknown, headers: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

function jsonError(
  status: number,
  code: string,
  message: string,
  detail?: unknown,
  headers: Record<string, string> = baseHeaders(),
): Response {
  return jsonResponse({ error: { code, message, ...(detail !== undefined ? { detail } : {}) } }, headers, status);
}

function hostAllowed(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function originAllowed(origin: string | null, request: Request): boolean {
  if (!origin || origin === "null") return true;
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:") return false;
    const reqUrl = new URL(request.url);
    if (o.origin === reqUrl.origin) return true;
    // magpie web proxies the service from its own loopback origin
    // (e.g. http://127.0.0.1:45200). Any loopback origin is a local UI; remote
    // origins still fail. Host validation separately blocks DNS rebinding.
    return isLoopbackHost(o.hostname);
  } catch {
    return false;
  }
}

function tokensEqual(supplied: string, expected: string): boolean {
  if (!supplied || !expected) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    // still do a comparison to avoid a trivial length oracle
    timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
    return false;
  }
  return timingSafeEqual(a, b);
}

function cspFor(port: number, url: URL): string {
  const allowed = new Set<string>([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const uiOrigin = url.searchParams.get("uiOrigin");
  if (uiOrigin) {
    try {
      const u = new URL(uiOrigin);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.pathname === "/" && !u.username && !u.password && !u.search && !u.hash) {
        allowed.add(u.origin);
      }
    } catch {}
  }
  const list = ["'self'", ...allowed].join(" ");
  return [
    `default-src ${list}`,
    `script-src ${list}`,
    `style-src ${list}`,
    `img-src 'self' data:`,
    `connect-src ${list}`,
    `form-action 'none'`,
    `base-uri 'none'`,
    `object-src 'none'`,
  ].join("; ");
}

async function renderAppHtml(pageRoot: string, nonce: string): Promise<string> {
  const file = join(pageRoot, "app.html");
  const raw = await readFile(file, "utf8");
  return raw.replaceAll("__PLUGIN_NONCE__", escapeHtml(nonce));
}

function escapeHtml(s: string): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c] ?? c);
}

/** Works from src/service/app.ts (dev), dist/plugin.js (built) and a folder mount. */
async function findPageDir(): Promise<string> {
  const candidates = [
    join(import.meta.dir, "..", "page"),
    join(import.meta.dir, "..", "..", "page"),
    join(process.cwd(), "page"),
  ];
  for (const dir of candidates) {
    try {
      await access(join(dir, "app.html"));
      return dir;
    } catch {}
  }
  return candidates[0];
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > 256 * 1024) throw new ApiError(413, "body_too_large", "请求体过大");
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) throw new Error("not object");
    return parsed;
  } catch {
    throw new ApiError(400, "body_invalid", "请求体必须是 JSON 对象");
  }
}
