import { lookup as dnsLookup } from "node:dns/promises";
import type { AdapterId, CheckinMode, Proto, SiteDiscovery } from "../shared/types.ts";
import { isPlainObject, isPrivateAddress, isPrivateHost, parseHttpUrl } from "../shared/validate.ts";
import { httpRequest, parseJsonBody } from "../shared/http.ts";
import type { DiscoverySnapshot } from "./adapters/types.ts";
import { adapterFor, isCheckinVerified, registryAdapters } from "./adapters/index.ts";
import { ApiError } from "./store.ts";

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface DiscoverContext {
  fetchImpl: typeof fetch;
  settings: { checkinTimeoutMs: number };
  /** Global outbound proxy (`host:port` or credential-bearing URL); empty = env. */
  proxyUrl?: string | null;
  /** Test seam; production uses the system resolver. */
  resolveHost?: (hostname: string) => Promise<ResolvedAddress[]>;
}

const DEFAULT_QUOTA_PER_USD = 500_000;
const DEFAULT_CHECKIN_PAGE = "/console/personal";

/**
 * Central table of default check-in endpoints by adapter id. New-API/one-api
 * share /api/user/sign_in; other backends are best-effort and can be
 * overridden per site. Unknown ids fall back to the New-API path.
 */
const DEFAULT_CHECKIN_PATHS: Record<string, string> = {
  "new-api": "/api/user/sign_in",
  xingchiapi: "/api/v1/user/checkin",
  "one-api": "/api/user/sign_in",
  veloera: "/api/user/sign_in",
  sub2api: "/api/user/checkin",
  custom: "/api/user/sign_in",
};
const FALLBACK_CHECKIN_PATH = "/api/user/sign_in";

/**
 * An adapter's declared default check-in path, read defensively: the sentinel
 * adapter only allows plain property reads, and an unknown id must not throw.
 */
function adapterDefaultCheckinPath(siteType: string): string | undefined {
  try {
    return adapterFor(siteType).defaultCheckinPath;
  } catch {
    return undefined;
  }
}
const MAX_NAME_LENGTH = 80;
const MAX_PAGE_LENGTH = 200;
const MAX_BODY_BYTES = 1_048_576;
/** Total read-only probes allowed for one discovery (S3-D6): /api/status + /setup/status. */
const DISCOVERY_BUDGET = 2;

/**
 * Passively fingerprint a welfare site from its public `/api/status` endpoint.
 *
 * Never sends credentials, cookies or any non-GET request. Failures to reach or
 * parse the endpoint degrade to a `custom` discovery with warnings; only an
 * unusable/private URL is a hard error.
 */
