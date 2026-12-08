import type { Paths } from "../shared/paths.ts";
import type {
  AuthFlag,
  AuthState,
  CheckinMode,
  DeployTarget,
  ImportReport,
  MgmtCredential,
  Proto,
  Site,
  SiteCheckinState,
  SiteCredential,
  SiteType,
  SiteView,
  TokenExpiryView,
  VaultData,
} from "../shared/types.ts";
import { readJwtExpiry } from "../shared/jwt.ts";
import { adapterFor, isAdapterMissing } from "./adapters/index.ts";
import { readJson, updateJson, writeJsonAtomic } from "../shared/json.ts";
import { splitProxy } from "../shared/proxy.ts";
import { Vault } from "../shared/vault.ts";
import { dayKey } from "../shared/time.ts";
import {
  AUTH_FLAG_SET,
  DEPLOY_TARGET_SET,
  ID_RE,
  PROTO_SET,
  isPlainObject,
  normalizeCheckinMode,
  normalizeOrigin,
  validateSiteId,
} from "../shared/validate.ts";
import { Logger } from "../shared/log.ts";
import type { AuthCredential } from "./checkin.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

export interface StoreDeps {
  paths: Paths;
  vault: Vault;
  logger: Logger;
  now: () => number;
}

interface SitesFile {
  sites: Site[];
}

interface CheckinsFile {
  sites: Record<string, SiteCheckinState>;
}

export const REMOTE_ID_MAP: Record<string, string> = {
  "codex-relay": "codexrelay",
};

export class SiteStore {
  constructor(private readonly deps: StoreDeps) {}

  async list(): Promise<Site[]> {
    const file = await readJson<SitesFile>(this.deps.paths.sites, { sites: [] });
    const raw = Array.isArray(file.sites) ? file.sites : [];
    let changed = false;
    const sites = raw
      .filter((s) => s && typeof s === "object")
      .map((s) => {
        const mode = normalizeCheckinMode(s.checkinMode);
        const authStatus = AUTH_FLAG_SET.has(String(s.authStatus)) ? s.authStatus : undefined;
        if (mode !== s.checkinMode || authStatus !== s.authStatus) {
          changed = true;
          const next: Site = { ...s, checkinMode: mode as CheckinMode };
          if (authStatus) next.authStatus = authStatus as AuthFlag;
          else delete next.authStatus;
          return next;
        }
        return s;
      });
    if (changed) await writeJsonAtomic(this.deps.paths.sites, { sites });
    return sites;
  }

  async get(id: string): Promise<Site | null> {
    return (await this.list()).find((s) => s.id === id) ?? null;
  }

  async require(id: string): Promise<Site> {
    const site = await this.get(id);
    if (!site) throw new ApiError(404, "site_not_found", `站点 ${id} 不存在`);
    return site;
  }

