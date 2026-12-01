import { describe, expect, test } from "bun:test";
import { parseCurlOrFetch } from "../src/service/curl.ts";

const SITE = "https://relay.example.com/api/user/self";

function warningText(result: ReturnType<typeof parseCurlOrFetch>): string {
  return result.warnings.join("\n");
}

describe("curl parser: bash", () => {
  test("extracts Cookie, New-Api-User and origin from bash cURL", () => {
    const text = [
      `curl '${SITE}' \\`,
      "  -H 'accept: application/json' \\",
      "  -H 'cookie: session=bash-cookie-secret; theme=dark' \\",
      "  -H 'new-api-user: 42' \\",
      "  --compressed",
    ].join("\n");

    const result = parseCurlOrFetch(text);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.cookie).toBe("session=bash-cookie-secret; theme=dark");
    expect(result.userId).toBe("42");
    expect(result.accessToken).toBeUndefined();
    expect(result.apiKey).toBeUndefined();
    expect(result.warnings).toEqual([]);
    expect(warningText(result)).not.toContain("bash-cookie-secret");
  });

  test("accepts --header/--cookie long forms and -b", () => {
    const header = parseCurlOrFetch(`curl ${SITE} --header "X-Api-Key: sk-long-form"`);
    expect(header.apiKey).toBe("sk-long-form");

    const cookie = parseCurlOrFetch(`curl ${SITE} -b 'session=short-b'`);
    expect(cookie.cookie).toBe("session=short-b");

    const longCookie = parseCurlOrFetch(`curl ${SITE} --cookie 'session=long-b'`);
    expect(longCookie.cookie).toBe("session=long-b");
  });

  test("ignores request body content that is not a header-like field", () => {
    const result = parseCurlOrFetch(
      `curl ${SITE} -H 'cookie: session=body-cookie' --data-raw '{"unrelated":"should-not-appear","count":1}'`,
    );
    expect(result.cookie).toBe("session=body-cookie");
    expect(result.userId).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });
});

describe("curl parser: Windows cmd", () => {
  test("handles ^ continuations, ^\" quoting and doubled quotes", () => {
    const text = [
      'curl ^"https://relay.example.com/api/user/self^" ^',
      '  -H ^"X-Note: a""b^" ^',
      '  -H ^"Cookie: session=win-cookie-secret^" ^',
      '  -H ^"New-Api-User: 77^" ^',
      '  -H ^"X-Api-Key: sk-win-api-secret^"',
    ].join("\r\n");

    const result = parseCurlOrFetch(text);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.cookie).toBe("session=win-cookie-secret");
    expect(result.userId).toBe("77");
    expect(result.apiKey).toBe("sk-win-api-secret");
    expect(result.warnings).toEqual([]);
    expect(warningText(result)).not.toContain("win-cookie-secret");
    expect(warningText(result)).not.toContain("sk-win-api-secret");
  });
});

describe("fetch parser", () => {
  test("extracts credentials from a headers object", () => {
    const text = `fetch("${SITE}", {
  "headers": {
    "accept": "application/json",
    "Cookie": "session=fetch-cookie-secret",
    "New-Api-User": "99"
  },
  "credentials": "include",
  "method": "GET"
});`;

    const result = parseCurlOrFetch(text);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.cookie).toBe("session=fetch-cookie-secret");
    expect(result.userId).toBe("99");
    expect(result.warnings).toEqual([]);
    expect(warningText(result)).not.toContain("fetch-cookie-secret");
  });

  test("supports Headers-style arrays and template literals", () => {
    const text =
      "fetch(`https://relay.example.com/api/user/self`, { headers: [['Authorization', 'Bearer sk-template-secret'], ['New-Api-User', '55']] })";

    const result = parseCurlOrFetch(text);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.accessToken).toBe("sk-template-secret");
    expect(result.userId).toBe("55");
    expect(result.warnings).toContain("Authorization 可能是管理令牌");
  });

  test("handles escaped quotes in a pasted fetch snippet", () => {
    const text =
      'fetch(\\"https://relay.example.com/api/user/self\\", { headers: { \\"Cookie\\": \\"session=escaped-secret\\" } })';

    const result = parseCurlOrFetch(text);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.cookie).toBe("session=escaped-secret");
    expect(warningText(result)).not.toContain("escaped-secret");
  });

  test("supports new Headers(...) wrapping", () => {
    const text = `fetch("${SITE}", { headers: new Headers({ "X-Api-Key": "sk-headers-ctor" }) })`;
    const result = parseCurlOrFetch(text);
    expect(result.apiKey).toBe("sk-headers-ctor");
    expect(result.origin).toBe("https://relay.example.com");
  });
});

