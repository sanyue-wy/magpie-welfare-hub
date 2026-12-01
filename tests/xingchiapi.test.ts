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

function jwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

const nowSec = () => Math.floor(Date.now() / 1000);

describe("xingchiapi site type end to end", () => {
  test("balance, tokens and check-in go through the /api/v1 adapter", async () => {
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/auth/me") {
        return json({ code: 0, message: "ok", data: { id: 1, balance: 13.5, dedicated_balance: 0 } });
      }
      if (path === "/api/v1/keys") {
        return json({
          code: 0,
          message: "ok",
          data: {
            items: [
              {
                id: 9,
                name: "default",
                key: "sk-live-abcdefghijklmnop",
                quota: 0,
                quota_used: 120,
                status: "active",
              },
            ],
            total: 1,
            page: 1,
            page_size: 20,
            pages: 1,
          },
        });
      }
      if (path === "/api/v1/user/checkin") {
        return json({ code: 0, message: "ok", data: { claimed_today: true, amount: 300 } });
      }
      return json({ code: 404, message: "not found" }, 404);
    });
    t = await makeApp();
    const app = t.app;
    const token = jwt({ sub: "1", exp: nowSec() + 30 * 86_400 });
    const site = await createSite(app, {
      origin: upstream.url,
      id: "xc1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: token },
      checkinMode: "manual_link",
    });
    expect(site.bearerAuth).toBe(true);
    expect(site.authState).toBe("ok");
    expect(site.token.expired).toBe(false);
    expect(site.token.refreshable).toBe(false);

    const bal = await api(app, "/api/sites/xc1/balance");
    expect(bal.status).toBe(200);
    expect(bal.json.balance.remainingUsd).toBe(13.5);
    expect(JSON.stringify(bal.json)).not.toContain(token);

    const tokens = await api(app, "/api/sites/xc1/tokens");
    expect(tokens.status).toBe(200);
    expect(tokens.json.tokens[0].maskedKey).toBe("sk-li…mnop");
    expect(JSON.stringify(tokens.json)).not.toContain("abcdefghijkl");

    // Requests carry the Bearer JWT and no Cookie / New-Api-User.
    for (const req of upstream.requests) {
      expect(req.headers["authorization"]).toBe(`Bearer ${token}`);
      expect(req.headers["cookie"]).toBeUndefined();
      expect(req.headers["new-api-user"]).toBeUndefined();
    }
  });

  test("dryRun reads /api/v1/auth/me and the message names the real path", async () => {
    upstream = await mockServer(() => json({ code: 0, message: "ok", data: { balance: 1 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "xc2",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: nowSec() + 86_400 }) },
      checkinMode: "manual_link",
    });
    const dry = await api(app, "/api/sites/xc2/checkin", { method: "POST", body: {} });
    expect(dry.status).toBe(200);
    expect(dry.json.result.status).toBe("dry");
    expect(dry.json.result.message).toContain("/api/v1/auth/me");
    expect(upstream.requests.map((r) => r.path)).toEqual(["/api/v1/auth/me"]);
  });

  test("CHECKIN_ALREADY_CLAIMED is recorded as done, not failed", async () => {
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      if (path === "/api/v1/user/checkin") {
        return json({ code: 1, message: "already", reason: "CHECKIN_ALREADY_CLAIMED", data: null }, 400);
      }
      return json({}, 404);
    });
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "xc3",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: nowSec() + 86_400 }) },
      checkinMode: "manual_link",
    });
    const dry = await api(app, "/api/sites/xc3/checkin", { method: "POST", body: {} });
    expect(dry.json.result.ok).toBe(true);
    const patched = await api(app, "/api/sites/xc3", {
      method: "PATCH",
      body: { checkinMode: "http_auto" },
    });
    expect(patched.status).toBe(200);
    const real = await api(app, "/api/sites/xc3/checkin", {
      method: "POST",
      body: { dryRun: false },
    });
    expect(real.status).toBe(200);
    expect(real.json.result.status).toBe("ok");
    expect(real.json.result.idempotent).toBe(true);
    expect(real.json.result.message).toBe("今日已签到");
  });

  test("browser_assist confirmation reads /api/v1/user/checkin status", async () => {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    upstream = await mockServer(() =>
      json({ code: 0, data: { claimed_today: true, today, last_checkin_date: today } }),
    );
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "xc4",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: nowSec() + 86_400 }) },
      checkinMode: "browser_assist",
    });
    const confirm = await api(app, "/api/sites/xc4/checkin/confirm", { method: "POST", body: {} });
    expect(confirm.status).toBe(200);
    expect(confirm.json.result.status).toBe("ok");
    expect(upstream.requests[0].path).toBe("/api/v1/user/checkin");
    expect(upstream.requests[0].method).toBe("GET");
  });
});

