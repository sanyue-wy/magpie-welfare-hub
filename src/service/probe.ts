import type { Paths } from "../shared/paths.ts";
import type { HealthView, Proto, Site } from "../shared/types.ts";
import { readJson, updateJson } from "../shared/json.ts";
import { DAY_MS, HOUR_MS, isIsoWithin } from "../shared/time.ts";
import { diagnostic, httpRequest, parseJsonBody } from "../shared/http.ts";
import { redact } from "../shared/redact.ts";
import { ApiError } from "./store.ts";
import type { CheckinContext } from "./checkin.ts";

interface HealthFile {
  sites: Record<string, HealthView>;
}
interface ProbesFile {
  sites: Record<string, { times: string[] }>;
}

export function probeHeaders(proto: Proto, key: string): Record<string, string> {
  if (proto === "anthropic") {
    return { "x-api-key": key, "anthropic-version": "2023-06-01", Accept: "application/json" };
  }
  if (proto === "gemini") {
    return { "x-goog-api-key": key, Accept: "application/json" };
  }
  return { Authorization: `Bearer ${key}`, Accept: "application/json" };
}

export async function modelsUrl(proto: Proto, baseUrl: string): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, "");
  if (proto === "gemini") {
    return base.endsWith("/v1beta") ? [`${base}/models`] : [`${base}/v1beta/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}

export async function listModels(
  ctx: CheckinContext,
  site: Site,
  key: string,
  opts: { record?: boolean } = {},
): Promise<string[]> {
  const urls = await modelsUrl(site.proto, site.baseUrl);
  let lastDiag = "";
  let lastStatus = 0;
  for (const url of urls) {
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: probeHeaders(site.proto, key),
    });
    lastStatus = outcome.status;
    const diag = diagnostic(outcome);
    if (outcome.ok && !diag) {
      const models = parseModels(site.proto, parseJsonBody(outcome.body));
      if (opts.record !== false) {
        await recordHealth(ctx.paths.health, site.id, (h) => ({
          ...h,
          healthy: false,
          lastOkAt: new Date(ctx.now()).toISOString(),
          lastAttemptAt: new Date(ctx.now()).toISOString(),
          models,
          lastError: undefined,
        }));
      }
      ctx.logger.info("probe.models", `站点 ${site.id} 拉取模型 ${models.length} 个`, site.id);
      return models;
    }
    lastDiag = diag ?? `HTTP ${outcome.status}`;
    if (outcome.status !== 404) break;
  }
  if (opts.record !== false) {
    await recordHealth(ctx.paths.health, site.id, (h) => ({
      ...h,
      lastAttemptAt: new Date(ctx.now()).toISOString(),
      lastError: redact(lastDiag || `HTTP ${lastStatus}`).slice(0, 300),
    }));
  }
  throw new ApiError(502, "models_failed", `模型列表失败：${lastDiag || `HTTP ${lastStatus}`}`);
}

export async function probeSite(
  ctx: CheckinContext,
  site: Site,
  key: string,
  model?: string,
): Promise<{ ok: boolean; model: string; status: number; message: string }> {
  const limit = ctx.settings.probeLimitPerHour;
  const now = ctx.now();
  await enforceRateLimit(ctx.paths.probes, site.id, limit, now);

  const health = (await readHealth(ctx.paths.health))[site.id];
  let useModel = model?.trim() || health?.models?.[0];
  if (!useModel) {
    const models = await listModels(ctx, site, key);
    useModel = models[0];
  }
  if (!useModel) throw new ApiError(502, "no_model", "站点没有可用模型，无法探活");

  const request = buildProbeRequest(site, useModel, key);
  const outcome = await httpRequest(request.url, {
    fetchImpl: ctx.fetchImpl,
    method: "POST",
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: request.headers,
    body: JSON.stringify(request.body),
  });
  const diag = diagnostic(outcome);
  const zeroed = detectsZero(outcome.body, outcome.status);
  const ok = outcome.ok && !diag && !zeroed;
  const message = ok
    ? "探活成功"
    : zeroed
      ? "探活显示额度/余额不足，已标记归零"
      : diag ?? `探活失败：HTTP ${outcome.status}`;

  await recordHealth(ctx.paths.health, site.id, (h) => ({
    ...h,
    healthy: ok ? true : zeroed ? false : h.healthy,
    lastAttemptAt: new Date(now).toISOString(),
    ...(ok ? { lastOkAt: new Date(now).toISOString(), zeroed: false, lastError: undefined } : {}),
    ...(zeroed ? { zeroed: true } : {}),
    ...(!ok && !zeroed ? { lastError: redact(message).slice(0, 300) } : {}),
  }));
  if (ok) ctx.logger.info("probe.ok", `站点 ${site.id} 探活成功 (${useModel})`, site.id);
  else ctx.logger.warn("probe.fail", `站点 ${site.id} 探活失败：${message}`, site.id);
  return { ok, model: useModel, status: outcome.status, message };
}

export function healthView(h: HealthView | undefined, now: number): HealthView {
  const base: HealthView = h ?? {
    healthy: false,
    lastOkAt: null,
    lastAttemptAt: null,
    zeroed: false,
    models: [],
  };
  const healthy = !base.zeroed && isIsoWithin(base.lastOkAt, now, DAY_MS);
  return { ...base, healthy };
}

export async function readHealth(paths: Paths): Promise<Record<string, HealthView>> {
  const file = await readJson<HealthFile>(paths.health, { sites: {} });
  return file.sites ?? {};
}

export async function getHealth(ctx: CheckinContext, siteId: string): Promise<HealthView> {
  const h = (await readHealth(ctx.paths))[siteId];
  return healthView(h, ctx.now());
}

async function recordHealth(
  path: string,
  siteId: string,
  fn: (h: HealthView) => HealthView,
): Promise<void> {
  await updateJson<HealthFile>(path, { sites: {} }, (file) => {
    const prev = file.sites[siteId] ?? {
      healthy: false,
      lastOkAt: null,
      lastAttemptAt: null,
      zeroed: false,
      models: [],
    };
    return { sites: { ...file.sites, [siteId]: fn(prev) } };
  });
}

async function enforceRateLimit(path: string, siteId: string, limit: number, now: number): Promise<void> {
  let retryAfter = 0;
  await updateJson<ProbesFile>(path, { sites: {} }, (file) => {
    const entry = file.sites[siteId] ?? { times: [] };
    const recent = entry.times
      .map((t) => Date.parse(t))
      .filter((t) => Number.isFinite(t) && now - t < HOUR_MS);
    if (recent.length >= limit) {
      const oldest = Math.min(...recent);
      retryAfter = Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
      throw new ApiError(429, "probe_rate_limited", `该站点每小时最多探活 ${limit} 次，请 ${retryAfter} 秒后再试`, {
        retryAfter,
      });
    }
    recent.push(now);
    return {
      sites: { ...file.sites, [siteId]: { times: recent.map((t) => new Date(t).toISOString()) } },
    };
  });
}

function buildProbeRequest(site: Site, model: string, key: string): {
  url: string;
  headers: Record<string, string>;
  body: unknown;
} {
  const base = site.baseUrl.replace(/\/+$/, "");
  if (site.proto === "anthropic") {
    return {
      url: `${base}/messages`,
      headers: { ...probeHeaders("anthropic", key), "content-type": "application/json" },
      body: { model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] },
    };
  }
  if (site.proto === "gemini") {
    const root = base.endsWith("/v1beta") ? base : `${base}/v1beta`;
    return {
      url: `${root}/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`,
      headers: { ...probeHeaders("gemini", key), "content-type": "application/json" },
      body: {
        contents: [{ parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 },
      },
    };
  }
  const root = /\/v\d+$/.test(base) ? base : `${base}/v1`;
  return {
    url: `${root}/chat/completions`,
    headers: { ...probeHeaders("openai", key), "content-type": "application/json" },
    body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false },
  };
}

function parseModels(proto: Proto, parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as any;
  const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  return arr
    .map((m: any) => String(m?.id ?? m?.name ?? "").replace(/^models\//, ""))
    .filter(Boolean)
    .slice(0, 500);
}

function detectsZero(body: string, status: number): boolean {
  if (status >= 200 && status < 300) return false;
  return /insufficient|quota|balance|余额|额度不足|余额不足|exceeded/i.test(body);
}