  async create(input: unknown): Promise<SiteView> {
    const body = isPlainObject(input) ? input : {};
    if (!this.deps.vault) throw new ApiError(500, "vault_missing", "凭据库未初始化");

    const site = await this.normalizeNew(body);
    const deployTarget = body.deployTarget;
    if (!deployTarget) {
      throw new ApiError(400, "deploy_target_required", "deployTarget 必须由用户选择，禁止默认 both");
    }
    if (deployTarget === "both" && body.confirmMultiIp !== true) {
      throw new ApiError(
        409,
        "multi_ip_confirm_required",
        "本地 IP 与美国远端 IP 同时使用同一站点 Key，可能触发多 IP 滥用封号。请确认后再创建。",
      );
    }
    if (site.checkinMode === "http_auto") {
      throw new ApiError(
        409,
        "dry_run_required",
        "启用 http_auto 前必须先保存站点并完成一次当日 dryRun 成功；请先用 manual_link 创建并测试。",
      );
    }

    const sites = await this.list();
    if (sites.some((s) => s.id === site.id)) {
      throw new ApiError(409, "site_exists", `站点 id ${site.id} 已存在`);
    }
    if (sites.some((s) => s.remoteId === site.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${site.remoteId} 已被占用`);
    }

    const apiKey = stringValue(body.apiKey);
    const mgmt = mgmtFromBody(body);
    if (apiKey || mgmt) {
      await this.deps.vault.update((data) => {
        const cred = data.sites[site.id] ?? {};
        if (apiKey) cred.apiKey = apiKey;
        if (mgmt) cred.mgmt = { ...mgmt, updatedAt: new Date(this.deps.now()).toISOString() };
        cred.updatedAt = new Date(this.deps.now()).toISOString();
        data.sites[site.id] = cred;
        return data;
      });
    }

    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: [...file.sites, site],
    }));
    this.deps.logger.info("site.create", `新增站点 ${site.id}`, site.id);
    return this.view(site, { apiKey, mgmt });
  }

  async update(id: string, input: unknown): Promise<SiteView> {
    const body = isPlainObject(input) ? input : {};
    const existing = await this.require(id);
    const patch = { ...body, id };
    const next = await this.normalizeNew(patch, existing);

    if (next.checkinMode === "http_auto" && existing.checkinMode !== "http_auto") {
      const state = await this.checkinState(id);
      const rec = state.days?.[dayKey(this.deps.now())];
      // Only a verified same-day dryRun unlocks HTTP sign-in. A manual punch or
      // a browser-assist confirmation proves nothing about the HTTP endpoint.
      if (rec?.status !== "dry" && rec?.dryOk !== true) {
        throw new ApiError(409, "dry_run_required", "切换到 http_auto 前必须先完成一次当日 dryRun 成功");
      }
    }
    if (next.deployTarget === "both" && existing.deployTarget !== "both" && body.confirmMultiIp !== true) {
      throw new ApiError(
        409,
        "multi_ip_confirm_required",
        "本地 IP 与美国远端 IP 同时使用同一站点 Key，可能触发多 IP 滥用封号。请确认后再切换。",
      );
    }

    const sites = await this.list();
    if (sites.some((s) => s.id !== id && s.remoteId === next.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${next.remoteId} 已被占用`);
    }

    const credentialPatch = hasCredentialPatch(body);
    let cred = await this.credential(id);
    if (credentialPatch) {
      await this.deps.vault.update((data) => {
        cred = data.sites[id] ?? {};
        if (typeof body.apiKey === "string") {
          const key = body.apiKey.trim();
          if (key) cred.apiKey = key;
          else delete cred.apiKey;
        }
        if (body.clearApiKey === true) delete cred.apiKey;
        const mgmt = mgmtFromBody(body);
        if (mgmt) {
          const merged: MgmtCredential = { ...(cred.mgmt ?? {}) };
          if (mgmt.accessToken !== undefined) merged.accessToken = mgmt.accessToken || undefined;
          if (mgmt.bearerToken !== undefined) merged.bearerToken = mgmt.bearerToken || undefined;
          if (mgmt.refreshToken !== undefined) merged.refreshToken = mgmt.refreshToken || undefined;
          if (mgmt.expiresAt !== undefined) merged.expiresAt = mgmt.expiresAt;
          if (mgmt.cookie !== undefined) merged.cookie = mgmt.cookie || undefined;
          if (mgmt.userId !== undefined) merged.userId = mgmt.userId || undefined;
          merged.updatedAt = new Date(this.deps.now()).toISOString();
          if (merged.accessToken || merged.bearerToken || merged.cookie || merged.userId) cred.mgmt = merged;
          else delete cred.mgmt;
        }
        if (body.clearMgmt === true) delete cred.mgmt;
        cred.updatedAt = new Date(this.deps.now()).toISOString();
        if (cred.apiKey || cred.mgmt) data.sites[id] = cred;
        else delete data.sites[id];
        return data;
      });
      delete next.authStatus;
    }

    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => (s.id === id ? next : s)),
    }));

    this.deps.logger.info("site.update", `更新站点 ${id}`, id);
    return this.view(next, cred);
  }

  async remove(id: string): Promise<void> {
    await this.require(id);
    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.filter((s) => s.id !== id),
    }));
    await this.deps.vault.update((data) => {
      delete data.sites[id];
      return data;
    });
    await updateJson<CheckinsFile>(this.deps.paths.checkins, { sites: {} }, (file) => {
      const sites = { ...file.sites };
      delete sites[id];
      return { sites };
    });
    this.deps.logger.info("site.remove", `删除站点 ${id}`, id);
  }

  async markAuth(id: string, flag: AuthFlag | null): Promise<void> {
    await this.require(id);
    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => {
        if (s.id !== id) return s;
        const next: Site = { ...s };
        if (flag) next.authStatus = flag;
        else delete next.authStatus;
        return next;
      }),
    }));
  }

  async view(site: Site, cred?: SiteCredential): Promise<SiteView> {
    const credentials = cred ?? (await this.credential(site.id));
    const state = await this.checkinState(site.id);
    const today = dayKey(this.deps.now());
    const record = state.days?.[today];
    const status =
      record?.status === "ok"
        ? "ok"
        : record?.status === "manual"
          ? "manual"
          : record?.status === "fail"
            ? "fail"
            : "none";
    const hasMgmt = !!(
      credentials.mgmt?.accessToken ||
      credentials.mgmt?.bearerToken ||
      credentials.mgmt?.cookie
    );
    const hasApiKey = !!credentials.apiKey;
    const token = tokenExpiryView(site, credentials.mgmt, this.deps.now());
    const adapter = adapterFor(site.siteType);
    const bearerAuth = adapter.bearerAuth;
    return {
      ...site,
      hasKey: hasMgmt || hasApiKey,
      hasMgmt,
      hasApiKey,
      authState: authStateOf(site, hasMgmt, hasApiKey, token),
      verify: {
        balance: adapter.verified.balance ? "verified" : "pending",
        checkin: adapter.verified.checkin,
      },
      checkin: {
        today,
        status,
        streak: state.streak ?? 0,
        lastOkDay: state.lastDay ?? null,
        lastFailDay: lastFailDay(state),
        dryRunOkToday: record?.status === "dry" || record?.dryOk === true,
      },
      remoteEligible: false,
      adapterId: site.siteType,
      adapterMissing: isAdapterMissing(site.siteType),
      bearerAuth,
      ...(token ? { token } : {}),
      // Drives the card hint: a stored refresh token (or, for cookie-auth
      // refresh, the session cookie) means the access token is renewed before
      // use, so the page should not nag about expiry. Stays a separate hint from
      // `token.refreshable` because it is also shown without a token present.
      ...(bearerAuth &&
      (credentials.mgmt?.refreshToken || (adapter.refresh?.usesCookie && credentials.mgmt?.cookie))
        ? { hasRefreshToken: true }
        : {}),
    };
  }

  async views(): Promise<SiteView[]> {
    const sites = await this.list();
    const batch = await this.readCredentialBatch();
    return Promise.all(sites.map((site) => this.view(site, batch[site.id])));
  }

  async credential(id: string): Promise<SiteCredential> {
    return this.deps.vault.with((data) => cloneCredential(data.sites[id]));
  }

  async readCredentialBatch(): Promise<Record<string, SiteCredential>> {
    return this.deps.vault.with((data) => JSON.parse(JSON.stringify(data.sites ?? {})));
  }

  /** Read-only vault access; never exposes the vault itself to routes. */
  async readVault<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    return this.deps.vault.with(fn);
  }

  async withMgmt<T>(id: string, fn: (mgmt: MgmtCredential) => T | Promise<T>): Promise<T> {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const mgmt = data.sites[id]?.mgmt;
      if (!mgmt?.accessToken && !mgmt?.cookie) {
        throw new ApiError(409, "mgmt_missing", `站点 ${id} 没有管理凭据；请先登录或粘贴 cURL`);
      }
      return fn(mgmt);
    });
  }

  async withApiKey<T>(id: string, fn: (key: string) => T | Promise<T>): Promise<T> {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const key = data.sites[id]?.apiKey;
      if (!key) throw new ApiError(409, "api_key_missing", `站点 ${id} 没有 API Key；请先获取`);
      return fn(key);
    });
  }

  /** Mgmt first, then API key; used by dryRun/check-in/balance. */
  async withSiteAuth<T>(id: string, fn: (cred: AuthCredential) => T | Promise<T>): Promise<T> {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const cred = credentialOf(data.sites[id]);
      if (!cred) throw new ApiError(409, "credential_missing", `站点 ${id} 没有可用凭据；请先登录或粘贴 cURL`);
      return fn(cred);
    });
  }

  async withKey<T>(id: string, fn: (key: string) => T | Promise<T>): Promise<T> {
    return this.withApiKey(id, fn);
  }

  async hasKey(id: string): Promise<boolean> {
    const cred = await this.credential(id);
    return !!cred.apiKey || !!cred.mgmt?.accessToken || !!cred.mgmt?.cookie;
  }

  async updateVault<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    let result!: T;
    await this.deps.vault.update(async (data) => {
      result = await fn(data);
      return data;
    });
    return result;
  }

  async checkinState(id: string): Promise<SiteCheckinState> {
    const file = await readJson<CheckinsFile>(this.deps.paths.checkins, { sites: {} });
    return file.sites?.[id] ?? { lastDay: null, streak: 0, days: {} };
  }

  async writeCheckinState(id: string, next: SiteCheckinState): Promise<void> {
    await updateJson<CheckinsFile>(this.deps.paths.checkins, { sites: {} }, (file) => {
      const days = Object.fromEntries(
        Object.entries(next.days ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-90),
      );
      return { sites: { ...file.sites, [id]: { ...next, days } } };
    });
  }

  private async normalizeNew(body: Record<string, unknown>, existing?: Site): Promise<Site> {
    const rawId = existing?.id ?? body.id;
    const idIssue = validateSiteId(rawId);
    if (idIssue) throw new ApiError(400, "invalid_id", `id ${idIssue.message}`, idIssue);

    const id = String(rawId);
    const name = cleanName(body.name ?? existing?.name ?? id);
    if (!name) throw new ApiError(400, "invalid_name", "name 不能为空");

    const originRaw = body.origin ?? body.url ?? existing?.origin;
    const normalized = normalizeOrigin(String(originRaw ?? ""));
    if (normalized.issue || !normalized.origin) {
      throw new ApiError(400, "invalid_origin", `origin 无效：${normalized.issue ?? "缺少 origin"}`);
    }

    const baseRaw = body.baseUrl ?? existing?.baseUrl ?? normalized.origin;
    const baseParsed = normalizeOrigin(String(baseRaw));
    if (baseParsed.issue || !baseParsed.origin) {
      throw new ApiError(400, "invalid_base_url", `baseUrl 无效：${baseParsed.issue ?? "缺少 baseUrl"}`);
    }

    const proto = pick<Proto>(body.proto ?? existing?.proto ?? "openai", PROTO_SET, "proto");
    // `siteType` is an open adapter id: any `ID_RE`-valid string is accepted so
    // a template can reference a plugin that is not installed yet (it will be
    // fail-closed until the plugin is registered). Illegal characters still 400.
    const siteType = String(body.siteType ?? existing?.siteType ?? "new-api").trim();
    if (!ID_RE.test(siteType)) {
      throw new ApiError(400, "invalid_siteType", `siteType 取值非法：${siteType}`);
    }
    // Per-site proxy override: keep only `host:port` (credentials go to the
    // vault via the settings route). An explicit empty string clears it.
    const proxyRaw = body.proxyUrl ?? existing?.proxyUrl;
    const proxyUrl =
      proxyRaw === undefined || proxyRaw === null || String(proxyRaw).trim() === ""
        ? undefined
        : splitProxy(String(proxyRaw).trim()).sanitized;

    const checkinMode = normalizeCheckinMode(
      body.checkinMode ?? existing?.checkinMode ?? "manual_link",
    ) as CheckinMode;
    const deployTarget = pick<DeployTarget>(
      body.deployTarget ?? existing?.deployTarget ?? "local_only",
      DEPLOY_TARGET_SET,
      "deployTarget",
    );

    const remoteIdRaw = body.remoteId ?? existing?.remoteId ?? REMOTE_ID_MAP[id] ?? id;
    const remoteId = String(remoteIdRaw);
    if (!ID_RE.test(remoteId)) {
      throw new ApiError(400, "invalid_remote_id", `remoteId 需匹配 ${ID_RE}`);
    }

    const defaultQuotaPerUsd = adapterFor(siteType).defaultQuotaPerUsd ?? 500_000;
    const quotaPerUsd = numberOr(body.quotaPerUsd ?? existing?.quotaPerUsd, defaultQuotaPerUsd);
    if (!(quotaPerUsd > 0)) throw new ApiError(400, "invalid_quota", "quotaPerUsd 必须为正数");

    // The default endpoint belongs to the adapter, not this file: reading it
    // off the sentinel must not throw (only plain property reads are safe there).
    const adapterDefaultPath = (() => {
      try {
        return adapterFor(siteType).defaultCheckinPath;
      } catch {
        return undefined;
      }
    })();
    const checkinPath = sanitizePath(
      body.checkinPath ?? existing?.checkinPath ?? adapterDefaultPath ?? "/api/user/sign_in",
    );
    const checkinPage = sanitizePath(body.checkinPage ?? existing?.checkinPage ?? "/console/personal");
    const userIdRaw = body.userId ?? existing?.userId;
    const userId =
      userIdRaw === undefined || userIdRaw === null || String(userIdRaw).trim() === ""
        ? undefined
        : String(userIdRaw).trim();

    const nowIso = new Date(this.deps.now()).toISOString();
    return {
      id,
      remoteId,
      name,
      origin: normalized.origin,
      baseUrl: baseParsed.origin,
      siteType,
      proto,
      checkinMode,
      deployTarget,
      quotaPerUsd,
      checkinPath,
      checkinPage,
      ...(userId ? { userId } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(existing?.authStatus ? { authStatus: existing.authStatus } : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
  }

  async importTemplate(template: unknown): Promise<ImportReport> {
    if (!isPlainObject(template)) throw new ApiError(400, "invalid_template", "模板必须是 JSON 对象");
    const report: ImportReport = { added: [], skipped: [], ignoredFields: {}, expandedPseudo: [], mapping: { ...REMOTE_ID_MAP } };
    const existing = await this.list();
    const taken = new Set(existing.map((s) => s.id));
    const takenRemote = new Set(existing.map((s) => s.remoteId));

    const rawSites = Array.isArray(template.sites) ? template.sites : [];
    const pseudo = template.no_daily_checkin;
    const candidates: Array<{ raw: unknown; pseudo: boolean }> = rawSites.map((raw) => ({ raw, pseudo: false }));

    if (Array.isArray(pseudo)) {
      for (const entry of pseudo) {
        candidates.push({ raw: entry, pseudo: true });
        report.expandedPseudo.push(String((entry as any)?.id ?? entry));
      }
    } else if (isPlainObject(pseudo)) {
      for (const [id, entry] of Object.entries(pseudo)) {
        candidates.push({ raw: { id, ...(isPlainObject(entry) ? entry : {}) }, pseudo: true });
        report.expandedPseudo.push(id);
      }
    }

    const known = new Set([
      "id", "remoteId", "name", "origin", "url", "baseUrl", "siteType", "proto",
      "checkinMode", "checkinPath", "checkinPage", "deployTarget", "quotaPerUsd",
      "userId", "apiKey", "accessToken", "cookie", "mgmt",
    ]);

    for (const { raw: rawValue, pseudo: isPseudo } of candidates) {
      const raw = isPlainObject(rawValue) ? rawValue : {};
      const id = String(raw.id ?? "").trim();
      if (!ID_RE.test(id)) {
        report.skipped.push(`${id || "(空 id)"}: id 非法`);
        continue;
      }
      if (taken.has(id)) {
        report.skipped.push(`${id}: 已存在，不覆盖`);
        continue;
      }
      const unknown = Object.keys(raw).filter((k) => !known.has(k));
      if (unknown.length) report.ignoredFields[id] = unknown;

      const originRaw = raw.origin ?? raw.url ?? raw.baseUrl;
      if (!originRaw) {
        report.skipped.push(`${id}: 缺少 origin/url，无法导入`);
        continue;
      }
      const origin = normalizeOrigin(String(originRaw));
      if (!origin.origin) {
        report.skipped.push(`${id}: origin 无效 (${origin.issue})`);
        continue;
      }
      const proto = PROTO_SET.has(String(raw.proto)) ? (String(raw.proto) as Proto) : "openai";
      // Preserve any `ID_RE`-valid id, including one whose adapter is not
      // installed: the site imports fail-closed and recovers when the plugin is
      // added, instead of being silently retyped to `new-api`.
      const rawSiteType = String(raw.siteType ?? "").trim();
      const siteType = ID_RE.test(rawSiteType) ? rawSiteType : "new-api";
      const deployTarget: DeployTarget = DEPLOY_TARGET_SET.has(String(raw.deployTarget))
        ? (String(raw.deployTarget) as DeployTarget)
        : "local_only";
      if (deployTarget === "both") {
        report.skipped.push(`${id}: deployTarget=both 须人工确认，导入不自动采用`);
        continue;
      }
      const remoteIdRaw = String(raw.remoteId ?? REMOTE_ID_MAP[id] ?? id);
      if (!ID_RE.test(remoteIdRaw)) {
        report.skipped.push(`${id}: remoteId 非法`);
        continue;
      }
      if (takenRemote.has(remoteIdRaw)) {
        report.skipped.push(`${id}: remoteId ${remoteIdRaw} 已存在，不覆盖`);
        continue;
      }
      let importedMode = isPseudo
        ? "none"
        : (normalizeCheckinMode(raw.checkinMode) as CheckinMode);
      if (importedMode === "http_auto") {
        // The dryRun gate is a safety rule; an import must not silently bypass it.
        importedMode = "manual_link";
        (report.ignoredFields[id] ??= []).push("checkinMode: http_auto 需先当日 dryRun，已导入为 manual_link");
      }
      const nowIso = new Date(this.deps.now()).toISOString();
      const site: Site = {
        id,
        remoteId: remoteIdRaw,
        name: cleanName(raw.name ?? id) || id,
        origin: origin.origin,
        baseUrl: normalizeOrigin(String(raw.baseUrl ?? origin.origin)).origin ?? origin.origin,
        siteType,
        proto,
        checkinMode: importedMode,
        deployTarget,
        quotaPerUsd: numberOr(raw.quotaPerUsd, 500_000),
        checkinPath: sanitizePath(raw.checkinPath ?? "/api/user/sign_in"),
        checkinPage: sanitizePath(raw.checkinPage ?? "/console/personal"),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (typeof raw.userId === "string" && raw.userId.trim()) site.userId = raw.userId.trim();

      const apiKey = stringValue(raw.apiKey);
      const mgmt = mgmtFromBody(raw);
      if (apiKey || mgmt) {
        await this.deps.vault.update((data) => {
          const cred: SiteCredential = {};
          if (apiKey) cred.apiKey = apiKey;
          if (mgmt) cred.mgmt = { ...mgmt, updatedAt: nowIso };
          cred.updatedAt = nowIso;
          data.sites[id] = cred;
          return data;
        });
      }

      await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
        sites: [...file.sites, site],
      }));
      taken.add(id);
      takenRemote.add(remoteIdRaw);
      report.added.push(id);
    }

    this.deps.logger.info(
      "template.import",
      `导入完成：新增 ${report.added.length}，跳过 ${report.skipped.length}`,
    );
    return report;
  }
}

