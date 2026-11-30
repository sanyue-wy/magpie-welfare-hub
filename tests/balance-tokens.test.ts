import { afterEach, describe, expect, test } from "bun:test";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";

let t: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
});

describe("balance conversion and today's change", () => {
  test("quotaPerUsd conversion and day-start snapshot", async () => {
    let quota = 1_000_000;
    let used = 250_000;
    upstream = await mockServer(() => json({ success: true, data: { quota, used_quota: used } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "bal" });

    const first = await api(app, "/api/sites/bal/balance");
    expect(first.status).toBe(200);
    expect(first.json.balance.remainingUsd).toBe(2);
    expect(first.json.balance.usedUsd).toBe(0.5);
    expect(first.json.balance.todayChangeUsd).toBe(0);

    quota = 900_000;
    used = 350_000;
    const second = await api(app, "/api/sites/bal/balance");
    expect(second.json.balance.remainingUsd).toBe(1.8);
    expect(second.json.balance.todayChangeUsd).toBe(-0.2);

    const list = await api(app, "/api/sites");
    expect(list.json.sites[0].balance.remainingUsd).toBe(1.8);
    expect(list.json.sites[0].balance.todayChangeUsd).toBe(-0.2);
  });

  test("custom quotaPerUsd is honoured", async () => {
    upstream = await mockServer(() => json({ success: true, data: { quota: 2_000_000, used_quota: 0 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "custom", quotaPerUsd: 2_000_000 });
    const r = await api(app, "/api/sites/custom/balance");
    expect(r.json.balance.remainingUsd).toBe(1);
  });
});

describe("token list masking", () => {
  test("full keys never leave the Service in the list", async () => {
    upstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/api/token/") {
        return json({
          success: true,
          data: {
            items: [
              { id: 1, name: "main", key: "sk-full-key-1234567890", remain_quota: 5, used_quota: 6, unlimited_quota: false },
              { id: 2, name: "inf", key: "abc", remain_quota: 0, used_quota: 0, unlimited_quota: true },
            ],
          },
        });
      }
      return json({}, 404);
    });
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "tok" });
    const r = await api(app, "/api/sites/tok/tokens");
    expect(r.status).toBe(200);
    expect(r.json.tokens[0].maskedKey).toBe("sk-fu…7890");
    expect(r.json.tokens[1].maskedKey).toBe("ab***");
    expect(JSON.stringify(r.json)).not.toContain("sk-full-key-1234567890");
    const logs = await api(app, "/api/logs");
    expect(JSON.stringify(logs.json)).not.toContain("sk-full-key-1234567890");
  });

  test("one full token key is returned only on demand and never logged", async () => {
    upstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/api/token/7") {
        return json({ success: true, data: { id: 7, key: "sk-on-demand-full-key" } });
      }
      return json({}, 404);
    });
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "tok2" });
    const r = await api(app, "/api/sites/tok2/tokens/7/key");
    expect(r.status).toBe(200);
    expect(r.json.key).toBe("sk-on-demand-full-key");
    const logs = await api(app, "/api/logs");
    expect(JSON.stringify(logs.json)).not.toContain("sk-on-demand-full-key");
    expect(upstream.requests[0].headers["authorization"]).toBe("Bearer sk-test-1234567890abcdef");
  });
});

