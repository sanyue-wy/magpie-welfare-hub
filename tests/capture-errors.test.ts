import { describe, expect, test } from "bun:test";
import "../page/capture-errors.js";

const hint = (globalThis as any).welfareCaptureHint as (
  code: string,
  fallback?: string,
) => { status: string; hint: string; known: boolean };

describe("capture error code mapping (pure, no DOM)", () => {
  test("every backend capture code has its own status text", () => {
    const codes = [
      "browser_still_open",
      "cookie_db_unreadable",
      "dpapi_failed",
      "no_matching_host",
      "v20_app_bound_encryption",
      "session_cookie_not_persisted",
      "no_credential_captured",
    ];
    const statuses = codes.map((c) => hint(c).status);
    expect(new Set(statuses).size).toBe(codes.length);
    for (const c of codes) {
      expect(hint(c).known).toBe(true);
      expect(hint(c).status.length).toBeGreaterThan(0);
    }
  });

  test("browser_still_open tells the user how to end the plugin browser", () => {
    const info = hint("browser_still_open");
    expect(info.hint).toContain("结束登录浏览器");
  });

  test("an unknown code falls back to the server message", () => {
    const info = hint("something_new", "后端原文");
    expect(info.known).toBe(false);
    expect(info.status).toBe("后端原文");
    expect(info.hint).toBe("");
  });
});

const apiErrorKind = (globalThis as any).welfareApiErrorKind as (
  status: number | string | undefined | null,
  code?: string | null,
) => "unreachable" | "upstream" | "refresh_busy" | "other";
const proxyDisplay = (globalThis as any).welfareProxyDisplay as (
  value: string | null | undefined,
) => string;

describe("welfareApiErrorKind (locked transport contract)", () => {
  test("local Service unreachable: status 0, or a 5xx with no local error.code", () => {
    expect(apiErrorKind(0, undefined)).toBe("unreachable");
    expect(apiErrorKind(0, "service_unreachable")).toBe("unreachable");
    expect(apiErrorKind(502, undefined)).toBe("unreachable");
    expect(apiErrorKind(503, undefined)).toBe("unreachable");
    expect(apiErrorKind("502", null)).toBe("unreachable");
  });

  test("a 5xx that carries a local code is 'other' — never a local reconnect", () => {
    expect(apiErrorKind(500, "internal_error")).toBe("other");
    expect(apiErrorKind(502, "balance_failed")).toBe("other");
    expect(apiErrorKind(502, "tokens_failed")).toBe("other");
  });

  test("upstream failures are 502 + one of the three upstream codes", () => {
    expect(apiErrorKind(502, "upstream_unreachable")).toBe("upstream");
    expect(apiErrorKind(502, "upstream_timeout")).toBe("upstream");
    expect(apiErrorKind(502, "refresh_transient")).toBe("upstream");
  });

  test("refresh lock timeout is 409 refresh_busy, never unreachable", () => {
    expect(apiErrorKind(409, "refresh_busy")).toBe("refresh_busy");
    expect(apiErrorKind(409, "other")).toBe("other");
    expect(apiErrorKind(409, "refresh_busy")).not.toBe("unreachable");
  });

  test("ordinary/unknown errors are 'other'", () => {
    expect(apiErrorKind(404, "site_not_found")).toBe("other");
    expect(apiErrorKind(502, "upstream_unreachable")).not.toBe("unreachable");
  });
});

describe("welfareProxyDisplay (credential-safe host:port)", () => {
  test("reduces any proxy form to host:port", () => {
    expect(proxyDisplay("http://u:p@host:8080")).toBe("host:8080");
    expect(proxyDisplay("u:p@host:8080")).toBe("host:8080");
    expect(proxyDisplay("host:8080")).toBe("host:8080");
    expect(proxyDisplay("http://host:8080/path?x=1")).toBe("host:8080");
    expect(proxyDisplay("[::1]:8080")).toBe("[::1]:8080");
  });

  test('empty / invalid input yields ""', () => {
    expect(proxyDisplay("")).toBe("");
    expect(proxyDisplay(null)).toBe("");
    expect(proxyDisplay(undefined)).toBe("");
    expect(proxyDisplay("not a url")).toBe("");
  });

  test("never leaks userinfo", () => {
    for (const v of ["http://u:p@host:8080", "u:p@host:8080", "http://a:b@[::1]:3128"]) {
      expect(proxyDisplay(v).includes("@")).toBe(false);
    }
  });
});