export async function discoverSite(ctx: DiscoverContext, rawOrigin: string): Promise<SiteDiscovery> {
  const origin = validateOrigin(rawOrigin);
  // A literal public host can still point at an internal IP through DNS.
  // Resolve first and refuse if *any* address is private. Bun's fetch cannot
  // pin the connection to the checked address, so this narrows (not removes)
  // the rebinding window; redirects are never followed.
  await assertPublicResolution(origin, ctx.resolveHost ?? defaultResolve);

  const base = defaultDiscovery(origin);
  const warnings = base.warnings;

  // One shared snapshot for every adapter's `match`, bounded to DISCOVERY_BUDGET
  // read-only GETs (S3-D6). No adapter issues its own probe.
  const snapshot: DiscoverySnapshot = { origin, status: "unreachable", httpStatus: 0, data: null, setup: null };

  const outcome = await httpRequest(`${origin}/api/status`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings?.checkinTimeoutMs ?? 15_000,
    maxBodyBytes: MAX_BODY_BYTES,
    headers: { Accept: "application/json" },
    proxyUrl: ctx.proxyUrl ?? "",
  }).catch((err: any) => ({
    status: 0,
    ok: false,
    body: "",
    headers: {},
    redirected: false,
    timedOut: false,
    error: String(err?.message ?? err),
  }));
  snapshot.httpStatus = outcome.status;

  if (!outcome.ok) {
    // A backend that has no New-API `/api/status` at all (404) may still be
    // identifiable from its public bootstrap endpoint. This is the budget's
    // one extra read-only GET, sent only in that case.
    if (outcome.status === 404) {
      snapshot.status = "missing";
      if (DISCOVERY_BUDGET >= 2) snapshot.setup = await probeSetupStatus(ctx, origin);
    } else if (outcome.redirected) {
      snapshot.status = "redirected";
    } else if (outcome.status !== 0) {
      snapshot.status = "unparseable";
    }

    const detected = detect(snapshot);
    if (detected === "xingchiapi") {
      warnings.push(`${origin}/api/status 不存在，已按 /setup/status 识别为 xingchiapi`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    if (detected !== "custom") {
      warnings.push(`${origin}/api/status 未提供可识别数据，已按已确认的主机名识别为 ${detected}`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    if (outcome.status === 0) {
      warnings.push(
        outcome.timedOut
          ? `访问 ${origin}/api/status 超时，已按 custom 处理`
          : `无法访问 ${origin}/api/status，已按 custom 处理`,
      );
    } else if (outcome.redirected) {
      warnings.push(`${origin}/api/status 返回 ${outcome.status} 重定向（未跟随），已按 custom 处理`);
    } else {
      warnings.push(`${origin}/api/status 返回 HTTP ${outcome.status}，已按 custom 处理`);
    }
    return base;
  }

  const data = extractStatusData(parseJsonBody(outcome.body));
  if (!data) {
    snapshot.status = "unparseable";
    const detected = detect(snapshot);
    if (detected !== "custom") {
      warnings.push(`${origin}/api/status 未返回可识别的 JSON，已按已确认的主机名识别为 ${detected}`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    warnings.push(`${origin}/api/status 未返回可识别的 JSON（可能是 HTML 或登录页），已按 custom 处理`);
    return base;
  }
  snapshot.status = "ok";
  snapshot.data = data;

  const siteType = detect(snapshot);
  if (siteType === "custom") {
    warnings.push("未能从 /api/status 识别站点类型，已按 custom 处理");
  }

  const turnstile = data.turnstile_check === true;
  // Only a check-in-verified adapter (and no Turnstile) earns the http_auto
  // default for a *newly discovered* site; an unobserved check-in contract
  // stays manual_link. Existing sites are never touched here.
  const rawMode = detectCheckinMode(data.checkin_enabled, turnstile);
  const checkinMode: CheckinMode =
    rawMode === "http_auto" && !isCheckinVerified(adapterFor(siteType)) ? "manual_link" : rawMode;

  const adapterQuotaPerUsd = adapterFor(siteType).defaultQuotaPerUsd ?? DEFAULT_QUOTA_PER_USD;
  const discovery: SiteDiscovery = {
    origin,
    name: cleanName(data.system_name) || cleanName(data.site_name) || cleanName(data.name) || safeHost(origin),
    siteType,
    proto: detectProto(data),
    quotaPerUsd: positiveNumber(data.quota_per_unit) ?? positiveNumber(data.quota_per_usd) ?? adapterQuotaPerUsd,
    checkinMode,
    // The adapter owns its default endpoint; the table stays for legacy ids.
    checkinPath: adapterDefaultCheckinPath(siteType) ?? DEFAULT_CHECKIN_PATHS[siteType] ?? FALLBACK_CHECKIN_PATH,
    checkinPage:
      siteType === "xingchiapi"
        ? "/dashboard"
        : sanitizeCheckinPage(data.checkin_page),
    loginMethods: detectLoginMethods(data),
    turnstile,
    warnings,
  };

  return discovery;
}

function knownAdapterDiscovery(origin: string, siteType: AdapterId, warnings: string[]): SiteDiscovery {
  const adapter = adapterFor(siteType);
  return {
    ...defaultDiscovery(origin),
    siteType,
    quotaPerUsd: adapter.defaultQuotaPerUsd ?? DEFAULT_QUOTA_PER_USD,
    checkinMode: isCheckinVerified(adapter) ? "http_auto" : "manual_link",
    checkinPath: adapterDefaultCheckinPath(siteType) ?? DEFAULT_CHECKIN_PATHS[siteType] ?? FALLBACK_CHECKIN_PATH,
    checkinPage: siteType === "xingchiapi" ? "/dashboard" : DEFAULT_CHECKIN_PAGE,
    warnings,
  };
}

function validateOrigin(rawOrigin: string): string {
  const raw = String(rawOrigin ?? "").trim();
  const parsed = parseHttpUrl(raw, { requireHttps: true, allowPrivate: false });
  if (parsed.url) return parsed.url.origin;

  // Distinguish a private/loopback target (SSRF guard) from a merely invalid URL.
  const permissive = parseHttpUrl(raw, { requireHttps: true, allowPrivate: true });
  if (permissive.url && isPrivateHost(permissive.url.hostname)) {
    throw new ApiError(400, "discover_private_host", "站点主机为回环、私网或链路本地地址，已拒绝");
  }
  throw new ApiError(400, "discover_invalid_url", parsed.issue ?? "站点 URL 不合法");
}

async function defaultResolve(hostname: string): Promise<ResolvedAddress[]> {
  const rows = await dnsLookup(hostname, { all: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
}

/**
 * Reject a public-looking hostname that resolves to loopback/RFC1918/link-local.
 * Every returned address is checked; a single private answer is enough to stop.
 */
async function assertPublicResolution(
  origin: string,
  resolveHost: (hostname: string) => Promise<ResolvedAddress[]>,
): Promise<void> {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  let rows: ResolvedAddress[];
  try {
    rows = await resolveHost(host);
  } catch {
    throw new ApiError(400, "discover_invalid_url", "无法解析站点主机，已拒绝");
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ApiError(400, "discover_invalid_url", "站点主机没有可用地址，已拒绝");
  }
  if (rows.some((row) => isPrivateAddress(String(row.address)))) {
    throw new ApiError(400, "discover_private_host", "站点主机解析到回环、私网或链路本地地址，已拒绝");
  }
}

/**
 * Read-only probe for the observed `{code, data:{needs_setup, step}}` shape of
 * a Bearer-JWT backend's `/setup/status`. Never sends credentials.
 */
async function probeSetupStatus(
  ctx: DiscoverContext,
  origin: string,
): Promise<Record<string, unknown> | null> {
  const outcome = await httpRequest(`${origin}/setup/status`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings?.checkinTimeoutMs ?? 15_000,
    maxBodyBytes: MAX_BODY_BYTES,
    headers: { Accept: "application/json" },
    proxyUrl: ctx.proxyUrl ?? "",
  }).catch(() => null);
  if (!outcome || !outcome.ok) return null;
  const data = extractStatusData(parseJsonBody(outcome.body));
  if (!data) return null;
  return data.needs_setup !== undefined && data.step !== undefined ? data : null;
}

function defaultDiscovery(origin: string): SiteDiscovery {
  return {
    origin,
    name: safeHost(origin),
    siteType: "custom",
    proto: "openai",
    quotaPerUsd: DEFAULT_QUOTA_PER_USD,
    checkinMode: "manual_link",
    checkinPath: DEFAULT_CHECKIN_PATHS.custom,
    checkinPage: DEFAULT_CHECKIN_PAGE,
    loginMethods: ["password"],
    turnstile: false,
    warnings: [],
  };
}

/** Accept the payload directly or unwrapped from `{ data: {...} }`. */
function extractStatusData(parsed: unknown): Record<string, unknown> | null {
  if (!isPlainObject(parsed)) return null;
  if (isPlainObject(parsed.data)) return parsed.data;
  return parsed;
}

/**
 * Resolve the backend id from the shared snapshot. An explicit self-report
 * (`site_type` etc.) wins over marker fingerprints; among markers the registry
 * order decides. Every registered adapter's `match` sees the same snapshot, so
 * no adapter triggers a probe of its own.
 */
function detect(snapshot: DiscoverySnapshot): AdapterId {
  const adapters = registryAdapters();
  const data = snapshot.data ?? {};
  for (const adapter of adapters) {
    if (
      (adapter.id === "new-api-session" || adapter.id === "toter") &&
      adapter.match?.(snapshot)
    ) return adapter.id;
  }
  const explicit = lowerString(
    data.site_type ?? data.siteType ?? data.system_type ?? data.backend_type,
  );
  if (explicit) {
    for (const adapter of adapters) {
      if (adapter.explicitIds?.includes(explicit)) return adapter.id;
    }
  }
  for (const adapter of adapters) {
    if (adapter.match?.(snapshot)) return adapter.id;
  }
  return "custom";
}

function detectProto(data: Record<string, unknown>): Proto {
  const hasMarker = (needles: string[]): boolean =>
    Object.keys(data).some((key) => {
      const k = key.toLowerCase();
      if (!needles.some((n) => k.includes(n))) return false;
      const v = data[key];
      return v === true || v === 1 || v === "true" || (typeof v === "string" && v.trim() !== "");
    });

  if (hasMarker(["anthropic", "claude"])) return "anthropic";
  if (hasMarker(["gemini"])) return "gemini";
  return "openai";
}

function detectCheckinMode(checkinEnabled: unknown, turnstile: boolean): CheckinMode {
  if (checkinEnabled === false) return "none";
  if (turnstile) return "browser_assist";
  return "http_auto";
}

function detectLoginMethods(data: Record<string, unknown>): string[] {
  const methods: string[] = [];
  const push = (method: string) => {
    if (!methods.includes(method)) methods.push(method);
  };
  const on = (v: unknown) => v === true || v === 1 || v === "true" || v === "1";

  const passwordDisabled = data.password_login === false || data.disable_password_login === true;
  if (!passwordDisabled) push("password");

  if (on(data.github_oauth) || on(data.github_login)) push("github");
  if (on(data.linuxdo_oauth) || on(data.linuxdo_login)) push("linuxdo");
  if (on(data.telegram_oauth) || on(data.telegram_login)) push("telegram");
  if (on(data.wechat_oauth) || on(data.wechat_login)) push("wechat");
  if (on(data.email_oauth) || on(data.email_login) || on(data.email_verification)) push("email");
  if (on(data.oidc_oauth) || on(data.oidc_enabled) || on(data.oidc)) push("oidc");

  if (Array.isArray(data.login_methods)) {
    for (const raw of data.login_methods) {
      if (typeof raw !== "string") continue;
      const method = raw.trim().toLowerCase();
      if (/^[a-z][a-z0-9_-]{0,31}$/.test(method)) push(method);
    }
  }

  return methods;
}

function sanitizeCheckinPage(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_CHECKIN_PAGE;
  const page = raw.trim();
  if (!page.startsWith("/") || page.startsWith("//")) return DEFAULT_CHECKIN_PAGE;
  if (page.length > MAX_PAGE_LENGTH) return DEFAULT_CHECKIN_PAGE;
  if (/[\u0000-\u001f\u007f\s]/.test(page)) return DEFAULT_CHECKIN_PAGE;
  if (page.includes("\\")) return DEFAULT_CHECKIN_PAGE;
  return page;
}

function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim();
}

function positiveNumber(raw: unknown): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function lowerString(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function safeHost(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}
