import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, access, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type {
  CatalogFile,
  Site,
  SiteCredential,
  SiteDraftField,
  SiteView,
  Settings,
  VaultData,
} from "../shared/types.ts";
import { ensureDir, readJson } from "../shared/json.ts";
import { Logger } from "../shared/log.ts";
import { currentWindowsUser, resolveDataDir, pathsFor, refreshLockPath, type Paths } from "../shared/paths.ts";
import { redact } from "../shared/redact.ts";
import { Vault, aclAlreadyHardened, hardenDataDir, markAclDone } from "../shared/vault.ts";
import { readSettings, saveSettings } from "../shared/settings.ts";
import { dayKey } from "../shared/time.ts";
import { ID_RE, isLoopbackHost, isPlainObject, parseHttpUrl } from "../shared/validate.ts";
import { ApiError, SiteStore } from "./store.ts";
import {
  type CheckinContext,
  confirmBrowserCheckin,
  dryRunSite,
  getTokenKey,
  getTokens,
  httpCheckin,
  manualPunch,
  startupCatchup,
} from "./checkin.ts";
import { balanceFor } from "./balance.ts";
import {
  assertApiKeyFound,
  catalogView,
  fetchModels,
  getCatalog,
  isRemoteEligible,
  readCatalog,
} from "./catalog.ts";
import { MagpieCli, type CliRunner } from "./magpie.ts";
import { removeRemote, syncSite, type TunnelHandle } from "./remote.ts";
import { detectBun } from "./env.ts";
import { parseCurlOrFetch } from "./curl.ts";
import { discoverSite } from "./discover.ts";
import { SessionStore, type SessionReason } from "./session-store.ts";
import { isAdapterMissing, isBearerSite } from "./adapters/index.ts";
import { captureHintsFor, genericCaptureHints } from "./capture-hints.ts";
import { DraftStore, type DraftInput } from "./draft-store.ts";
import { buildProxyUrl } from "../shared/proxy.ts";
import { readJwtExpiry } from "../shared/jwt.ts";
import {
  assertExtensionOrigin,
  cookieHeaderFor,
  extensionTokenCount,
  issueExtensionToken,
  localStorageCredential,
  newPairingCode,
  normalizeCapture,
  revokeExtensionTokens,
  touchExtensionToken,
  verifyExtensionToken,
} from "./extension.ts";
import {
  browserStatus,
  captureCredentials,
  closeLoginBrowser,
  launchAssist,
  launchLogin,
  openExternal,
} from "./browser_login.ts";

const PAGE_NONCE_TTL_MS = 60_000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The `/api/extension/*` routes that authenticate with the extension token.
 * The rest of that prefix (pair-code/status/revoke/pin) belongs to the page and
 * must keep the normal page-token auth.
 */
