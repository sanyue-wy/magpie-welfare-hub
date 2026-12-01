import { describe, expect, test } from "bun:test";
import { localStorageCredential, normalizeCapture } from "./extension.ts";

function jwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

describe("normalizeCapture session storage", () => {
  test("keeps both localStorage and sessionStorage", () => {
    const out = normalizeCapture({
      origin: "https://x.com",
      localStorage: { refresh_token: "r" },
      sessionStorage: { access_token: "a" },
    });
    expect(out.localStorage).toEqual({ refresh_token: "r" });
    expect(out.sessionStorage).toEqual({ access_token: "a" });
  });

  test("missing sessionStorage defaults to empty", () => {
    expect(normalizeCapture({ origin: "https://x.com" }).sessionStorage).toEqual({});
  });
});

describe("localStorageCredential session merge", () => {
  test("session fills a key localStorage did not provide", () => {
    const out = localStorageCredential({}, { auth_token: jwt({ exp: 9_999_999_999 }) });
    expect(out.bearerToken).toBeDefined();
  });

  test("localStorage wins over sessionStorage", () => {
    const local = jwt({ exp: 1 });
    const session = jwt({ exp: 2 });
    const out = localStorageCredential({ auth_token: local }, { auth_token: session });
    expect(out.bearerToken).toBe(local);
  });

  test("still recognizes refresh_token and userId", () => {
    const out = localStorageCredential({ refresh_token: "r", userId: "42" }, {});
    expect(out.refreshToken).toBe("r");
    expect(out.userId).toBe("42");
  });
});
