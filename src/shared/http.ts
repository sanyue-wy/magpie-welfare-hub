import type { HttpOutcome } from "./types.ts";
import { redact } from "./redact.ts";
import { effectiveProxy, proxyLabel } from "./proxy.ts";

export interface HttpOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
  /**
   * Effective proxy for this request (`host:port` or a full credential-bearing
   * URL). Empty/undefined falls back to `HTTPS_PROXY` / `HTTP_PROXY`; loopback
   * targets are always sent direct.
   */
  proxyUrl?: string | null;
}

const CHALLENGE_MARKERS = ["var arg1=", "CF_APP_WAF", "Just a moment", "cf-challenge", "challenge-platform"];

/** `host:port` -> the `{host, port}` shape echoed on `HttpOutcome.viaProxy`. */
function proxyParts(label: string): { host: string; port: number } | undefined {
  const m = /^(.+):(\d+)$/.exec(label.trim());
  if (!m) return undefined;
  const port = Number(m[2]);
  return Number.isFinite(port) ? { host: m[1], port } : undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * One outbound request. Never follows redirects, never touches cookies, and
 * reads at most maxBodyBytes so a hostile upstream cannot exhaust memory.
 */
export async function httpRequest(url: string, opts: HttpOptions = {}): Promise<HttpOutcome> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBodyBytes = opts.maxBodyBytes ?? 1_048_576;
  const host = hostOf(url);
  const proxy = host ? effectiveProxy({ targetHost: host, globalHostPort: opts.proxyUrl ?? "" }) : null;
  const viaProxy = proxy ? proxyParts(proxy.label) : undefined;

  const init: RequestInit & { proxy?: string } = {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (proxy) init.proxy = proxy.url;

  let res: Response;
  try {
    res = await fetchImpl(url, init as RequestInit);
  } catch (err: any) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      status: 0,
      ok: false,
      body: "",
      headers: {},
      redirected: false,
      timedOut,
      error: timedOut ? `请求超时（${timeoutMs}ms）` : redact(err?.message ?? String(err)),
      ...(viaProxy ? { viaProxy } : {}),
    };
  }

  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });

  const status = res.status;
  const redirected = status >= 300 && status < 400;
  const location = headers["location"];

  let body = "";
  let error: string | undefined;
  if (!redirected && res.body) {
    try {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBodyBytes) {
          await reader.cancel().catch(() => {});
          error = `响应体超过 ${maxBodyBytes} 字节，已截断读取`;
          break;
        }
        chunks.push(value);
      }
      body = Buffer.concat(chunks).toString("utf8");
    } catch (err: any) {
      error = redact(err?.message ?? String(err));
    }
  } else if (redirected) {
    await res.body?.cancel().catch(() => {});
  }

  const challenge = CHALLENGE_MARKERS.find((m) => body.includes(m));
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    headers,
    setCookies: res.headers.getSetCookie(),
    redirected,
    location,
    challenge,
    error,
    ...(viaProxy ? { viaProxy } : {}),
  };
}

export function diagnostic(outcome: HttpOutcome): string | null {
  if (outcome.timedOut) return "请求超时，请检查网络或代理";
  if (outcome.error && !outcome.status) return outcome.error;
  if (outcome.redirected) {
    return `站点返回 ${outcome.status} 重定向${outcome.location ? ` → ${outcome.location}` : ""}，未跟随；若为登录/风控跳转，请把签到模式切回 manual_link`;
  }
  if (outcome.status === 401) return "401 鉴权失败：Key 无效、过期或该接口需要网页登录态";
  if (outcome.status === 403) return "403 被拒绝：Key 无权限或触发了站点风控";
  if (outcome.challenge) return "检测到 JavaScript/WAF 挑战，纯 HTTP 无法完成；请把签到模式切回 manual_link";
  if (outcome.status === 429) return "429 请求过于频繁，请稍后再试";
  if (outcome.status >= 500) return `上游 ${outcome.status} 错误，站点暂时不可用`;
  return null;
}

export function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}
