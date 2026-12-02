import type { CatalogEntry, CatalogFile, CatalogView, Proto, Site } from "../shared/types.ts";
import type { Paths } from "../shared/paths.ts";
import { readFile } from "node:fs/promises";
import { updateJson, writeJsonAtomic } from "../shared/json.ts";
import { diagnostic, httpRequest, parseJsonBody } from "../shared/http.ts";
import { redact } from "../shared/redact.ts";
import { ApiError } from "./store.ts";
import { proxyForSite, type CheckinContext } from "./checkin.ts";
import type { BalanceSummary } from "../shared/types.ts";

export function catalogHeaders(proto: Proto, key: string): Record<string, string> {
  if (proto === "anthropic") {
    return { "x-api-key": key, "anthropic-version": "2023-06-01", Accept: "application/json" };
  }
  if (proto === "gemini") {
    return { "x-goog-api-key": key, Accept: "application/json" };
  }
  return { Authorization: `Bearer ${key}`, Accept: "application/json" };
}

export function modelsUrl(proto: Proto, baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, "");
  if (proto === "gemini") {
    return base.endsWith("/v1beta") ? [`${base}/models`] : [`${base}/v1beta/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}

export interface ModelsResult {
  ok: boolean;
  models: string[];
  status: number;
  message: string;
}

/** Passive model directory only. This never sends a chat/completion request. */
export async function fetchModels(
  ctx: CheckinContext,
  site: Site,
  key: string,
  opts: { record?: boolean } = {},
): Promise<ModelsResult> {
  const urls = modelsUrl(site.proto, site.baseUrl);
  let lastDiag = "";
  let lastStatus = 0;
  const proxyUrl = await proxyForSite(ctx, site);
  for (const url of urls) {
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: catalogHeaders(site.proto, key),
      proxyUrl,
    });
    lastStatus = outcome.status;
    const diag = diagnostic(outcome);
    if (outcome.ok && !diag) {
      const models = parseModels(parseJsonBody(outcome.body));
      const ok = models.length > 0;
      if (opts.record !== false) {
        await recordCatalog(ctx.paths.catalog, site.id, {
          ok,
          models,
          fetchedAt: new Date(ctx.now()).toISOString(),
          lastStatus: outcome.status,
          lastError: ok ? undefined : "模型列表为空",
        });
      }
      if (ok) ctx.logger.info("catalog.models", `站点 ${site.id} 拉取模型 ${models.length} 个`, site.id);
      return { ok, models, status: outcome.status, message: ok ? "模型目录已更新" : "模型列表为空" };
    }
    lastDiag = diag ?? `HTTP ${outcome.status}`;
    if (outcome.status !== 404) break;
  }
  const message = lastDiag || `HTTP ${lastStatus}`;
  if (opts.record !== false) {
    await recordCatalog(ctx.paths.catalog, site.id, {
      ok: false,
      models: [],
      fetchedAt: new Date(ctx.now()).toISOString(),
      lastStatus,
      lastError: redact(message).slice(0, 300),
    });
  }
  return { ok: false, models: [], status: lastStatus, message: `模型列表失败：${message}` };
}

export async function getCatalog(ctx: CheckinContext, siteId: string): Promise<CatalogView> {
  const file = await readCatalog(ctx.paths);
  return viewOf(file.sites[siteId]);
}

export async function readCatalog(paths: Paths): Promise<CatalogFile> {
  let raw: string;
  try {
    raw = await readFile(paths.catalog, "utf8");
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
    const migrated = await migrateProbes(paths);
    if (migrated) return migrated;
    return { sites: {} };
  }
  if (!raw.trim()) return { sites: {} };
  try {
    const parsed = JSON.parse(raw) as CatalogFile;
    return { sites: { ...(parsed.sites ?? {}) }, migratedFrom: parsed.migratedFrom };
  } catch {
    return { sites: {} };
  }
}

async function migrateProbes(paths: Paths): Promise<CatalogFile | null> {
  let raw: string;
  try {
    raw = await readFile(paths.legacyProbes, "utf8");
  } catch {
    return null;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const sites: Record<string, CatalogEntry> = {};
  for (const [id, entry] of Object.entries<any>(parsed?.sites ?? {})) {
    const models = Array.isArray(entry?.models)
      ? entry.models.map((m: any) => String(m?.id ?? m?.name ?? m)).filter(Boolean).slice(0, 500)
      : [];
    const fetchedAt =
      typeof entry?.lastOkAt === "string"
        ? entry.lastOkAt
        : typeof entry?.fetchedAt === "string"
          ? entry.fetchedAt
          : new Date(0).toISOString();
    sites[id] = {
      ok: models.length > 0,
      models,
      fetchedAt,
      ...(models.length ? {} : { lastError: "由 probes.json 迁移，原文件不含模型列表" }),
    };
  }
  const catalog: CatalogFile = { sites, migratedFrom: "probes.json" };
  await writeJsonAtomic(paths.catalog, catalog);
  return catalog;
}

async function recordCatalog(path: string, siteId: string, entry: CatalogEntry): Promise<void> {
  await updateJson<CatalogFile>(path, { sites: {} }, (file) => ({
    ...file,
    sites: { ...file.sites, [siteId]: entry },
  }));
}

export function catalogView(entry: CatalogEntry | undefined): CatalogView {
  return {
    ok: !!entry?.ok,
    models: Array.isArray(entry?.models) ? entry.models : [],
    fetchedAt: entry?.fetchedAt ?? null,
    lastError: entry?.lastError,
    lastStatus: entry?.lastStatus,
  };
}

function viewOf(entry: CatalogEntry | undefined): CatalogView {
  return catalogView(entry);
}

/**
 * Remote eligibility is independent from check-in: an API key, a successful
 * model catalog, and a non-zero/known-good balance are required. A site still
 * holding only a management credential is never eligible.
 */
export function isRemoteEligible(
  site: Site,
  opts: {
    hasApiKey: boolean;
    catalog?: CatalogView | null;
    balance?: BalanceSummary | null;
  },
): boolean {
  if (site.deployTarget === "local_only") return false;
  if (!opts.hasApiKey) return false;
  if (site.authStatus === "apikey_invalid") return false;
  const catalog = opts.catalog;
  if (!catalog?.ok || !catalog.models?.length) return false;
  if (opts.balance) {
    if (!opts.balance.ok) return false;
    if (opts.balance.remainingUsd <= 0) return false;
  }
  return true;
}

export function assertApiKeyFound(key: string | undefined, siteId: string): string {
  if (!key) throw new ApiError(409, "api_key_missing", `站点 ${siteId} 没有 API Key；请先登录或粘贴 cURL 获取`);
  return key;
}

function parseModels(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as any;
  const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  return arr
    .map((m: any) => String(m?.id ?? m?.name ?? "").replace(/^models\//, ""))
    .filter(Boolean)
    .slice(0, 500);
}