describe("v2 credential split", () => {
  test("management credentials drive balance and are sent as Cookie/New-Api-User", async () => {
    upstream = await mockServer(() => json({ success: true, data: { quota: 500000, used_quota: 0 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "mgmt1",
      apiKey: undefined,
      accessToken: "mgmt-access-secret",
      cookie: "session=mgmt-cookie",
      userId: "77",
    });
    expect(site.hasMgmt).toBe(true);
    expect(site.hasApiKey).toBe(false);
    expect(site.authState).toBe("ok");

    const r = await api(app, "/api/sites/mgmt1/balance");
    expect(r.status).toBe(200);
    const headers = upstream.requests[0].headers;
    expect(headers["authorization"]).toBe("Bearer mgmt-access-secret");
    expect(headers["cookie"]).toBe("session=mgmt-cookie");
    expect(headers["new-api-user"]).toBe("77");
    expect(JSON.stringify(r.json)).not.toContain("mgmt-access-secret");
    expect(JSON.stringify(r.json)).not.toContain("session=mgmt-cookie");
  });

  test("model catalog requires an API key, not a management credential", async () => {
    upstream = await mockServer(() => json({ data: [{ id: "m" }] }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "mgmt2",
      apiKey: undefined,
      accessToken: "mgmt-only-token",
      deployTarget: "remote_only",
    });
    const r = await api(app, "/api/sites/mgmt2/models", { method: "POST", body: {} });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("api_key_missing");
    expect(upstream.requests.length).toBe(0);
  });

  test("a 401 from the model catalog marks apikey_invalid without needs_relogin", async () => {
    upstream = await mockServer(() => new Response("unauthorized", { status: 401 }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "badkey",
      deployTarget: "remote_only",
      baseUrl: upstream.url,
    });
    const r = await api(app, "/api/sites/badkey/models", { method: "POST", body: {} });
    expect(r.status).toBe(200);
    expect(r.json.result.ok).toBe(false);
    expect(r.json.result.status).toBe(401);
    expect(r.json.site.authState).toBe("apikey_invalid");
    expect(r.json.site.authStatus).toBe("apikey_invalid");
    expect(r.json.site.remoteEligible).toBe(false);

    const list = await api(app, "/api/sites");
    expect(list.json.sites[0].authState).toBe("apikey_invalid");
    expect(list.json.sites[0].authState).not.toBe("needs_relogin");
  });

  test("parse-curl clears needs_relogin after updating mgmt", async () => {
    upstream = await mockServer(() => new Response("unauthorized", { status: 401 }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "refresh",
      apiKey: undefined,
      accessToken: "expired-token",
      deployTarget: "local_only",
    });
    const failed = await api(app, "/api/sites/refresh/balance");
    expect(failed.status).toBe(502);
    const before = await api(app, "/api/sites");
    expect(before.json.sites[0].authState).toBe("needs_relogin");

    const curl = `curl '${upstream.url}/api/user/self' -H 'cookie: session=fresh-cookie'`;
    const parsed = await api(app, "/api/auth/parse-curl", {
      method: "POST",
      body: { siteId: "refresh", text: curl },
    });
    expect(parsed.status).toBe(200);
    expect(parsed.json.site.authState).toBe("ok");
    expect(parsed.json.site.authStatus).toBeUndefined();
    expect(JSON.stringify(parsed.json)).not.toContain("session=fresh-cookie");
  });

  test("cURL import can store management and API credentials separately", async () => {
    t = await makeApp();
    const app = t.app;
    await createSite(app, { id: "curl1", apiKey: undefined });
    const curl = [
      "curl 'https://example.com/api/user/self' \\",
      "  -H 'cookie: session=curl-cookie' \\",
      "  -H 'new-api-user: 99' \\",
      "  -H 'x-api-key: sk-curl-api-key'",
    ].join("\n");
    const r = await api(app, "/api/auth/parse-curl", {
      method: "POST",
      body: { siteId: "curl1", text: curl },
    });
    expect(r.status).toBe(200);
    expect(r.json.parsed.hasCookie).toBe(true);
    expect(r.json.parsed.hasAccessToken).toBe(false);
    expect(r.json.parsed.hasApiKey).toBe(true);
    expect(r.json.site.hasMgmt).toBe(true);
    expect(r.json.site.hasApiKey).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain("sk-curl-api-key");
    expect(JSON.stringify(r.json)).not.toContain("session=curl-cookie");
  });

  test("cURL from a different origin is rejected and writes nothing", async () => {
    t = await makeApp();
    const app = t.app;
    await createSite(app, { id: "foreign", apiKey: undefined });
    const curl = "curl 'https://elsewhere.example/api/user/self' -H 'cookie: session=foreign-cookie'";
    const r = await api(app, "/api/auth/parse-curl", {
      method: "POST",
      body: { siteId: "foreign", text: curl },
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("curl_origin_mismatch");
    expect(JSON.stringify(r.json)).not.toContain("foreign-cookie");

    const list = await api(app, "/api/sites");
    const foreign = list.json.sites.find((s: any) => s.id === "foreign");
    expect(foreign.hasMgmt).toBe(false);
    expect(foreign.hasApiKey).toBe(false);
  });
});