describe("Bearer token expiry handling", () => {
  test("an expired JWT with no refresh path shows needs_relogin", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "exp1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: nowSec() - 60 }) },
    });
    expect(site.token.expired).toBe(true);
    expect(site.token.refreshable).toBe(false);
    expect(site.authState).toBe("needs_relogin");
  });

  test("a short-lived token is flagged without being marked as failed", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "short1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 3600 }) },
    });
    expect(site.token.shortLived).toBe(true);
    expect(site.token.expiringSoon).toBe(false);
    expect(site.token.expired).toBe(false);
    expect(site.authState).toBe("ok");
  });

  test("a long-lived token on its last day is expiringSoon, not shortLived", async () => {
    // The live site issues exactly 24h tokens; a 7-day token with 6h left is
    // the case that used to be mislabelled "有效期较短" every day.
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "soon1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", iat: nowSec() - 6 * 86_400, exp: nowSec() + 6 * 3600 }) },
    });
    expect(site.token.shortLived).toBe(false);
    expect(site.token.expiringSoon).toBe(true);
    expect(site.token.expired).toBe(false);
    expect(site.authState).toBe("ok");
  });

  test("a 24h token is short-lived by design even when freshly issued", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "day1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 86_400 }) },
    });
    expect(site.token.shortLived).toBe(true);
    expect(site.token.expiringSoon).toBe(false);
    expect(site.token.expired).toBe(false);
  });

  test("an expiring token is refreshed before the request when a refresh token is stored", async () => {
    const fresh = jwt({ sub: "1", exp: nowSec() + 7 * 86_400 });
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/auth/refresh") {
        return json({
          code: 0,
          data: { access_token: fresh, refresh_token: "refresh-2", expires_in: 604800, token_type: "Bearer" },
        });
      }
      if (path === "/api/v1/auth/me") return json({ code: 0, data: { balance: 2 } });
      return json({}, 404);
    });
    t = await makeApp();
    const app = t.app;
    const old = jwt({ sub: "1", exp: nowSec() + 30 });
    await createSite(app, {
      origin: upstream.url,
      id: "ref1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: old, refreshToken: "refresh-1" },
    });
    const bal = await api(app, "/api/sites/ref1/balance");
    expect(bal.status).toBe(200);
    expect(bal.json.balance.remainingUsd).toBe(2);

    const refreshCall = upstream.requests.find((r) => r.path === "/api/v1/auth/refresh");
    expect(refreshCall).toBeDefined();
    expect(refreshCall!.method).toBe("POST");
    expect(JSON.parse(refreshCall!.body)).toEqual({ refresh_token: "refresh-1" });
    const meCall = upstream.requests.find((r) => r.path === "/api/v1/auth/me");
    expect(meCall!.headers["authorization"]).toBe(`Bearer ${fresh}`);

    // The refreshed pair is persisted, so the next view reports it as refreshable.
    const list = await api(app, "/api/sites");
    const view = list.json.sites.find((s: any) => s.id === "ref1");
    expect(view.token.refreshable).toBe(true);
    expect(view.token.expired).toBe(false);
    const logs = await api(app, "/api/logs");
    expect(JSON.stringify(logs.json)).not.toContain(fresh);
    expect(JSON.stringify(logs.json)).not.toContain("refresh-1");
  });

  test("New-API sites are untouched by the expiry view", async () => {
    upstream = await mockServer(() => json({ success: true, data: { quota: 1 } }));
    t = await makeApp();
    const app = t.app;
    const site = await createSite(app, {
      origin: upstream.url,
      id: "na1",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: nowSec() - 60 }) },
    });
    expect(site.bearerAuth).toBe(false);
    expect(site.token).toBeUndefined();
    expect(site.authState).toBe("ok");
  });
});

