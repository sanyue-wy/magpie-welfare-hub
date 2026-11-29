import type { Paths } from "../shared/paths.ts";
import type {
  CheckinMode,
  DeployTarget,
  ImportReport,
  Proto,
  Site,
  SiteCheckinState,
  SiteType,
  SiteView,
  VaultData,
} from "../shared/types.ts";
import { readJson, updateJson } from "../shared/json.ts";
import { Vault } from "../shared/vault.ts";
import { dayKey } from "../shared/time.ts";
import {
  CHECKIN_MODE_SET,
  DEPLOY_TARGET_SET,
  ID_RE,
  PROTO_SET,
  SITE_TYPE_SET,
  isPlainObject,
  normalizeOrigin,
  validateSiteId,
} from "../shared/validate.ts";
import { Logger } from "../shared/log.ts";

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
    return Array.isArray(file.sites) ? file.sites : [];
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
        "本地 IP 与美国远端 IP 同时使用同一公益站 Key，可能触发多 IP 滥用封号。请确认后再创建。",
      );
    }
    if (site.checkinMode === "http_auto") {
      throw new ApiError(
        409,
        "dry_run_required",
        "启用 http_auto 前必须先保存站点并完成一次当日 dryRun 成功；请先用 manual_only 创建并测试。",
      );
    }

    const sites = await this.list();
    if (sites.some((s) => s.id === site.id)) {
      throw new ApiError(409, "site_exists", `站点 id ${site.id} 已存在`);
    }
    if (sites.some((s) => s.remoteId === site.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${site.remoteId} 已被占用`);
    }

    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (apiKey) {
      await this.deps.vault.with(async (data) => {
        data.siteKeys[site.id] = apiKey;
        await this.deps.vault.write(data);
      });
    }

    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: [...file.sites, site],
    }));
    this.deps.logger.info("site.create", `新增站点 ${site.id}`, site.id);
    return this.view(site, apiKey.length > 0);
  }

  async update(id: string, input: unknown): Promise<SiteView> {
    const body = isPlainObject(input) ? input : {};
    const existing = await this.require(id);
    const patch = { ...body, id };
    const next = await this.normalizeNew(patch, existing);

    if (next.checkinMode === "http_auto" && existing.checkinMode !== "http_auto") {
      const state = await this.checkinState(id);
      if (state.days?.[dayKey(this.deps.now())]?.status !== "dry") {
        throw new ApiError(409, "dry_run_required", "切换到 http_auto 前必须先完成一次当日 dryRun 成功");
      }
    }
    if (next.deployTarget === "both" && existing.deployTarget !== "both" && body.confirmMultiIp !== true) {
      throw new ApiError(
        409,
        "multi_ip_confirm_required",
        "本地 IP 与美国远端 IP 同时使用同一公益站 Key，可能触发多 IP 滥用封号。请确认后再切换。",
      );
    }

    const sites = await this.list();
    if (sites.some((s) => s.id !== id && s.remoteId === next.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${next.remoteId} 已被占用`);
    }
    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => (s.id === id ? next : s)),
    }));

    let hasKey = false;
    await this.deps.vault.with(async (data) => {
      if (typeof body.apiKey === "string") {
        if (body.apiKey.trim()) data.siteKeys[id] = body.apiKey.trim();
        else delete data.siteKeys[id];
        await this.deps.vault.write(data);
      }
      hasKey = !!data.siteKeys[id];
    });

    this.deps.logger.info("site.update", `更新站点 ${id}`, id);
    return this.view(next, hasKey);
  }

  async remove(id: string): Promise<void> {
    await this.require(id);
    await updateJson<SitesFile>(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.filter((s) => s.id !== id),
    }));
    await this.deps.vault.with(async (data) => {
      if (data.siteKeys[id]) {
        delete data.siteKeys[id];
        await this.deps.vault.write(data);
      }
    });
    await updateJson<CheckinsFile>(this.deps.paths.checkins, { sites: {} }, (file) => {
      const sites = { ...file.sites };
      delete sites[id];
      return { sites };
    });
    this.deps.logger.info("site.remove", `删除站点 ${id}`, id);
  }

  async view(site: Site, hasKey: boolean): Promise<SiteView> {
    const state = await this.checkinState(site.id);
    const today = dayKey(this.deps.now());
    const record = state.days?.[today];
    return {
      ...site,
      hasKey,
      checkin: {
        today,
        status: record?.status === "ok" ? "ok" : record?.status === "fail" ? "fail" : "none",
        streak: state.streak ?? 0,
        lastOkDay: state.lastDay ?? null,
        lastFailDay: lastFailDay(state),
        dryRunOkToday: record?.status === "dry",
      },
    };
  }

  async views(): Promise<SiteView[]> {
    const sites = await this.list();
    return Promise.all(
      sites.map(async (site) => {
        const hasKey = await this.hasKey(site.id);
        return this.view(site, hasKey);
      }),
    );
  }

  async withKey<T>(id: string, fn: (key: string) => T | Promise<T>): Promise<T> {
    await this.require(id);
    // Scope: one decryption for this operation; released after fn returns.
    return this.deps.vault.with(async (data) => {
      const key = data.siteKeys[id] ?? "";
      if (!key) throw new ApiError(400, "missing_key", `站点 ${id} 未保存 API Key`);
      return fn(key);
    });
  }

  async hasKey(id: string): Promise<boolean> {
    return this.deps.vault.with((data) => !!data.siteKeys[id]);
  }

  async readVault<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    return this.deps.vault.with(fn);
  }

  /** One decrypt, mutate in memory, one encrypt. Never retains the data. */
  async updateVault<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    return this.deps.vault.with(async (data) => {
      const result = await fn(data);
      await this.deps.vault.write(data);
      return result;
    });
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
    const siteType = pick<SiteType>(
      body.siteType ?? existing?.siteType ?? "new-api",
      SITE_TYPE_SET,
      "siteType",
    );
    const checkinMode = pick<CheckinMode>(
      body.checkinMode ?? existing?.checkinMode ?? "manual_only",
      CHECKIN_MODE_SET,
      "checkinMode",
    );
    const deployTarget = pick<DeployTarget>(
      body.deployTarget ?? existing?.deployTarget ?? "local_only",
      DEPLOY_TARGET_SET,
      "deployTarget",
    );

    const remoteIdRaw =
      body.remoteId ?? existing?.remoteId ?? REMOTE_ID_MAP[id] ?? id;
    const remoteId = String(remoteIdRaw);
    if (!ID_RE.test(remoteId)) {
      throw new ApiError(400, "invalid_remote_id", `remoteId 需匹配 ${ID_RE}`);
    }

    const quotaPerUsd = numberOr(body.quotaPerUsd ?? existing?.quotaPerUsd, 500_000);
    if (!(quotaPerUsd > 0)) throw new ApiError(400, "invalid_quota", "quotaPerUsd 必须为正数");

    const checkinPath = sanitizePath(body.checkinPath ?? existing?.checkinPath ?? "/api/user/sign_in");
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
      ...(userId ? { userId } : {}),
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
      for (const [key, entry] of Object.entries(pseudo)) {
        const value = isPlainObject(entry) ? { id: key, ...entry } : { id: key };
        candidates.push({ raw: value, pseudo: true });
        report.expandedPseudo.push(key);
      }
    } else if (pseudo !== undefined) {
      report.ignoredFields["no_daily_checkin"] = ["应为数组或对象"];
    }

    const allowed = new Set([
      "id", "remoteId", "name", "origin", "url", "baseUrl", "siteType", "proto",
      "checkinMode", "deployTarget", "quotaPerUsd", "checkinPath", "userId", "apiKey", "confirmMultiIp",
    ]);

    for (const { raw, pseudo: isPseudo } of candidates) {
      if (!isPlainObject(raw)) {
        report.skipped.push(String(raw));
        continue;
      }
      const id = String(raw.id ?? "").trim();
      if (!ID_RE.test(id)) {
        report.skipped.push(`${id || "(no id)"}: id 非法`);
        continue;
      }
      if (taken.has(id)) {
        report.skipped.push(`${id}: 已存在，不覆盖`);
        continue;
      }
      const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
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
      const siteType = SITE_TYPE_SET.has(String(raw.siteType))
        ? (String(raw.siteType) as SiteType)
        : "new-api";
      const deployTarget: DeployTarget = DEPLOY_TARGET_SET.has(String(raw.deployTarget))
        ? (String(raw.deployTarget) as DeployTarget)
        : "local_only";
      if (deployTarget === "both") {
        report.skipped.push(`${id}: deployTarget=both 需人格化确认，导入不自动采用`);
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
      let importedMode: CheckinMode = isPseudo
        ? "none"
        : CHECKIN_MODE_SET.has(String(raw.checkinMode))
          ? (String(raw.checkinMode) as CheckinMode)
          : "manual_only";
      if (importedMode === "http_auto") {
        // The dryRun gate is a safety rule; an import must not silently bypass it.
        importedMode = "manual_only";
        (report.ignoredFields[id] ??= []).push("checkinMode: http_auto 需先当日 dryRun，已导入为 manual_only");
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
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (typeof raw.userId === "string" && raw.userId.trim()) site.userId = raw.userId.trim();

      const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
      if (apiKey) {
        await this.deps.vault.with(async (data) => {
          data.siteKeys[id] = apiKey;
          await this.deps.vault.write(data);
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

function cleanName(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
}

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sanitizePath(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "/api/user/sign_in";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("://")) return "/api/user/sign_in";
  return raw.slice(0, 200);
}
