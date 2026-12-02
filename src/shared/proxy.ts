import { isLoopbackHost } from "./validate.ts";
import { redact } from "./redact.ts";

/**
 * Outbound-proxy resolution.
 *
 * Rules (locked contract):
 *   - the proxy applies to *upstream* requests only; loopback and Magpie's local
 *     interface (127.0.0.1 / localhost / ::1) are always sent direct;
 *   - `settings.proxyUrl` / `site.proxyUrl` hold `host:port` only — `user:pass`
 *     is stored in the vault and re-attached here for the single `fetch` call;
 *   - logs, errors and the UI only ever see `host:port` (never credentials).
 */
export interface ProxyTarget {
  /** Full URL including credentials; passed to `fetch` and never logged. */
  url: string;
  /** `host:port` label safe for logs / errors / UI. */
  label: string;
}

function normalize(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
}

/** `host:port` for logs/errors/UI, derived from any proxy URL string. */
export function proxyLabel(raw: string): string {
  const norm = normalize(raw);
  if (!norm) return "";
  try {
    const url = new URL(norm);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return `${url.hostname}:${port}`;
  } catch {
    return redact(String(raw));
  }
}

/**
 * Split a user-supplied proxy URL into the `host:port` form the settings file
 * keeps and the `user:pass` that must go to the vault. `issue` set on a bad URL.
 */
export function splitProxy(raw: string): { sanitized?: string; credentials?: string; issue?: string } {
  const norm = normalize(raw);
  if (!norm) return {};
  let url: URL;
  try {
    url = new URL(norm);
  } catch {
    return { issue: "代理 URL 不合法" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { issue: "代理只支持 http/https" };
  if (!url.hostname) return { issue: "代理 URL 缺少主机名" };
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const sanitized = `${url.protocol}//${url.hostname}:${port}`;
  const credentials =
    url.username || url.password
      ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
      : undefined;
  return { sanitized, ...(credentials ? { credentials } : {}) };
}

/** Rebuild a fetch-usable proxy URL from `host:port` + optional `user:pass`. */
export function buildProxyUrl(hostPort: string, credentials?: string | null): string | null {
  const norm = normalize(hostPort);
  if (!norm) return null;
  let url: URL;
  try {
    url = new URL(norm);
  } catch {
    return null;
  }
  const cred = (credentials ?? "").trim();
  if (cred) {
    const idx = cred.indexOf(":");
    const user = idx >= 0 ? cred.slice(0, idx) : cred;
    const pass = idx >= 0 ? cred.slice(idx + 1) : "";
    url.username = encodeURIComponent(user);
    url.password = encodeURIComponent(pass);
  }
  return url.toString();
}

/** Loopback / Magpie local interface: force direct, never proxied. */
export function isDirectHost(hostname: string): boolean {
  return isLoopbackHost(hostname);
}

/** First non-empty proxy env var (CI/dev convenience), upper or lower case. */
export function envProxy(env: Record<string, string | undefined> = {}): string {
  return (
    env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || ""
  ).trim();
}

/**
 * Resolve the effective proxy for one target host. Order: per-site override >
 * global setting > process env. Loopback/missing target resolves to `null`.
 */
export function effectiveProxy(opts: {
  targetHost: string;
  siteHostPort?: string | null;
  siteCredentials?: string | null;
  globalHostPort?: string | null;
  globalCredentials?: string | null;
  env?: Record<string, string | undefined>;
}): ProxyTarget | null {
  if (!opts.targetHost || isDirectHost(opts.targetHost)) return null;

  const site = (opts.siteHostPort ?? "").trim();
  if (site) {
    const url = buildProxyUrl(site, opts.siteCredentials);
    return url ? { url, label: proxyLabel(site) } : null;
  }

  const global = (opts.globalHostPort ?? "").trim();
  if (global) {
    const url = buildProxyUrl(global, opts.globalCredentials);
    return url ? { url, label: proxyLabel(global) } : null;
  }

  const raw = envProxy(opts.env ?? (typeof process !== "undefined" ? process.env : {}));
  if (raw) return { url: normalize(raw), label: proxyLabel(raw) };
  return null;
}
