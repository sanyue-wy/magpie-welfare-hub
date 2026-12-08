import { describe, expect, test } from "bun:test";
import { discoverSite, type DiscoverContext, type ResolvedAddress } from "../src/service/discover.ts";
import { ApiError } from "../src/service/store.ts";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function makeFetch(
  handler: (url: string) => Response | Promise<Response>,
  calls: RecordedCall[] = [],
): typeof fetch {
  return (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers ?? {}) },
    });
    return handler(url);
  }) as unknown as typeof fetch;
}

const PUBLIC_DNS: ResolvedAddress[] = [{ address: "93.184.216.34", family: 4 }];

function ctxFor(
  fetchImpl: typeof fetch,
  resolveHost: (hostname: string) => Promise<ResolvedAddress[]> = async () => PUBLIC_DNS,
): DiscoverContext {
  return { fetchImpl, settings: { checkinTimeoutMs: 2_000 }, resolveHost };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function htmlResponse(body = "<html><body>login</body></html>", status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected promise to reject");
}

describe("discoverSite new-api fingerprinting", () => {
  test("new-api status with checkin enabled yields http_auto, quota and login methods", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(
      () =>
        jsonResponse({
          success: true,
          data: {
            system_name: "  Welfare   Demo  ",
            quota_per_unit: 500_000,
            display_in_currency: true,
            checkin_enabled: true,
            password_login: true,
            github_oauth: true,
            linuxdo_oauth: true,
          },
        }),
      calls,
    );

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");

    expect(result.origin).toBe("https://welfare.example.com");
    expect(result.siteType).toBe("new-api");
    expect(result.checkinMode).toBe("http_auto");
    expect(result.quotaPerUsd).toBe(500_000);
    expect(result.name).toBe("Welfare Demo");
    expect(result.turnstile).toBe(false);
    expect(result.checkinPage).toBe("/console/personal");
    expect(result.loginMethods).toContain("password");
    expect(result.loginMethods).toContain("github");
    expect(result.loginMethods).toContain("linuxdo");
    expect(result.warnings).toEqual([]);

    // Passive only: exactly one GET request to /api/status, no auth/cookies.
    expect(calls.length).toBe(1);
    expect(new URL(calls[0].url).pathname).toBe("/api/status");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[0].headers.Cookie).toBeUndefined();
  });

  test("turnstile_check true upgrades checkin to browser_assist", async () => {
    const fetchImpl = makeFetch(() =>
      jsonResponse({
        data: { quota_per_unit: 500_000, turnstile_check: true, checkin_enabled: true },
      }),
    );

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");
    expect(result.siteType).toBe("new-api");
    expect(result.turnstile).toBe(true);
    expect(result.checkinMode).toBe("browser_assist");
  });

  test("checkin_enabled false yields checkinMode none", async () => {
    const fetchImpl = makeFetch(() =>
      jsonResponse({
        data: { quota_per_unit: 500_000, checkin_enabled: false },
      }),
    );

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");
    expect(result.siteType).toBe("new-api");
    expect(result.checkinMode).toBe("none");
  });

  test("quota_per_usd alias is honoured and defaults to 500000 when absent", async () => {
    const aliasFetch = makeFetch(() => jsonResponse({ data: { quota_per_usd: 1_000_000 } }));
    const alias = await discoverSite(ctxFor(aliasFetch), "https://welfare.example.com");
    expect(alias.quotaPerUsd).toBe(1_000_000);

    const defaultFetch = makeFetch(() => jsonResponse({ data: { checkin_enabled: true } }));
    const fallback = await discoverSite(ctxFor(defaultFetch), "https://welfare.example.com");
    expect(fallback.quotaPerUsd).toBe(500_000);
  });

  test("login methods are derived from oauth booleans", async () => {
    const fetchImpl = makeFetch(() =>
      jsonResponse({
        data: {
          checkin_enabled: true,
          github_oauth: true,
          linuxdo_oauth: true,
          telegram_oauth: true,
          wechat_oauth: true,
          email_oauth: true,
          oidc_enabled: true,
        },
      }),
    );

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");
    expect(result.loginMethods).toEqual([
      "password",
      "github",
      "linuxdo",
      "telegram",
      "wechat",
      "email",
      "oidc",
    ]);
  });
});

