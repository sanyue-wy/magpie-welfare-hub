import type { HttpOutcome } from "./types.ts";

/** Upstream-failure codes (locked contract): always surfaced with HTTP 502. */
export type UpstreamCode = "upstream_unreachable" | "upstream_timeout" | "refresh_transient";

/**
 * Classify a failed upstream request:
 *   - timed out                -> `upstream_timeout`
 *   - status 0 (not a timeout) -> `upstream_unreachable`
 *   - status >= 500            -> `upstream_unreachable`
 *   - any other transport/parse failure -> `refresh_transient`
 */
export function classifyUpstream(outcome: HttpOutcome): UpstreamCode {
  if (outcome.timedOut) return "upstream_timeout";
  if (outcome.status === 0) return "upstream_unreachable";
  if (outcome.status >= 500) return "upstream_unreachable";
  return "refresh_transient";
}

/** Machine word for an upstream code, used in the user-facing message. */
export function upstreamMessage(code: UpstreamCode): string {
  switch (code) {
    case "upstream_timeout":
      return "上游站点请求超时";
    case "upstream_unreachable":
      return "上游站点不可达";
    default:
      return "上游站点暂时无法完成请求，请稍后重试";
  }
}

export interface UpstreamDetail {
  /** Target host (no scheme, no path). */
  host: string;
  /** Raw upstream HTTP status (0 when the request never got a response). */
  status: number;
  /** `host:port` of the proxy this request used, or null for a direct request. */
  viaProxy: string | null;
}

/** Error `detail` per the locked contract: `{ host, status, viaProxy }`. */
export function upstreamDetail(outcome: HttpOutcome, url: string): UpstreamDetail {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }
  return {
    host,
    status: outcome.status,
    viaProxy: outcome.viaProxy ? `${outcome.viaProxy.host}:${outcome.viaProxy.port}` : null,
  };
}
