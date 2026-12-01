export const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export interface ValidationIssue {
  field: string;
  message: string;
}

const PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^0\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

export function parseHttpUrl(
  raw: string,
  opts: { requireHttps?: boolean; allowPrivate?: boolean } = {},
): { url?: URL; issue?: string } {
  let url: URL;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return { issue: "不是合法 URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { issue: "只支持 http/https" };
  if (opts.requireHttps && url.protocol !== "https:") return { issue: "必须使用 https" };
  if (url.username || url.password) return { issue: "URL 不得包含用户名或密码" };
  if (url.search || url.hash) return { issue: "URL 不得包含查询参数或片段" };
  if (!url.hostname) return { issue: "URL 缺少主机名" };
  if (!opts.allowPrivate && isPrivateHost(url.hostname)) {
    return { issue: "主机为回环、私网或链路本地地址" };
  }
  return { url };
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (PRIVATE_V4.some((re) => re.test(host))) return true;
  if (host.includes(":")) {
    // IPv6: ::, ::1, fc00::/7, fe00::/8 (link-local + site-local),
    // IPv4-mapped / IPv4-compatible forms in dotted or hex notation.
    if (host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe")) {
      return true;
    }
    const mapped = mappedV4(host);
    if (mapped) return isPrivateHost(mapped);
    if (host.startsWith("::ffff:")) return isPrivateHost(host.slice(7));
  }
  return false;
}

/** Convert `::ffff:7f00:1` / `::7f00:1` to dotted IPv4; anything else -> null. */
function mappedV4(host: string): string | null {
  const m = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!m) return null;
  const hi = Number.parseInt(m[1], 16);
  const lo = Number.parseInt(m[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * True for a private/loopback/link-local address as returned by DNS
 * (`lookup`), including IPv4-mapped IPv6 notation.
 */
export function isPrivateAddress(address: string): boolean {
  return isPrivateHost(address);
}

/** True only for the loopback interface; used to permit plain HTTP for local debugging. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host) || host.endsWith(".localhost");
}

export function normalizeOrigin(raw: string): { origin?: string; issue?: string } {
  const parsed = parseHttpUrl(raw, { allowPrivate: true });
  if (parsed.issue || !parsed.url) return { issue: parsed.issue };
  const url = parsed.url;
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    return { issue: "为保护 API Key，站点必须使用 https（仅本机回环地址允许 http 调试）" };
  }
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return { origin: url.origin };
}

export function validateSiteId(id: unknown, field = "id"): ValidationIssue | null {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    return { field, message: "需匹配 ^[a-z0-9][a-z0-9_-]{1,31}$" };
  }
  return null;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function clampNumber(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export const PROTO_SET = new Set(["openai", "anthropic", "gemini"]);
export const SITE_TYPE_SET = new Set([
  "new-api",
  "xingchiapi",
  "one-api",
  "veloera",
  "sub2api",
  "custom",
]);
export const CHECKIN_MODE_SET = new Set(["http_auto", "browser_assist", "manual_link", "none"]);
export const DEPLOY_TARGET_SET = new Set(["local_only", "remote_only", "both"]);
export const AUTH_FLAG_SET = new Set(["needs_relogin", "apikey_invalid"]);

/** v1 stored manual_only; v2 renamed it to manual_link. */
export function normalizeCheckinMode(raw: unknown, fallback: "browser_assist" | "manual_link" = "manual_link"): string {
  const value = String(raw ?? "");
  if (value === "manual_only") return "manual_link";
  return CHECKIN_MODE_SET.has(value) ? value : fallback;
}