function authStateOf(
  site: Site,
  hasMgmt: boolean,
  hasApiKey: boolean,
  token?: TokenExpiryView,
): AuthState {
  if (site.authStatus === "needs_relogin") return "needs_relogin";
  if (site.authStatus === "apikey_invalid") return "apikey_invalid";
  // An expired Bearer JWT with no verified refresh path is as good as logged out.
  if (token?.expired && !token.refreshable) return "needs_relogin";
  // unauthenticated means "no management login"; an sk- only site is still
  // unauthenticated for balance/token/check-in purposes.
  if (hasMgmt) return "ok";
  void hasApiKey;
  return "unauthenticated";
}

/** A token issued for less than this cannot cover one daily check-in. */
const SHORT_LIVED_SEC = 24 * 60 * 60;
/** A long-lived token inside this window needs a relogin soon. */
const EXPIRING_SOON_SEC = 24 * 60 * 60;

/**
 * Expiry view for Bearer-JWT sites only. `expiresAt` is read from the stored
 * credential (parsed from the JWT at save time) and falls back to parsing the
 * token itself, so a cURL import that only carried the JWT still gets a hint.
 * Never returns or logs the token.
 *
 * `shortLived` keys off the token's *lifetime* (`exp - iat`), not the time
 * left: a 7-day token on its last day is `expiringSoon`, while a 1-hour token
 * is `shortLived` even when freshly issued. Keying off the remaining time
 * labelled every token as unsuitable for http_auto on the day before it
 * expired, which is exactly backwards.
 */
