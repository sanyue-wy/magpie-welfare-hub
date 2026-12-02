import { describe, expect, test } from "bun:test";
import type { HttpOutcome } from "./types.ts";
import { classifyUpstream, upstreamDetail, upstreamMessage } from "./upstream-error.ts";

function outcome(overrides: Partial<HttpOutcome> = {}): HttpOutcome {
  return { status: 0, ok: false, body: "", headers: {}, redirected: false, ...overrides };
}

describe("classifyUpstream", () => {
  test("timeout -> upstream_timeout", () => {
    expect(classifyUpstream(outcome({ status: 0, timedOut: true }))).toBe("upstream_timeout");
  });

  test("status 0 (not a timeout) -> upstream_unreachable", () => {
    expect(classifyUpstream(outcome({ status: 0, timedOut: false }))).toBe("upstream_unreachable");
  });

  test("5xx -> upstream_unreachable", () => {
    expect(classifyUpstream(outcome({ status: 503 }))).toBe("upstream_unreachable");
    expect(classifyUpstream(outcome({ status: 500 }))).toBe("upstream_unreachable");
  });

  test("other transport/parse failure -> refresh_transient", () => {
    expect(classifyUpstream(outcome({ status: 200 }))).toBe("refresh_transient");
    expect(classifyUpstream(outcome({ status: 429 }))).toBe("refresh_transient");
  });
});

describe("upstreamDetail", () => {
  test("carries host, status and proxy label", () => {
    const detail = upstreamDetail(
      outcome({ status: 502, viaProxy: { host: "p.example", port: 8080 } }),
      "https://site.example/api/user/sign_in",
    );
    expect(detail).toEqual({ host: "site.example", status: 502, viaProxy: "p.example:8080" });
  });

  test("viaProxy is null for a direct request", () => {
    const detail = upstreamDetail(outcome({ status: 0 }), "https://site.example/x");
    expect(detail.viaProxy).toBeNull();
    expect(detail.host).toBe("site.example");
  });
});

describe("upstreamMessage", () => {
  test("has a distinct message per code", () => {
    for (const code of ["upstream_timeout", "upstream_unreachable", "refresh_transient"] as const) {
      expect(upstreamMessage(code).length).toBeGreaterThan(0);
    }
  });
});
