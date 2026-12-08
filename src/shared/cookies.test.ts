import { describe, expect, test } from "bun:test";
import { mergeResponseCookies } from "./cookies.ts";

const requestUrl = "https://example.com/api/user/auth/refresh";

describe("mergeResponseCookies", () => {
  test("rotates matching cookies, preserves unrelated values, and handles Expires commas", () => {
    expect(mergeResponseCookies(
      "session=old; preference=keep; expired=old",
      [
        "session=new; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT; HttpOnly",
        "csrf=a=b; Path=/; SameSite=Lax",
        "expired=; Path=/; Max-Age=0",
      ],
      requestUrl,
      Date.parse("2026-12-01T00:00:00.000Z"),
    )).toBe("session=new; preference=keep; csrf=a=b");
  });

  test("uses Max-Age in preference to Expires and ignores invalid Set-Cookie headers", () => {
    expect(mergeResponseCookies(
      "session=old",
      [
        "session=kept; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60",
        "broken",
        "=missing-name",
      ],
      requestUrl,
      Date.parse("2026-12-01T00:00:00.000Z"),
    )).toBe("session=kept");
  });

  test("skips foreign-domain, out-of-path, and insecure cookies received over HTTP", () => {
    expect(mergeResponseCookies(
      "session=old",
      [
        "session=foreign; Domain=evil.example; Path=/",
        "extra=wrong-path; Path=/console",
        "secure=secret; Path=/; Secure",
      ],
      "http://example.com/api/user/auth/refresh",
    )).toBe("session=old");
  });

  test("applies a scoped cookie only to a matching request path", () => {
    expect(mergeResponseCookies("", ["scoped=yes; Path=/api/user"], requestUrl)).toBe("scoped=yes");
    expect(mergeResponseCookies("", ["scoped=no; Path=/api/user"], "https://example.com/api/token/"))
      .toBe("");
  });

  test("removes cookies expired by absolute time unless Max-Age is positive", () => {
    const now = Date.parse("2026-12-01T00:00:00.000Z");
    expect(mergeResponseCookies(
      "session=old; temporary=old",
      [
        "session=expired; Path=/; Expires=Mon, 30 Nov 2026 00:00:00 GMT",
        "temporary=new; Path=/; Expires=Mon, 30 Nov 2026 00:00:00 GMT; Max-Age=120",
      ],
      requestUrl,
      now,
    )).toBe("temporary=new");
  });

  test("preserves credentials if the request URL cannot be parsed", () => {
    expect(mergeResponseCookies("session=old", ["session=new; Path=/"], "not a URL")).toBe("session=old");
  });
});