function tokenExpiryView(
  site: Site,
  mgmt: MgmtCredential | undefined,
  nowMs: number,
): TokenExpiryView | undefined {
  const adapter = adapterFor(site.siteType);
  if (!adapter.bearerAuth || !mgmt) return undefined;
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (!token) return undefined;
  const parsed = readJwtExpiry(token, nowMs);
  const expMs = parsed.expMs ?? (Number.isFinite(mgmt.expiresAt) ? Number(mgmt.expiresAt) : null);
  const remainingSec =
    expMs === null ? parsed.remainingSec : Math.round((expMs - nowMs) / 1000);
  const lifetimeSec = parsed.lifetimeSec;
  // A token issued for at most 24h is short-lived *by design*; it is warned
  // about, never marked red on import. `<=` matters: xingchiapi issues exactly
  // 24h tokens, and a strict `<` would make them permanently "expiring soon".
  const shortLived = lifetimeSec !== null ? lifetimeSec <= SHORT_LIVED_SEC : false;
  return {
    expiresAt: expMs === null ? null : new Date(expMs).toISOString(),
    remainingSec,
    expired: remainingSec !== null && remainingSec <= 0,
    shortLived,
    expiringSoon:
      !shortLived && remainingSec !== null && remainingSec > 0 && remainingSec < EXPIRING_SOON_SEC,
    // "Refreshable" = the adapter has a refresh path this credential can use.
    // A cookie-authenticated refresh (New-API session forks) needs no refresh
    // token; without this, an expired access token was wrongly `needs_relogin`.
    refreshable: !!(
      adapter.refresh &&
      (mgmt.refreshToken || (adapter.refresh.usesCookie && mgmt.cookie))
    ),
  };
}