describe("cURL import for a Bearer backend", () => {
  test("a JWT Bearer token is stored as bearerToken for an xingchiapi site", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 3 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "imp1",
      siteType: "xingchiapi",
      apiKey: undefined,
    });
    const token = jwt({ sub: "1", exp: nowSec() + 86_400 });
    const curl = `curl '${upstream.url}/api/v1/auth/me' -H 'Authorization: Bearer ${token}'`;
    const r = await api(app, "/api/auth/parse-curl", { method: "POST", body: { siteId: "imp1", text: curl } });
    expect(r.status).toBe(200);
    expect(r.json.parsed.adapterHint).toBe("xingchiapi");
    expect(r.json.parsed.bearer).toBe(true);
    expect(r.json.site.token.expired).toBe(false);

    const bal = await api(app, "/api/sites/imp1/balance");
    expect(bal.json.balance.remainingUsd).toBe(3);
    expect(upstream.requests.at(-1)!.headers["authorization"]).toBe(`Bearer ${token}`);
    expect(JSON.stringify(r.json)).not.toContain(token);
  });

  test("a pasted refresh_token is stored for a Bearer site and enables refresh", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 3 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, {
      origin: upstream.url,
      id: "imp3",
      siteType: "xingchiapi",
      apiKey: undefined,
    });
    const token = jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 86_400 });
    const curl = `curl '${upstream.url}/api/v1/auth/refresh' -d '{"refresh_token":"refresh-imp3-secret"}' -H 'Authorization: Bearer ${token}'`;
    const r = await api(app, "/api/auth/parse-curl", { method: "POST", body: { siteId: "imp3", text: curl } });
    expect(r.status).toBe(200);
    expect(r.json.parsed.hasRefreshToken).toBe(true);
    expect(JSON.stringify(r.json)).not.toContain("refresh-imp3-secret");
    // A 24h token is still "shortLived", but now it can refresh, so the card
    // stops warning that it is unsuitable for http_auto.
    expect(r.json.site.token.shortLived).toBe(true);
    expect(r.json.site.token.refreshable).toBe(true);

    // A plain PATCH carries it too (the credential panel's own save path).
    const patch = await api(app, "/api/sites/imp3", {
      method: "PATCH",
      body: { mgmt: { refreshToken: "refresh-patch-secret" } },
    });
    expect(patch.status).toBe(200);
    expect(patch.json.site.token.refreshable).toBe(true);
  });

  test("the same cURL on a New-API site stays an accessToken", async () => {
    upstream = await mockServer(() => json({ success: true, data: { quota: 500000 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "imp2", apiKey: undefined });
    const token = jwt({ sub: "1", exp: nowSec() + 86_400 });
    const curl = `curl '${upstream.url}/api/user/self' -H 'Authorization: Bearer ${token}'`;
    const r = await api(app, "/api/auth/parse-curl", { method: "POST", body: { siteId: "imp2", text: curl } });
    expect(r.status).toBe(200);
    expect(r.json.parsed.adapterHint).toBe("xingchiapi");
    expect(r.json.parsed.bearer).toBe(false);
    expect(r.json.site.token).toBeUndefined();
    const bal = await api(app, "/api/sites/imp2/balance");
    expect(bal.json.balance.remainingUsd).toBe(1);
  });
});
