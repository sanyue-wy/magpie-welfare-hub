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
