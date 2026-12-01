import { describe, expect, test } from "bun:test";
import "../page/origin-rule.js";
import { normalizeOrigin } from "../src/shared/validate.ts";

const originIssue = (globalThis as any).welfareOriginIssue as (raw: string) => string;

/**
 * The page rule must not drift from the Service rule: a value the page accepts
 * must not be rejected by the Service, and vice versa. `normalizeOrigin` is the
 * function the Service actually stores sites through, so compare against it.
 */
function serviceAccepts(origin: string): boolean {
  return !!normalizeOrigin(origin).origin;
}

describe("page origin rule mirrors the Service", () => {
  const cases = [
    "https://example.com",
    "https://sub.example.com/path",
    "http://127.0.0.1:4391",
    "http://localhost:4391",
    "http://example.com",
    "http://192.168.1.5:8080",
    "ftp://example.com",
    "not a url",
    "",
  ];

  test("https is always allowed", () => {
    expect(originIssue("https://example.com")).toBe("");
    expect(originIssue("https://sub.example.com")).toBe("");
  });

  test("http is allowed only for loopback", () => {
    expect(originIssue("http://127.0.0.1:4391")).toBe("");
    expect(originIssue("http://localhost:4391")).toBe("");
    expect(originIssue("http://example.com")).toContain("必须使用 https");
    expect(originIssue("http://192.168.1.5:8080")).toContain("必须使用 https");
  });

  test("the page never accepts something the Service refuses", () => {
    for (const origin of cases) {
      if (originIssue(origin) === "") {
        expect(serviceAccepts(origin)).toBe(true);
      }
    }
  });

  test("the Service never refuses something the page accepts", () => {
    for (const origin of cases) {
      if (serviceAccepts(origin)) {
        expect(originIssue(origin)).toBe("");
      }
    }
  });

  test("a non-URL and a non-http scheme are refused", () => {
    expect(originIssue("not a url")).toBe("Origin 不是合法 URL");
    expect(originIssue("")).toBe("Origin 不是合法 URL");
    expect(originIssue("ftp://example.com")).toBe("Origin 只支持 http / https");
  });
});