const EXTENSION_TOKEN_PATHS = new Set([
  "/api/extension/pair",
  "/api/extension/sites",
  "/api/extension/capture",
  "/api/extension/capture-hints",
]);
/** Wrong pairing-code guesses before the in-memory code is discarded. */
const MAX_PAIR_TRIES = 8;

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
  const startupWarnings: string[] = [];

  if (opts.hardenAcl !== false) {
    if (!(await aclAlreadyHardened(paths.aclMarker))) {
      const warning = await hardenDataDir(dataDir, currentWindowsUser());
      if (warning) logger.warn("security.acl", warning);
      else await markAclDone(paths.aclMarker).catch(() => {});
    }
  }

  const vault = new Vault(paths.vault, paths.vaultBak, { v1BackupPath: paths.vaultV1Bak });
  const token = await ensureUiToken(vault, logger);

  const store = new SiteStore({ paths, vault, logger, now });
  const draftStore = new DraftStore({ paths, vault });
  const settings = await readSettings(paths.settings);
  const fetchImpl = opts.fetchImpl ?? fetch;

  const ctx: CheckinContext = { paths, store, logger, now, fetchImpl, settings };

  const migration = vault.migrationReport;
  if (migration?.migrated) {
    logger.warn(
      "vault.migrate",
      `凭据库已从 v${migration.fromVersion} 迁移到 v2：管理凭据 ${migration.mgmtSites.length} 个，API Key ${migration.apiKeySites.length} 个；原密文备份在 vault.v1.bak`,
    );
    for (const warning of migration.warnings) logger.warn("vault.migrate", warning);
  }

  // A site that only has a management credential must never be pushed to the
  // remote: the service would otherwise write a management token into a
  // Provider. Warn early, before the user tries to sync.
  const startupViews = await store.views();
  for (const view of startupViews) {
    if (view.deployTarget !== "local_only" && view.hasMgmt && !view.hasApiKey) {
      const warning = `站点 ${view.name || view.id} 只有管理凭据、没有 API Key；已阻止远端同步，请更新 API Key`;
      logger.warn("remote.pollution", warning, view.id);
      startupWarnings.push(warning);
    }
    if (migration?.migrated && migration.mgmtSites.includes(view.id) && view.deployTarget !== "local_only") {
      const warning = `迁移站点 ${view.name || view.id} 的旧凭据已迁入 mgmt 且配置了远端；请去远端核对并清除可能已被旧版推送的管理令牌`;
      logger.warn("vault.migrate.remote", warning, view.id);
      startupWarnings.push(warning);
    }
  }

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
  // Session tokens survive a Service restart: only their sha256 + expiry are
  // persisted to sessions.json (never the plaintext token). Load drops any
  // entries already expired; a missing/corrupt file degrades to an empty set
  // (all sessions invalidated) rather than throwing.
  const sessions = new SessionStore(paths.sessions, { ttlMs: SESSION_TTL_MS, max: 128, now });
  await sessions.load();
  logger.info("session.loaded", `已从磁盘加载 ${sessions.size} 个有效 session`, undefined, {
    count: sessions.size,
  });
  // Pairing code lives only in memory; a restart invalidates an unfinished pair.
  // `tries` caps wrong guesses so a local process cannot brute-force 6 digits.
  let pairing: { code: string; expiresAt: number; tries: number } | null = null;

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

  async function issueSession(): Promise<{ token: string; expiresAt: number }> {
    return await sessions.issue();
  }

  /**
   * Authorise an `X-Plugin-Token`, returning the exact failure reason for
   * logging. The master UI token is checked first and still via the
   * constant-time `tokensEqual`; only then is the token treated as a session
   * (re-hashed and looked up, skipping expired entries).
   */
  function authResult(request: Request): { ok: boolean; reason?: SessionReason } {
    const supplied = request.headers.get("x-plugin-token") ?? "";
    if (supplied && tokensEqual(supplied, token)) return { ok: true };
    const res = sessions.verify(supplied);
    return res.ok ? { ok: true } : { ok: false, reason: res.reason };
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
    // Bun's default is 10s. A capture that waits on the profile lock plus a
    // DPAPI round-trip can exceed it, and a dropped connection surfaces in the
    // page as `Failed to fetch` instead of the real error code.
    idleTimeout: 60,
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

  /** Credential-bearing global proxy URL for a new-origin probe (or ""). */
  async function globalProxyUrl(): Promise<string> {
    const host = (ctx.settings.proxyUrl ?? "").trim();
    if (!host) return "";
    const cred = await store.readVault((d) => d.proxyAuth?.global);
    return buildProxyUrl(host, cred) ?? "";
  }

  /**
   * Split proxy credentials out of a route body into the vault. Accepts a
   * write-only `proxyAuth` (`user:pass`) and `clearProxyAuth`. The URL itself
   * (`host:port`) is persisted by `saveSettings` / `store.create`, never here.
   */
  async function applyProxyAuth(
    target: { global: true } | { siteId: string },
    body: Record<string, unknown>,
  ): Promise<void> {
    const proxyAuth = typeof body.proxyAuth === "string" ? body.proxyAuth.trim() : "";
    const clear = body.clearProxyAuth === true;
    if (!proxyAuth && !clear) return;
    await store.updateVault((data) => {
      const auth = data.proxyAuth ?? {};
      if ("global" in target) {
        if (clear) delete auth.global;
        else auth.global = proxyAuth;
      } else {
        const bySite = auth.bySite ?? {};
        if (clear) delete bySite[target.siteId];
        else bySite[target.siteId] = proxyAuth;
        auth.bySite = bySite;
      }
      data.proxyAuth = auth;
      return data;
    });
  }

  async function decorate(
    site: Site,
    cache?: {
      credentials: Record<string, SiteCredential>;
      catalog: CatalogFile;
      balances: BalancesSnapshot;
      proxyAuth?: Record<string, string>;
    },
  ): Promise<SiteView> {
    const credential = cache?.credentials[site.id] ?? (await store.credential(site.id));
    const view = await store.view(site, credential);
    // Only a per-site proxy credential counts; the global one is not site-scoped.
    const proxyAuth =
      cache?.proxyAuth ?? (await store.readVault((d) => d.proxyAuth?.bySite).catch(() => undefined)) ?? {};
    view.hasProxyAuth = !!proxyAuth[site.id];
    const catalogEntry = cache?.catalog.sites[site.id];
    view.catalog = catalogEntry
      ? catalogView(catalogEntry)
      : await getCatalog(ctx, site.id);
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
    view.remoteEligible = isRemoteEligible(site, {
      hasApiKey: view.hasApiKey,
      catalog: view.catalog,
      balance: view.balance,
    });
    return view;
  }

  async function decorateAll(sites: Site[]): Promise<SiteView[]> {
    // One vault decryption, one catalog read and one balance read for the list.
    const [credentials, catalog, balances, proxyAuth] = await Promise.all([
      store.readCredentialBatch(),
      readCatalog(paths),
      readJson<BalancesSnapshot>(paths.balances, { sites: {} }),
      store.readVault((d) => d.proxyAuth?.bySite).catch(() => undefined),
    ]);
    const cache = { credentials, catalog, balances, proxyAuth: proxyAuth ?? {} };
    return Promise.all(sites.map((s) => decorate(s, cache)));
  }

  /** Mark an upstream 401/403 against whichever credential the call used. */
  async function markAuthFailure(siteId: string, err: unknown): Promise<void> {
    if (!(err instanceof ApiError)) return;
    // Transient upstream trouble (network error, 5xx, or a refresh that could
    // not be completed) must never flag the site as needing a relogin.
    if (err.code === "refresh_transient" || (err.detail as any)?.transient === true) return;
    const upstream = Number((err.detail as any)?.status ?? 0);
    if (upstream !== 401 && upstream !== 403) return;
    const credential = await store.credential(siteId);
    const flag =
      credential.mgmt?.accessToken || credential.mgmt?.bearerToken || credential.mgmt?.cookie
        ? "needs_relogin"
        : "apikey_invalid";
    await store.markAuth(siteId, flag).catch(() => {});
  }

  async function isRemoteReady(site: Site): Promise<{ ok: boolean; code?: string; message?: string; models?: string[] }> {
    if (site.deployTarget !== "remote_only" && site.deployTarget !== "both") {
      return { ok: false, code: "remote_not_allowed", message: "该站点 deployTarget 不含远端，未推送" };
    }
    const target = parseHttpUrl(site.baseUrl, { requireHttps: true, allowPrivate: false });
    if (target.issue || !target.url) {
      return { ok: false, code: "remote_base_url_invalid", message: `远端推送要求 https 公网地址：${target.issue}` };
    }
    if (site.authStatus === "apikey_invalid") {
      return { ok: false, code: "remote_apikey_invalid", message: "API Key 已标记失效，请先重新获取" };
    }
    const credential = await store.credential(site.id);
    if (!credential.apiKey) {
      return { ok: false, code: "api_key_missing", message: `站点 ${site.id} 没有 API Key；请先登录或粘贴 cURL 获取` };
    }
    const catalog = await getCatalog(ctx, site.id);
    if (!catalog.ok || !catalog.models.length) {
      return { ok: false, code: "remote_catalog_missing", message: "没有成功的模型目录记录，未推送" };
    }
    const balances = await readJson<BalancesSnapshot>(paths.balances, { sites: {} });
    const today = dayKey(now());
    const snap = balances.sites?.[site.id]?.days?.[today];
    if (snap && snap.lastUsd <= 0) {
      return { ok: false, code: "remote_balance_zero", message: "站点余额为 0，未推送" };
    }
    return { ok: true, models: catalog.models };
  }

  function remotePollutionWarnings(sites: SiteView[]): string[] {
    return sites
      .filter((s) => s.deployTarget !== "local_only" && s.hasMgmt && !s.hasApiKey)
      .map((s) => `站点 ${s.name || s.id} 只有管理凭据、没有 API Key；远端 Provider 可能被管理令牌污染，请更新 API Key`);
  }

  async function persistBrowserKind(kind: string | null | undefined): Promise<void> {
    if (kind !== "edge" && kind !== "chrome") return;
    const current = await settingsNow();
    if (current.browser.kind !== "auto") return;
    ctx.settings = await saveSettings(paths.settings, { browser: { kind } });
    logger.info("browser.lock", `已锁定首选浏览器：${kind}`);
  }

  // ---- companion extension (X-Extension-Token) ----------------------------

  /**
   * Routes the MV3 extension calls. Authentication is the long-lived token,
   * never the page session; every request must also come from the pinned
   * chrome-extension:// origin. A capture only ever creates a *draft* site:
   * the user still picks deployTarget in the Magpie page, so the "manual
   * deployTarget" red line is preserved.
   */
  async function handleExtension(
    request: Request,
    path: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const origin = request.headers.get("origin") ?? "";
    const method = request.method.toUpperCase();
    const pinned = ctx.settings.extension?.allowedOrigin ?? "";

    if (path === "/api/extension/pair" && method === "POST") {
      if (!pairing || pairing.expiresAt <= now()) {
        return jsonError(401, "pair_code_expired", "配对码不存在或已过期，请在插件页重新生成", undefined, headers);
      }
      let extensionOrigin: string;
      try {
        extensionOrigin = assertExtensionOrigin(origin);
      } catch {
        return jsonError(400, "extension_origin_invalid", "配对请求必须来自 chrome-extension:// 扩展", undefined, headers);
      }
      if (pinned && pinned !== extensionOrigin) {
        // Do not consume the code here: a rejected origin must not be able to
        // burn the user's pairing code.
        return jsonError(403, "extension_origin_mismatch", "该扩展 Origin 与已固定的 Origin 不一致，请在插件页先解除固定", undefined, headers);
      }
      const body = await readBody(request);
      const code = String(body.code ?? "").trim();
      if (!code || code !== pairing.code) {
        pairing.tries += 1;
        if (pairing.tries >= MAX_PAIR_TRIES) pairing = null;
        return jsonError(401, "pair_code_invalid", "配对码不正确", undefined, headers);
      }
      pairing = null;
      if (!pinned) {
        ctx.settings = await saveSettings(paths.settings, { extension: { allowedOrigin: extensionOrigin } });
      }
      const token = await issueExtensionToken(vault, extensionOrigin, new Date(now()).toISOString());
      logger.info("extension.pair", `扩展已配对：${extensionOrigin}`);
      return jsonResponse({ token, origin: extensionOrigin }, headers);
    }

    // Everything below needs a valid token from the pinned origin.
    if (!pinned) {
      return jsonError(403, "extension_not_paired", "尚未配对扩展，请先在插件页生成配对码", undefined, headers);
    }
    const supplied = request.headers.get("x-extension-token") ?? "";
    const auth = await verifyExtensionToken(vault, supplied, origin);
    if (!auth.ok) {
      return jsonError(401, "extension_unauthorized", "扩展令牌无效或已吊销", { reason: auth.reason }, headers);
    }

    if (path === "/api/extension/sites" && method === "GET") {
      const sites = await store.list();
      return jsonResponse(
        { sites: sites.map((s) => ({ id: s.id, name: s.name, origin: s.origin })) },
        headers,
      );
    }

    if (path === "/api/extension/capture-hints" && method === "GET") {
      const raw = new URL(request.url).searchParams.get("origin") ?? "";
      if (!raw) {
        return jsonError(400, "capture_origin_required", "缺少 origin 查询参数", undefined, headers);
      }
      let target: string;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad");
        target = parsed.origin;
      } catch {
        return jsonError(400, "capture_origin_invalid", "origin 查询参数无效", undefined, headers);
      }
      const sites = await store.list();
      const known = sites.find((s) => s.origin === target);
      // Unknown origin: an explicitly empty hint set, so the extension degrades
      // to the narrowed generic fallback rather than guessing at its shape.
      return jsonResponse(known ? captureHintsFor(known) : genericCaptureHints(target), headers);
    }

    if (path === "/api/extension/capture" && method === "POST") {
      const body = await readBody(request);
      const capture = normalizeCapture(body);
      if (!capture.origin) {
        return jsonError(400, "capture_origin_required", "扩展必须提供页面 Origin", undefined, headers);
      }
      let captureOrigin: string;
      try {
        const parsed = new URL(capture.origin);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad");
        captureOrigin = parsed.origin;
      } catch {
        return jsonError(400, "capture_origin_invalid", "页面 Origin 无效", undefined, headers);
      }

      const sites = await store.list();
      const existing = sites.find((s) => s.origin === captureOrigin);
      const cookie = cookieHeaderFor({ origin: captureOrigin } as Site, capture.cookies);
      // Extraction rules: the adapter's declared hints for a known site, the
      // narrowed generic fallback (no bare `token`) otherwise.
      const hints = existing ? captureHintsFor(existing) : genericCaptureHints(captureOrigin);
      const rules = hints.storage.map((s) => ({ area: s.area, path: s.path, as: s.as }));
      const storage = localStorageCredential(capture.localStorage, capture.sessionStorage, rules);

      if (!existing) {
        // Unknown site: only a *pending draft*. Nothing is added to the sites
        // list until the user confirms; credentials are held in the vault.
        const slug = slugFromOrigin(captureOrigin);
        const takenIds = new Set(sites.map((s) => s.id));
        const takenDrafts = new Set((await draftStore.list()).map((d) => d.id));
        const draftId =
          takenIds.has(slug) || takenDrafts.has(slug) ? `${slug}-${randomBytes(2).toString("hex")}` : slug;
        // Type guess. Classic New-API always yields `user.id` -> userId from its
        // adapter hints, so "a cookie but zero storage slots" is precisely the
        // cookie-only fork shape (new-api-session). The user can override it at
        // confirm time via `body.siteType`.
        const hasStorageCred = !!(storage.bearerToken || storage.refreshToken || storage.userId);
        const siteType = storage.bearerToken
          ? "xingchiapi"
          : !hasStorageCred && cookie
            ? "new-api-session"
            : "new-api";
        const fields = buildDraftFields(rules, storage.sources, !!cookie);
        const draft = await draftStore.put({
          id: draftId,
          name: new URL(captureOrigin).hostname,
          origin: captureOrigin,
          siteType,
          createdAt: new Date(now()).toISOString(),
          fields,
          credential: {
            ...(cookie ? { cookie } : {}),
            ...(storage.bearerToken ? { bearerToken: storage.bearerToken } : {}),
            ...(storage.refreshToken ? { refreshToken: storage.refreshToken } : {}),
            ...(storage.userId ? { userId: storage.userId } : {}),
          },
        });
        await touchExtensionToken(vault, supplied, new Date(now()).toISOString());
        logger.info("extension.capture", `扩展采集到未登记站点 ${draftId}，已生成待确认草稿`, draftId);
        return jsonResponse(
          {
            created: true,
            draft,
            captured: {
              cookies: capture.cookies.length,
              hasBearer: !!storage.bearerToken,
              hasRefreshToken: !!storage.refreshToken,
              hasUserId: !!storage.userId,
            },
          },
          headers,
          201,
        );
      }

      // Known site: merge the credential, never invent fields the site type
      // cannot use (a cookie-only New-API site gets no bearerToken).
      const bearerSite = isBearerSite(existing.siteType);
      const patch: Record<string, unknown> = {};
      if (cookie || storage.userId || (bearerSite && (storage.bearerToken || storage.refreshToken))) {
        patch.mgmt = {
          ...(cookie ? { cookie } : {}),
          ...(bearerSite && storage.bearerToken ? { bearerToken: storage.bearerToken } : {}),
          ...(bearerSite && storage.refreshToken ? { refreshToken: storage.refreshToken } : {}),
          ...(storage.userId ? { userId: storage.userId } : {}),
        };
      }
      const view = Object.keys(patch).length
        ? await store.update(existing.id, patch)
        : await store.view(existing);
      await touchExtensionToken(vault, supplied, new Date(now()).toISOString());
      logger.info("extension.capture", `扩展已更新站点 ${existing.id} 的凭据`, existing.id);
      return jsonResponse(
        {
          created: false,
          site: await decorate(view),
          captured: {
            cookies: capture.cookies.length,
            hasBearer: !!storage.bearerToken,
            hasRefreshToken: !!storage.refreshToken,
            hasUserId: !!storage.userId,
          },
        },
        headers,
      );
    }

    return jsonError(404, "not_found", "Not found", undefined, headers);
  }

  // ---- router ------------------------------------------------------------

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = baseHeaders();

    if (!hostAllowed(request.headers.get("host"))) {
      return jsonError(403, "host_not_allowed", "Host 必须是 127.0.0.1 / localhost / ::1", undefined, headers);
    }
    // A companion-extension origin is not pinned until the first pairing, so
    // the generic origin gate cannot judge it yet. Let a well-formed
    // chrome-extension origin reach `/api/extension/*` so the extension gets a
    // precise error (not paired / bad token) instead of a generic 403. This
    // opens no data: the token routes still require the pinned origin plus a
    // valid token, the pairing POST needs the single-use 5-minute code, and
    // the page-only helpers below still demand the page token. Any other
    // origin still fails here.
    const extensionHandshake =
      isExtensionOrigin(request.headers.get("origin")) && path.startsWith("/api/extension/");
    // Read the live settings, not the startup snapshot: pairing pins the
    // extension origin at runtime, and a stale value would 403 the very
    // extension the user just paired.
    if (
      !extensionHandshake &&
      !originAllowed(request.headers.get("origin"), request, ctx.settings.extension?.allowedOrigin ?? "")
    ) {
      logger.warn("auth.rejected", "请求 Origin 不被允许", undefined, {
        stage: "origin",
        reason: "origin_not_allowed",
        origin: sanitizeOrigin(request.headers.get("origin")),
      });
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
    if (request.method === "GET" && path === "/assets/capture-errors.js") {
      return await asset("capture-errors.js", "text/javascript; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/assets/origin-rule.js") {
      return await asset("origin-rule.js", "text/javascript; charset=utf-8", headers);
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
      return jsonResponse({ ok: true, app: "magpie-welfare-hub", version: "3.7.0", protocol: 1 }, headers);
    }

    // One-time nonce -> short-lived session token. The HTML shell only ever
    // carries the 60s nonce, never the long-lived master token.
    if (path === "/api/session" && request.method === "POST") {
      const origin = sanitizeOrigin(request.headers.get("origin"));
      const body = await readBody(request);
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const expiresAt = nonce ? pageNonces.get(nonce) : undefined;
      // Distinguish missing / unknown / expired so the log reason is precise,
      // while the HTTP code stays `invalid_nonce` for page compatibility. The
      // nonce value itself is never logged.
      let nonceReason: "missing_nonce" | "invalid_nonce" | "expired_nonce" | null = null;
      if (!nonce) nonceReason = "missing_nonce";
      else if (expiresAt === undefined) nonceReason = "invalid_nonce";
      else if (expiresAt <= now()) {
        pageNonces.delete(nonce);
        nonceReason = "expired_nonce";
      }
      if (nonceReason) {
        logger.warn("auth.rejected", "页面 nonce 握手失败", undefined, {
          stage: "nonce",
          reason: nonceReason,
          origin,
        });
        return jsonError(401, "invalid_nonce", "页面 nonce 无效或已过期，请刷新页面", undefined, headers);
      }
      pageNonces.delete(nonce);
      const session = await issueSession();
      logger.info("auth.session_issued", "已签发 session 令牌", undefined, { origin });
      return jsonResponse(
        { token: session.token, expiresAt: new Date(session.expiresAt).toISOString() },
        headers,
      );
    }

    // Extension endpoints authenticate with the long-lived extension token
    // instead of the page token, and only from the pinned extension origin.
    // The page-authenticated pairing helpers (pair-code/status/revoke/pin) are
    // deliberately *not* in this set, so they fall through to the page routes.
    if (EXTENSION_TOKEN_PATHS.has(path)) {
      return await handleExtension(request, path, headers);
    }

    const auth = authResult(request);
    if (!auth.ok) {
      logger.warn("auth.rejected", "页面令牌握手失败", undefined, {
        stage: "token",
        reason: auth.reason ?? "unknown_token",
        origin: sanitizeOrigin(request.headers.get("origin")),
      });
      return jsonError(401, "unauthorized", "缺少或错误的 X-Plugin-Token", undefined, headers);
    }

    const parts = path.split("/").filter(Boolean); // ["api", ...]
    const method = request.method.toUpperCase();

    if (path === "/api/overview" && method === "GET") {
      const sites = await decorateAll(await store.list());
      const today = dayKey(now());
      const counts = {
        sites: sites.length,
        remoteEligible: sites.filter((s) => s.remoteEligible).length,
        checkedToday: sites.filter((s) => s.checkin?.status === "ok" || s.checkin?.status === "manual").length,
        failedToday: sites.filter((s) => s.checkin?.status === "fail").length,
        autoSites: sites.filter((s) => s.checkinMode === "http_auto").length,
        browserAssist: sites.filter((s) => s.checkinMode === "browser_assist").length,
        manualLink: sites.filter((s) => s.checkinMode === "manual_link").length,
        none: sites.filter((s) => s.checkinMode === "none").length,
        needsRelogin: sites.filter((s) => s.authState === "needs_relogin").length,
        apiKeyInvalid: sites.filter((s) => s.authState === "apikey_invalid").length,
      };
      return jsonResponse(
        {
          today,
          counts,
          sites,
          warnings: Array.from(new Set([...startupWarnings, ...remotePollutionWarnings(sites)])),
          logs: logger.recent(15),
        },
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

    if (path === "/api/sites/discover" && method === "POST") {
      const body = await readBody(request);
      const url = typeof body.url === "string" ? body.url : "";
      if (!url.trim()) return jsonError(400, "url_required", "请填写站点网址", undefined, headers);
      await refreshCtxSettings();
      const discovery = await discoverSite(
        { fetchImpl, settings: ctx.settings, proxyUrl: await globalProxyUrl() },
        url,
      );
      return jsonResponse({ discovery }, headers);
    }

    if (path === "/api/browser/status" && method === "GET") {
      await refreshCtxSettings();
      return jsonResponse({ browser: await browserStatus(paths, ctx.settings) }, headers);
    }

    // ---- companion extension pairing (page-authenticated) -----------------
    if (path === "/api/extension/pair-code" && method === "POST") {
      const issued = newPairingCode(now());
      pairing = { ...issued, tries: 0 };
      const pinned = ctx.settings.extension?.allowedOrigin ?? "";
      logger.info("extension.pair", "已生成一次性配对码（5 分钟有效）");
      return jsonResponse(
        {
          code: issued.code,
          expiresAt: new Date(issued.expiresAt).toISOString(),
          pinnedOrigin: pinned || null,
          tokenCount: await extensionTokenCount(vault),
        },
        headers,
      );
    }

    if (path === "/api/extension/status" && method === "GET") {
      return jsonResponse(
        {
          pinnedOrigin: ctx.settings.extension?.allowedOrigin || null,
          tokenCount: await extensionTokenCount(vault),
          pairingActive: !!pairing && pairing.expiresAt > now(),
        },
        headers,
      );
    }

    if (path === "/api/extension/revoke" && method === "POST") {
      const removed = await revokeExtensionTokens(vault);
      pairing = null;
      logger.info("extension.revoke", `已吊销 ${removed} 个扩展令牌`);
      return jsonResponse({ ok: true, removed }, headers);
    }

    if (path === "/api/extension/pin" && method === "POST") {
      // Pin without a live extension round-trip: the page supplies the exact
      // chrome-extension:// origin it will accept. Used before first pairing.
      const body = await readBody(request);
      const origin = assertExtensionOrigin(String(body.origin ?? ""));
      ctx.settings = await saveSettings(paths.settings, { extension: { allowedOrigin: origin } });
      logger.info("extension.pin", `已固定扩展 Origin：${origin}`);
      return jsonResponse({ ok: true, pinnedOrigin: origin }, headers);
    }

    if (path === "/api/browser/close" && method === "POST") {
      await closeLoginBrowser(paths);
      return jsonResponse({ ok: true }, headers);
    }

    if (path === "/api/auth/browser/capture" && method === "POST") {
      const body = await readBody(request);
      const siteId = typeof body.siteId === "string" ? body.siteId : "";
      if (!siteId) return jsonError(400, "site_id_required", "请提供 siteId", undefined, headers);
      const site = await store.require(siteId);
      await refreshCtxSettings();
      // Capture only reads + persists the credential and returns quickly: one
      // DPAPI round-trip. Balance and tokens are refreshed by the page with
      // their own requests afterwards, so a slow upstream cannot time out the
      // capture and leave the page stuck.
      const captured = await captureCredentials(paths, site);
      if (!captured.mgmt.cookie && !captured.mgmt.accessToken && !captured.mgmt.userId) {
        // Never overwrite an existing working credential with an empty one.
        return jsonError(
          422,
          "no_credential_captured",
          "未从浏览器捕获到可用的登录凭据；已保留原有凭据",
          { warnings: captured.warnings },
          headers,
        );
      }
      await store.update(siteId, { mgmt: captured.mgmt });
      logger.info("credentials.browser", `站点 ${siteId} 已从浏览器捕获管理凭据`, siteId);
      const fresh = await store.require(siteId);
      return jsonResponse({ warnings: captured.warnings, site: await decorate(fresh) }, headers);
    }

    if (path === "/api/auth/parse-curl" && method === "POST") {
      const body = await readBody(request);
      const siteId = typeof body.siteId === "string" ? body.siteId : "";
      if (!siteId) return jsonError(400, "site_id_required", "请提供 siteId", undefined, headers);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim()) return jsonError(400, "curl_required", "请粘贴 bash / cmd / fetch 形式的请求", undefined, headers);
      const site = await store.require(siteId);
      const parsed = parseCurlOrFetch(text);
      const warnings = [...parsed.warnings];
      // Never write credentials copied from another origin into this site.
      if (parsed.origin && parsed.origin !== site.origin) {
        return jsonError(
          400,
          "curl_origin_mismatch",
          `cURL 的站点 ${parsed.origin} 与当前站点 ${site.origin} 不一致，已拒绝写入`,
          undefined,
          headers,
        );
      }
      const hasMgmt = !!(parsed.accessToken || parsed.cookie || parsed.userId);
      // Only the site's own configured backend decides which field a Bearer
      // token lands in: an imported cURL must never silently retype a site.
      const bearerSite = isBearerSite(site.siteType);
      // A refresh token only means something to a Bearer backend; dropping it
      // for other site types keeps a stray field from being stored as a secret.
      const refreshToken = bearerSite ? parsed.refreshToken : undefined;
      const expiresAt =
        bearerSite && parsed.accessToken
          ? readJwtExpiry(parsed.accessToken, now()).expMs
          : null;
      if (body.apply !== false && (hasMgmt || refreshToken || parsed.apiKey)) {
        await store.update(siteId, {
          ...(hasMgmt || refreshToken
            ? {
                mgmt: {
                  ...(parsed.accessToken
                    ? bearerSite
                      ? { bearerToken: parsed.accessToken }
                      : { accessToken: parsed.accessToken }
                    : {}),
                  ...(refreshToken ? { refreshToken } : {}),
                  ...(expiresAt ? { expiresAt } : {}),
                  ...(parsed.cookie ? { cookie: parsed.cookie } : {}),
                  ...(parsed.userId ? { userId: parsed.userId } : {}),
                },
              }
            : {}),
          ...(parsed.apiKey ? { apiKey: parsed.apiKey } : {}),
        });
        logger.info("credentials.curl", `站点 ${siteId} 已从 cURL 更新凭据`, siteId);
      }
      const fresh = await store.require(siteId);
      return jsonResponse(
        {
          parsed: {
            origin: parsed.origin ?? null,
            hasAccessToken: !!parsed.accessToken,
            hasCookie: !!parsed.cookie,
            userId: parsed.userId ?? null,
            hasApiKey: !!parsed.apiKey,
            hasRefreshToken: !!refreshToken,
            adapterHint: parsed.adapterHint ?? null,
            bearer: bearerSite,
            warnings,
          },
          site: await decorate(fresh),
        },
        headers,
      );
    }

    // ---- pending capture drafts (must precede the /api/sites/:id block) ----
    if (parts[1] === "sites" && parts[2] === "drafts") {
      if (parts[3] === undefined) {
        if (method === "GET") return jsonResponse({ drafts: await draftStore.list() }, headers);
        return jsonError(405, "method_not_allowed", "仅支持 GET /api/sites/drafts", undefined, headers);
      }
      const draftId = decodeURIComponent(parts[3]);
      if (parts[4] === "confirm" && method === "POST") {
        const draft = await draftStore.get(draftId);
        if (!draft) return jsonError(404, "draft_not_found", `草稿 ${draftId} 不存在`, undefined, headers);
        const cred = await draftStore.credential(draftId);
        const body = await readBody(request);
        // The capture-time type is a guess; let the user correct it. Same id
        // rules as `store.create`, but an unregistered id must be rejected here
        // rather than silently becoming a fail-closed site.
        const siteType = typeof body.siteType === "string" && body.siteType.trim() ? body.siteType.trim() : draft.siteType;
        if (!ID_RE.test(siteType) || isAdapterMissing(siteType)) {
          return jsonError(400, "invalid_siteType", `siteType 取值非法或未注册：${siteType}`, undefined, headers);
        }
        const mgmt = {
          ...(cred.cookie ? { cookie: cred.cookie } : {}),
          ...(cred.bearerToken ? { bearerToken: cred.bearerToken } : {}),
          ...(cred.refreshToken ? { refreshToken: cred.refreshToken } : {}),
          ...(cred.userId ? { userId: cred.userId } : {}),
        };
        const created = await store.create({
          id: draft.id,
          name: body.name ?? draft.name,
          origin: draft.origin,
          siteType,
          deployTarget: body.deployTarget ?? "local_only",
          checkinMode: body.checkinMode ?? "manual_link",
          confirmMultiIp: body.confirmMultiIp === true,
          ...(typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {}),
          ...(Object.keys(mgmt).length ? { mgmt } : {}),
        });
        await applyProxyAuth({ siteId: draft.id }, body);
        await draftStore.remove(draft.id);
        logger.info("draft.confirm", `草稿 ${draft.id} 已确认并建站`, draft.id);
        return jsonResponse({ created: true, site: await decorate(created) }, headers, 201);
      }
      if (parts[4] === undefined && method === "DELETE") {
        const removed = await draftStore.remove(draftId);
        if (!removed) return jsonError(404, "draft_not_found", `草稿 ${draftId} 不存在`, undefined, headers);
        return jsonResponse({ removed: true, id: draftId }, headers);
      }
      return jsonError(404, "not_found", "Not found", undefined, headers);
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
        await applyProxyAuth({ siteId: id }, body);
        return jsonResponse({ site: await decorate(view) }, headers);
      }
      if (sub === undefined && method === "DELETE") {
        // Be explicit when the site is already gone: a silent 200 hid stale
        // pages and made "delete does nothing" hard to diagnose.
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        await store.remove(id);
        await store.updateVault((data) => {
          if (data.proxyAuth?.bySite) delete data.proxyAuth.bySite[id];
          return data;
        });
        // Remove the per-site refresh lock alongside the credential so a later
        // reuse of this id cannot inherit a stale lock (best-effort).
        await unlink(refreshLockPath(paths, id)).catch(() => {});
        return jsonResponse({ ok: true, id }, headers);
      }
      if (sub === "checkin" && parts[4] === undefined && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const dryRun = body.dryRun !== false; // default true
        if (dryRun) {
          // A dryRun only reads /api/user/self. It is the prerequisite for
          // switching a manual_link site to http_auto, so it must be allowed
          // before the mode changes.
          if (site.checkinMode === "none") {
            return jsonError(409, "checkin_disabled", "该站点 checkinMode=none，不执行签到", undefined, headers);
          }
          const result = await dryRunSite(ctx, site);
          return jsonResponse({ result, site: await decorate(site) }, headers);
        }
        if (site.checkinMode === "browser_assist") {
          return jsonError(409, "use_checkin_assist", "该站点为浏览器辅助签到；请打开签到页，完成后点确认", undefined, headers);
        }
        if (site.checkinMode === "manual_link") {
          return jsonError(409, "use_manual_checkin", "该站点为手动签到；请打开签到页后点人工打卡", undefined, headers);
        }
        if (site.checkinMode === "none") {
          return jsonError(409, "checkin_disabled", "该站点 checkinMode=none，不执行签到", undefined, headers);
        }
        const result = await httpCheckin(ctx, site, "manual", noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "checkin" && parts[4] === "assist" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        if (site.checkinMode !== "browser_assist") {
          return jsonError(409, "checkin_mode_not_browser", "只有 browser_assist 站点需要浏览器辅助签到", undefined, headers);
        }
        await refreshCtxSettings();
        const launch = await launchAssist(paths, ctx.settings, site.origin + (site.checkinPage ?? "/console/personal"));
        await persistBrowserKind(launch.kind);
        return jsonResponse({ launch }, headers);
      }
      if (sub === "checkin" && parts[4] === "confirm" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const result = await confirmBrowserCheckin(ctx, site, noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "manual-checkin" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const result = await manualPunch(ctx, site, noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "balance" && method === "GET") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        try {
          const balance = await store.withSiteAuth(id, (cred) => balanceFor(ctx, site, cred));
          return jsonResponse({ balance, site: await decorate(site) }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "tokens" && parts[4] === undefined && method === "GET") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        try {
          const tokens = await store.withSiteAuth(id, (cred) => getTokens(ctx, site, cred));
          return jsonResponse({ tokens }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "tokens" && parts[4] && parts[5] === "key" && (method === "GET" || method === "POST")) {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const tokenId = decodeURIComponent(parts[4]);
        try {
          const key = await store.withSiteAuth(id, (cred) => getTokenKey(ctx, site, cred, tokenId));
          let applied = false;
          if (method === "POST" && body.apply === true) {
            await store.update(id, { apiKey: key });
            applied = true;
            logger.info("tokens.key", `站点 ${id} 已将选中的令牌写入 apiKey`, id);
          }
          const fresh = applied ? await store.require(id) : null;
          return jsonResponse(
            { tokenId, key, applied, ...(fresh ? { site: await decorate(fresh) } : {}) },
            headers,
          );
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "models" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        try {
          const result = await store.withApiKey(id, (key) => fetchModels(ctx, site, key));
          if (result.status === 401 || result.status === 403) await store.markAuth(id, "apikey_invalid");
          else if (result.ok && site.authStatus === "apikey_invalid") await store.markAuth(id, null);
          const fresh = await store.require(id);
          return jsonResponse({ result, catalog: await getCatalog(ctx, id), site: await decorate(fresh) }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "browser" && parts[4] === "login" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        await refreshCtxSettings();
        const launch = await launchLogin(paths, ctx.settings, site.origin);
        await persistBrowserKind(launch.kind);
        return jsonResponse({ launch }, headers);
      }
      if (sub === "browser" && parts[4] === "close" && method === "POST") {
        await closeLoginBrowser(paths);
        return jsonResponse({ ok: true }, headers);
      }
      if (sub === "open" && method === "POST") {
        if (!site) return jsonError(404, "site_not_found", `站点 ${id} 不存在`, undefined, headers);
        const target = body.target === "checkin" ? "checkin" : body.target === "site" ? "site" : "";
        if (!target) return jsonError(400, "open_target_invalid", "target 必须是 checkin 或 site", undefined, headers);
        const base = target === "checkin" ? site.origin + (site.checkinPage ?? "/console/personal") : site.origin;
        const checked = parseHttpUrl(base, { requireHttps: true, allowPrivate: false });
        if (checked.issue || !checked.url) {
          return jsonError(400, "open_url_invalid", `链接不可打开：${checked.issue}`, undefined, headers);
        }
        await openExternal(checked.url.toString());
        return jsonResponse({ ok: true, opened: checked.url.toString() }, headers);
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
      const hasProxyAuth = await store.readVault((d) => !!d.proxyAuth?.global);
      return jsonResponse({ settings: await settingsNow(), hasRemoteToken, hasProxyAuth }, headers);
    }
    if (path === "/api/settings" && method === "PUT") {
      const body = await readBody(request);
      const settingsBody = isPlainObject(body.settings) ? body.settings : body;
      const next = await saveSettings(paths.settings, settingsBody);
      ctx.settings = next;
      await applyProxyAuth({ global: true }, settingsBody);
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
      // Read after applyProxyAuth so a freshly-set or cleared credential is reflected.
      const hasProxyAuth = await store.readVault((d) => !!d.proxyAuth?.global);
      return jsonResponse({ settings: next, hasRemoteToken, hasProxyAuth }, headers);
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
        const catalog = await getCatalog(ctx, id);
        let models = catalog.models;
        await store.withApiKey(id, async (key) => {
          if (!models.length) {
            const result = await fetchModels(ctx, site, key);
            models = result.models;
          }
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
      const ready = await isRemoteReady(site);
      if (!ready.ok) {
        const status = ready.code === "remote_base_url_invalid" ? 400 : 409;
        return jsonError(status, ready.code ?? "remote_not_ready", ready.message ?? "远端未就绪", undefined, headers);
      }
      const creds = await store.readVault((d: VaultData) => ({
        key: d.sites[id]?.apiKey ?? "",
        token: d.remoteToken ?? "",
      }));
      if (!creds.token) return jsonError(400, "remote_token_missing", "未配置 X-Welfare-Token", undefined, headers);
      assertApiKeyFound(creds.key, id);
      const result = await syncSite(
        { logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel },
        site,
        creds.key,
        ready.models ?? [],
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
          plugin: { name: "magpie-welfare-hub", version: "3.7.0" },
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
    "Access-Control-Allow-Headers": "Content-Type, X-Plugin-Token, X-Extension-Token",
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

/** Same slug rule the page uses, so a captured site gets a predictable id. */
function slugFromOrigin(origin: string): string {
  let host = "";
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    host = "";
  }
  let s = host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (!s) s = "site";
  if (s.length < 2) s = (s + "site").slice(0, 32);
  if (!/^[a-z0-9]/.test(s)) s = ("s" + s).slice(0, 32);
  return s;
}

/**
 * Per-field provenance for a captured draft: one entry per declared extraction
 * rule (and the cookie), each marked present only when a value was found. Values
 * themselves never leave the vault.
 */
function buildDraftFields(
  rules: Array<{ area: "local" | "session"; path: string; as: string }>,
  sources: Record<string, { area: "local" | "session"; path: string }>,
  hasCookie: boolean,
): SiteDraftField[] {
  const fields: SiteDraftField[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    const key = rule.as;
    const id = `${key}|${rule.area}|${rule.path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const src = sources[key];
    fields.push({
      key,
      sourcePath: `${rule.area}:${rule.path}`,
      present: !!src && src.area === rule.area && src.path === rule.path,
    });
  }
  fields.push({ key: "cookie", sourcePath: "cookie", present: hasCookie });
  return fields;
}

function hostAllowed(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** A syntactically valid chrome-extension origin (the id is pinned at pairing). */
function isExtensionOrigin(origin: string | null): boolean {
  return !!origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}

function originAllowed(origin: string | null, request: Request, extensionOrigin = ""): boolean {
  if (!origin || origin === "null") return true;
  try {
    const o = new URL(origin);
    if (o.protocol === "chrome-extension:" || o.protocol === "moz-extension:") {
      // Only the pinned companion-extension origin may talk to the Service,
      // and only once the user has paired it (allowedOrigin is non-empty).
      return !!extensionOrigin && origin === extensionOrigin;
    }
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

/**
 * Make a request Origin safe to log: drop control characters / CRLF (log
 * injection) and cap the length. An Origin is not a secret, so it is logged
 * verbatim otherwise; a missing header becomes "(none)".
 */
function sanitizeOrigin(origin: string | null): string {
  if (!origin) return "(none)";
  const clean = origin.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
  return clean || "(none)";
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