describe("credential extraction", () => {
  test("Authorization Bearer becomes accessToken, never apiKey", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -H 'Authorization: Bearer sk-auth-secret-token'`,
    );
    expect(result.accessToken).toBe("sk-auth-secret-token");
    expect(result.apiKey).toBeUndefined();
    expect(result.warnings).toContain("Authorization 可能是管理令牌");
    expect(warningText(result)).not.toContain("sk-auth-secret-token");
  });

  test("x-api-key and x-user-id are extracted case-insensitively", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -H 'X-Api-Key: sk-xapi-secret' -H 'X-User-Id: 123'`,
    );
    expect(result.apiKey).toBe("sk-xapi-secret");
    expect(result.userId).toBe("123");
    expect(result.accessToken).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });

  test("new-api-user wins over x-user-id when both exist", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -H 'x-user-id: 1' -H 'new-api-user: 2'`,
    );
    expect(result.userId).toBe("2");
  });

  test("refresh_token in a JSON body is extracted, never echoed in warnings", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -H 'Authorization: Bearer jwt.header.sig' --data-raw '{"refresh_token":"refresh-body-secret"}'`,
    );
    expect(result.accessToken).toBe("jwt.header.sig");
    expect(result.refreshToken).toBe("refresh-body-secret");
    expect(result.warnings).toEqual([]);
    expect(warningText(result)).not.toContain("refresh-body-secret");
  });

  test("refreshToken key (localStorage dump shape) is extracted too", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -d 'refreshToken=refresh-eq-secret&auth_token=jwt.header.sig'`,
    );
    expect(result.refreshToken).toBe("refresh-eq-secret");
    expect(result.accessToken).toBe("jwt.header.sig");
    expect(warningText(result)).not.toContain("refresh-eq-secret");
  });

  test("non-Bearer Authorization is ignored with a generic warning", () => {
    const result = parseCurlOrFetch(
      `curl '${SITE}' -H 'Authorization: Basic dXNlcjpwYXNzLXNlY3JldA=='`,
    );
    expect(result.accessToken).toBeUndefined();
    expect(result.warnings).toContain("Authorization 不是 Bearer 令牌，已忽略");
    expect(warningText(result)).not.toContain("dXNlcjpwYXNzLXNlY3JldA==");
  });
});

describe("origin validation", () => {
  test("rejects insecure non-loopback http origins with a warning", () => {
    const result = parseCurlOrFetch(
      "curl 'http://example.com/api/user/self' -H 'cookie: session=insecure-secret'",
    );
    expect(result.origin).toBeUndefined();
    expect(result.warnings.some((w) => w.includes("https"))).toBe(true);
    expect(warningText(result)).not.toContain("insecure-secret");
  });

  test("allows http on loopback with an explicit port", () => {
    const result = parseCurlOrFetch(
      "curl 'http://127.0.0.1:8787/api/user/self' -H 'x-api-key: sk-loopback-secret'",
    );
    expect(result.origin).toBe("http://127.0.0.1:8787");
    expect(result.apiKey).toBe("sk-loopback-secret");
    expect(result.warnings).toEqual([]);
  });

  test("strips path and query from https origins", () => {
    const result = parseCurlOrFetch(
      "curl 'https://relay.example.com/console/personal?tab=1#x' -H 'cookie: session=q'",
    );
    expect(result.origin).toBe("https://relay.example.com");
  });

  test("rejects non-http schemes", () => {
    const result = parseCurlOrFetch(
      "curl 'ftp://example.com/x' -H 'cookie: session=ftp-secret'",
    );
    expect(result.origin).toBeUndefined();
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

describe("warnings and malformed input", () => {
  test("malformed input returns warnings without throwing", () => {
    const inputs = ["", "   ", "hello world", "curl", "fetch(undefined)", "curl 'not a url'"];
    for (const input of inputs) {
      let result: ReturnType<typeof parseCurlOrFetch> | undefined;
      expect(() => {
        result = parseCurlOrFetch(input);
      }).not.toThrow();
      expect(result!.warnings.length).toBeGreaterThan(0);
    }
  });

  test("warns when URL is missing", () => {
    const result = parseCurlOrFetch("curl -H 'cookie: session=no-url-secret'");
    expect(result.cookie).toBe("session=no-url-secret");
    expect(result.warnings).toContain("未找到站点 URL（需要 http/https 地址）");
  });

  test("warns when no credentials are present", () => {
    const result = parseCurlOrFetch(`curl '${SITE}'`);
    expect(result.origin).toBe("https://relay.example.com");
    expect(result.warnings).toContain("未发现 Cookie、访问令牌或 API Key");
  });

  test("warning strings never echo secrets from any input shape", () => {
    const secrets = [
      "bash-secret-123",
      "win-secret-456",
      "fetch-secret-789",
      "sk-warning-abc",
      "cookie-secret-xyz",
    ];
    const inputs = [
      `curl 'http://example.com/x' -H 'cookie: session=bash-secret-123'`,
      "curl ^\"https://example.com/x^\" ^\r\n  -H ^\"new-api-user: win-secret-456^\"",
      `fetch("http://example.com/x", { headers: { "x-api-key": "fetch-secret-789" } })`,
      `curl 'https://example.com/x' -H 'Authorization: Bearer sk-warning-abc'`,
      `curl 'http://127.0.0.1:9999/x' -H 'x-api-key: cookie-secret-xyz'`,
      "totally unsupported cookie-secret-xyz",
    ];
    const joined = inputs
      .map((input) => warningText(parseCurlOrFetch(input)))
      .join("\n");
    for (const secret of secrets) expect(joined).not.toContain(secret);
  });
});