describe("discoverSite graceful degradation", () => {
  test("404 status response degrades to custom with a warning", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => new Response("not found", { status: 404 }), calls);

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");

    expect(result.siteType).toBe("custom");
    expect(result.quotaPerUsd).toBe(500_000);
    expect(result.checkinPage).toBe("/console/personal");
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.join(" ")).toContain("404");
    // A 404 also triggers one read-only /setup/status probe; it too returned
    // 404 here, so the result stays custom.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/status", "/setup/status"]);
  });

  test("a 404 /api/status with a /setup/status envelope is recognised as xingchiapi", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch((url) => {
      if (new URL(url).pathname === "/setup/status") {
        return jsonResponse({ code: 0, data: { needs_setup: false, step: "done" } });
      }
      return new Response("not found", { status: 404 });
    }, calls);

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");

    expect(result.siteType).toBe("xingchiapi");
    expect(result.checkinPath).toBe("/api/v1/user/checkin");
    expect(result.checkinPage).toBe("/dashboard");
    // Neither request may carry a credential.
    for (const call of calls) {
      expect(call.headers.Authorization).toBeUndefined();
      expect(call.headers.Cookie).toBeUndefined();
    }
  });

  test("the observed go.toter.me host remains detectable when its status endpoints are absent", async () => {
    const fetchImpl = makeFetch(() => new Response("not found", { status: 404 }));
    const result = await discoverSite(ctxFor(fetchImpl), "https://go.toter.me");

    expect(result.siteType).toBe("toter");
    expect(result.checkinMode).toBe("manual_link");
    expect(result.checkinPath).toBe("/api/user/signin");
    expect(result.quotaPerUsd).toBe(1);
  });

  test("hostname matching does not infer adapters from suffix lookalikes", async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ data: { quota_per_unit: 500_000 } }));
    const result = await discoverSite(ctxFor(fetchImpl), "https://prefix.us-3.nianhuaapi.com.example.com");
    expect(result.siteType).toBe("new-api");
  });

  test("HTML status response degrades to custom with a warning", async () => {
    const fetchImpl = makeFetch(() => htmlResponse());

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");

    expect(result.siteType).toBe("custom");
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.join(" ")).toContain("JSON");
  });

  test("network failure degrades to custom without throwing", async () => {
    const fetchImpl = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");

    expect(result.siteType).toBe("custom");
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  test("one-api-style payload with only version is recognised as one-api", async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ data: { version: "0.6.11" } }));

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");
    expect(result.siteType).toBe("one-api");
  });

  test("an unrecognised JSON object falls back to custom", async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ data: { hello: "world" } }));

    const result = await discoverSite(ctxFor(fetchImpl), "https://welfare.example.com");
    expect(result.siteType).toBe("custom");
  });

  test("known cookie-refresh New-API hosts use their verified refresh adapter", async () => {
    for (const host of ["us-3.nianhuaapi.com", "chuan.sylu.cc", "alilexiwalker.dpdns.org"]) {
      const fetchImpl = makeFetch(() =>
        jsonResponse({ data: { site_type: "new-api", quota_per_unit: 500_000, checkin_enabled: true } }),
      );
      const result = await discoverSite(ctxFor(fetchImpl), `https://${host}`);
      expect(result.siteType).toBe("new-api-session");
      expect(result.checkinMode).toBe("manual_link");
      expect(result.checkinPath).toBe("/api/user/checkin");
    }
  });
});

describe("discoverSite URL and SSRF guards", () => {
  test("rejects plain http", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);

    const err = await rejection(discoverSite(ctxFor(fetchImpl), "http://example.com"));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("discover_invalid_url");
    expect(calls.length).toBe(0);
  });

  test("rejects loopback 127.0.0.1", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);

    const err = await rejection(discoverSite(ctxFor(fetchImpl), "https://127.0.0.1"));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("discover_private_host");
    expect(calls.length).toBe(0);
  });

  test("rejects private 10.0.0.1", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);

    const err = await rejection(discoverSite(ctxFor(fetchImpl), "https://10.0.0.1"));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("discover_private_host");
    expect(calls.length).toBe(0);
  });

  test("rejects IPv4-mapped and IPv4-compatible IPv6 literals", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);

    for (const target of [
      "https://[::ffff:7f00:1]",
      "https://[::7f00:1]",
      "https://[::ffff:127.0.0.1]",
      "https://localhost./",
    ]) {
      const err = await rejection(discoverSite(ctxFor(fetchImpl), target));
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(400);
      expect(err.code).toBe("discover_private_host");
    }
    expect(calls.length).toBe(0);
  });

  test("rejects a public hostname that resolves to a private address", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);
    const resolveHost = async () => [{ address: "127.0.0.1", family: 4 }];

    const err = await rejection(discoverSite(ctxFor(fetchImpl, resolveHost), "https://welfare.example.com"));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("discover_private_host");
    expect(calls.length).toBe(0);
  });

  test("rejects when any DNS answer is private (mixed answers)", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);
    const resolveHost = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.1.2.3", family: 4 },
    ];

    const err = await rejection(discoverSite(ctxFor(fetchImpl, resolveHost), "https://welfare.example.com"));
    expect(err.code).toBe("discover_private_host");
    expect(calls.length).toBe(0);
  });

  test("unresolvable or empty DNS answers are rejected before fetching", async () => {
    const calls: RecordedCall[] = [];
    const fetchImpl = makeFetch(() => jsonResponse({}), calls);

    const failing = await rejection(
      discoverSite(
        ctxFor(fetchImpl, async () => {
          throw new Error("ENOTFOUND");
        }),
        "https://welfare.example.com",
      ),
    );
    expect(failing.code).toBe("discover_invalid_url");

    const empty = await rejection(discoverSite(ctxFor(fetchImpl, async () => []), "https://welfare.example.com"));
    expect(empty.code).toBe("discover_invalid_url");
    expect(calls.length).toBe(0);
  });
});
