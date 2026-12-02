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

describe("localStorageCredential extraction rules", () => {
  const jwtToken = jwt({ exp: 9_999_999_999 });

  test("resolves a nested path and records its source", () => {
    const out = localStorageCredential(
      { user: JSON.stringify({ id: 42 }) },
      {},
      [{ area: "local", path: "user.id", as: "userId" }],
    );
    expect(out.userId).toBe("42");
    expect(out.sources.userId).toEqual({ area: "local", path: "user.id" });
  });

  test("falls back to the re-keyed canonical value the extension wrote", () => {
    const out = localStorageCredential(
      { userId: "42", auth_token: jwtToken },
      {},
      [{ area: "local", path: "user.id", as: "userId" }],
    );
    expect(out.userId).toBe("42");
    expect(out.sources.userId).toEqual({ area: "local", path: "user.id" });
  });

  test("cookie-only + userId is a legal mgmt (no bearer required)", () => {
    const out = localStorageCredential(
      { userId: "42" },
      {},
      [{ area: "local", path: "user.id", as: "userId" }],
    );
    expect(out.bearerToken).toBeUndefined();
    expect(out.userId).toBe("42");
  });

  test("non-JWT auth_token never becomes a bearer token", () => {
    const out = localStorageCredential({ auth_token: "plain" }, {}, []);
    expect(out.bearerToken).toBeUndefined();
    expect(out.sources.bearer).toBeUndefined();
  });
});