function mgmtFromBody(body: Record<string, unknown>): MgmtCredential | null {
  const source = isPlainObject(body.mgmt) ? body.mgmt : body;
  const accessToken = stringValue(source.accessToken);
  const bearerToken = stringValue(source.bearerToken);
  const refreshToken = stringValue(source.refreshToken);
  const cookie = stringValue(source.cookie);
  const userId = stringValue(source.userId) || stringValue(body.userId);
  const expiresAt = Number(source.expiresAt);
  if (!accessToken && !bearerToken && !refreshToken && !cookie && !userId) return null;
  return {
    ...(accessToken ? { accessToken } : {}),
    ...(bearerToken ? { bearerToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt } : {}),
    ...(cookie ? { cookie } : {}),
    ...(userId ? { userId } : {}),
  };
}

function hasCredentialPatch(body: Record<string, unknown>): boolean {
  return (
    typeof body.apiKey === "string" ||
    body.clearApiKey === true ||
    body.clearMgmt === true ||
    isPlainObject(body.mgmt) ||
    body.accessToken !== undefined ||
    body.bearerToken !== undefined ||
    body.refreshToken !== undefined ||
    body.cookie !== undefined
  );
}

function cloneCredential(cred: SiteCredential | undefined): SiteCredential {
  return JSON.parse(JSON.stringify(cred ?? {}));
}

function credentialOf(entry: SiteCredential | undefined): AuthCredential | null {
  if (!entry) return null;
  if (entry.mgmt?.accessToken || entry.mgmt?.bearerToken || entry.mgmt?.cookie) {
    return { kind: "mgmt", mgmt: entry.mgmt };
  }
  if (entry.apiKey) return { kind: "apiKey", key: entry.apiKey };
  return null;
}

function lastFailDay(state: SiteCheckinState): string | null {
  const days = Object.entries(state.days ?? {})
    .filter(([, rec]) => rec.status === "fail")
    .map(([day]) => day)
    .sort();
  return days.at(-1) ?? null;
}

function pick<T extends string>(value: unknown, allowed: Set<string>, field: string): T {
  const v = String(value ?? "");
  if (!allowed.has(v)) throw new ApiError(400, `invalid_${field}`, `${field} 取值非法：${v}`);
  return v as T;
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function cleanName(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
}

function sanitizePath(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || raw.includes("..")) {
    return "/";
  }
  return raw.slice(0, 200);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
